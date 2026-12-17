#!/usr/bin/env python3
"""Build live/bart_static.js from BART's GTFS schedule.

BART publishes arrival predictions (GTFS-Realtime TripUpdates) but no vehicle
positions, and its predictions carry a trip_id and platform stop_ids only -- no
route. To put a train on the map the relay therefore needs three things from
the schedule: where each station is, which stop sequences ("patterns") trains
actually run (and which trip runs which), and how long each hop normally takes. This script extracts
exactly that and nothing else.

    python3 tools/build_live_static.py                 # downloads the current feed
    python3 tools/build_live_static.py path/to/gtfs.zip

Re-run it when BART changes its schedule (a new station, a rerouted line).
"""
import csv, io, json, os, statistics, sys, urllib.request, zipfile
from collections import defaultdict

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GTFS_URL = "https://www.bart.gov/dev/schedules/google_transit.zip"
OUT = os.path.join(_ROOT, "live", "bart_static.js")


def station(stop_id):
    """'M16-1' (a platform) -> 'M16' (its station). Predictions and the
    schedule do not always agree on the platform, but they agree on this."""
    return stop_id.rsplit("-", 1)[0] if "-" in stop_id else stop_id


def secs(hms):
    h, m, s = hms.split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


def rows(z, name):
    with z.open(name) as f:
        yield from csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig"))


def build(z):
    routes = {}
    for r in rows(z, "routes.txt"):
        if r["route_type"] != "1":          # bus bridges are not trains
            continue
        routes[r["route_id"]] = {
            "name": r["route_short_name"].split("-")[0],
            "color": "#" + r["route_color"].upper(),
        }

    acc = defaultdict(lambda: [0.0, 0.0, 0, ""])
    for s in rows(z, "stops.txt"):
        if s.get("location_type") not in ("", "0"):
            continue
        a = acc[station(s["stop_id"])]
        a[0] += float(s["stop_lat"]); a[1] += float(s["stop_lon"]); a[2] += 1
        a[3] = s["stop_name"]

    trip_route = {t["trip_id"]: t["route_id"] for t in rows(z, "trips.txt")}
    trips = defaultdict(list)
    for st in rows(z, "stop_times.txt"):
        if trip_route.get(st["trip_id"]) in routes:
            trips[st["trip_id"]].append(
                (int(st["stop_sequence"]), station(st["stop_id"]),
                 secs(st["arrival_time"]), secs(st["departure_time"])))

    # A pattern is one route's exact station sequence. Hop times are medians
    # over every trip that runs it, so one odd timetable row cannot skew them.
    hops = defaultdict(lambda: defaultdict(list))
    count = defaultdict(int)
    for tid, sts in trips.items():
        sts.sort()
        key = (trip_route[tid], tuple(s[1] for s in sts))
        count[key] += 1
        for i in range(len(sts) - 1):
            hops[key][i].append(max(30, sts[i + 1][2] - sts[i][3]))

    patterns = []
    for key in sorted(count, key=lambda k: (k[0], -count[k], k[1])):
        route, seq = key
        if len(seq) < 2:
            continue
        patterns.append({
            "r": route, "n": count[key], "s": list(seq),
            "t": [int(statistics.median(hops[key][i])) for i in range(len(seq) - 1)],
        })

    # trip_id -> pattern, as runs of consecutive ids: [first_id, how_many,
    # pattern_index, ...]. BART numbers its trips so that ~7,000 of them fold
    # into about a thousand runs. A prediction whose trip_id is found here
    # gets its exact pattern; anything else (eBART, a schedule this file
    # predates) is matched by stop sequence instead.
    index = {(p["r"], tuple(p["s"])): i for i, p in enumerate(patterns)}
    runs = []
    for tid in sorted((t for t in trips if t.isdigit()), key=int):
        pi = index.get((trip_route[tid], tuple(s[1] for s in trips[tid])))
        if pi is None:
            continue
        if runs and runs[-1][2] == pi and runs[-1][0] + runs[-1][1] == int(tid):
            runs[-1][1] += 1
        else:
            runs.append([int(tid), 1, pi])

    used = {c for p in patterns for c in p["s"]}
    stops = {c: [round(a[0] / a[2], 5), round(a[1] / a[2], 5), a[3]]
             for c, a in sorted(acc.items()) if c in used}
    return {"routes": routes, "stops": stops, "patterns": patterns,
            "trips": [x for run in runs for x in run]}


def main():
    if len(sys.argv) > 1:
        raw = open(sys.argv[1], "rb").read()
    else:
        req = urllib.request.Request(GTFS_URL, headers={"User-Agent": "transit-atlas-build"})
        raw = urllib.request.urlopen(req, timeout=120).read()
    z = zipfile.ZipFile(io.BytesIO(raw))
    data = build(z)
    version = next(rows(z, "feed_info.txt"), {}).get("feed_version", "") if "feed_info.txt" in z.namelist() else ""
    body = json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write("// Generated by tools/build_live_static.py from BART's GTFS schedule"
                + (f" (feed_version {version})" if version else "") + ".\n"
                "// Do not edit by hand: re-run the script. Source: " + GTFS_URL + "\n"
                "export const BART = " + body + ";\n")
    print(f"wrote {os.path.relpath(OUT, _ROOT)}: {len(data['stops'])} stations, "
          f"{len(data['patterns'])} patterns, {len(data['trips'])//3} trip runs, "
          f"{len(data['routes'])} routes, {len(body):,} bytes")


if __name__ == "__main__":
    main()
