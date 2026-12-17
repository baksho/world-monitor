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


if __name__ == "__main__":
    unittest.main()
