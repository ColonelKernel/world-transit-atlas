# California live relay

The **Live** button on the map shows trains on California's rail systems. The
page is static, the agencies' real-time feeds mostly need an API key, and none
of them can be read from a browser directly — so a small relay sits in between.
It holds the keys, reads each agency's GTFS-Realtime feed, and serves one JSON
document (`/live.json`) that the page polls every 15 seconds.

## What each system shows

| System | Source | Key | Positions |
|---|---|---|---|
| BART | BART GTFS-Realtime trip updates | none | **estimated** |
| Muni Metro | 511 SF Bay vehicle positions, agency `SF` | `KEY_511` | reported |
| VTA light rail | 511 SF Bay vehicle positions, agency `SC` | `KEY_511` | reported |
| LA Metro Rail | Swiftly `lametro-rail` vehicle positions | `KEY_SWIFTLY` | reported |
| San Diego Trolley | MTS OneBusAway vehicle positions | `KEY_MTS` | reported |
| SacRT light rail | — | — | none |

- **BART is estimated.** BART publishes when each train will reach its next
  stops, not where it is. The relay matches a train to its scheduled trip,
  finds the station it just left, and places it along that hop by how much of
  the usual run time remains. The page draws these with a dashed ring and
  labels them "estimated".
- **SacRT has no light-rail feed.** Its public real-time feed carries buses
  only (checked December 2026), so Sacramento is listed as "no public feed".
- **Only BART has been tested against live data.** The four keyed sources are
  written from the agencies' documentation and tested with synthetic feeds;
  their endpoints, and the route filters that separate rail from bus
  (`routes` in `relay.js`), need checking once you have keys. As a second
  guard the page only draws a reported vehicle that is within 250 m of that
  system's rail geometry.
- A system without its key reports `needs_key` and the rest keep working.

## Keys

- `KEY_511` — <https://511.org/open-data/token>. The default allowance is 60
  requests an hour, so the two 511 sources refresh every 130 seconds; ask 511
  for a higher limit and lower `ttl` in `relay.js` for fresher positions.
- `KEY_SWIFTLY` — request LA Metro real-time access through Swiftly.
- `KEY_MTS` — <https://www.sdmts.com/business-center/developers/real-time-data>.

Keys are secrets. They go in the relay's environment, never in this repository
and never in the page.

## Run it locally

```bash
node live/dev_server.mjs                 # http://localhost:8787/live.json
KEY_511=... node live/dev_server.mjs     # with a key
python3 -m http.server 8000              # in another terminal, from the repo root
# open http://localhost:8000/?relay=http://localhost:8787/live.json
```

`?relay=` points the page at a relay without rebuilding. It accepts `https://`
addresses and `http://localhost` only.

## Deploy it

The relay is a standard fetch handler with no dependencies. `wrangler.toml`
deploys it as a Cloudflare Worker:

```bash
cd live
npx wrangler deploy
npx wrangler secret put KEY_511          # and KEY_SWIFTLY, KEY_MTS
```

Set `ALLOW_ORIGIN` in `wrangler.toml` to the site that hosts the map. Then put
the Worker's address in `data/live.json` and rebuild the page:

```json
{ "relay_url": "https://transit-atlas-live.<your-subdomain>.workers.dev/live.json" }
```

```bash
python3 tools/tm_gen.py
```

While `relay_url` is empty the page has no Live button at all.

## Keeping BART current

`bart_static.js` is generated from BART's GTFS schedule (station positions,
stop patterns, usual run times). Regenerate it when BART changes its timetable:

```bash
python3 tools/build_live_static.py
```

## Tests

```bash
node --test live/relay.test.mjs
```

## Attribution

Real-time data: BART; 511 SF Bay / MTC (SFMTA, VTA); LA Metro; San Diego MTS.
Each agency's developer licence applies to its feed — BART's asks that you not
use its logo or system map and that you credit it.
