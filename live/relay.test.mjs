// node --test live/
import test from "node:test";
import assert from "node:assert/strict";
import relay, { decodeFeed, reportedVehicles, estimateBart, estimateLondon, snapshot, _resetCache } from "./relay.js";
import { LONDON } from "./london_static.js";
import { BART } from "./bart_static.js";

// --- a tiny protobuf writer, so the fixtures are built here rather than copied from an agency ---
const varint = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return o; };
const tag = (no, wire) => varint(no * 8 + wire);
const V = (no, n) => [...tag(no, 0), ...varint(n)];
const B = (no, bytes) => [...tag(no, 2), ...varint(bytes.length), ...bytes];
const S = (no, s) => B(no, [...new TextEncoder().encode(s)]);
const F = (no, x) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, x, true); return [...tag(no, 5), ...b]; };
const feed = (ts, entities) => new Uint8Array([...B(1, [...S(1, "2.0"), ...V(3, ts)]), ...entities.flatMap((e) => B(2, e))]);
const vehicle = (id, route, lat, lon, hdg) => [...S(1, id), ...B(4, [...B(1, [...S(1, "t" + id), ...S(5, route)]), ...B(2, [...F(1, lat), ...F(2, lon), ...F(3, hdg)]), ...V(5, 1000), ...B(8, S(1, id))])];
const tripUpdate = (tripId, stops) => [...S(1, tripId), ...B(3, [...B(1, S(1, tripId)), ...stops.flatMap(([stop, arr, dep]) => B(2, [...B(2, V(2, arr)), ...B(3, V(2, dep)), ...S(4, stop)]))])];

test("decodes vehicle positions and keeps only the rail routes", () => {
  const f = decodeFeed(feed(1000, [vehicle("1", "SF:N", 37.76, -122.47, 90), vehicle("2", "SF:38", 37.78, -122.45, 270), vehicle("3", "SF:N", 0, 0, 0)]));
  assert.equal(f.timestamp, 1000);
  assert.equal(f.vehicles.length, 3);
  const rail = reportedVehicles(f, /^(J|K|L|M|N|T)$/);
  assert.deepEqual(rail.map((v) => [v.id, v.route, v.hdg]), [["1", "N", 90]]);   // bus dropped, 0/0 fix dropped, prefix stripped
  assert.ok(Math.abs(rail[0].lat - 37.76) < 1e-4 && Math.abs(rail[0].lon + 122.47) < 1e-4);
});

test("a truncated feed is an error, not a partial answer", () => {
  const good = feed(1000, [vehicle("1", "N", 37.76, -122.47, 90)]);
  assert.throws(() => decodeFeed(good.subarray(0, good.length - 3)), /truncated/);
});

test("BART: a train is placed between the station it left and the one it is due at", () => {
  const p = BART.patterns[0], [a, b, c] = p.s, run = p.t[0], now = 50000;
  const A = BART.stops[a], Bs = BART.stops[b];
  // due at the 2nd station in half the usual run time -> halfway along the first hop
  const f = decodeFeed(feed(now, [tripUpdate("x1", [[b + "-1", now + run / 2, now + run / 2 + 20], [c + "-1", now + 900, now + 920]])]));
  const [v] = estimateBart(f, now);
  assert.ok(Math.abs(v.lat - (A[0] + Bs[0]) / 2) < 1e-4 && Math.abs(v.lon - (A[1] + Bs[1]) / 2) < 1e-4);
  assert.equal(v.next, Bs[2]);
  assert.equal(v.eta, run / 2);
  assert.equal(v.route, BART.routes[p.r].name);
  assert.ok(!v.stopped);
});

test("BART: standing at a platform, and not shown before leaving its origin", () => {
  const p = BART.patterns[0], now = 50000;
  const atPlatform = tripUpdate("x2", [[p.s[3] + "-2", now - 10, now + 15], [p.s[4] + "-2", now + 300, now + 320]]);
  const notStarted = tripUpdate("x3", [[p.s[0] + "-1", now + 600, now + 600], [p.s[1] + "-1", now + 1100, now + 1120]]);
  const out = estimateBart(decodeFeed(feed(now, [atPlatform, notStarted])), now);
  assert.equal(out.length, 1);
  assert.equal(out[0].stopped, true);
  assert.deepEqual([out[0].lat, out[0].lon], BART.stops[p.s[3]].slice(0, 2));
});

test("BART: a scheduled trip_id gets its own pattern and true terminus", () => {
  const [first, , pi] = BART.trips, p = BART.patterns[pi], now = 50000, n = p.s.length;
  // predictions end one stop short of the terminus, as BART's do
  const f = decodeFeed(feed(now, [tripUpdate(String(first), [[p.s[n - 3] + "-1", now + 60, now + 80], [p.s[n - 2] + "-1", now + 400, now + 420]])]));
  const [v] = estimateBart(f, now);
  assert.equal(v.dest, BART.stops[p.s[n - 1]][2]);
  assert.equal(v.route, BART.routes[p.r].name);
});

test("relay: reports which systems need a key, never leaks one, and honours ALLOW_ORIGIN", async () => {
  _resetCache();
  const seen = [];
  const fakeFetch = async (url) => { seen.push(String(url)); if (String(url).includes("511.org")) throw new Error("boom " + url); return new Response(feed(1, []), { status: 200 }); };
  const env = { KEY_511: "SECRET511", ALLOW_ORIGIN: "https://example.org" };
  const res = await relay.fetch(new Request("https://relay.test/live.json", { headers: { Origin: "https://example.org" } }), env, null, fakeFetch);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://example.org");
  const text = await res.text(), j = JSON.parse(text);
  assert.ok(!text.includes("SECRET511"));
  assert.equal(j.systems["san-francisco-bart"].status, "ok");
  assert.equal(j.systems["san-francisco-bart"].positions, "estimated");
  assert.equal(j.systems["san-francisco-muni"].status, "error");
  assert.equal(j.systems["los-angeles"].status, "needs_key");
  assert.equal(j.systems["san-diego"].status, "needs_key");
  assert.equal(j.systems["sacramento"].status, "unavailable");
  assert.equal(j.systems["london"].status, "error");          // the fake upstream is not JSON
  assert.ok(seen.some((u) => u.includes("api_key=SECRET511")));

  const other = await relay.fetch(new Request("https://relay.test/live.json", { headers: { Origin: "https://evil.example" } }), env, null, fakeFetch);
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  assert.equal((await relay.fetch(new Request("https://relay.test/nope"), env, null, fakeFetch)).status, 404);
});

test("relay: upstream is read once per TTL however often the page polls", async () => {
  _resetCache();
  let calls = 0;
  const fakeFetch = async () => { calls++; return new Response(feed(1, []), { status: 200 }); };
  await snapshot({}, fakeFetch); await snapshot({}, fakeFetch); await Promise.all([snapshot({}, fakeFetch), snapshot({}, fakeFetch)]);
  assert.equal(calls, 2);   // BART and London are the keyless sources
});

// --- London ---
const tube = (line, name) => { const id = Object.keys(LONDON.stops).find((k) => LONDON.stops[k][2] === name && LONDON.lines[line].routes.some((r) => r.includes(k))); assert.ok(id, name); return id; };
const call = (line, vehicleId, stop, at, currentLocation, extra = {}) => ({ lineId: line, vehicleId, naptanId: stop, expectedArrival: new Date(at * 1000).toISOString(), currentLocation, ...extra });

test("London: 'Between X and Y' places the train by the hop time seen in the same feed", () => {
  const now = 1_800_000_000, a = tube("bakerloo", "Baker Street"), b = tube("bakerloo", "Regent's Park"), c = tube("bakerloo", "Oxford Circus");
  const rows = [
    call("bakerloo", "201", a, now + 300, "At Marylebone"), call("bakerloo", "201", b, now + 400, "At Marylebone"),   // a later train: Baker St -> Regent's Park takes 100 s
    call("bakerloo", "202", b, now + 50, "Between Baker Street and Regent's Park", { destinationName: "Elephant & Castle Underground Station" }),
    call("bakerloo", "202", c, now + 170, "Between Baker Street and Regent's Park"),
  ];
  const v = estimateLondon(rows, now).find((x) => x.id === "bakerloo/202");
  const A = LONDON.stops[a], B = LONDON.stops[b];
  assert.ok(Math.abs(v.lat - (A[0] + B[0]) / 2) < 1e-4 && Math.abs(v.lon - (A[1] + B[1]) / 2) < 1e-4);
  assert.equal(v.route, "Bakerloo"); assert.equal(v.next, "Regent's Park"); assert.equal(v.dest, "Elephant & Castle"); assert.equal(v.eta, 50);
});

test("London: at a platform, stabled in sidings, and TfL's abbreviated station names", () => {
  const now = 1_800_000_000, bank = tube("waterloo-city", "Bank"), vic = tube("victoria", "Victoria");
  const t5 = tube("piccadilly", "Heathrow Terminal 5"), t23 = tube("piccadilly", "Heathrow Terminals 2 & 3");
  const out = estimateLondon([
    call("waterloo-city", "003", bank, now + 20, "At Platform"),
    call("victoria", "204", vic, now + 30, "Victoria Siding"),
    call("piccadilly", "001", t23, now + 60, "Between Heathrow Terminal 5 and Heathrow Terminal 2,3"),
    call("nonsense", "9", bank, now + 20, "At Platform"),
  ], now);
  assert.deepEqual(out.map((v) => v.id).sort(), ["piccadilly/001", "waterloo-city/003"]);
  const w = out.find((v) => v.id === "waterloo-city/003"), p = out.find((v) => v.id === "piccadilly/001");
  assert.equal(w.stopped, true); assert.deepEqual([w.lat, w.lon], LONDON.stops[bank].slice(0, 2));
  const A = LONDON.stops[t5], B = LONDON.stops[t23];   // no hop time in the feed: falls back to 120 s, so 60 s out is halfway
  assert.ok(Math.abs(p.lat - (A[0] + B[0]) / 2) < 1e-4 && Math.abs(p.lon - (A[1] + B[1]) / 2) < 1e-4);
});
