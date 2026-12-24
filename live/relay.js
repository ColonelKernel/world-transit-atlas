// Live relay: California and London.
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
import { LONDON } from "./london_static.js";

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
  {
    // Keyless. KEY_TFL is optional and only raises TfL's rate limit.
    slug: "london", kind: "tfl", ttl: 30,
    url: (k) => "https://api.tfl.gov.uk/Mode/tube/Arrivals?count=-1" + (k ? `&app_key=${encodeURIComponent(k)}` : ""),
    optionalKey: "KEY_TFL",
    source: "TfL Unified API arrival predictions (Tube)",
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
// London. TfL also publishes predictions rather than positions, but in a
// different shape: one row per (train, station it will call at), plus a free
// text "currentLocation" such as "Between Baker Street and Bond Street".
// A train is placed between the station that text (or the line's layout) says
// it left and the station it is next due at. Hop times are not looked up
// anywhere: they are the median gaps between consecutive calls in this same
// feed.
// ---------------------------------------------------------------------------
const norm = (name) => String(name || "").toLowerCase().replace(/&/g, " and ").replace(/['’.]/g, "")
  .replace(/\b(underground|rail|station|platform\s*\d*)\b/g, " ").replace(/[^a-z0-9]+/g, " ")
  .replace(/\bterminals\b/g, "terminal").replace(/\band\b/g, " ").replace(/ +/g, " ").trim();

let londonIndex = null;
function indexLondon(stat) {
  if (londonIndex && londonIndex.stat === stat) return londonIndex;
  const lines = {};
  for (const [id, line] of Object.entries(stat.lines)) {
    const adj = {}, byName = {};
    for (const route of line.routes) {
      route.forEach((stop, i) => {
        (adj[stop] ||= new Set());
        if (i) { adj[stop].add(route[i - 1]); adj[route[i - 1]].add(stop); }
        if (stat.stops[stop]) byName[norm(stat.stops[stop][2])] = stop;
      });
    }
    lines[id] = { name: line.name, adj, byName };
  }
  return (londonIndex = { stat, lines });
}
// "Baker Street" -> its stop id on this line; tolerant of TfL's abbreviations.
function stopByName(line, text) {
  const n = norm(text);
  if (!n) return null;
  if (line.byName[n]) return line.byName[n];
  for (const k in line.byName) if (k.startsWith(n) || n.startsWith(k)) return line.byName[k];
  return null;
}

export function estimateLondon(predictions, now, stat = LONDON) {
  const ix = indexLondon(stat), trains = new Map(), gaps = new Map();
  for (const p of predictions) {
    if (!p || !p.lineId || !p.vehicleId || !ix.lines[p.lineId] || !stat.stops[p.naptanId]) continue;
    const t = Date.parse(p.expectedArrival) / 1000;
    if (!Number.isFinite(t)) continue;
    const key = p.lineId + "/" + p.vehicleId;
    if (!trains.has(key)) trains.set(key, []);
    trains.get(key).push({ ...p, t });
  }
  for (const calls of trains.values()) {
    calls.sort((a, b) => a.t - b.t);
    for (let i = 1; i < calls.length; i++) {
      const k = calls[i].lineId + "/" + calls[i - 1].naptanId + ">" + calls[i].naptanId, d = calls[i].t - calls[i - 1].t;
      if (d > 20 && d < 900) { if (!gaps.has(k)) gaps.set(k, []); gaps.get(k).push(d); }
    }
  }
  const hop = (line, a, b) => { const g = gaps.get(line + "/" + a + ">" + b); if (!g) return 120; g.sort((x, y) => x - y); return g[g.length >> 1]; };

  const out = [];
  for (const [key, calls] of trains) {
    const first = calls[0], line = ix.lines[first.lineId], nextId = first.naptanId, next = stat.stops[nextId];
    const where = String(first.currentLocation || "");
    if (/siding|depot/i.test(where)) continue;                 // stabled, not in service
    const left = first.t - now;
    if (left < -600) continue;                                  // stale
    const base = { id: key, route: line.name, next: next[2] };
    const dest = String(first.destinationName || first.towards || "").replace(/ Underground Station$/, "");
    if (dest && !/check front/i.test(dest)) base.dest = dest;
    const following = calls.find((c) => c.naptanId !== nextId);
    const atStop = (id) => { const s = stat.stops[id], o = { ...base, lat: s[0], lon: s[1], stopped: true };
      if (id !== nextId) o.hdg = bearing(s, next); else if (following) o.hdg = bearing(s, stat.stops[following.naptanId]);
      out.push(o); };

    let m, prevId = null, frac = null;
    if ((m = where.match(/^at (.+)$/i))) {
      const id = /^platform/i.test(m[1]) ? nextId : stopByName(line, m[1]);
      if (id) { atStop(id); continue; }
    } else if ((m = where.match(/^between (.+?) and (.+)$/i))) {
      const a = stopByName(line, m[1]), b = stopByName(line, m[2]);
      if (a && b === nextId) prevId = a;
    } else if ((m = where.match(/^(?:left|leaving|departed|departing) (.+)$/i))) {
      prevId = stopByName(line, m[1]);
    } else if ((m = where.match(/^approaching (.+)$/i))) {
      frac = 0.85;
    }
    if (left <= 0) { atStop(nextId); continue; }
    if (!prevId || prevId === nextId) {
      // The text did not name where it came from: use the line's layout, if
      // only one neighbour is not ahead of the train.
      const ahead = new Set(calls.map((c) => c.naptanId));
      const cand = [...(line.adj[nextId] || [])].filter((id) => !ahead.has(id));
      prevId = cand.length === 1 ? cand[0] : null;
    }
    if (!prevId || !stat.stops[prevId]) { if (left <= 45) atStop(nextId); continue; }
    const prev = stat.stops[prevId], run = hop(first.lineId, prevId, nextId);
    if (left > run + 240) continue;                             // more than one hop away: not really running yet
    const f = frac != null ? frac : Math.max(0, Math.min(1, 1 - left / run));
    out.push({ ...base, lat: r5(prev[0] + (next[0] - prev[0]) * f), lon: r5(prev[1] + (next[1] - prev[1]) * f), eta: Math.round(left), hdg: bearing(prev, next) });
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
  const key = (src.key ? env[src.key] : src.optionalKey ? env[src.optionalKey] : "") || "";
  if (src.key && !key) return { status: "needs_key", key: src.key, source: src.source, vehicles: [] };
  try {
    const res = await fetchImpl(src.url(key), {
      headers: { Accept: src.kind === "tfl" ? "application/json" : "application/x-protobuf, application/octet-stream, */*", ...(src.headers ? src.headers(key) : {}) },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return { status: "error", note: `upstream answered HTTP ${res.status}`, source: src.source, vehicles: [] };
    const now = Math.floor(Date.now() / 1000);
    if (src.kind === "tfl") {
      const rows = await res.json();
      if (!Array.isArray(rows)) throw new Error("unexpected TfL response");
      return { status: "ok", positions: "estimated", source: src.source, updated: now, vehicles: estimateLondon(rows, now) };
    }
    const feed = decodeFeed(new Uint8Array(await res.arrayBuffer()));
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
