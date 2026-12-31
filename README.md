<div align="center">

<img src="docs/logo.svg" alt="World Monitor" height="90">

**A live globe of what is happening on and above the Earth.**

Earthquakes, storms, wildfires, outbreaks, the ISS and thousands of satellites, space weather and
aircraft, on one interactive map. A static site that refreshes itself every hour: no server, no database, no API key.

[![Live site](https://img.shields.io/badge/live-baksho.github.io%2Fworld--monitor-38d4ff?style=for-the-badge)](https://baksho.github.io/world-monitor/)

[![Update and deploy](https://img.shields.io/github/actions/workflow/status/baksho/world-monitor/update.yml?branch=main&label=update%20%26%20deploy&style=flat-square)](https://github.com/baksho/world-monitor/actions)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-3ddc84?style=flat-square)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/baksho/world-monitor?style=flat-square&color=b57cff)](https://github.com/baksho/world-monitor/commits/main)
![No backend](https://img.shields.io/badge/backend-none-ffb347?style=flat-square)
![Vanilla JS](https://img.shields.io/badge/vanilla-JS-f7df1e?style=flat-square&logo=javascript&logoColor=black)
![Refreshes hourly](https://img.shields.io/badge/refresh-hourly-ff6b9d?style=flat-square)

<img src="docs/globe.jpg" alt="World Monitor: a 3D globe with earthquakes, wildfire alerts, the ISS and Tiangong orbits, and a live event feed" width="100%">

</div>

## Why

Hazard maps, satellite trackers and space-weather pages each live on a different website.
World Monitor puts them on one globe, with every marker linked to the source it came from, and
shows how fresh each source is. It is a portfolio project that also answers a practical question:
how does a static site stay up to date without a backend?

## What you get

- **Globe or flat map.** A 3D globe that turns slowly, or a 2D projection. Zoom is anchored to the cursor, and 24 h, 7 d and 30 d filters apply to timed events.
- **Hazards.** Earthquakes (M2.5+), open natural events, WHO outbreak reports, cyclones, volcanic eruptions and wildfire alerts.
- **Space.** Stations (ISS and Tiangong) and the Hubble Space Telescope with orbit tracks, weather, science and Earth-observation satellites, navigation satellites, the geostationary belt and about 11,000 Starlink satellites. Heights are not to scale, but their order is kept. An aurora forecast overlay and a Space tab with Kp index, NOAA scales and solar flares.
- **Traffic and infrastructure.** An aircraft snapshot (hourly, estimated positions) and about 5,000 data centers.
- **Hover a dot** for a card with the key facts and a link to the original source.
- **Feeds.** Events, Space, News, Tech and Research tabs. **Show** centres the map on an item.
- **Day and night** shaded from the real clock, and a **Past days** trend built from daily summaries.
- **Source status.** Each source shows how old it is. A failing source keeps its last items and is marked stale.

<p align="center">
  <img src="docs/space.jpg" alt="The Space tab lists stations with altitude, speed and position, next to the globe" width="85%">
</p>

## How it works

There is no server. Everything is a file on GitHub Pages, and the page does the heavy lifting in the browser.

```
GitHub Actions (hourly) ──► scripts/fetch.py ──► site/data/*.json ──► GitHub Pages
                                   │                                      │
                                   └─► scripts/history.py ─► `data` branch │
                                                                          ▼
                                    browser: reads the JSON, plus the USGS feed directly,
                                    and computes satellite positions with SGP4
```

1. A scheduled workflow runs `scripts/fetch.py`, which pulls each source and writes JSON into `site/data/`.
2. The `site/` folder is deployed to Pages. Snapshots are not committed to the repository.
3. `scripts/history.py` commits one small summary per day to the `data` branch, which feeds the trends.
4. The browser reads the JSON and the USGS earthquake feed directly. Satellite positions are not stored: it propagates the published orbital elements with [satellite.js](https://github.com/shashwatak/satellite-js) every frame.
5. If a source fails, its last published items are kept and the page marks it as stale. The workflow fails only if every source fails.

## Data sources

| Layer | Source | Notes |
| --- | --- | --- |
| Earthquakes | [USGS](https://earthquake.usgs.gov) | Also read live by the browser |
| Natural events | [NASA EONET](https://eonet.gsfc.nasa.gov) | Open events |
| Outbreaks | [WHO Disease Outbreak News](https://www.who.int/emergencies/disease-outbreak-news) | Marked at the centre of the country in the title |
| Cyclones, volcanoes, wildfire alerts | [GDACS](https://www.gdacs.org) | Current events only |
| Satellites | [CelesTrak](https://celestrak.org) | Orbital elements, propagated in the browser |
| Space weather | [NOAA SWPC](https://www.swpc.noaa.gov) | Kp, scales, flares, aurora forecast |
| Aircraft | [OpenSky](https://opensky-network.org) | Hourly snapshot, moved along each heading in the browser |
| Fire hotspots | [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov) | Needs a free key, see below |
| Snowfall | [Open-Meteo](https://open-meteo.com) | Modelled current snowfall on a 4 degree land grid, refreshed every 4 hours. Free for non-commercial use (CC BY 4.0) |
| Data centers | [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL) | Refreshed weekly |
| Headlines | [GDELT](https://www.gdeltproject.org) | Rate limited, so sometimes stale |
| Tech and research | [Hacker News](https://hn.algolia.com), [arXiv](https://arxiv.org), [Europe PMC](https://europepmc.org) | |

Borders are from Natural Earth via `world-atlas`.

## Limits

- **Aircraft are an estimate.** The snapshot is hourly, and the browser extends each plane along its last heading. It is not live tracking, and it is hidden if the snapshot is more than two hours old.
- **There are no ships.** I found no free worldwide ship feed that works without an account or key.
- **Fire hotspots need a key.** NASA's keyless global file has been returning no usable rows. Add a free FIRMS MAP_KEY as a repository secret named `FIRMS_MAP_KEY` (**Settings → Secrets and variables → Actions**) and the layer fills at the next run.
- **Satellite positions are modelled.** SGP4 from public elements is accurate for visualisation, not for pointing an antenna. Elements older than 21 days are skipped.
- Outbreak markers show the country, not the outbreak location. Reports with no country in the title appear only in the list.
- Data centers are those tagged in OpenStreetMap, so coverage is incomplete.
- Headlines are keyword matches and are not fact-checked.
- This is a portfolio project, not a warning service.

## Run locally

```bash
python -m unittest discover -s tests
python scripts/fetch.py
python -m http.server -d site 8000
```

Then open <http://localhost:8000>. Python uses only the standard library, and there is no build step.

## Deploy your own

1. Fork the repository.
2. In **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions**.
3. Run **Actions → Update and deploy → Run workflow**. After that it refreshes every hour.
4. Optional: add the `FIRMS_MAP_KEY` secret for fire hotspots.

## Built with

HTML, CSS and vanilla JavaScript on a canvas, with d3, topojson-client, satellite.js and astronomy-engine for the Sun, Moon and planets (all vendored
in `site/vendor/`, with their licences). Data collection is stdlib Python. Deployed with GitHub Actions to GitHub Pages.

## Contributors

- Suvinava ([@baksho](https://github.com/baksho))

## Licence

Code is released under the MIT licence (see [`LICENSE`](LICENSE)). Data belongs to the sources listed above and is used under their terms.
