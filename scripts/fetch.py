#!/usr/bin/env python3
"""Fetch public feeds and write one JSON file per source. Standard library only.

A source that fails keeps its previous items (marked stale) so that one broken
feed never empties the site. Sample data is never written by this script.
"""
import argparse
import csv
import html
import io
import json
import math
import os
import re
import socket
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
USER_AGENT = "world-monitor/1.0 (+https://github.com/baksho/world-monitor)"
MAX_BYTES = 30_000_000


def now():
    return datetime.now(timezone.utc)


def iso(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def clean(text, limit=240):
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def safe_url(url):
    url = str(url or "")
    return url if url.startswith(("https://", "http://")) else ""


def valid_point(lon, lat):
    return (
        isinstance(lon, (int, float)) and isinstance(lat, (int, float))
        and math.isfinite(lon) and math.isfinite(lat)
        and -180 <= lon <= 180 and -90 <= lat <= 90
    )


def http_get(url, data=None, timeout=60):
    headers = {"User-Agent": USER_AGENT, "Accept": "*/*",
               "Referer": "https://github.com/baksho/world-monitor"}
    request = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read(MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise ValueError("response too large")
    return body


def first_success(attempts, pause=time.sleep):
    """Try (delay_seconds, function) pairs in order; return the first result."""
    error = None
    for delay, attempt in attempts:
        if delay:
            pause(delay)
        try:
            return attempt()
        except Exception as exc:
            error = exc
            print(f"[retry] {type(exc).__name__}: {exc}", file=sys.stderr)
    raise error


def ipv4_only(resolve=socket.getaddrinfo):
    """Hosted runners have no IPv6 route; asking only for IPv4 avoids dead addresses."""
    def lookup(host, port, family=0, *args, **kwargs):
        return resolve(host, port, socket.AF_INET, *args, **kwargs)
    return lookup


def query(base, **params):
    return base + "?" + urllib.parse.urlencode(params)


# ---------------------------------------------------------------- parsers

def parse_quakes(body):
    items = []
    for feature in json.loads(body)["features"]:
        props, geometry = feature["properties"], feature.get("geometry") or {}
        coords = geometry.get("coordinates") or []
        if len(coords) < 2 or not valid_point(coords[0], coords[1]) or props.get("mag") is None:
            continue
        items.append({
            "id": feature["id"],
            "title": clean(props.get("title")),
            "time": iso(datetime.fromtimestamp(props["time"] / 1000, timezone.utc)),
            "lon": coords[0], "lat": coords[1],
            "mag": round(float(props["mag"]), 1),
            "url": safe_url(props.get("url")),
        })
    return items


def parse_natural(body):
    items = []
    for event in json.loads(body)["events"]:
        points = []
        for g in event.get("geometry") or []:
            coords = g.get("coordinates")
            if g.get("type") == "Point" and valid_point(coords[0], coords[1]):
                points.append((g["date"], coords[0], coords[1]))
            elif g.get("type") == "Polygon" and coords and coords[0]:
                ring = coords[0][:-1] or coords[0]
                lons = [p[0] for p in ring]
                # Keep polygons that cross the antimeridian on the right side.
                if max(lons) - min(lons) > 180:
                    lons = [x + 360 if x < 0 else x for x in lons]
                lon = (sum(lons) / len(lons) + 180) % 360 - 180
                lat = sum(p[1] for p in ring) / len(ring)
                if valid_point(lon, lat):
                    points.append((g["date"], lon, lat))
        if not points:
            continue
        points.sort()
        date, lon, lat = points[-1]
        categories = event.get("categories") or [{}]
        sources = event.get("sources") or [{}]
        items.append({
            "id": event["id"],
            "title": clean(event.get("title")),
            "time": date,
            "lon": lon, "lat": lat,
            "category": categories[0].get("title", "Event"),
            "track": [[p[1], p[2]] for p in points[-60:]] if len(points) > 1 else [],
            "url": safe_url(sources[0].get("url")) or safe_url(event.get("link")),
        })
    return items


# Names used in outbreak titles that differ from the names in the map file.
COUNTRY_ALIASES = {
    "Democratic Republic of the Congo": "Dem. Rep. Congo",
    "Democratic Republic of Congo": "Dem. Rep. Congo",
    "Republic of the Congo": "Congo",
    "Central African Republic": "Central African Rep.",
    "South Sudan": "S. Sudan",
    "Equatorial Guinea": "Eq. Guinea",
    "United Republic of Tanzania": "Tanzania",
    "Viet Nam": "Vietnam",
    "Russian Federation": "Russia",
    "United States": "United States of America",
    "United Kingdom of Great Britain and Northern Ireland": "United Kingdom",
    "Kingdom of Saudi Arabia": "Saudi Arabia",
    "Dominican Republic": "Dominican Rep.",
    "Bosnia and Herzegovina": "Bosnia and Herz.",
    "Iran (Islamic Republic of)": "Iran",
    "Türkiye": "Turkey",
    "Cote d'Ivoire": "Côte d'Ivoire",
    "Ivory Coast": "Côte d'Ivoire",
    "Lao People's Democratic Republic": "Laos",
    "Syrian Arab Republic": "Syria",
    "North Macedonia": "Macedonia",
    "Eswatini": "eSwatini",
    "Cape Verde": "Cabo Verde",
}


def country_names(topology_path=ROOT / "site/vendor/countries-50m.json"):
    data = json.loads(Path(topology_path).read_text(encoding="utf-8"))
    return [g["properties"]["name"] for g in data["objects"]["countries"]["geometries"]]


def find_countries(title, names):
    """Return map country names mentioned in title, longest match first."""
    lookup = {name: name for name in names}
    lookup.update(COUNTRY_ALIASES)
    remaining, found = title.replace("’", "'"), []
    for label in sorted(lookup, key=len, reverse=True):
        pattern = r"(?<![\w-])" + re.escape(label) + r"(?![\w-])"
        if re.search(pattern, remaining):
            remaining = re.sub(pattern, "#", remaining)
            if lookup[label] not in found:
                found.append(lookup[label])
    return found


def parse_outbreaks(body, names=None):
    names = names or country_names()
    items = []
    for row in json.loads(body)["value"]:
        title = clean(row.get("Title"))
        path = row.get("ItemDefaultUrl") or ""
        items.append({
            "id": path or title,
            "title": title,
            "time": row["PublicationDateAndTime"],
            "countries": find_countries(title, names),
            "url": "https://www.who.int/emergencies/disease-outbreak-news/item" + path if path.startswith("/") else "",
        })
    return items


def parse_headlines(body):
    items, seen = [], set()
    for article in json.loads(body).get("articles", []):
        title = clean(article.get("title"))
        url = safe_url(article.get("url"))
        key = re.sub(r"\W+", "", title.lower())
        if not url or not key or key in seen:
            continue
        seen.add(key)
        stamp = datetime.strptime(article["seendate"], "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        items.append({"id": url, "title": title, "time": iso(stamp), "url": url,
                      "note": article.get("domain", "")})
    return items


def parse_arxiv(body):
    ns = {"a": "http://www.w3.org/2005/Atom"}
    items = []
    for entry in ET.fromstring(body).findall("a:entry", ns):
        link = safe_url(entry.findtext("a:id", "", ns).replace("http://", "https://"))
        title = clean(entry.findtext("a:title", "", ns))
        published = entry.findtext("a:published", "", ns) or entry.findtext("a:updated", "", ns)
        if link and title and published:
            items.append({"id": link, "title": title, "time": published, "url": link, "note": "arXiv"})
    return items


def parse_tech(body):
    items = []
    for hit in json.loads(body)["hits"]:
        story = f"https://news.ycombinator.com/item?id={hit['objectID']}"
        if hit.get("title"):
            items.append({
                "id": hit["objectID"], "title": clean(hit["title"]), "time": hit["created_at"],
                "url": safe_url(hit.get("url")) or story,
                "note": f"{hit.get('points', 0)} points on Hacker News",
            })
    return items


def parse_biomed(body):
    items = []
    for row in json.loads(body)["resultList"]["result"]:
        date = row.get("firstPublicationDate")
        if not date or not row.get("title"):
            continue
        if row.get("doi"):
            url = "https://doi.org/" + urllib.parse.quote(row["doi"], safe="/():;.-_")
        else:
            url = f"https://europepmc.org/article/{row.get('source', 'MED')}/{row.get('id', '')}"
        # Titles arrive with tags either raw or HTML-escaped.
        title = re.sub(r"</?[a-zA-Z][^>]*>", "", html.unescape(row["title"]))
        items.append({"id": row.get("id", url), "title": clean(title), "time": date + "T00:00:00Z",
                      "url": url, "note": clean(row.get("journalTitle") or "Europe PMC", 80)})
    return items


def parse_datacenters(body):
    data = json.loads(body)
    # Overpass reports runtime errors and timeouts inside a normal 200 response.
    if "runtime error" in str(data.get("remark", "")):
        raise ValueError(clean(data["remark"], 160))
    items = []
    for element in data["elements"]:
        where = element.get("center") or element
        lon, lat = where.get("lon"), where.get("lat")
        if not valid_point(lon, lat):
            continue
        tags = element.get("tags") or {}
        items.append({
            "id": f"{element['type']}/{element['id']}",
            "title": clean(tags.get("name") or tags.get("operator") or "Data center", 100),
            "lon": round(lon, 3), "lat": round(lat, 3),
            "url": f"https://www.openstreetmap.org/{element['type']}/{element['id']}",
        })
    return items


# ---- satellites (CelesTrak GP data, orbit elements in OMM JSON)
SAT_GROUPS = ("stations", "weather", "science", "resource", "gps-ops", "galileo", "glo-ops", "beidou", "geo", "starlink")
# Modules that sit at the same place as the station they belong to; one marker each is enough.
STATION_MODULES = {"POISK", "ISS (NAUKA)", "CSS (WENTIAN)", "CSS (MENGTIAN)"}
SAT_FIELDS = (("m", "MEAN_MOTION"), ("c", "ECCENTRICITY"), ("i", "INCLINATION"), ("r", "RA_OF_ASC_NODE"),
              ("a", "ARG_OF_PERICENTER"), ("o", "MEAN_ANOMALY"), ("b", "BSTAR"),
              ("d", "MEAN_MOTION_DOT"), ("dd", "MEAN_MOTION_DDOT"))


def parse_sat_group(body, group):
    rows = json.loads(body)
    if not isinstance(rows, list):
        raise ValueError("not a list of orbit records")
    items, seen = [], set()
    for row in rows:
        try:
            name = clean(row["OBJECT_NAME"], 60)
            norad = int(row["NORAD_CAT_ID"])
            epoch = str(row["EPOCH"])
            parse_iso(epoch if epoch.endswith("Z") else epoch + "Z")
            values = {key: float(row[field]) for key, field in SAT_FIELDS}
        except (KeyError, TypeError, ValueError):
            continue
        if (norad in seen or not all(math.isfinite(v) for v in values.values())
                or values["m"] <= 0 or not 0 <= values["c"] < 1):
            continue
        if group == "stations" and name in STATION_MODULES:
            continue
        seen.add(norad)
        items.append({"n": name, "g": group, "id": norad, "e": epoch, **values})
    return items


# ---- space weather (NOAA SWPC)
def parse_kp(body, keep=8):
    rows = json.loads(body)
    out = []
    for row in rows[-keep:]:
        out.append({"kind": "kp", "time": str(row["time_tag"]) + "Z", "value": float(row["Kp"])})
    return out


def parse_scales(body):
    now = json.loads(body)["0"]
    return [{"kind": "scale", **{k: int(now[k]["Scale"]) for k in ("R", "S", "G")}}]


def parse_flares(body, keep=8):
    rows = [r for r in json.loads(body) if r.get("max_class") and r.get("max_time")]
    rows.sort(key=lambda r: r["max_time"])
    return [{"kind": "flare", "time": r["max_time"], "class": str(r["max_class"])} for r in rows[-keep:]]


def parse_aurora(body, minimum=10):
    doc = json.loads(body)
    points = []
    for lon, lat, value in doc["coordinates"]:
        if value >= minimum:
            points.append([lon - 360 if lon > 180 else lon, lat, int(value)])
    return [{"kind": "aurora", "time": doc.get("Observation Time"), "points": points}]


# ---- cyclones, volcanoes and fires (GDACS)
def parse_gdacs(body, kind, moment=None):
    if not body.strip():
        return []  # the service answers 204 with no body when nothing matches
    moment = moment or now()
    items = []
    for feature in json.loads(body).get("features", []):
        p = feature.get("properties", {})
        lon, lat = (feature.get("geometry", {}).get("coordinates") or [None, None])[:2]
        if p.get("eventtype") != kind or not valid_point(lon, lat):
            continue
        current = str(p.get("iscurrent")).lower() == "true"
        try:
            ended = parse_iso(str(p["todate"]) + "Z")
            started = parse_iso(str(p["fromdate"]) + "Z")
        except (KeyError, ValueError):
            continue
        # Eruptions are brief events: keep them for two weeks after they end.
        if not current and not (kind == "VO" and moment - ended < timedelta(days=14)):
            continue
        items.append({
            "id": f"{kind}{p.get('eventid')}", "type": kind, "title": clean(p.get("name") or p.get("description"), 120),
            "alert": p.get("alertlevel", ""), "country": clean(p.get("country"), 60),
            "time": iso(started), "lon": lon, "lat": lat,
            "url": safe_url((p.get("url") or {}).get("report")),
        })
    return items


# ---- fire hotspots (NASA FIRMS, 24 h VIIRS), gathered into half-degree cells
def parse_hotspots(lines, cell=0.5, cap=20000, since=None):
    cells = {}
    for row in csv.DictReader(lines):
        if since is not None:  # the area API counts whole UTC days, so keep only the last 24 hours
            try:
                when = datetime.strptime(row["acq_date"] + row["acq_time"].zfill(4), "%Y-%m-%d%H%M").replace(tzinfo=timezone.utc)
            except (KeyError, ValueError, AttributeError):
                continue
            if when < since:
                continue
        try:
            lat, lon, frp = float(row["latitude"]), float(row["longitude"]), float(row["frp"])
        except (KeyError, TypeError, ValueError):
            continue
        if row.get("confidence", "").lower() in ("l", "low") or not valid_point(lon, lat):
            continue
        key = (math.floor(lat / cell), math.floor(lon / cell))
        n, best = cells.get(key, (0, 0.0))
        cells[key] = (n + 1, max(best, frp))
    items = [{"lat": round((a + .5) * cell, 2), "lon": round((b + .5) * cell, 2), "n": n, "frp": round(best)}
             for (a, b), (n, best) in cells.items()]
    items.sort(key=lambda i: -i["frp"])
    return items[:cap]


# ---- aircraft (OpenSky state vectors)
def parse_aircraft(body):
    items = []
    for s in json.loads(body).get("states") or []:
        try:
            lon, lat, ground, speed, track = s[5], s[6], s[8], s[9], s[10]
        except (IndexError, TypeError):
            continue
        if ground or speed is None or track is None or not valid_point(lon, lat):
            continue
        items.append({"i": s[0], "c": clean(s[1], 8), "x": round(lon, 3), "y": round(lat, 3),
                      "t": round(track), "v": round(speed)})
    return items


# ---------------------------------------------------------------- sources

def fetch_quakes():
    return parse_quakes(http_get("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson"))


def fetch_natural():
    return parse_natural(http_get(query("https://eonet.gsfc.nasa.gov/api/v3/events", status="open", days=30)))


def fetch_outbreaks():
    params = urllib.parse.urlencode({
        "$orderby": "PublicationDateAndTime desc", "$top": 40,
        "$select": "Title,PublicationDateAndTime,ItemDefaultUrl",
    }, safe="$,", quote_via=urllib.parse.quote)
    return parse_outbreaks(http_get("https://www.who.int/api/news/diseaseoutbreaknews?" + params))


def fetch_headlines():
    url = query("https://api.gdeltproject.org/api/v2/doc/doc",
                query="(earthquake OR flood OR wildfire OR outbreak OR ceasefire) sourcelang:english",
                mode="artlist", format="json", maxrecords=60, timespan="24h", sort="datedesc")
    # GDELT rate-limits by IP address, and hosted runners share addresses.
    get = lambda: parse_headlines(http_get(url))
    return first_success([(0, get), (15, get), (45, get)])


def fetch_arxiv():
    url = query("https://export.arxiv.org/api/query", search_query="cat:cs.LG OR cat:stat.ML",
                sortBy="submittedDate", sortOrder="descending", max_results=30)
    return parse_arxiv(http_get(url))


def fetch_tech():
    since = int((now() - timedelta(days=7)).timestamp())
    url = query("https://hn.algolia.com/api/v1/search_by_date", query="AI", tags="story",
                numericFilters=f"points>50,created_at_i>{since}", hitsPerPage=40)
    return parse_tech(http_get(url))


def fetch_biomed():
    today = now().date()
    search = ('(TITLE:"biomarker" OR TITLE:"clinical decision support") AND ABSTRACT:"machine learning" '
              f"AND FIRST_PDATE:[{today - timedelta(days=30)} TO {today}] sort_date:y")
    url = query("https://www.ebi.ac.uk/europepmc/webservices/rest/search",
                query=search, format="json", pageSize=30, resultType="lite")
    return parse_biomed(http_get(url))


OVERPASS_SERVERS = (
    "https://lz4.overpass-api.de/api/interpreter",
    "https://overpass-api.de/api/interpreter",
)


def fetch_datacenters():
    ql = '[out:json][timeout:180];nwr["telecom"="data_center"];out center tags;'
    data = urllib.parse.urlencode({"data": ql}).encode()
    # The public servers are often at capacity: alternate and back off. Parsing is
    # inside the attempt because a server can answer 200 with an error message.
    return first_success([
        (delay, lambda url=url: parse_datacenters(http_get(url, data=data, timeout=240)))
        for delay, url in zip((0, 10, 60, 60), OVERPASS_SERVERS * 2)
    ])


def keep_old(items, previous, key_of):
    """Add previous items whose kind or group is missing from this fetch."""
    have = {key_of(i) for i in items}
    return items + [i for i in (previous or {}).get("items", []) if key_of(i) not in have]


def fetch_satellites(previous=None):
    items, failed = [], []
    for n, group in enumerate(SAT_GROUPS):
        url = query("https://celestrak.org/NORAD/elements/gp.php", GROUP=group, FORMAT="json")
        try:
            items += first_success([(0, lambda: parse_sat_group(http_get(url, timeout=90), group)),
                                    (20, lambda: parse_sat_group(http_get(url, timeout=90), group))])
        except Exception as exc:
            failed.append(group)
            print(f"[warn] satellites/{group}: {type(exc).__name__}: {exc}", file=sys.stderr)
        time.sleep(2)
    if len(failed) == len(SAT_GROUPS):
        raise RuntimeError("no group could be fetched")
    return keep_old(items, previous, lambda i: i["g"]) if failed else items


fetch_satellites.wants_previous = True


def fetch_spaceweather(previous=None):
    base = "https://services.swpc.noaa.gov"
    parts = (("kp", "/products/noaa-planetary-k-index.json", parse_kp),
             ("scale", "/products/noaa-scales.json", parse_scales),
             ("flare", "/json/goes/primary/xray-flares-7-day.json", parse_flares),
             ("aurora", "/json/ovation_aurora_latest.json", parse_aurora))
    items, failed = [], 0
    for kind, path, parser in parts:
        try:
            items += parser(http_get(base + path, timeout=60))
        except Exception as exc:
            failed += 1
            print(f"[warn] spaceweather/{kind}: {type(exc).__name__}: {exc}", file=sys.stderr)
    if failed == len(parts):
        raise RuntimeError("no part could be fetched")
    return keep_old(items, previous, lambda i: i["kind"]) if failed else items


fetch_spaceweather.wants_previous = True


def fetch_gdacs():
    moment = now()
    items = []
    for kind in ("TC", "VO", "WF"):
        url = ("https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=" + kind
               + "&alertlevel=Green;Orange;Red&fromdate=" + (moment - timedelta(days=30)).strftime("%Y-%m-%d")
               + "&todate=" + moment.strftime("%Y-%m-%d"))
        items += parse_gdacs(http_get(url, timeout=60), kind, moment)
    return items


FIRMS_SOURCES = ("VIIRS_SNPP_NRT", "VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT", "MODIS_NRT")


def fetch_hotspots():
    key = os.environ.get("FIRMS_MAP_KEY", "").strip()
    if not key:  # the keyless global file has come back header-only; a free FIRMS MAP_KEY (repo secret) uses the area API
        urls = [("global file", "https://firms.modaps.eosdis.nasa.gov/data/active_fire/suomi-npp-viirs-c2/csv/SUOMI_VIIRS_C2_Global_24h.csv")]
    else:
        urls = [(name, f"https://firms.modaps.eosdis.nasa.gov/api/area/csv/{key}/{name}/world/2") for name in FIRMS_SOURCES]
    seen, best = [], []
    for name, url in urls:
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=180) as response:
            body = response.read().decode("utf-8", "replace")
        items = parse_hotspots(io.StringIO(body, newline=""), since=now() - timedelta(hours=24))
        if len(items) >= 500:  # a normal day has thousands of cells; a handful means the source is still catching up
            return items
        if items and len(items) > len(best):
            best = items
        # Say what came back (never the key), so a bad key, a limit or an empty feed is visible on the page.
        seen.append(f"{name}: {len(body)} bytes " + " ".join(body[:70].replace(key, "***" if key else "").split()))
    if best:
        return best
    raise ValueError("FIRMS gave no rows. " + "; ".join(seen))


# ---- snowfall (Open-Meteo current conditions on a 4 degree grid over land)
SNOW_CODES = {71, 73, 75, 77, 85, 86}  # WMO codes for snow, snow grains and snow showers


def parse_snow(points, answers, minimum=0.01):
    """points: [[lat, lon], ...]; answers: the matching Open-Meteo 'current' objects, or None where a chunk failed."""
    items = []
    for (lat, lon), answer in zip(points, answers):
        try:
            cm = float(answer["current"]["snowfall"])
            temp = answer["current"].get("temperature_2m")
            code = answer["current"].get("weather_code")
        except (KeyError, TypeError, ValueError):
            continue
        if code in SNOW_CODES:
            cm = max(cm, 0.05)  # the weather says snow even when the amount rounds to nothing
        if cm >= minimum and valid_point(lon, lat):
            items.append({"lat": lat, "lon": lon, "s": round(cm, 2), "t": None if temp is None else round(float(temp), 1)})
    items.sort(key=lambda i: -i["s"])
    return items


def fetch_snow(chunk=100):
    points = json.loads((ROOT / "scripts" / "snow_grid.json").read_text(encoding="utf-8"))
    answers, failures = [], []
    for start in range(0, len(points), chunk):
        part = points[start:start + chunk]
        url = ("https://api.open-meteo.com/v1/forecast?latitude=" + ",".join(str(p[0]) for p in part)
               + "&longitude=" + ",".join(str(p[1]) for p in part) + "&current=snowfall,temperature_2m,weather_code&timezone=UTC")
        try:
            body = json.loads(http_get(url, timeout=60))
            body = body if isinstance(body, list) else [body]
            if len(body) != len(part):
                raise ValueError("wrong number of answers")
            answers.extend(body)
        except Exception as exc:  # keep going; a missing chunk only leaves a gap
            failures.append(f"{type(exc).__name__}: {exc}")
            answers.extend([None] * len(part))
        time.sleep(1)
    if len(failures) * chunk > len(points) / 2:
        raise ValueError("Open-Meteo failed for most of the grid. " + "; ".join(failures[:2]))
    return parse_snow(points, answers)


def fetch_aircraft():
    return parse_aircraft(http_get("https://opensky-network.org/api/states/all", timeout=90))


# name: (fetcher, minimum age in hours before refetching, may be legitimately empty)
SOURCES = {
    "quakes": (fetch_quakes, 0, False),
    "natural": (fetch_natural, 0, False),
    "outbreaks": (fetch_outbreaks, 0, False),
    "headlines": (fetch_headlines, 0, False),
    "arxiv": (fetch_arxiv, 6, False),
    "tech": (fetch_tech, 0, False),
    "biomed": (fetch_biomed, 6, False),
    "datacenters": (fetch_datacenters, 168, False),
    "satellites": (fetch_satellites, 4, False),
    "spaceweather": (fetch_spaceweather, 0, False),
    "gdacs": (fetch_gdacs, 0, True),
    "hotspots": (fetch_hotspots, 3, False),
    "aircraft": (fetch_aircraft, 1, False),
    "snow": (fetch_snow, 4, True),  # 947 grid points per pull keeps this inside the free Open-Meteo daily limit
}


def load_previous(name, previous_url, out):
    """Last published file for a source: from the live site, else the local folder."""
    try:
        if previous_url:
            doc = json.loads(http_get(f"{previous_url.rstrip('/')}/{name}.json", timeout=30))
        else:
            doc = json.loads((out / f"{name}.json").read_text(encoding="utf-8"))
        return doc if isinstance(doc.get("items"), list) else None
    except Exception:  # first run, or nothing published yet
        return None


def run_source(name, fetcher, min_age_hours, may_be_empty, previous, moment=None):
    moment = moment or now()
    if previous and previous.get("ok") and previous.get("fetched_at"):
        age = moment - parse_iso(previous["fetched_at"])
        thin = name == "hotspots" and len(previous.get("items", [])) < 500  # a near-empty FIRMS pull is retried at once
        forced = name in [n.strip() for n in os.environ.get("REFETCH", "").split(",")]  # set by a manual run
        if age < timedelta(hours=min_age_hours) and not thin and not forced:
            return previous
    try:
        items = fetcher(previous) if getattr(fetcher, "wants_previous", False) else fetcher()
        if not items and not may_be_empty:
            raise ValueError("feed returned no usable items")
        return {"source": name, "ok": True, "fetched_at": iso(moment), "error": "", "items": items}
    except Exception as exc:
        print(f"[warn] {name}: {type(exc).__name__}: {exc}", file=sys.stderr)
        return {
            "source": name, "ok": False,
            "fetched_at": (previous or {}).get("fetched_at"),
            "error": clean(f"{type(exc).__name__}: {exc}", 160),
            "items": (previous or {}).get("items", []),
        }


def write_json(path, doc):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    os.replace(tmp, path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default=str(ROOT / "site/data"))
    parser.add_argument("--previous-url", default=os.environ.get("PREVIOUS_URL", ""))
    args = parser.parse_args(argv)
    socket.getaddrinfo = ipv4_only(socket.getaddrinfo)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    summary = {}
    for name, (fetcher, min_age, may_be_empty) in SOURCES.items():
        doc = run_source(name, fetcher, min_age, may_be_empty, load_previous(name, args.previous_url, out))
        write_json(out / f"{name}.json", doc)
        summary[name] = {"ok": doc["ok"], "count": len(doc["items"]),
                         "fetched_at": doc["fetched_at"], "error": doc["error"]}
        print(f"{name:12} ok={doc['ok']} items={len(doc['items'])}")
        time.sleep(1)
    write_json(out / "meta.json", {"generated_at": iso(now()), "sources": summary})
    # Fail the run only if every source failed, so a bad run is not published.
    return 0 if any(s["ok"] for s in summary.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
