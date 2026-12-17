// California live relay.
//
// The map is a static page; most agency real-time feeds need an API key and
// none of them send CORS headers a browser will accept. This relay sits in
// between: it holds the keys, reads each agency's GTFS-Realtime feed, and
// serves one small JSON document the page can poll.
//
// It is a standard fetch handler, so it runs unchanged as a Cloudflare Worker
// (`wrangler deploy`) and locally under Node (`node live/dev_server.mjs`).
// It has no dependencies: GTFS-Realtime is decoded by the ~60 lines below.

import { BART } from "./bart_static.js";

// ---------------------------------------------------------------------------
// Sources. `slug` is the system's slug in data/networks/.
//
// `key` names the environment variable / Worker secret holding that agency's
// API key. A system whose key is not set reports status "needs_key" rather
// than failing, so the relay is useful with whatever keys you have.
//
// `routes` keeps rail and drops buses where an agency mixes both in one feed.
// Route ids are matched after stripping any "AGENCY:" prefix.
// ---------------------------------------------------------------------------
export const SOURCES = [
  {
    slug: "san-francisco-bart", kind: "bart", ttl: 15,
    url: () => "https://api.bart.gov/gtfsrt/tripupdate.aspx",
    source: "BART GTFS-Realtime trip updates",
  },
  {
    slug: "san-francisco-muni", kind: "positions", key: "KEY_511", ttl: 130,
    url: (k) => `https://api.511.org/transit/vehiclepositions?api_key=${encodeURIComponent(k)}&agency=SF`,
    routes: /^(J|K|L|M|N|T|S|F)$/i,
    source: "511 SF Bay vehicle positions (SFMTA)",
  },
  {
    slug: "san-jose", kind: "positions", key: "KEY_511", ttl: 130,
    url: (k) => `https://api.511.org/transit/vehiclepositions?api_key=${encodeURIComponent(k)}&agency=SC`,
    routes: /blue|green|orange/i,
    source: "511 SF Bay vehicle positions (VTA)",
  },
  {
    slug: "los-angeles", kind: "positions", key: "KEY_SWIFTLY", ttl: 20,
    url: () => "https://api.goswift.ly/real-time/lametro-rail/gtfs-rt-vehicle-positions",
    headers: (k) => ({ Authorization: k }),
    source: "LA Metro Rail vehicle positions (Swiftly)",
  },
  {
    slug: "san-diego", kind: "positions", key: "KEY_MTS", ttl: 20,
    url: (k) => `https://realtime.sdmts.com/api/api/gtfs_realtime/vehicle-positions-for-agency/MTS.pb?key=${encodeURIComponent(k)}`,
    routes: /^5\d\d$/,
    source: "San Diego MTS vehicle positions",
  },
  {
    slug: "sacramento", kind: "none",
    note: "SacRT publishes real-time positions for buses only, not light rail.",
  },
];

// ---------------------------------------------------------------------------
// Minimal protobuf reader, and the GTFS-Realtime messages we need.
// Field numbers are from gtfs-realtime.proto.
// ---------------------------------------------------------------------------
function* fields(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let i = 0;
  const varint = () => {
    let r = 0, mul = 1, b;
    do {
      if (i >= buf.length) throw new Error("truncated protobuf");
      b = buf[i++]; r += (b & 127) * mul; mul *= 128;
    } while (b & 128);
    return r;
  };
  while (i < buf.length) {
    const tag = varint(), no = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 0) yield [no, varint()];
    else if (wire === 2) { const n = varint(); if (i + n > buf.length) throw new Error("truncated protobuf"); yield [no, buf.subarray(i, i + n)]; i += n; }
    else if (wire === 5) { yield [no, view.getFloat32(i, true)]; i += 4; }
    else if (wire === 1) { yield [no, view.getFloat64(i, true)]; i += 8; }
    else throw new Error("unsupported protobuf wire type " + wire);
  }
}
const utf8 = new TextDecoder();
const str = (b) => utf8.decode(b);

function tripDescriptor(buf) {
  const t = {};
  for (const [no, v] of fields(buf)) {
    if (no === 1) t.tripId = str(v);
    else if (no === 5) t.routeId = str(v);
    else if (no === 6) t.directionId = v;
  }
  return t;
}
function stopTimeEvent(buf) {
  for (const [no, v] of fields(buf)) if (no === 2) return v;
  return null;
}

/** Decode a GTFS-Realtime FeedMessage into {timestamp, vehicles[], tripUpdates[]}. */
export function decodeFeed(bytes) {
  const out = { timestamp: null, vehicles: [], tripUpdates: [] };
  for (const [no, v] of fields(bytes)) {
    if (no === 1) { for (const [n2, v2] of fields(v)) if (n2 === 3) out.timestamp = v2; }
    else if (no === 2) {
      let id = "";
      for (const [n2, v2] of fields(v)) {
        if (n2 === 1) id = str(v2);
        else if (n2 === 4) {
          const veh = { id };
          for (const [n3, v3] of fields(v2)) {
            if (n3 === 1) veh.trip = tripDescriptor(v3);
            else if (n3 === 2) { for (const [n4, v4] of fields(v3)) { if (n4 === 1) veh.lat = v4; else if (n4 === 2) veh.lon = v4; else if (n4 === 3) veh.bearing = v4; } }
            else if (n3 === 5) veh.timestamp = v3;
            else if (n3 === 8) { for (const [n4, v4] of fields(v3)) { if (n4 === 1) veh.vehicleId = str(v4); else if (n4 === 2) veh.label = str(v4); } }
          }
          out.vehicles.push(veh);
        } else if (n2 === 3) {
          const tu = { id, stops: [] };
          for (const [n3, v3] of fields(v2)) {
            if (n3 === 1) tu.trip = tripDescriptor(v3);
            else if (n3 === 2) {
              const s = {};
              for (const [n4, v4] of fields(v3)) {
                if (n4 === 4) s.stopId = str(v4);
                else if (n4 === 2) s.arrival = stopTimeEvent(v4);
                else if (n4 === 3) s.departure = stopTimeEvent(v4);
              }
              tu.stops.push(s);
            }
          }
          out.tripUpdates.push(tu);
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reported positions: an agency tells us where each vehicle is.
// ---------------------------------------------------------------------------
const r5 = (x) => Math.round(x * 1e5) / 1e5;

export function reportedVehicles(feed, routes) {
  const out = [];
  for (const v of feed.vehicles) {
    if (!Number.isFinite(v.lat) || !Number.isFinite(v.lon) || (v.lat === 0 && v.lon === 0)) continue;
    const route = ((v.trip && v.trip.routeId) || "").replace(/^[^:]*:/, "");
    if (routes && !routes.test(route)) continue;
    const o = { id: v.vehicleId || v.id, lat: r5(v.lat), lon: r5(v.lon) };
    if (route) o.route = route;
    if (Number.isFinite(v.bearing)) o.hdg = Math.round(v.bearing);
    if (v.label && v.label !== o.id) o.label = v.label;
    if (v.timestamp) o.ts = v.timestamp;
    out.push(o);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Estimated positions: BART only says when each train will reach its next
// stops. Match those stops to a scheduled pattern to learn the station it just
// left, then place the train between the two by how much of the usual run
// time is left. These are estimates and the response labels them as such.
// ---------------------------------------------------------------------------
const stationOf = (stopId) => { const i = stopId.lastIndexOf("-"); return i > 0 ? stopId.slice(0, i) : stopId; };

// How far `want` agrees with pattern `p` starting at index i.
function agree(p, i, want) {
  let k = 0;
  while (k < want.length && i + k < p.s.length && p.s[i + k] === want[k]) k++;
  return k;
}

function findPattern(tripId, seq, stat) {
  // 1. The schedule knows this trip: use its own pattern, and find where in
  //    it the remaining stops begin.
  const id = Number(tripId), t = stat.trips || [];
  if (Number.isInteger(id)) {
    for (let j = 0; j < t.length; j += 3) {
      if (id < t[j] || id >= t[j] + t[j + 1]) continue;
      const p = stat.patterns[t[j + 2]];
      let best = -1, bestK = 0;
      for (let i = 0; i < p.s.length; i++) { const k = agree(p, i, seq); if (k > bestK) { bestK = k; best = i; } }
      if (best >= 0) return { p, i: best, exact: true };
      break;
    }
  }
  // 2. Unknown trip: the most-used pattern that contains the remaining stops
  //    as a run. Retries on the first few stops, since a prediction can run
  //    past where a short-turning pattern ends.
  for (const want of [seq, seq.slice(0, 4), seq.slice(0, 2)]) {
    if (want.length < 2) continue;
    let best = null;
    for (const p of stat.patterns) {
      for (let i = 0; i + want.length <= p.s.length; i++) {
        if (agree(p, i, want) === want.length) { if (!best || p.n > best.p.n) best = { p, i }; break; }
      }
    }
    if (best) return best;
  }
  return null;
}

function bearing(a, b) {
  const rad = Math.PI / 180, dLon = (b[1] - a[1]) * rad;
  const y = Math.sin(dLon) * Math.cos(b[0] * rad);
  const x = Math.cos(a[0] * rad) * Math.sin(b[0] * rad) - Math.sin(a[0] * rad) * Math.cos(b[0] * rad) * Math.cos(dLon);
  return Math.round((Math.atan2(y, x) / rad + 360) % 360);
}

export function estimateBart(feed, now, stat = BART) {
  const out = [];
  for (const tu of feed.tripUpdates) {
    const stops = tu.stops.filter((s) => s.stopId && (s.arrival || s.departure) && stat.stops[stationOf(s.stopId)]);
    if (!stops.length) continue;
    const seq = [];
    for (const s of stops) { const c = stationOf(s.stopId); if (seq[seq.length - 1] !== c) seq.push(c); }
    const first = stops[0], next = seq[0], at = stat.stops[next];
    const arr = first.arrival || first.departure, dep = first.departure || first.arrival;
    const m = findPattern(tu.trip && tu.trip.tripId, seq, stat);
    const route = m ? stat.routes[m.p.r] : null;
    const base = { id: tu.trip && tu.trip.tripId || tu.id };
    if (route) { base.route = route.name; base.color = route.color; }
    // Predictions often stop one short of the terminus; the pattern does not.
    base.dest = stat.stops[m && m.exact ? m.p.s[m.p.s.length - 1] : seq[seq.length - 1]][2];
    base.next = at[2];

    if (now >= arr) {
      // Standing at the platform (or the feed has not dropped the stop yet).
      if (now - dep > 600) continue;                 // stale prediction
      const o = { ...base, lat: at[0], lon: at[1], stopped: true };
      if (seq.length > 1) o.hdg = bearing(at, stat.stops[seq[1]]);
      out.push(o);
      continue;
    }
    if (!m || m.i === 0) continue;                    // not yet departed its origin
    const prev = stat.stops[m.p.s[m.i - 1]], run = m.p.t[m.i - 1], left = arr - now;
    if (!prev || left > run + 180) continue;          // further away than one hop: not running yet
    const f = Math.max(0, Math.min(1, 1 - left / run));
    const o = { ...base, lat: r5(prev[0] + (at[0] - prev[0]) * f), lon: r5(prev[1] + (at[1] - prev[1]) * f), eta: left };
    if (prev[0] !== at[0] || prev[1] !== at[1]) o.hdg = bearing(prev, at);
    out.push(o);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fetching, with a cache per source so one page poll never becomes one
// upstream request. 511's default allowance is 60 requests an hour per key,
// which is why its two sources refresh every 130 seconds.
// ---------------------------------------------------------------------------
const mem = new Map();
export const _resetCache = () => mem.clear();   // for tests

async function cached(name, ttl, produce) {
  const now = Date.now(), hit = mem.get(name);
  if (hit && now - hit.t < ttl * 1000) return hit.v;
  if (hit && hit.pending) return hit.pending;
  // On Cloudflare the Cache API outlives a single isolate, which is what keeps
  // the 511 allowance honest when several isolates are serving.
  const edge = globalThis.caches && globalThis.caches.default;
  const edgeKey = "https://live-relay.invalid/" + name;
  const pending = (async () => {
    if (edge) { const r = await edge.match(edgeKey); if (r) { const v = await r.json(); mem.set(name, { t: now, v }); return v; } }
    const v = await produce();
    mem.set(name, { t: Date.now(), v });
    if (edge) await edge.put(edgeKey, new Response(JSON.stringify(v), { headers: { "Cache-Control": `max-age=${ttl}` } }));
    return v;
  })();
  mem.set(name, { ...(hit || { t: 0 }), pending });
  try { return await pending; } finally { const cur = mem.get(name); if (cur && cur.pending === pending) delete cur.pending; }
}

async function readSource(src, env, fetchImpl) {
  if (src.kind === "none") return { status: "unavailable", note: src.note, vehicles: [] };
  const key = src.key ? env[src.key] : "";
  if (src.key && !key) return { status: "needs_key", key: src.key, source: src.source, vehicles: [] };
  try {
    const res = await fetchImpl(src.url(key), {
      headers: { Accept: "application/x-protobuf, application/octet-stream, */*", ...(src.headers ? src.headers(key) : {}) },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return { status: "error", note: `upstream answered HTTP ${res.status}`, source: src.source, vehicles: [] };
    const feed = decodeFeed(new Uint8Array(await res.arrayBuffer()));
    const now = Math.floor(Date.now() / 1000);
    const vehicles = src.kind === "bart" ? estimateBart(feed, now) : reportedVehicles(feed, src.routes);
    return {
      status: "ok", positions: src.kind === "bart" ? "estimated" : "reported",
      source: src.source, updated: feed.timestamp || now, vehicles,
    };
  } catch (e) {
    // Never echo the request URL: for two of these sources it contains the key.
    return { status: "error", note: e && e.name === "TimeoutError" ? "upstream timed out" : "upstream could not be read", source: src.source, vehicles: [] };
  }
}

export async function snapshot(env = {}, fetchImpl = fetch) {
  const systems = {};
  await Promise.all(SOURCES.map(async (src) => {
    systems[src.slug] = src.kind === "none"
      ? await readSource(src, env, fetchImpl)
      : await cached(src.slug, Number(env.TTL_OVERRIDE) || src.ttl, () => readSource(src, env, fetchImpl));
  }));
  const ordered = {};
  for (const src of SOURCES) ordered[src.slug] = systems[src.slug];
  return { generated: Math.floor(Date.now() / 1000), systems: ordered };
}

function cors(request, env) {
  const allow = (env.ALLOW_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  const h = { Vary: "Origin", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400" };
  if (allow.includes("*")) h["Access-Control-Allow-Origin"] = "*";
  else if (allow.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

export default {
  async fetch(request, env = {}, _ctx, fetchImpl = fetch) {
    const url = new URL(request.url), headers = cors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers });
    if (url.pathname !== "/" && url.pathname !== "/live.json") return new Response("not found", { status: 404, headers });
    const body = JSON.stringify(await snapshot(env, fetchImpl));
    return new Response(body, { headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=10" } });
  },
};
