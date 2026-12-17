"use strict";

const LAYERS = {
  quakes:      { label: "Earthquakes (M2.5+)", color: "#ff6b5e", on: true, timed: true },
  natural:     { label: "Natural events (open)", color: "#ffb454", on: true, timed: false },
  outbreaks:   { label: "Outbreak reports", color: "#c68cff", on: true, timed: true },
  datacenters: { label: "Data centers", color: "#5ec8ff", on: false, timed: false },
  night:       { label: "Day / night", color: "#46576b", on: true },
};
const NAMES = {
  quakes: "USGS", natural: "NASA EONET", outbreaks: "WHO", headlines: "GDELT",
  arxiv: "arXiv", tech: "Hacker News", biomed: "Europe PMC", datacenters: "OpenStreetMap",
};
const LIVE_QUAKES = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson";

const state = { days: 7, view: "2d", tab: "events", data: {}, meta: null, selected: null };
const canvas = document.getElementById("map");
const ctx = canvas.getContext("2d");
const tip = document.getElementById("tip");
const $ = (id) => document.getElementById(id);

let width = 0, height = 0, zoom = 1, center = [0, 0], frame = 0;
let land = null, borders = null, coarse = null, centroids = new Map(), dots = [];
let movingUntil = 0, settle = 0;

const projection = () => {
  if (state.view === "3d") {
    return d3.geoOrthographic().scale((Math.min(width, height) / 2 - 16) * zoom)
      .rotate([-center[0], -center[1]]).translate([width / 2, height / 2]).clipAngle(90);
  }
  const base = d3.geoNaturalEarth1().fitExtent([[8, 8], [width - 8, height - 8]], { type: "Sphere" });
  const scale = base.scale() * zoom;
  // Longitude is a rotation so the flat map wraps; latitude is a vertical pan.
  const p = d3.geoNaturalEarth1().scale(scale).rotate([-center[0], 0]).translate([width / 2, height / 2]);
  const y = p([center[0], center[1]])[1];
  return p.translate([width / 2, height - y]);
};

function draw() {
  frame = 0;
  if (!width || !height) return;
  const proj = projection();
  const path = d3.geoPath(proj, ctx);
  const ratio = window.devicePixelRatio || 1;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const fill = (shape, color) => { ctx.beginPath(); path(shape); ctx.fillStyle = color; ctx.fill(); };
  const stroke = (shape, color, w) => { ctx.beginPath(); path(shape); ctx.strokeStyle = color; ctx.lineWidth = w; ctx.stroke(); };

  fill({ type: "Sphere" }, "#0f1a27");
  stroke(d3.geoGraticule10(), "#1a2838", 0.5);
  const moving = performance.now() < movingUntil && coarse;
  if (moving) fill(coarse, "#25364a");
  else if (land) { fill(land, "#25364a"); stroke(borders, "#3b5069", 0.6); }
  if (LAYERS.night.on) fill(d3.geoCircle().center(antisolar(new Date())).radius(90)(), "rgba(0,0,0,.35)");
  stroke({ type: "Sphere" }, "#35495f", 1);

  dots = [];
  const facing = (lonlat) => state.view === "2d" || d3.geoDistance(lonlat, center) < Math.PI / 2;
  for (const key of ["datacenters", "natural", "quakes", "outbreaks"]) {
    if (!LAYERS[key].on) continue;
    const batch = key === "datacenters" ? new Path2D() : null;
    for (const item of visible(key)) {
      if (key === "natural" && item.track && item.track.length > 1) {
        stroke({ type: "LineString", coordinates: item.track }, "rgba(255,180,84,.55)", 1.2);
      }
      for (const lonlat of places(key, item)) {
        if (!facing(lonlat)) continue;
        const [x, y] = proj(lonlat);
        if (x < -20 || y < -20 || x > width + 20 || y > height + 20) continue;
        const r = key === "quakes" ? Math.max(2, (item.mag - 1.5) * 1.6)
          : key === "datacenters" ? 1.8 : key === "outbreaks" ? 6 : 4.5;
        if (batch) {
          batch.rect(x - r, y - r, 2 * r, 2 * r);
        } else {
          ctx.beginPath();
          ctx.arc(x, y, r, 0, 2 * Math.PI);
          ctx.fillStyle = LAYERS[key].color + (key === "quakes" ? "99" : "d9");
          ctx.fill();
        }
        dots.push({ x, y, r, key, item });
      }
    }
    if (batch) { ctx.fillStyle = LAYERS[key].color + "b0"; ctx.fill(batch); }
  }
  const sel = state.selected && dots.find((d) => d.item === state.selected);
  if (sel) {
    ctx.beginPath();
    ctx.arc(sel.x, sel.y, sel.r + 5, 0, 2 * Math.PI);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

const redraw = () => { if (!frame) frame = requestAnimationFrame(draw); };

// Draw a lighter outline during drag and zoom, then the detailed one once still.
function interact() {
  movingUntil = performance.now() + 180;
  clearTimeout(settle);
  settle = setTimeout(redraw, 220);
  redraw();
}

// Point on Earth opposite the sun (low-precision solar position, good to about 1 degree).
function antisolar(date) {
  const day = date.getTime() / 86400000 + 2440587.5 - 2451545;
  const rad = Math.PI / 180;
  const g = (357.529 + 0.98560028 * day) * rad;
  const q = 280.459 + 0.98564736 * day;
  const l = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const e = 23.439 * rad;
  const dec = Math.asin(Math.sin(e) * Math.sin(l)) / rad;
  const ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l)) / rad;
  const gmst = (280.46061837 + 360.98564736629 * day) % 360;
  const sunLon = ((ra - gmst) % 360 + 540) % 360 - 180;
  return [((sunLon + 360) % 360) - 180, -dec];
}

function visible(key) {
  const items = state.data[key]?.items || [];
  if (!LAYERS[key]?.timed) return items;
  const since = Date.now() - state.days * 86400000;
  return items.filter((i) => Date.parse(i.time) >= since);
}

function places(key, item) {
  if (key !== "outbreaks") return [[item.lon, item.lat]];
  return (item.countries || []).map((c) => centroids.get(c)).filter(Boolean);
}

// ---------- interaction ----------

function move(dx, dy) {
  const k = 180 / (Math.PI * projection().scale());
  const lon = ((center[0] - dx * k + 540) % 360) - 180;
  const lat = Math.max(-85, Math.min(85, center[1] + dy * k));
  center = [lon, lat];
  interact();
}

function setZoom(z) { zoom = Math.max(0.7, Math.min(14, z)); interact(); }

const pointers = new Map();
let pinch = 0, travelled = 0;
const local = (e) => { const b = canvas.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
const hit = ([x, y]) => {
  for (let i = dots.length - 1; i >= 0; i--) {
    if (Math.hypot(dots[i].x - x, dots[i].y - y) <= Math.max(6, dots[i].r + 2)) return dots[i];
  }
  return null;
};

canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, local(e));
  travelled = 0;
  pinch = 0;
});
canvas.addEventListener("pointermove", (e) => {
  const now = local(e);
  const before = pointers.get(e.pointerId);
  if (!before) return showTip(hit(now), now);
  pointers.set(e.pointerId, now);
  tip.hidden = true;
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (pinch) setZoom(zoom * d / pinch);
    pinch = d;
    travelled += 10;
  } else {
    travelled += Math.abs(now[0] - before[0]) + Math.abs(now[1] - before[1]);
    move(now[0] - before[0], now[1] - before[1]);
  }
});
function release(e) {
  const had = pointers.delete(e.pointerId);
  pinch = 0;
  if (!had || e.type === "pointercancel" || travelled > 6) return;
  const found = hit(local(e));
  showTip(found, local(e));
  state.selected = found ? found.item : null;
  if (found) { state.tab = "events"; renderFeed(); }
  redraw();
}
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
canvas.addEventListener("pointerleave", () => { tip.hidden = true; });
canvas.addEventListener("wheel", (e) => { e.preventDefault(); setZoom(zoom * Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
canvas.addEventListener("keydown", (e) => {
  const step = 40;
  const actions = {
    ArrowLeft: () => move(step, 0), ArrowRight: () => move(-step, 0),
    ArrowUp: () => move(0, step), ArrowDown: () => move(0, -step),
    "+": () => setZoom(zoom * 1.3), "=": () => setZoom(zoom * 1.3), "-": () => setZoom(zoom / 1.3),
  };
  if (actions[e.key]) { e.preventDefault(); actions[e.key](); }
});

function showTip(dot, [x, y]) {
  if (!dot) { tip.hidden = true; return; }
  tip.textContent = dot.item.title;
  tip.hidden = false;
  tip.style.left = Math.max(0, Math.min(x + 12, width - tip.offsetWidth - 4)) + "px";
  tip.style.top = Math.max(0, Math.min(y + 12, height - tip.offsetHeight - 4)) + "px";
}

// ---------- panels ----------

function el(tag, text, attrs = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function ago(time) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(time)) / 60000));
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 2880) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}

function renderLayers() {
  const box = $("layers");
  box.replaceChildren(...Object.entries(LAYERS).map(([key, layer]) => {
    const label = el("label", null, { class: "layer" });
    const input = el("input", null, { type: "checkbox", id: "layer-" + key });
    input.checked = layer.on;
    input.addEventListener("change", () => { layer.on = input.checked; renderFeed(); redraw(); });
    const dot = el("span", null, { class: "dot" });
    dot.style.background = layer.color;
    label.append(input, dot, el("span", layer.label));
    if (key !== "night") label.append(el("span", visible(key).length.toLocaleString("en"), { class: "n" }));
    return label;
  }));
}

function feedRows() {
  if (state.tab === "events") {
    return ["quakes", "natural", "outbreaks"].filter((k) => LAYERS[k].on)
      .flatMap((key) => visible(key).map((item) => ({ key, item })))
      .concat(state.selected && dots.some((d) => d.item === state.selected && d.key === "datacenters")
        ? [{ key: "datacenters", item: state.selected }] : []);
  }
  const keys = { headlines: ["headlines"], tech: ["tech"], research: ["biomed", "arxiv"] }[state.tab];
  return keys.flatMap((key) => (state.data[key]?.items || []).map((item) => ({ key, item })));
}

function renderFeed() {
  for (const b of document.querySelectorAll("[data-tab]")) b.setAttribute("aria-pressed", b.dataset.tab === state.tab);
  const rows = feedRows().sort((a, b) => (Date.parse(b.item.time) || 0) - (Date.parse(a.item.time) || 0));
  let shown = rows.slice(0, 150);
  const picked = rows.find((r) => r.item === state.selected);
  if (picked && !shown.includes(picked)) shown = [picked, ...shown];
  let selectedNode = null;
  const nodes = shown.map(({ key, item }) => {
    const li = el("li");
    const title = item.url && /^https?:\/\//.test(item.url)
      ? el("a", item.title, { href: item.url, target: "_blank", rel: "noopener noreferrer" })
      : el("span", item.title);
    const meta = el("div", null, { class: "meta" });
    meta.append(el("span", [NAMES[key], item.note || item.category, item.time && ago(item.time)].filter(Boolean).join(" · ")));
    const where = places(key, item)[0];
    if (state.tab === "events" && where) {
      const button = el("button", "Show", { "aria-label": "Show on map: " + item.title });
      button.addEventListener("click", () => {
        state.selected = item;
        center = [where[0], Math.max(-85, Math.min(85, where[1]))];
        zoom = Math.max(zoom, 2);
        renderFeed();
        redraw();
      });
      meta.append(button);
    }
    li.append(title, meta);
    if (item === state.selected) { li.className = "sel"; selectedNode = li; }
    return li;
  });
  if (!nodes.length) nodes.push(el("li", "Nothing to show for this selection."));
  $("feed").replaceChildren(...nodes);
  selectedNode?.scrollIntoView({ block: "nearest" });
}

function renderSources() {
  $("sources").replaceChildren(...Object.entries(NAMES).map(([key, name]) => {
    const doc = state.data[key];
    const li = el("li");
    const note = !doc ? "no data" : doc.live ? "live" : doc.ok ? ago(doc.fetched_at)
      : doc.fetched_at ? "stale, " + ago(doc.fetched_at) : "failed";
    li.append(el("span", name), el("span", note, doc?.ok ? {} : { class: "bad", title: doc?.error || "" }));
    return li;
  }));
}

function renderStatus() {
  const stamp = state.meta?.generated_at;
  const failed = Object.keys(NAMES).filter((k) => !state.data[k]?.ok).length;
  $("status").textContent = stamp
    ? `Updated ${ago(stamp)}` + (failed ? ` · ${failed} of ${Object.keys(NAMES).length} sources unavailable or stale` : "")
    : "No data yet. The first scheduled update has not run.";
}

function renderTrend(history) {
  const box = $("trend");
  if (!Array.isArray(history) || history.length < 2) {
    box.replaceChildren(el("div", "Appears after two days of data."));
    return;
  }
  const rows = history.slice(-30);
  box.replaceChildren(...["quakes", "natural"].flatMap((key) => {
    const values = rows.map((r) => r[key]);
    const known = values.filter((v) => v != null);
    if (known.length < 2) return [];
    const max = Math.max(...known, 1);
    const svg = d3.create("svg").attr("viewBox", "0 0 100 30").attr("preserveAspectRatio", "none").attr("aria-hidden", "true");
    svg.append("path").datum(values).attr("fill", "none").attr("stroke", LAYERS[key].color).attr("stroke-width", 1.5)
      .attr("vector-effect", "non-scaling-stroke")
      .attr("d", d3.line().defined((v) => v != null).x((v, i) => i * 100 / (values.length - 1)).y((v) => 28 - v / max * 26));
    const unit = key === "quakes" ? "quakes per day" : "open natural events";
    return [el("div", `${known[known.length - 1]} ${unit}, ${rows.length}-day view`), svg.node()];
  }));
}

function renderAll() { renderLayers(); renderFeed(); renderSources(); renderStatus(); redraw(); }

// ---------- data ----------

async function getJSON(url) {
  const response = await fetch(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}

async function loadData() {
  await Promise.all(Object.keys(NAMES).map(async (key) => {
    try {
      const doc = await getJSON(`data/${key}.json`);
      // Do not replace fresher browser-side earthquake data with an older build.
      if (!(key === "quakes" && state.data.quakes?.live)) state.data[key] = doc;
    } catch { /* source stays missing and is shown as "no data" */ }
  }));
  state.meta = await getJSON("data/meta.json").catch(() => state.meta);
  renderTrend(await getJSON("data/history.json").catch(() => null));
  renderAll();
}

// Earthquakes move fastest, so the browser also asks USGS directly.
async function loadLiveQuakes() {
  try {
    const feed = await getJSON(LIVE_QUAKES);
    const items = feed.features
      .filter((f) => f.properties.mag != null && Array.isArray(f.geometry?.coordinates))
      .map((f) => ({
        id: f.id, title: f.properties.title, time: new Date(f.properties.time).toISOString(),
        lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1],
        mag: f.properties.mag, url: f.properties.url,
      }));
    const selectedId = state.selected?.id;
    state.data.quakes = { ok: true, live: true, items, fetched_at: new Date().toISOString() };
    if (selectedId) state.selected = items.find((i) => i.id === selectedId) || state.selected;
    renderAll();
  } catch {
    if (state.data.quakes) state.data.quakes.live = false;
  }
}

// ---------- start ----------

for (const b of document.querySelectorAll("[data-days]")) {
  b.addEventListener("click", () => {
    state.days = +b.dataset.days;
    for (const o of document.querySelectorAll("[data-days]")) o.setAttribute("aria-pressed", o === b);
    renderLayers(); renderFeed(); redraw();
  });
}
for (const b of document.querySelectorAll("[data-view]")) {
  b.addEventListener("click", () => {
    state.view = b.dataset.view;
    zoom = 1;
    for (const o of document.querySelectorAll("[data-view]")) o.setAttribute("aria-pressed", o === b);
    redraw();
  });
}
for (const b of document.querySelectorAll("[data-tab]")) {
  b.addEventListener("click", () => { state.tab = b.dataset.tab; renderFeed(); });
}
$("zin").addEventListener("click", () => setZoom(zoom * 1.4));
$("zout").addEventListener("click", () => setZoom(zoom / 1.4));
$("reset").addEventListener("click", () => { zoom = 1; center = [0, 0]; state.selected = null; renderFeed(); redraw(); });

new ResizeObserver(([entry]) => {
  const ratio = window.devicePixelRatio || 1;
  width = entry.contentRect.width;
  height = entry.contentRect.height;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  redraw();
}).observe($("mapwrap"));

getJSON("vendor/countries-110m.json").then((t) => { coarse = topojson.merge(t, t.objects.countries.geometries); }).catch(() => {});

getJSON("vendor/countries-50m.json").then((topology) => {
  const countries = topology.objects.countries;
  land = topojson.merge(topology, countries.geometries);
  borders = topojson.mesh(topology, countries, (a, b) => a !== b);
  for (const f of topojson.feature(topology, countries).features) {
    // Use the largest piece so overseas territories do not drag the marker into the sea.
    const parts = f.geometry.type === "MultiPolygon"
      ? f.geometry.coordinates.map((c) => ({ type: "Polygon", coordinates: c })) : [f.geometry];
    centroids.set(f.properties.name, d3.geoCentroid(parts.reduce((a, b) => (d3.geoArea(b) > d3.geoArea(a) ? b : a))));
  }
  renderFeed();
  redraw();
}).catch(() => { $("status").textContent = "The map outline could not be loaded."; });

loadData().then(loadLiveQuakes);
setInterval(loadData, 10 * 60000);
setInterval(loadLiveQuakes, 5 * 60000);
setInterval(redraw, 60000);
