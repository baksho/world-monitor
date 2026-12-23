"""Offline tests. Fixtures follow real response shapes; values are illustrative."""
import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import fetch  # noqa: E402
import history  # noqa: E402

NOW = datetime(2026, 12, 17, 12, 0, tzinfo=timezone.utc)


def body(obj):
    return json.dumps(obj).encode()


class Parsers(unittest.TestCase):
    def test_quakes_skip_bad_rows(self):
        good = {"id": "a", "properties": {"mag": 4.8, "title": "M 4.8", "time": 1797503111042, "url": "https://x"},
                "geometry": {"coordinates": [-161.1, 53.7, 10]}}
        no_mag = {**good, "properties": {**good["properties"], "mag": None}}
        off_map = {**good, "geometry": {"coordinates": [500, 0]}}
        items = fetch.parse_quakes(body({"features": [good, no_mag, off_map]}))
        self.assertEqual(len(items), 1)
        self.assertEqual((items[0]["lon"], items[0]["lat"], items[0]["mag"]), (-161.1, 53.7, 4.8))

    def test_natural_uses_latest_point_and_polygon(self):
        events = [
            {"id": "s", "title": "Cyclone", "categories": [{"title": "Severe Storms"}],
             "sources": [{"url": "https://x"}],
             "geometry": [{"type": "Point", "date": "2026-12-12T00:00:00Z", "coordinates": [-170, -8]},
                          {"type": "Point", "date": "2026-12-11T00:00:00Z", "coordinates": [-171, -7]}]},
            {"id": "p", "title": "Ice", "geometry": [
                {"type": "Polygon", "date": "2026-12-01T00:00:00Z",
                 "coordinates": [[[179, 0], [-179, 0], [-179, 2], [179, 2], [179, 0]]]}]},
        ]
        storm, ice = fetch.parse_natural(body({"events": events}))
        self.assertEqual((storm["lon"], storm["lat"]), (-170, -8))
        self.assertEqual(storm["track"], [[-171, -7], [-170, -8]])
        self.assertAlmostEqual(abs(ice["lon"]), 180)  # not 0, the wrong side of the world

    def test_countries(self):
        names = fetch.country_names()
        find = lambda t: fetch.find_countries(t, names)
        self.assertEqual(find("Ebola disease - Democratic Republic of the Congo"), ["Dem. Rep. Congo"])
        self.assertEqual(find("Cholera - South Sudan and Sudan"), ["S. Sudan", "Sudan"])
        self.assertEqual(find("Lassa fever - Nigeria"), ["Nigeria"])
        self.assertEqual(find("Polio - Papua New Guinea"), ["Papua New Guinea"])
        self.assertEqual(find("Arboviral diseases - Global"), [])
        self.assertEqual(find("MERS – Kingdom of Saudi Arabia"), ["Saudi Arabia"])
        self.assertEqual(find("Lao People’s Democratic Republic"), ["Laos"])

    def test_every_alias_points_at_a_map_country(self):
        self.assertEqual(set(fetch.COUNTRY_ALIASES.values()) - set(fetch.country_names()), set())

    def test_outbreaks(self):
        rows = {"value": [{"Title": "Ebola - Uganda", "PublicationDateAndTime": "2026-12-04T20:00:00Z",
                           "ItemDefaultUrl": "/2026-DON632"}]}
        item = fetch.parse_outbreaks(body(rows))[0]
        self.assertEqual(item["countries"], ["Uganda"])
        self.assertTrue(item["url"].endswith("/item/2026-DON632"))

    def test_headlines_dedupe_and_unsafe_links(self):
        a = {"title": "Flood hits town", "url": "https://a", "seendate": "20261217T101500Z", "domain": "a.com"}
        items = fetch.parse_headlines(body({"articles": [a, {**a, "url": "https://b"},
                                                         {**a, "title": "x", "url": "javascript:alert(1)"}]}))
        self.assertEqual([i["url"] for i in items], ["https://a"])
        self.assertEqual(items[0]["time"], "2026-12-17T10:15:00Z")

    def test_arxiv(self):
        xml = b"""<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2612.1v1</id>
        <published>2026-12-16T18:59:00Z</published><title>A
          title</title></entry></feed>"""
        item = fetch.parse_arxiv(xml)[0]
        self.assertEqual((item["title"], item["url"]), ("A title", "https://arxiv.org/abs/2612.1v1"))

    def test_tech_and_biomed(self):
        tech = fetch.parse_tech(body({"hits": [{"objectID": "1", "title": "AI", "url": None, "points": 60,
                                               "created_at": "2026-12-17T00:00:00Z"}]}))
        self.assertIn("item?id=1", tech[0]["url"])
        rows = {"resultList": {"result": [
            {"id": "1", "title": "A <i>biomarker</i> where p<0.05", "doi": "10.1/x",
             "firstPublicationDate": "2026-12-01"},
            {"id": "2", "title": "no date"}]}}
        items = fetch.parse_biomed(body(rows))
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["title"], "A biomarker where p<0.05")
        self.assertEqual(items[0]["url"], "https://doi.org/10.1/x")
        rows["resultList"]["result"][0]["title"] = "A &lt;i&gt;k&lt;/i&gt;-mer pipeline"
        self.assertEqual(fetch.parse_biomed(body(rows))[0]["title"], "A k-mer pipeline")

    def test_datacenters(self):
        data = {"elements": [{"type": "node", "id": 1, "lon": 8.1, "lat": 50.1, "tags": {"name": "DC1"}},
                             {"type": "way", "id": 2, "center": {"lon": 1, "lat": 2}},
                             {"type": "relation", "id": 3}]}
        self.assertEqual([i["title"] for i in fetch.parse_datacenters(body(data))], ["DC1", "Data center"])
        with self.assertRaises(ValueError):
            fetch.parse_datacenters(body({"elements": [], "remark": "runtime error: Query timed out"}))


class Retries(unittest.TestCase):
    def test_returns_first_success_and_waits_between(self):
        waits, calls = [], []

        def flaky():
            calls.append(1)
            if len(calls) < 3:
                raise OSError("429")
            return "ok"

        self.assertEqual(fetch.first_success([(0, flaky), (5, flaky), (9, flaky)], waits.append), "ok")
        self.assertEqual(waits, [5, 9])

    def test_raises_last_error(self):
        def boom():
            raise OSError("down")

        with self.assertRaises(OSError):
            fetch.first_success([(0, boom), (0, boom)])


class Network(unittest.TestCase):
    def test_lookup_asks_for_ipv4_only(self):
        seen = []
        fetch.ipv4_only(lambda *a, **k: seen.append(a))("example.org", 443, 0, 1)
        self.assertEqual(seen[0][:3], ("example.org", 443, fetch.socket.AF_INET))


class Failures(unittest.TestCase):
    previous = {"ok": True, "fetched_at": "2026-12-17T11:00:00Z", "items": [{"id": "old"}]}

    def boom(self):
        raise OSError("down")

    def test_failure_keeps_old_items_and_old_timestamp(self):
        doc = fetch.run_source("x", self.boom, 0, False, self.previous, NOW)
        self.assertFalse(doc["ok"])
        self.assertEqual(doc["items"], [{"id": "old"}])
        self.assertEqual(doc["fetched_at"], "2026-12-17T11:00:00Z")

    def test_empty_feed_counts_as_failure(self):
        self.assertFalse(fetch.run_source("x", list, 0, False, self.previous, NOW)["ok"])

    def test_first_run_failure(self):
        doc = fetch.run_source("x", self.boom, 0, False, None, NOW)
        self.assertEqual((doc["ok"], doc["items"], doc["fetched_at"]), (False, [], None))

    def test_recent_data_is_reused_then_refetched(self):
        fresh = lambda: [{"id": "new"}]
        self.assertEqual(fetch.run_source("x", fresh, 6, False, self.previous, NOW), self.previous)
        later = NOW + timedelta(hours=7)
        self.assertEqual(fetch.run_source("x", fresh, 6, False, self.previous, later)["items"], [{"id": "new"}])

    def test_main_end_to_end(self):
        self.addCleanup(setattr, fetch.socket, "getaddrinfo", fetch.socket.getaddrinfo)
        sources = {"good": (lambda: [{"id": 1}], 0, False), "bad": (self.boom, 0, False)}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(fetch, "SOURCES", sources), \
                mock.patch.object(fetch.time, "sleep"):
            self.assertEqual(fetch.main(["--out", tmp]), 0)
            meta = json.loads((Path(tmp) / "meta.json").read_text())
            self.assertEqual((meta["sources"]["good"]["ok"], meta["sources"]["bad"]["ok"]), (True, False))
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(fetch.time, "sleep"), \
                mock.patch.object(fetch, "SOURCES", {"bad": (self.boom, 0, False)}):
            self.assertEqual(fetch.main(["--out", tmp]), 1)


class History(unittest.TestCase):
    def test_failed_source_is_none_not_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            (d / "quakes.json").write_text(json.dumps({"ok": True, "items": [
                {"time": "2026-12-17T01:00:00Z"}, {"time": "2026-12-10T01:00:00Z"}]}))
            (d / "natural.json").write_text(json.dumps({"ok": False, "items": []}))
            row = history.summarise(d, NOW)
        self.assertEqual((row["quakes"], row["natural"], row["outbreaks"]), (1, None, None))

    def test_one_row_per_day_and_capped(self):
        rows = [{"date": f"d{i:04}"} for i in range(400)]
        out = history.update(rows, {"date": "d0399", "quakes": 5})
        self.assertEqual(len(out), history.KEEP_DAYS)
        self.assertEqual(out[-1]["quakes"], 5)


class NewSources(unittest.TestCase):
    OMM = {"OBJECT_NAME": "ISS (ZARYA)", "EPOCH": "2026-12-22T05:18:10.569024", "MEAN_MOTION": 15.499,
           "ECCENTRICITY": 0.0007, "INCLINATION": 51.63, "RA_OF_ASC_NODE": 89.4, "ARG_OF_PERICENTER": 155.1,
           "MEAN_ANOMALY": 205.1, "NORAD_CAT_ID": 25544, "BSTAR": 8e-5, "MEAN_MOTION_DOT": 4e-5, "MEAN_MOTION_DDOT": 0}

    def test_sat_group_keeps_good_rows_only(self):
        bad = {**self.OMM, "NORAD_CAT_ID": 1, "ECCENTRICITY": 1.2}
        missing = {k: v for k, v in self.OMM.items() if k != "BSTAR"}
        poisk = {**self.OMM, "OBJECT_NAME": "POISK", "NORAD_CAT_ID": 36086}
        dup = dict(self.OMM)
        items = fetch.parse_sat_group(body([self.OMM, bad, missing, poisk, dup]), "stations")
        self.assertEqual([i["id"] for i in items], [25544])
        self.assertEqual(items[0]["g"], "stations")
        self.assertEqual(len(fetch.parse_sat_group(body([poisk]), "science")), 1)  # only stations drop modules
        with self.assertRaises(ValueError):
            fetch.parse_sat_group(body({"error": "x"}), "stations")

    def test_space_weather_parsers(self):
        kp = fetch.parse_kp(body([{"time_tag": "2026-12-15T00:00:00", "Kp": 2.0}, {"time_tag": "2026-12-15T03:00:00", "Kp": 3.33}]))
        self.assertEqual(kp[-1], {"kind": "kp", "time": "2026-12-15T03:00:00Z", "value": 3.33})
        scales = fetch.parse_scales(body({"0": {"R": {"Scale": "1"}, "S": {"Scale": "0"}, "G": {"Scale": "2"}}}))
        self.assertEqual((scales[0]["R"], scales[0]["S"], scales[0]["G"]), (1, 0, 2))
        flares = fetch.parse_flares(body([{"max_class": "M1.2", "max_time": "2026-12-16T01:00:00Z"},
                                          {"max_class": None, "max_time": "x"}]))
        self.assertEqual(flares[0]["class"], "M1.2")
        aurora = fetch.parse_aurora(body({"Observation Time": "t", "coordinates": [[0, 70, 25], [270, 65, 40], [10, 0, 2]]}))
        self.assertEqual(aurora[0]["points"], [[0, 70, 25], [-90, 65, 40]])

    def test_gdacs_filters_current_and_recent_eruptions(self):
        def feat(kind, current, ended, lon=10, lat=5):
            return {"geometry": {"coordinates": [lon, lat]}, "properties": {
                "eventtype": kind, "eventid": 1, "name": "Eruption  Kanlaon", "alertlevel": "Green", "country": "X",
                "iscurrent": current, "fromdate": "2026-12-10T00:00:00", "todate": ended,
                "url": {"report": "https://www.gdacs.org/report"}}}
        wf_old = feat("WF", "false", "2026-12-12T00:00:00")
        vo_recent = feat("VO", "false", "2026-12-13T18:20:00")
        vo_old = feat("VO", "false", "2026-11-01T00:00:00")
        self.assertEqual(fetch.parse_gdacs(body({"features": [wf_old]}), "WF", NOW), [])
        self.assertEqual(len(fetch.parse_gdacs(body({"features": [vo_recent, vo_old]}), "VO", NOW)), 1)
        item = fetch.parse_gdacs(body({"features": [feat("TC", "true", "2026-12-17T00:00:00")]}), "TC", NOW)[0]
        self.assertEqual((item["title"], item["lon"], item["url"]), ("Eruption Kanlaon", 10, "https://www.gdacs.org/report"))
        self.assertEqual(fetch.parse_gdacs(b"", "TC", NOW), [])

    def test_hotspots_are_gridded_and_low_confidence_dropped(self):
        rows = ["latitude,longitude,frp,confidence",
                "10.10,20.10,5.0,n", "10.20,20.30,9.0,h", "10.20,20.30,50.0,l", "-5.0,-60.0,3.2,nominal"]
        items = fetch.parse_hotspots(rows)
        self.assertEqual(items[0], {"lat": 10.25, "lon": 20.25, "n": 2, "frp": 9})
        self.assertEqual(len(items), 2)

    def test_hotspots_keep_only_the_last_24_hours(self):
        rows = ["latitude,longitude,frp,confidence,acq_date,acq_time",
                "10.1,20.1,5,n,2026-12-22,1300", "10.1,30.1,5,n,2026-12-21,0900", "10.1,40.1,5,n,bad,0000"]
        since = datetime(2026, 12, 22, 2, 0, tzinfo=timezone.utc)
        self.assertEqual(len(fetch.parse_hotspots(rows, since=since)), 1)

    def test_snow_keeps_only_cells_that_are_snowing(self):
        points = [[60, 10], [46, 8], [10, 20], [50, 50]]
        answers = [{"current": {"snowfall": 0.4, "temperature_2m": -2.34}}, {"current": {"snowfall": 0.0, "temperature_2m": 1}},
                   None, {"current": {"snowfall": 1.2}}, {"current": {"snowfall": 0.0, "weather_code": 73}}]
        items = fetch.parse_snow(points + [[70, 70]], answers)
        self.assertEqual(items, [{"lat": 50, "lon": 50, "s": 1.2, "t": None}, {"lat": 60, "lon": 10, "s": 0.4, "t": -2.3},
                                 {"lat": 70, "lon": 70, "s": 0.05, "t": None}])

    def test_aircraft_only_airborne_with_heading(self):
        up = ["abc123", "DLH123  ", "Germany", 0, 0, 8.5, 50.0, 10000, False, 230.4, 87.2]
        ground = ["d", "X", "Y", 0, 0, 8.5, 50.0, 0, True, 0, 0]
        no_track = ["e", "X", "Y", 0, 0, 8.5, 50.0, 10000, False, 200, None]
        items = fetch.parse_aircraft(body({"states": [up, ground, no_track, ["short"]]}))
        self.assertEqual(items, [{"i": "abc123", "c": "DLH123", "x": 8.5, "y": 50.0, "t": 87, "v": 230}])

    def test_partial_fetch_keeps_missing_groups_from_before(self):
        fresh = [{"g": "starlink", "id": 1}]
        old = {"items": [{"g": "starlink", "id": 0}, {"g": "beidou", "id": 2}]}
        merged = fetch.keep_old(fresh, old, lambda i: i["g"])
        self.assertEqual(sorted(i["id"] for i in merged), [1, 2])


if __name__ == "__main__":
    unittest.main()
