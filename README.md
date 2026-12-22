# World Monitor

A static map of earthquakes, natural events, WHO outbreak reports and data centers,
with news, tech and research headlines. No server, database or API key.

## How it works

1. GitHub Actions runs `scripts/fetch.py` every hour and writes JSON into `site/data/`.
2. The `site/` folder is deployed to GitHub Pages. Snapshots are not committed.
3. `scripts/history.py` commits one small summary per day to the `data` branch.
4. The browser also reads the USGS earthquake feed directly.

If a source fails, its last published items are kept and the page marks it as stale.

## Setup

In the repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**,
then run **Actions → Update and deploy → Run workflow**.

## Run locally

```bash
python -m unittest discover -s tests
python scripts/fetch.py
python -m http.server -d site 8000
```

## Limits

- Outbreak markers sit at the centre of a country named in the report title, not at the
  outbreak location. Reports with no country in the title appear only in the list.
- Data centers are those tagged in OpenStreetMap, so coverage is incomplete.
- Headlines are unfiltered keyword matches and are not fact-checked.
- This is a portfolio project, not a warning service.

## Sources

USGS, NASA EONET, WHO Disease Outbreak News, GDACS (cyclones, volcanoes, wildfire alerts),
NASA FIRMS (24 h fire hotspots, gathered into half-degree cells), CelesTrak (satellite orbit
elements; positions are computed in the browser with SGP4), NOAA SWPC (Kp, scales, flares, aurora),
OpenSky (hourly aircraft snapshot, moved along each heading in the browser, so positions are estimates),
GDELT, arXiv, Hacker News (Algolia), Europe PMC, OpenStreetMap contributors (ODbL),
Natural Earth via `world-atlas`. Ships are not included: there is no free, keyless worldwide feed.
Vendored libraries and their licences are in `site/vendor/`.
