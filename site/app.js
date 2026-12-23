"use strict";

const LAYERS = {
  quakes:      { label: "Earthquakes (M2.5+)", color: "#ff6b5e", on: true, timed: true, group: "Hazards" },
  natural:     { label: "Natural events (open)", color: "#ffb454", on: true, timed: false },
  outbreaks:   { label: "Outbreak reports", color: "#c68cff", on: true, timed: true },
  storms:      { label: "Cyclones", color: "#4fd1c5", on: true, src: "gdacs", pick: (i) => i.type === "TC" },
  volcanoes:   { label: "Volcanic eruptions", color: "#ff5fa2", on: true, src: "gdacs", pick: (i) => i.type === "VO" },
  wildfires:   { label: "Wildfire alerts", color: "#ffd23f", on: true, src: "gdacs", pick: (i) => i.type === "WF" },
  hotspots:    { label: "Fire hotspots", color: "#ff4d2e", on: false },
  snow:        { label: "Snowfall", color: "#bfe6ff", on: false },
  stations:    { src: "satellites", label: "Stations and Hubble", color: "#e8f1ff", on: true, sat: true, group: "Space" },
  satsci:      { src: "satellites", label: "Weather and science", color: "#7bd88f", on: false, sat: true },
  nav:         { src: "satellites", label: "Navigation (GPS etc.)", color: "#8fb4ff", on: false, sat: true },
  starlink:    { src: "satellites", label: "Starlink", color: "#aab6c6", on: false, sat: true },
  geo:         { src: "satellites", label: "Geostationary belt", color: "#d2a8ff", on: false, sat: true },
  aurora:      { src: "spaceweather", label: "Aurora forecast", color: "#5be37d", on: true },
  aircraft:    { label: "Aircraft", color: "#d0d8e2", on: false, group: "Traffic and infrastructure" },
  datacenters: { label: "Data centers", color: "#5ec8ff", on: false },
  night:       { label: "Day / night", color: "#46576b", on: true, group: "Display" },
};
const NAMES = {
  quakes: "USGS", natural: "NASA EONET", outbreaks: "WHO", gdacs: "GDACS", headlines: "GDELT",
  arxiv: "arXiv", tech: "Hacker News", biomed: "Europe PMC", datacenters: "OpenStreetMap",
  satellites: "CelesTrak", spaceweather: "NOAA SWPC", hotspots: "NASA FIRMS", aircraft: "OpenSky", snow: "Open-Meteo",
};
const srcOf = (key) => LAYERS[key]?.src || key;
const srcName = (key) => NAMES[srcOf(key)] || "";
// CelesTrak group -> map layer
const SATCAT = { stations: "stations", weather: "satsci", science: "satsci", resource: "satsci",
  "gps-ops": "nav", galileo: "nav", "glo-ops": "nav", beidou: "nav", geo: "geo", starlink: "starlink" };
const GROUP_LABEL = { stations: "Space station", weather: "Weather satellite", science: "Science satellite",
  resource: "Earth observation", "gps-ops": "GPS", galileo: "Galileo", "glo-ops": "GLONASS", beidou: "BeiDou", geo: "Geostationary", starlink: "Starlink" };
const EVENT_KEYS = ["quakes", "natural", "outbreaks", "storms", "volcanoes"];
const LIVE_QUAKES = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson";

const state = { days: 7, view: "3d", tab: "events", data: {}, meta: null, selected: null };
const canvas = document.getElementById("map");
const ctx = canvas.getContext("2d");
const tip = document.getElementById("tip");
const $ = (id) => document.getElementById(id);

let width = 0, height = 0, zoom = 1, center = [0, 20], frame = 0;
let countryFeats = [], marineFeats = [], land = null, borders = null, coarse = null, coarseBorders = null, centroids = new Map(), dots = [];
let movingUntil = 0, settle = 0;

// Motion: the globe turns slowly when left alone, and every light sends out ripples.
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;
const motion = { spin: !REDUCED, ripples: !REDUCED, t: 0, last: 0, idleAt: 0, hovering: false };
const SPIN_DEG_PER_S = 3.2, RIPPLE_S = 3.6, GLOW_MAX = 12;
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
// Push each colour away from grey so it still reads as its own colour under the glow.
const vivid = (rgb) => { const m = (rgb[0] + rgb[1] + rgb[2]) / 3; return rgb.map((c) => Math.max(0, Math.min(255, Math.round(m + (c - m) * 1.4)))); };
const LIGHT = Object.fromEntries(Object.entries(LAYERS).map(([k, l]) => [k, vivid(rgbOf(l.color)).join(",")]));
// the bright centre of each light: the layer colour mixed toward white
const CORE = Object.fromEntries(Object.entries(LAYERS).map(([k, l]) => [k, `rgb(${vivid(rgbOf(l.color)).map((c) => Math.round(c + (255 - c) * .12)).join(",")})`]));
const phaseOf = (() => { const m = new Map(); return (id) => { let v = m.get(id); if (v == null) { let h = 7; for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 9973; v = (h % 997) / 997; m.set(id, v); } return v; }; })();

const projection = () => {
  if (state.view === "3d") {
    const top = $("mapctl").offsetHeight + 8; // keep the globe clear of the toggles
    // The globe is drawn smaller to leave room for the orbits above it; the high belts need more room.
    const room = 1 + (LAYERS.nav.on || LAYERS.geo.on ? .3 : .18);
    return d3.geoOrthographic().scale((Math.min(width, height - top) / 2 - 30) / room * zoom)
      .rotate([-center[0], -center[1]]).translate([width / 2, height / 2]).clipAngle(90);
  }
  const base = d3.geoNaturalEarth1().fitExtent([[8, 8], [width - 8, height - 8]], { type: "Sphere" });
  const scale = base.scale() * zoom;
  // Longitude is a rotation so the flat map wraps; latitude is a vertical pan.
  const p = d3.geoNaturalEarth1().scale(scale).rotate([-center[0], 0]).translate([width / 2, height / 2]);
  const y = p([center[0], center[1]])[1];
  return p.translate([width / 2, height - y]);
};

// ---------- the sky behind the globe ----------
// Stars in three layers that drift by different amounts as the globe turns (parallax), a faint
// Milky Way band, two dim nebula clouds and the sun as a glow in its real direction.
const subsolar = (date) => { const a = antisolar(date); return [a[0] > 0 ? a[0] - 180 : a[0] + 180, -a[1]]; };
const SKY_STARS = (() => {
  let seed = 98765;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) / 2;
  const stars = [];
  for (let i = 0; i < 420; i++) stars.push({ x: rnd(), y: rnd(), r: .3 + rnd() * .8, a: .1 + rnd() * .5, layer: i % 3, band: false });
  for (let i = 0; i < 380; i++) stars.push({ x: rnd(), y: .5 + gauss() * .16, along: rnd(), r: .25 + rnd() * .5, a: .12 + rnd() * .4, layer: 0, band: true });
  return stars;
})();
const PARALLAX = [.05, .14, .3]; // pixels per degree of rotation, far to near
function drawSky(g, proj, R, gcx, gcy) {
  const diag = Math.hypot(width, height), shiftX = -center[0], shiftY = center[1];
  const wrap = (v, size) => ((v % size) + size) % size;
  // Nebula clouds and the Milky Way band, drifting slowest.
  const cloud = (fx, fy, radius, rgb, alpha) => {
    const x = wrap(fx * width + shiftX * .08 * 3, width * 1.4) - width * .2, y = fy * height + shiftY * .08;
    const gr = g.createRadialGradient(x, y, 0, x, y, radius);
    gr.addColorStop(0, `rgba(${rgb},${alpha})`); gr.addColorStop(1, `rgba(${rgb},0)`);
    g.fillStyle = gr; g.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  };
  cloud(.12, .78, diag * .38, "120,70,200", .09);
  cloud(.88, .22, diag * .34, "40,150,190", .08);
  g.save();
  g.translate(width / 2 + shiftX * .1, height / 2 + shiftY * .1);
  g.rotate(-.55);
  const bw = Math.min(width, height) * .46, band = g.createLinearGradient(0, -bw, 0, bw);
  for (const [t, al] of [[0, 0], [.12, .012], [.24, .04], [.36, .1], [.44, .16], [.5, .2], [.56, .16], [.64, .1], [.76, .04], [.88, .012], [1, 0]])
    band.addColorStop(t, `rgba(${t > .3 && t < .7 ? "210,198,255" : "160,180,255"},${al})`);
  g.fillStyle = band; g.fillRect(-diag, -bw, diag * 2, bw * 2);
  // A brighter, warmer core that fades toward both ends, and a thin dark dust lane through it.
  const along = g.createRadialGradient(0, 0, 0, 0, 0, diag * .8);
  along.addColorStop(0, "rgba(255,225,190,.16)"); along.addColorStop(.5, "rgba(255,225,190,.06)"); along.addColorStop(1, "rgba(255,225,190,0)");
  g.save(); g.scale(1, .3); g.fillStyle = along; g.fillRect(-diag, -diag, diag * 2, diag * 2); g.restore();
  g.fillStyle = "rgba(5,8,14,.28)"; g.beginPath(); g.ellipse(-diag * .1, bw * .06, diag * .55, bw * .05, 0, 0, 2 * Math.PI); g.fill();
  g.restore();
  // Stars, batched by brightness.
  const buckets = [new Path2D(), new Path2D(), new Path2D(), new Path2D()];
  const alphas = [.15, .3, .45, .65];
  const cos = Math.cos(-.55), sin = Math.sin(-.55), bwHalf = bw * 2;
  for (const s of SKY_STARS) {
    let x, y;
    if (s.band) {
      const u = (s.along - .5) * diag * 2, v = (s.y - .5) * bwHalf * 1.6;
      x = width / 2 + shiftX * .1 + u * cos - v * sin; y = height / 2 + shiftY * .1 + u * sin + v * cos;
    } else {
      x = wrap(s.x * width + shiftX * PARALLAX[s.layer] * 3, width); y = wrap(s.y * height + shiftY * PARALLAX[s.layer], height);
    }
    if (x < -2 || y < -2 || x > width + 2 || y > height + 2) continue;
    const bi = Math.min(3, Math.floor(s.a * 6));
    buckets[bi].moveTo(x + s.r, y); buckets[bi].arc(x, y, s.r, 0, 2 * Math.PI);
  }
  buckets.forEach((p, i) => { g.fillStyle = `rgba(205,228,255,${alphas[i]})`; g.fill(p); });
  drawBodies(g, proj, gcx, gcy);
}

// Sun, Moon, naked-eye planets and the brightest stars, at their real directions for this moment.
// Computed with the astronomy-engine library (checked against the sun position used for the night side).
const STAR_LIST = [ // name, RA h m s, Dec sign d m s (J2000), apparent magnitude (lower is brighter)
  ["Sirius", 6, 45, 8.9, -1, 16, 42, 58, -1.46], ["Canopus", 6, 23, 57.1, -1, 52, 41, 44, -0.74], ["Arcturus", 14, 15, 39.7, 1, 19, 10, 57, -0.05],
  ["Vega", 18, 36, 56.3, 1, 38, 47, 1, 0.03], ["Capella", 5, 16, 41.4, 1, 45, 59, 53, 0.08], ["Rigel", 5, 14, 32.3, -1, 8, 12, 6, 0.13],
  ["Betelgeuse", 5, 55, 10.3, 1, 7, 24, 25, 0.42], ["Procyon", 7, 39, 18.1, 1, 5, 13, 30, 0.34], ["Altair", 19, 50, 47, 1, 8, 52, 6, 0.76],
  ["Aldebaran", 4, 35, 55.2, 1, 16, 30, 33, 0.86], ["Antares", 16, 29, 24.5, -1, 26, 25, 55, 1.06], ["Spica", 13, 25, 11.6, -1, 11, 9, 41, 0.97],
  ["Fomalhaut", 22, 57, 39, -1, 29, 37, 20, 1.16], ["Deneb", 20, 41, 25.9, 1, 45, 16, 49, 1.25], ["Pollux", 7, 45, 18.9, 1, 28, 1, 34, 1.14],
  ["Regulus", 10, 8, 22.3, 1, 11, 58, 2, 1.36], ["Polaris", 2, 31, 49.1, 1, 89, 15, 51, 1.98],
].map(([name, h, m, s, sg, dd, dm, ds, mag]) => ({ name, ra: (h + m / 60 + s / 3600) * 15, dec: sg * (dd + dm / 60 + ds / 3600), mag }));
const PLANET_LOOK = { Venus: "#fff1c9", Mars: "#ff8a5c", Jupiter: "#ffd9a0", Saturn: "#e9d9a6" };
let skyBodies = { minute: -1, list: [] };
function bodiesNow() {
  const now = new Date(), minute = Math.floor(now / 60000);
  if (skyBodies.minute === minute) return skyBodies.list;
  const list = [];
  if (window.Astronomy) {
    const A = window.Astronomy, gast = A.SiderealTime(now) * 15, rot = A.Rotation_EQJ_EQD(now);
    const wrap = (lon) => ((lon % 360) + 540) % 360 - 180;
    for (const name of ["Sun", "Moon", "Venus", "Mars", "Jupiter", "Saturn"]) {
      const q = A.EquatorFromVector(A.RotateVector(rot, A.GeoVector(name, now, true)));
      const item = { name, lon: wrap(q.ra * 15 - gast), lat: q.dec };
      if (name !== "Sun" && name !== "Moon") item.mag = A.Illumination(name, now).mag;
      if (name === "Moon") { item.lit = A.Illumination("Moon", now).phase_fraction; item.waxing = A.MoonPhase(now) < 180; }
      list.push(item);
    }
    for (const s of STAR_LIST) list.push({ name: s.name, star: true, mag: s.mag, lon: wrap(s.ra - gast), lat: s.dec });
  }
  skyBodies = { minute, list };
  return list;
}
const markSize = (mag) => Math.max(.9, Math.min(4.4, 1 + (2.6 - mag) * .6));
const markAlpha = (mag) => Math.max(.4, Math.min(1, .5 + (1.6 - mag) * .14));
function drawBodies(g, proj, gcx, gcy) {
  const rotate = d3.geoRotation(proj.rotate());
  const spot = (b) => {
    const [rl, rp] = rotate([b.lon, b.lat]).map((d) => d * RAD);
    const sx = Math.cos(rp) * Math.sin(rl), sy = -Math.sin(rp), sz = Math.cos(rp) * Math.cos(rl);
    return { x: gcx + sx * width * .46, y: gcy + sy * height * .44, z: sz };
  };
  const text = (label, x, y, color, align = "left") => {
    g.font = "10px system-ui, sans-serif"; g.textAlign = align; g.textBaseline = "middle";
    g.fillStyle = color; g.fillText(label, x + (align === "left" ? 9 : -9), y);
  };
  for (const b of bodiesNow()) {
    const p = spot(b);
    if (p.x < 6 || p.y < 6 || p.x > width - 6 || p.y > height - 6) continue;
    if (b.star) {
      const r = markSize(b.mag), a = markAlpha(b.mag);
      g.strokeStyle = `rgba(215,232,255,${a * .55})`; g.lineWidth = .7;
      g.beginPath(); g.moveTo(p.x - r * 2.2, p.y); g.lineTo(p.x + r * 2.2, p.y); g.moveTo(p.x, p.y - r * 2.2); g.lineTo(p.x, p.y + r * 2.2); g.stroke();
      g.fillStyle = `rgba(235,244,255,${a})`; g.beginPath(); g.arc(p.x, p.y, r * .75, 0, 2 * Math.PI); g.fill();
      if (b.mag < 1.5) text(b.name, p.x, p.y, "rgba(170,190,215,.55)");
    } else if (b.name === "Sun") {
      const radius = Math.min(width, height) * .38, power = .85 + .15 * (1 - p.z) / 2;
      const glow = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, radius);
      glow.addColorStop(0, `rgba(255,244,214,${.95 * power})`); glow.addColorStop(.12, `rgba(255,222,150,${.6 * power})`); glow.addColorStop(.35, `rgba(255,175,95,${.2 * power})`); glow.addColorStop(1, "rgba(255,140,60,0)");
      g.fillStyle = glow; g.fillRect(p.x - radius, p.y - radius, radius * 2, radius * 2);
      g.fillStyle = "#fffaf0"; g.beginPath(); g.arc(p.x, p.y, 6, 0, 2 * Math.PI); g.fill();
      text("Sun", p.x + 3, p.y, "rgba(255,235,190,.95)");
    } else if (b.name === "Moon") {
      const r = 6.5;
      g.fillStyle = "#1b2636"; g.beginPath(); g.arc(p.x, p.y, r, 0, 2 * Math.PI); g.fill();
      // Lit part: a half disc on the lit side plus or minus an ellipse for the terminator.
      const k = 1 - 2 * b.lit, side = b.waxing ? 1 : -1;
      g.fillStyle = "#e9edf2"; g.beginPath();
      g.arc(p.x, p.y, r, -Math.PI / 2, Math.PI / 2, side < 0);
      g.ellipse(p.x, p.y, Math.abs(k) * r, r, 0, Math.PI / 2, -Math.PI / 2, (k > 0) === (side > 0));
      g.fill();
      text(`Moon ${Math.round(b.lit * 100)}%`, p.x, p.y, "rgba(225,232,242,.85)");
    } else {
      const col = PLANET_LOOK[b.name], r = markSize(b.mag) * .8;
      const halo = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 4);
      halo.addColorStop(0, col + "99"); halo.addColorStop(1, col + "00");
      g.fillStyle = halo; g.fillRect(p.x - r * 4, p.y - r * 4, r * 8, r * 8);
      g.fillStyle = col; g.beginPath(); g.arc(p.x, p.y, r, 0, 2 * Math.PI); g.fill();
      text(b.name, p.x, p.y, col + "cc");
    }
  }
}

let baseCv = null, baseKey = "";
function drawBase(g, proj, turning) {
  const path = d3.geoPath(proj, g);
  const fill = (shape, color) => { g.beginPath(); path(shape); g.fillStyle = color; g.fill(); };
  const stroke = (shape, color, w) => { g.beginPath(); path(shape); g.strokeStyle = color; g.lineWidth = w; g.stroke(); };
  const globe3d = state.view === "3d", R = proj.scale(), [gcx, gcy] = proj.translate();
  if (globe3d) {
    drawSky(g, proj, R, gcx, gcy);
    // Atmosphere: a soft halo just outside the edge, drawn first so the globe sits in front of it.
    const w = Math.min(R * .12, 26), halo = g.createRadialGradient(gcx, gcy, R, gcx, gcy, R + w);
    halo.addColorStop(0, "rgba(94,200,255,.55)");
    halo.addColorStop(.3, "rgba(56,150,255,.2)");
    halo.addColorStop(1, "rgba(56,150,255,0)");
    g.fillStyle = halo;
    g.beginPath(); g.arc(gcx, gcy, R + w, 0, 2 * Math.PI); g.fill();
  }
  fill({ type: "Sphere" }, "#0f1a27");
  stroke(d3.geoGraticule10(), "#1a2838", 0.5);
  const moving = (performance.now() < movingUntil || turning) && coarse;
  const shape = moving ? coarse : land, lines = moving ? coarseBorders : borders;
  if (shape) {
    fill(shape, "#25364a");
    if (LAYERS.snow.on) paintSnow(g, proj, shape, path, globe3d);
    if (lines) stroke(lines, "#3b5069", 0.6);
  }
  if (LAYERS.night.on) fill(d3.geoCircle().center(antisolar(new Date())).radius(90)(), "rgba(0,0,0,.35)");
  const aurora = LAYERS.aurora.on && (state.data.spaceweather?.items || []).find((i) => i.kind === "aurora");
  if (aurora) {
    // Forecast probability in 1 degree cells, in four shades of green.
    const side = Math.max(2.2, proj.scale() * RAD * 1.1), shades = [0, 1, 2, 3].map(() => new Path2D());
    for (const [lon, lat, v] of aurora.points) {
      if (globe3d && d3.geoDistance([lon, lat], center) >= Math.PI / 2) continue;
      const q = proj([lon, lat]);
      if (!q || q[0] < -20 || q[1] < -20 || q[0] > width + 20 || q[1] > height + 20) continue;
      shades[v >= 60 ? 3 : v >= 35 ? 2 : v >= 20 ? 1 : 0].rect(q[0] - side / 2, q[1] - side / 2, side, side);
    }
    shades.forEach((path, n) => { g.fillStyle = `rgba(91,227,125,${[.12, .22, .36, .55][n]})`; g.fill(path); });
  }
  if (globe3d) {
    // Light grazing the limb, and a bright rim with a glow.
    const rim = g.createRadialGradient(gcx, gcy, R * .78, gcx, gcy, R);
    rim.addColorStop(0, "rgba(94,200,255,0)");
    rim.addColorStop(1, "rgba(94,200,255,.2)");
    g.fillStyle = rim;
    g.beginPath(); g.arc(gcx, gcy, R, 0, 2 * Math.PI); g.fill();
    g.save();
    g.shadowColor = "rgba(94,200,255,.9)"; g.shadowBlur = 14;
    g.strokeStyle = "rgba(150,220,255,.85)"; g.lineWidth = 1.4;
    g.beginPath(); g.arc(gcx, gcy, R, 0, 2 * Math.PI); g.stroke();
    g.restore();
  } else stroke({ type: "Sphere" }, "#35495f", 1);
}

// One soft glow per colour and size, drawn once and stamped for every light.
const sprites = new Map();
function glowSprite(key, radius, strength) {
  const id = key + "|" + Math.round(radius * 2) + "|" + Math.round(strength * 100);
  let c = sprites.get(id);
  if (!c) {
    const ratio = window.devicePixelRatio || 1, size = Math.ceil(radius * 2 * ratio);
    c = document.createElement("canvas"); c.width = c.height = size;
    const g = c.getContext("2d"), m = size / 2, grad = g.createRadialGradient(m, m, 0, m, m, m);
    grad.addColorStop(0, `rgba(${LIGHT[key]},${.62 * strength})`);
    grad.addColorStop(.35, `rgba(${LIGHT[key]},${.2 * strength})`);
    grad.addColorStop(1, `rgba(${LIGHT[key]},0)`);
    g.fillStyle = grad; g.fillRect(0, 0, size, size);
    sprites.set(id, c);
  }
  return c;
}

// Snowfall: the land itself turns white-blue where it is snowing. Soft patches around each snowing grid cell,
// clipped to the coastline so nothing spills into the sea.
function paintSnow(g, proj, shape, path, globe3d) {
  const cells = visible("snow");
  if (!cells.length) return;
  const reach = Math.max(6, proj.scale() * .062);
  g.save();
  g.beginPath(); path(shape); g.clip();
  for (const cell of cells) {
    if (globe3d && d3.geoDistance([cell.lon, cell.lat], center) >= Math.PI / 2 + .05) continue;
    const p = proj([cell.lon, cell.lat]);
    if (!p || p[0] < -reach || p[1] < -reach || p[0] > width + reach || p[1] > height + reach) continue;
    const power = Math.min(1, .55 + cell.s * .9), gr = g.createRadialGradient(p[0], p[1], 0, p[0], p[1], reach);
    gr.addColorStop(0, `rgba(236,246,255,${.82 * power})`); gr.addColorStop(.55, `rgba(222,238,255,${.55 * power})`); gr.addColorStop(1, "rgba(215,235,255,0)");
    g.fillStyle = gr; g.fillRect(p[0] - reach, p[1] - reach, reach * 2, reach * 2);
  }
  g.restore();
}
// The patches themselves are in the base layer; this only makes each snowing cell hoverable.
function drawSnow(proj, surface) {
  for (const cell of visible("snow")) {
    const p = surface(cell);
    if (p && p.x > -20 && p.y > -20 && p.x < width + 20 && p.y < height + 20) dots.push({ x: p.x, y: p.y, r: Math.max(6, proj.scale() * .03), key: "snow", item: cell });
  }
}

function draw() {
  frame = 0;
  if (!width || !height) return;
  const proj = projection();
  const ratio = window.devicePixelRatio || 1;
  const turning = spinning();
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  // The sky, globe, land and rim change only when the view does, so they are drawn once and reused
  // while only the lights and their ripples move. While the globe turns they are redrawn each frame, from the light outline.
  const key = [state.view, center[0], center[1], zoom, width, height, ratio, !!land, !!coarse, LAYERS.night.on, LAYERS.aurora.on, LAYERS.snow.on, state.data.snow?.fetched_at, LAYERS.nav.on || LAYERS.geo.on, state.data.spaceweather?.fetched_at, turning, performance.now() < movingUntil, Math.floor(Date.now() / 60000)].join("|");
  if (key !== baseKey || !baseCv) {
    if (!baseCv) baseCv = document.createElement("canvas");
    if (baseCv.width !== canvas.width || baseCv.height !== canvas.height) { baseCv.width = canvas.width; baseCv.height = canvas.height; }
    const g = baseCv.getContext("2d");
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    drawBase(g, proj, turning);
    baseKey = key;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(baseCv, 0, 0);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

  dots = [];
  const facing = (lonlat) => state.view === "2d" || d3.geoDistance(lonlat, center) < Math.PI / 2;
  const onScreen = (x, y) => x > -20 && y > -20 && x < width + 20 && y < height + 20;
  const sky = makeSky(proj);
  const lit = [];
  // Many small points first (so a click prefers the events drawn over them): data centers, fire hotspots, aircraft, satellites.
  const squares = (key, list, side, alpha, project) => {
    const path = new Path2D();
    for (const entry of list) {
      const p = project(entry);
      if (!p || !p.seen || !onScreen(p.x, p.y)) continue;
      path.rect(p.x - side / 2, p.y - side / 2, side, side);
      dots.push({ x: p.x, y: p.y, r: Math.max(3, side), key, item: entry.it ? entry : entry.a || entry });
    }
    ctx.fillStyle = CORE[key]; ctx.globalAlpha = alpha; ctx.fill(path); ctx.globalAlpha = 1;
  };
  const surface = (e) => { if (!facing([e.lon, e.lat])) return null; const p = proj([e.lon, e.lat]); return p && { x: p[0], y: p[1], seen: true }; };
  if (LAYERS.datacenters.on) squares("datacenters", visible("datacenters"), 2, .75, surface);
  if (LAYERS.hotspots.on) {
    const hot = visible("hotspots");
    for (const [lo, hi, a] of [[0, 20, .4], [20, 100, .65], [100, Infinity, .95]]) {
      squares("hotspots", hot.filter((h) => h.frp >= lo && h.frp < hi), 2.6, a, surface);
    }
  }
  if (LAYERS.snow.on) drawSnow(proj, surface);
  if (LAYERS.aircraft.on) squares("aircraft", aircraftNow(), 1.8, .8, (e) => sky(e.lon, e.lat, 10));
  for (const key of ["starlink", "geo", "nav", "satsci"]) if (LAYERS[key].on) drawGroup(key, sky);
  // Events: a glowing light each, bigger earthquakes a little larger.
  for (const key of ["wildfires", "natural", "storms", "volcanoes", "quakes", "outbreaks"]) {
    if (!LAYERS[key].on) continue;
    for (const item of visible(key)) {
      if (key === "natural" && item.track && item.track.length > 1) {
        ctx.beginPath(); d3.geoPath(proj, ctx)({ type: "LineString", coordinates: item.track });
        ctx.strokeStyle = "rgba(255,180,84,.55)"; ctx.lineWidth = 1.2; ctx.stroke();
      }
      let n = 0;
      for (const lonlat of places(key, item)) {
        if (!facing(lonlat)) continue;
        const [x, y] = proj(lonlat);
        if (!onScreen(x, y)) continue;
        const k = key === "quakes" ? Math.max(.8, Math.min(2, .8 + (item.mag - 2.5) * .3)) : 1;
        lit.push([x, y, key, String(item.id ?? item.title) + ":" + n++, k]);
        dots.push({ x, y, r: 4.5 * Math.sqrt(k), key, item });
      }
    }
  }
  // Night-time city lights: a soft glow that adds up where lights overlap, with a bright core.
  // Zoomed out the lights are small and faint, so each one can still be told apart; zooming in lets them bloom.
  const bloom = Math.max(0, Math.min(1, (zoom - 1) / 3)), GLOW_R = 9 + (GLOW_MAX - 9) * bloom, strength = .85 + .15 * bloom;
  ctx.globalCompositeOperation = "lighter";
  for (const [x, y, type, , k] of lit) {
    const r = GLOW_R * k, sprite = glowSprite(type, r, strength);
    ctx.drawImage(sprite, x - r, y - r, r * 2, r * 2);
  }
  if (motion.ripples) {
    // Two rings per light, each starting at its own moment, spreading and fading.
    ctx.lineWidth = 1;
    const reach = 11 + 12 * bloom;
    for (const [x, y, type, id, k] of lit) {
      const base = motion.t / 1000 / RIPPLE_S + phaseOf(id);
      for (let j = 0; j < 2; j++) {
        const ph = (base + j / 2) % 1, e = 1 - Math.pow(1 - ph, 2);
        ctx.strokeStyle = `rgba(${LIGHT[type]},${.55 * (1 - ph) * (1 - ph) * strength})`;
        ctx.beginPath(); ctx.arc(x, y, (2.5 + reach * e) * Math.sqrt(k), 0, 2 * Math.PI); ctx.stroke();
      }
    }
  }
  ctx.globalCompositeOperation = "source-over";
  for (const [x, y, type, id, k] of lit) {
    const pulse = motion.ripples ? 1 + .14 * Math.sin(motion.t / 1000 * 2 * Math.PI / RIPPLE_S * 2 + phaseOf(id) * 6.283) : 1;
    ctx.beginPath();
    ctx.arc(x, y, 2.3 * pulse * Math.sqrt(k), 0, 2 * Math.PI);
    ctx.fillStyle = CORE[type];
    ctx.fill();
  }
  drawAmbient(sky, proj, facing);
  if (LAYERS.stations.on) drawStations(sky);
  const sel = state.selected && dots.find((d) => d.item === state.selected);
  if (sel) {
    ctx.beginPath();
    ctx.arc(sel.x, sel.y, sel.r + 4, 0, 2 * Math.PI);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}


// ---------- ambient connections and new-event ripples ----------
// A calm "live" layer: thin arcs run from the strongest recent quake to the three nearest big cities and to the point
// under the ISS, and a ring spreads where a new event has just arrived. It adds no data of its own.
const CITIES = [["Tokyo", 35.7, 139.7], ["Delhi", 28.6, 77.2], ["Shanghai", 31.2, 121.5], ["Sao Paulo", -23.6, -46.6], ["Mexico City", 19.4, -99.1],
  ["Cairo", 30.0, 31.2], ["Mumbai", 19.1, 72.9], ["Beijing", 39.9, 116.4], ["Dhaka", 23.8, 90.4], ["New York", 40.7, -74.0], ["Karachi", 24.9, 67.0],
  ["Istanbul", 41.0, 29.0], ["Lagos", 6.5, 3.4], ["Manila", 14.6, 121.0], ["Jakarta", -6.2, 106.8], ["Los Angeles", 34.1, -118.2], ["Moscow", 55.8, 37.6],
  ["London", 51.5, -.1], ["Paris", 48.9, 2.4], ["Lima", -12.0, -77.0], ["Bogota", 4.7, -74.1], ["Santiago", -33.4, -70.7], ["Sydney", -33.9, 151.2],
  ["Auckland", -36.8, 174.8], ["Johannesburg", -26.2, 28.0], ["Nairobi", -1.3, 36.8], ["Tehran", 35.7, 51.4], ["Bangkok", 13.8, 100.5], ["Seoul", 37.6, 127.0],
  ["Taipei", 25.0, 121.6], ["Anchorage", 61.2, -149.9], ["Honolulu", 21.3, -157.9], ["Vancouver", 49.3, -123.1], ["San Francisco", 37.8, -122.4],
  ["Reykjavik", 64.1, -21.9], ["Rome", 41.9, 12.5], ["Madrid", 40.4, -3.7], ["Berlin", 52.5, 13.4], ["Athens", 38.0, 23.7], ["Kathmandu", 27.7, 85.3],
  ["Singapore", 1.35, 103.8], ["Perth", -32.0, 115.9], ["Wellington", -41.3, 174.8], ["Port Moresby", -9.4, 147.2], ["Suva", -18.1, 178.4],
  ["Lisbon", 38.7, -9.1], ["Cape Town", -33.9, 18.4], ["Addis Ababa", 9.0, 38.7], ["Buenos Aires", -34.6, -58.4], ["Houston", 29.8, -95.4]];
const ambient = { seen: {}, ripples: [], origin: null, originId: "", arcs: [] };
function ambientOrigin() {
  const quakes = visible("quakes");
  if (!quakes.length) { ambient.origin = null; ambient.originId = ""; return null; }
  const big = quakes.reduce((m, q) => (q.mag > m.mag ? q : m)), id = String(big.id ?? big.title);
  if (id !== ambient.originId) {
    ambient.originId = id; ambient.origin = big;
    ambient.arcs = CITIES.map(([name, lat, lon]) => ({ name, to: [lon, lat], d: d3.geoDistance([big.lon, big.lat], [lon, lat]) }))
      .sort((x, y) => x.d - y.d).slice(0, 3);
  }
  return ambient.origin;
}
function arcPoints(from, to, sky, proj) {
  const interp = d3.geoInterpolate(from, to), dist = d3.geoDistance(from, to), pts = [];
  const lift = Math.min(.32, .04 + dist * .3);
  for (let i = 0; i <= 28; i++) {
    const t = i / 28, [lon, lat] = interp(t), bump = Math.sin(Math.PI * t);
    if (state.view === "2d") {
      const p = proj([lon, lat]);
      pts.push(p ? { x: p[0], y: p[1] - bump * Math.min(70, dist * proj.scale() * .3), vis: true } : null);
    } else {
      const s = sky(lon, lat, 0, lift * bump);
      pts.push({ x: s.x, y: s.y, vis: s.seen });
    }
  }
  return pts;
}
function drawAmbient(sky, proj, facing) {
  const now = performance.now(), live = motion.ripples;
  const origin = ambientOrigin();
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  if (origin) {
    const iss = sats.by.stations.find((s) => s.it.n === "ISS (ZARYA)");
    const from = [origin.lon, origin.lat];
    const lines = ambient.arcs.map((c) => ({ to: c.to, label: c.name, rgb: "255,165,135", a: .3 }));
    if (iss && isFinite(iss.lon)) lines.push({ to: [iss.lon, iss.lat], label: "ISS", rgb: "160,215,255", a: .24 });
    lines.forEach((ln, n) => {
      const pts = arcPoints(from, ln.to, sky, proj);
      const run = (pen) => {
        let open = false;
        ctx.beginPath();
        pts.forEach((p, i) => {
          const gap = !p || !p.vis || (i && pts[i - 1] && Math.abs(p.x - pts[i - 1].x) > width / 2);
          if (gap) { open = false; return; }
          if (!open) { ctx.moveTo(p.x, p.y); open = true; } else ctx.lineTo(p.x, p.y);
        });
        pen();
      };
      ctx.lineWidth = .8; ctx.setLineDash([]); ctx.strokeStyle = `rgba(${ln.rgb},${ln.a * .6})`;
      run(() => ctx.stroke());
      if (live) {
        ctx.lineWidth = 1.1; ctx.setLineDash([3, 9]); ctx.lineDashOffset = -motion.t / 45; ctx.strokeStyle = `rgba(${ln.rgb},${ln.a * 2})`;
        run(() => ctx.stroke());
        ctx.setLineDash([]);
        const tt = ((motion.t / 3400) + n * .27) % 1, p = pts[Math.round(tt * 28)];
        if (p && p.vis) { ctx.fillStyle = `rgba(${ln.rgb},.85)`; ctx.beginPath(); ctx.arc(p.x, p.y, 1.8, 0, 2 * Math.PI); ctx.fill(); }
      }
      const end = pts[28];
      if (end && end.vis) {
        ctx.fillStyle = `rgba(${ln.rgb},.8)`; ctx.beginPath(); ctx.arc(end.x, end.y, 1.7, 0, 2 * Math.PI); ctx.fill();
        if (zoom >= 1.4 || state.view === "2d") {
          ctx.globalCompositeOperation = "source-over";
          ctx.font = "9px system-ui, sans-serif"; ctx.textBaseline = "middle"; ctx.fillStyle = `rgba(${ln.rgb},.8)`;
          ctx.fillText(ln.label, end.x + 5, end.y); ctx.globalCompositeOperation = "lighter";
        }
      }
    });
    ctx.setLineDash([]);
    // A slow ring from the strongest quake, where the arcs start.
    if (live && facing(from)) {
      const p = proj(from);
      if (p) for (let j = 0; j < 2; j++) {
        const ph = ((now / 2600) + j / 2) % 1;
        ctx.strokeStyle = `rgba(255,130,110,${.5 * (1 - ph)})`; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(p[0], p[1], 5 + 30 * ph, 0, 2 * Math.PI); ctx.stroke();
      }
    }
  }
  // Rings where a new event has just arrived.
  ambient.ripples = ambient.ripples.filter((r) => now - r.t0 < 4200);
  if (live) for (const r of ambient.ripples) {
    if (!facing([r.lon, r.lat])) continue;
    const p = proj([r.lon, r.lat]);
    if (!p) continue;
    const age = (now - r.t0) / 4200;
    for (let j = 0; j < 3; j++) {
      const ph = age - j * .14;
      if (ph <= 0 || ph >= 1) continue;
      ctx.strokeStyle = `rgba(${LIGHT[r.key] || "255,255,255"},${.85 * (1 - ph) * (1 - ph)})`; ctx.lineWidth = 1.6 - ph;
      ctx.beginPath(); ctx.arc(p[0], p[1], 4 + 58 * (1 - Math.pow(1 - ph, 2)), 0, 2 * Math.PI); ctx.stroke();
    }
  }
  ctx.restore();
}
// Called after every data refresh: ring any event that was not there last time and happened in the past 45 minutes.
function noteNew() {
  for (const key of ["quakes", "natural", "outbreaks", "storms", "volcanoes", "wildfires"]) {
    const layer = LAYERS[key];
    let items = state.data[srcOf(key)]?.items || [];
    if (layer?.pick) items = items.filter(layer.pick);
    const prev = ambient.seen[key], ids = new Set(items.map((i) => String(i.id ?? i.title)));
    if (prev) {
      let n = 0;
      for (const it of items) {
        if (prev.has(String(it.id ?? it.title)) || n >= 8) continue;
        if (!it.time || Date.now() - Date.parse(it.time) > 45 * 60000) continue;
        const where = places(key, it)[0];
        if (where) { ambient.ripples.push({ lon: where[0], lat: where[1], t0: performance.now(), key }); n++; }
      }
    }
    ambient.seen[key] = ids;
  }
}

// The look of the satellites follows PhinD: closed orbit rings that float above the globe (brighter in front, fainter behind),
// a glow and a small drawn spacecraft on each, and one label per group.
const CRAFT = { "ISS (ZARYA)": { label: "ISS", kind: "iss", rgb: "190,230,255" },
  "CSS (TIANHE)": { label: "Tiangong", kind: "tiangong", rgb: "255,214,150" },
  HST: { label: "Hubble", kind: "hubble", rgb: "190,255,210" } };
const GROUPS = { starlink: { label: "Starlink", rgb: "205,215,255", a: .2 },
  nav: { label: "Navigation", rgb: "255,235,160", a: .2, kind: "sat" },
  satsci: { label: "Weather and science", rgb: "255,190,205", a: .22, kind: "sat" },
  geo: { label: "Geostationary belt", rgb: "230,190,255", a: .3, kind: "dot" } };

function drawSprite(kind, ang, rgb) {
  ctx.rotate(ang);
  if (kind === "iss") {            // a body along the direction of travel, a truss across it, two pairs of solar wings
    ctx.fillStyle = "#e8eef5"; ctx.fillRect(-5, -1.2, 10, 2.4);
    ctx.fillStyle = "#b8c4d2"; ctx.fillRect(-1.2, -8, 2.4, 16);
    ctx.fillStyle = "#4a90d9"; ctx.strokeStyle = "#cfe3f7"; ctx.lineWidth = .4;
    for (const sx of [-3.4, 2.2]) for (const sy of [-1, 1]) {
      const y0 = sy > 0 ? 2.2 : -8;
      ctx.fillRect(sx, y0, 1.2, 5.8); ctx.strokeRect(sx, y0, 1.2, 5.8);
    }
  } else if (kind === "tiangong") { // a T of modules with large gold wings
    ctx.fillStyle = "#f2e6d0"; ctx.fillRect(-5, -1.1, 10, 2.2); ctx.fillRect(-1, -3, 2, 6);
    ctx.fillStyle = "#d9a441"; ctx.strokeStyle = "#ffe2a8"; ctx.lineWidth = .4;
    for (const sx of [-4.6, 3.2]) for (const sy of [-1, 1]) {
      const y0 = sy > 0 ? 1.4 : -7.4;
      ctx.fillRect(sx, y0, 1.4, 6); ctx.strokeRect(sx, y0, 1.4, 6);
    }
  } else if (kind === "hubble") {  // a tube with two wings
    ctx.fillStyle = "#cfd8e2"; ctx.fillRect(-4.5, -1.8, 9, 3.6);
    ctx.fillStyle = "#58606a"; ctx.fillRect(3.4, -1.8, 1.1, 3.6);
    ctx.fillStyle = "#4a90d9"; ctx.strokeStyle = "#cfe3f7"; ctx.lineWidth = .4;
    for (const sy of [-1, 1]) { const y0 = sy > 0 ? 1.8 : -6.4; ctx.fillRect(-2, y0, 1.8, 4.6); ctx.strokeRect(-2, y0, 1.8, 4.6); }
  } else if (kind === "sat") {     // a box with two panels
    ctx.fillStyle = "#d5dbe3"; ctx.fillRect(-1.6, -1.6, 3.2, 3.2);
    ctx.fillStyle = "#4a90d9";
    ctx.fillRect(-1, -6, 2, 4); ctx.fillRect(-1, 2, 2, 4);
  } else {                          // a speck with a panel
    ctx.fillStyle = `rgb(${rgb})`; ctx.fillRect(-1.1, -.7, 2.2, 1.4);
    ctx.fillStyle = "rgba(120,170,255,.9)"; ctx.fillRect(-.4, -2.6, .8, 5.2);
  }
}
const SPRITE_SCALE = { iss: 1, tiangong: .95, hubble: .95, sat: .8, dot: 1 };

// One closed orbit, brighter where it is in front of the globe than where it passes behind.
function drawRing(sky, pts, h, rgb, a) {
  const q = pts.map(([lo, la]) => sky(lo, la, 0, h));
  ctx.lineWidth = .8; ctx.lineCap = "round";
  for (const front of [false, true]) {
    ctx.strokeStyle = `rgba(${rgb},${front ? a : a * .4})`;
    ctx.beginPath();
    let pen = false;
    for (const p of q) {
      if (!p.seen || p.front !== front) { pen = false; continue; }
      if (pen) ctx.lineTo(p.x, p.y); else { ctx.moveTo(p.x, p.y); pen = true; }
    }
    ctx.stroke();
  }
}

function labelAt(text, p, rgb, a) {
  ctx.font = "9px ui-monospace, Menlo, Consolas, monospace";
  const w = ctx.measureText(text).width, flip = p.x + 11 + w > width - 6;
  ctx.fillStyle = `rgba(${rgb},${a})`; ctx.fillText(text, Math.max(6, flip ? p.x - 11 - w : p.x + 11), p.y - 9);
}

// A sprite at a satellite, turned along its direction of flight, optionally with a glow.
function spriteAt(sky, s, kind, rgb, glowR, key) {
  const p = sky(s.lon, s.lat, s.alt);
  if (!p.seen || !(p.x > -20 && p.y > -20 && p.x < width + 20 && p.y < height + 20)) return null;
  const q = s.ahead ? sky(s.ahead[0], s.ahead[1], s.ahead[2], skyHeight(s.alt)) : null;
  const ang = q ? Math.atan2(q.y - p.y, q.x - p.x) : 0;
  if (glowR) {
    const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glowR);
    g.addColorStop(0, `rgba(${rgb},.35)`); g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g; ctx.fillRect(p.x - glowR, p.y - glowR, 2 * glowR, 2 * glowR);
  }
  ctx.save(); ctx.translate(p.x, p.y); ctx.scale(SPRITE_SCALE[kind], SPRITE_SCALE[kind]);
  drawSprite(kind, ang, rgb);
  ctx.restore();
  dots.push({ x: p.x, y: p.y, r: glowR ? 8 : 5, key, item: s });
  return p;
}

function drawStations(sky) {
  if (!LAYERS.stations.on) return;
  const gmst = satellite.gstime(new Date());
  ctx.save();
  for (const s of sats.by.stations) {
    if (!isFinite(s.lon)) continue;
    const craft = CRAFT[s.it.n];
    if (!craft) { spriteAt(sky, s, "dot", "190,230,255", 0, "stations"); continue; }
    if (state.view === "3d" && s.r) drawRing(sky, planeRing(s, gmst), skyHeight(s.alt), craft.rgb, .5);
    const p = spriteAt(sky, s, craft.kind, craft.rgb, 16, "stations");
    if (p) labelAt(craft.label, p, craft.rgb, .85);
  }
  ctx.restore();
}

// The big groups: faint rings for their main orbit planes, then the satellites themselves.
function drawGroup(key, sky) {
  const info = GROUPS[key], list = sats.by[key].filter((e) => isFinite(e.lon));
  if (!list.length) return;
  const gmst = satellite.gstime(new Date());
  ctx.save();
  if (state.view === "3d") {
    if (key === "geo") drawRing(sky, Array.from({ length: 161 }, (_, i) => [i * 360 / 160 - 180, 0]), skyHeight(35786), info.rgb, info.a);
    else for (const rep of ringReps(key)) drawRing(sky, planeRing(rep, gmst), skyHeight(rep.alt), info.rgb, info.a);
  }
  if (key === "starlink") {
    const path = new Path2D();
    for (const e of list) {
      const p = sky(e.lon, e.lat, e.alt);
      if (!p.seen || !(p.x > -20 && p.y > -20 && p.x < width + 20 && p.y < height + 20)) continue;
      path.rect(p.x - .85, p.y - .85, 1.7, 1.7);
      dots.push({ x: p.x, y: p.y, r: 3, key, item: e });
    }
    ctx.fillStyle = `rgb(${info.rgb})`; ctx.globalAlpha = .75; ctx.fill(path); ctx.globalAlpha = 1;
  } else {
    let first = null;
    for (const e of list) { const p = spriteAt(sky, e, info.kind, info.rgb, 0, key); if (p && !first) first = p; }
    if (first) labelAt(info.label, first, info.rgb, .6);
  }
  ctx.restore();
}

const redraw = () => { if (!frame) frame = requestAnimationFrame(draw); };

// One steady loop: turns the globe when it is left alone and keeps the ripples going.
const spinning = () => motion.spin && state.view === "3d" && zoom <= 2.2 && !state.selected
  && !motion.hovering && performance.now() > motion.idleAt && !pointers.size;
function loop(now) {
  requestAnimationFrame(loop);
  const dt = Math.min(now - (motion.last || now), 100);
  motion.last = now;
  if (document.hidden || !width) return;
  const turn = spinning();
  const live = satsOn();
  if (live) stepSats(6);
  if (!turn && !motion.ripples && !live) return;
  motion.t = now;
  if (turn) center = [((center[0] - SPIN_DEG_PER_S * dt / 1000 / Math.max(1, zoom) + 540) % 360) - 180, center[1]];
  // At rest only the ripples and satellites change, so 30 frames a second is plenty (once a second if motion is reduced).
  const every = turn || motion.ripples ? 32 : 1000;
  if (turn || now - (loop.drawn || 0) > every) { loop.drawn = now; if (!frame) draw(); }
}
requestAnimationFrame(loop);

// Draw a lighter outline during drag and zoom, then the detailed one once still.
function interact() {
  motion.idleAt = performance.now() + 2500;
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
  const layer = LAYERS[key];
  let items = state.data[srcOf(key)]?.items || [];
  if (layer?.pick) items = items.filter(layer.pick);
  if (!layer?.timed) return items;
  const since = Date.now() - state.days * 86400000;
  return items.filter((i) => Date.parse(i.time) >= since);
}

function places(key, item) {
  if (key !== "outbreaks") return item.lon == null ? [] : [[item.lon, item.lat]];
  return (item.countries || []).map((c) => centroids.get(c)).filter(Boolean);
}


// ---------- satellites and aircraft ----------

const RAD = Math.PI / 180;
const sats = { all: [], by: { stations: [], satsci: [], nav: [], geo: [], starlink: [] }, cursor: {}, doc: null };
const ommOf = (it) => ({ NORAD_CAT_ID: it.id, EPOCH: it.e, MEAN_MOTION: it.m, ECCENTRICITY: it.c, INCLINATION: it.i,
  RA_OF_ASC_NODE: it.r, ARG_OF_PERICENTER: it.a, MEAN_ANOMALY: it.o, BSTAR: it.b, MEAN_MOTION_DOT: it.d, MEAN_MOTION_DDOT: it.dd });

function initSats() {
  const doc = state.data.satellites;
  if (!doc || doc === sats.doc || typeof satellite === "undefined") return;
  sats.doc = doc;
  for (const k of Object.keys(sats.by)) sats.by[k] = [];
  for (const it of doc.items) {
    const layer = it.n === "HST" ? "stations" : SATCAT[it.g]; // Hubble rides with the stations
    if (layer) sats.by[layer].push({ it, small: layer !== "starlink", rec: null, lon: NaN, lat: NaN, alt: 0, vel: 0, });
  }
}

// Position of one satellite now, in degrees and kilometres. SGP4 drifts with the age of its elements, so old sets are skipped.
function place(s, date, gmst) {
  if (s.rec === null) {
    try { s.rec = satellite.json2satrec(ommOf(s.it)); } catch { s.rec = false; }
  }
  s.lon = NaN;
  if (!s.rec || date - Date.parse(s.it.e + "Z") > 21 * 86400000) return false;
  const p = satellite.propagate(s.rec, date);
  if (!p || !p.position || !p.velocity || !isFinite(p.position.x)) return false;
  const g = satellite.eciToGeodetic(p.position, gmst);
  s.lon = satellite.degreesLong(g.longitude); s.lat = satellite.degreesLat(g.latitude); s.alt = g.height;
  s.vel = Math.hypot(p.velocity.x, p.velocity.y, p.velocity.z);
  const { x, y, z } = p.position, v = p.velocity;
  s.r = [x, y, z]; s.v = [v.x, v.y, v.z];
  if (s.small) { // a point a little further along the orbit, to turn the sprite the way it is flying
    const a = satellite.eciToGeodetic({ x: x + v.x * 30, y: y + v.y * 30, z: z + v.z * 30 }, gmst);
    s.ahead = [satellite.degreesLong(a.longitude), satellite.degreesLat(a.latitude), a.height];
  }
  return isFinite(s.lon) && isFinite(s.lat);
}

// Spread the work over frames: stations every time, the big groups a slice at a time within a small time budget.
function stepSats(budgetMs) {
  if (typeof satellite === "undefined") return;
  const t0 = performance.now(), date = new Date(), gmst = satellite.gstime(date);
  for (const key of Object.keys(sats.by)) {
    if (!LAYERS[key].on) continue;
    const list = sats.by[key];
    if (key === "stations") { for (const s of list) place(s, date, gmst); continue; }
    let c = sats.cursor[key] || 0, n = 0;
    while (n < list.length && performance.now() - t0 < budgetMs) { place(list[c % list.length], date, gmst); c++; n++; }
    sats.cursor[key] = list.length ? c % list.length : 0;
  }
}
const satsOn = () => Object.keys(sats.by).some((k) => LAYERS[k].on);

// The orbit as a closed ring: the plane through the centre of the Earth that holds this satellite's position and velocity.
function planeRing(s, gmst) {
  const [x, y, z] = s.r, [vx, vy, vz] = s.v, rm = Math.hypot(x, y, z);
  const a = [x / rm, y / rm, z / rm];
  let n = [y * vz - z * vy, z * vx - x * vz, x * vy - y * vx];
  const nm = Math.hypot(...n); n = n.map((c) => c / nm);
  const b = [n[1] * a[2] - n[2] * a[1], n[2] * a[0] - n[0] * a[2], n[0] * a[1] - n[1] * a[0]];
  const pts = [];
  for (let i = 0; i <= 160; i++) {
    const t = i / 160 * 2 * Math.PI, c = Math.cos(t), d = Math.sin(t);
    const px = c * a[0] + d * b[0], py = c * a[1] + d * b[1], pz = c * a[2] + d * b[2];
    pts.push([((Math.atan2(py, px) - gmst) / RAD + 540) % 360 - 180, Math.asin(Math.max(-1, Math.min(1, pz))) / RAD]);
  }
  return pts;
}

// Which orbits to draw for a big group: satellites that share a tilt, a node and a height share a ring.
const RING_COUNT = { starlink: 14, nav: 14, satsci: 8 };
const ringCache = {};
function ringReps(key) {
  const c = ringCache[key];
  if (c && Date.now() - c.at < 20000) return c.list;
  const clusters = new Map();
  for (const s of sats.by[key]) {
    if (!s.r || !isFinite(s.lon)) continue;
    const [x, y, z] = s.r, [vx, vy, vz] = s.v;
    const n = [y * vz - z * vy, z * vx - x * vz, x * vy - y * vx], nm = Math.hypot(...n);
    const inc = Math.acos(n[2] / nm) / RAD, node = Math.atan2(n[0], -n[1]) / RAD;
    const id = [Math.round(inc / 3), Math.round(((node + 360) % 360) / 20) % 18, Math.round(s.alt / 200)].join();
    const e = clusters.get(id);
    if (e) e.count++; else clusters.set(id, { s, count: 1 });
  }
  const list = [...clusters.values()].sort((p, q) => q.count - p.count).slice(0, RING_COUNT[key] || 6).map((e) => e.s);
  ringCache[key] = { at: Date.now(), list };
  return list;
}

// How far above the surface an orbit is drawn, as a fraction of the globe's radius. Not to scale: real heights run
// from 400 km to 36,000 km, so they are placed on a log scale between a few fixed marks to keep every belt on screen.
const SKY_MARKS = [[250, .08], [420, .14], [550, .16], [700, .19], [2000, .23], [20200, .30], [35786, .40]];
function skyHeight(alt) {
  if (alt <= SKY_MARKS[0][0]) return SKY_MARKS[0][1] * Math.max(alt, 0) / SKY_MARKS[0][0];
  for (let i = 1; i < SKY_MARKS.length; i++) {
    const [a0, h0] = SKY_MARKS[i - 1], [a1, h1] = SKY_MARKS[i];
    if (alt <= a1) return h0 + (h1 - h0) * Math.log(alt / a0) / Math.log(a1 / a0);
  }
  return SKY_MARKS.at(-1)[1] + .1 * Math.log(alt / 35786); // beyond geostationary
}

// A point above the surface as a screen position. On the globe it is pushed out from the centre by its height.
function makeSky(proj) {
  if (state.view === "2d") return (lon, lat) => { const p = proj([lon, lat]); return p ? { x: p[0], y: p[1], seen: true, front: true } : null; };
  const R = proj.scale(), [cx, cy] = proj.translate(), l0 = center[0] * RAD, p0 = center[1] * RAD;
  const sp = Math.sin(p0), cp = Math.cos(p0);
  return (lon, lat, alt = 0, h = skyHeight(alt)) => {
    const la = lat * RAD, dl = lon * RAD - l0, k = 1 + h;
    const x = Math.cos(la) * Math.sin(dl), y = cp * Math.sin(la) - sp * Math.cos(la) * Math.cos(dl);
    const z = sp * Math.sin(la) + cp * Math.cos(la) * Math.cos(dl);
    // Hidden only while it is behind the globe's disc.
    return { x: cx + R * k * x, y: cy - R * k * y, front: z > 0, seen: z > 0 || Math.hypot(x, y) * k > 1 };
  };
}

// Aircraft: one snapshot an hour; each plane is moved along its heading by the time since the snapshot.
const air = { doc: null, at: 0, list: [] };
function aircraftNow() {
  const doc = state.data.aircraft, ms = Date.now();
  if (!doc || !doc.items.length) return [];
  if (air.doc === doc && ms - air.at < 10000) return air.list;
  air.doc = doc; air.at = ms;
  const dt = (ms - Date.parse(doc.fetched_at)) / 1000;
  if (!isFinite(dt) || dt > 7200) { air.list = []; return air.list; }
  air.list = doc.items.map((a) => {
    const d = a.v * Math.max(0, dt) / 6371000, th = a.t * RAD, p1 = a.y * RAD, l1 = a.x * RAD;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(th));
    const l2 = l1 + Math.atan2(Math.sin(th) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
    return { a, lon: ((l2 / RAD + 540) % 360) - 180, lat: p2 / RAD };
  });
  return air.list;
}

// ---------- interaction ----------

function shift(dx, dy) {
  const k = 180 / (Math.PI * projection().scale());
  const lon = ((center[0] - dx * k + 540) % 360) - 180;
  const lat = Math.max(-85, Math.min(85, center[1] + dy * k));
  center = [lon, lat];
}
function move(dx, dy) { shift(dx, dy); interact(); }

// Zoom about a screen point: the place under the cursor stays under it while the globe turns.
// With no point, or a point off the globe, it zooms about the middle of the view.
function setZoom(z, at) {
  const next = Math.max(0.7, Math.min(30, z));
  let anchor = null;
  if (at && next !== zoom) {
    const g = projection().invert(at);
    const back = g && isFinite(g[0]) && isFinite(g[1]) ? projection()(g) : null;
    if (back && Math.hypot(back[0] - at[0], back[1] - at[1]) < 1.5) anchor = g;
  }
  zoom = next;
  if (anchor) {
    // Solve for the view centre that puts the anchor back under the cursor (Newton, numerical Jacobian).
    const at0 = () => { const p = projection()(anchor); return p && isFinite(p[0]) && isFinite(p[1]) ? p : null; };
    for (let i = 0; i < 12; i++) {
      const p = at0();
      if (!p) break;
      const rx = at[0] - p[0], ry = at[1] - p[1];
      if (Math.hypot(rx, ry) < 0.05) break;
      const keep = center, h = 0.05;
      center = [keep[0] + h, keep[1]]; const pa = at0();
      center = [keep[0], keep[1] + h]; const pb = at0();
      center = keep;
      if (!pa || !pb) break;
      const a11 = (pa[0] - p[0]) / h, a21 = (pa[1] - p[1]) / h, a12 = (pb[0] - p[0]) / h, a22 = (pb[1] - p[1]) / h;
      const det = a11 * a22 - a12 * a21;
      if (Math.abs(det) < 1e-9) break;
      const dl = (rx * a22 - ry * a12) / det, dp = (a11 * ry - a21 * rx) / det;
      center = [((keep[0] + dl + 540) % 360) - 180, Math.max(-85, Math.min(85, keep[1] + dp))];
    }
  }
  interact();
}

const pointers = new Map();
let pinch = 0, travelled = 0;
const local = (e) => { const b = canvas.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
const hit = ([x, y]) => {
  for (let i = dots.length - 1; i >= 0; i--) {
    const d = dots[i], reach = Math.max(8, d.r + 2), dx = d.x - x, dy = d.y - y;
    if (dx * dx + dy * dy <= reach * reach) return d;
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
  if (!before) {
    const dot = hit(now);
    canvas.style.cursor = dot ? "pointer" : "";
    motion.hovering = !!dot;
    return showTip(dot, now);
  }
  pointers.set(e.pointerId, now);
  hideTip();
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (pinch) setZoom(zoom * d / pinch, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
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
  if (found) { state.tab = found.key === "stations" ? "space" : EVENT_KEYS.includes(found.key) ? "events" : state.tab; renderFeed(); }
  redraw();
}
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
canvas.addEventListener("pointerleave", () => { hideTipSoon(); if (!tip.matches(":hover")) motion.hovering = false; });
canvas.addEventListener("wheel", (e) => { e.preventDefault(); setZoom(zoom * Math.exp(-e.deltaY * 0.0015), local(e)); }, { passive: false });
canvas.addEventListener("keydown", (e) => {
  const step = 40;
  const actions = {
    ArrowLeft: () => move(step, 0), ArrowRight: () => move(-step, 0),
    ArrowUp: () => move(0, step), ArrowDown: () => move(0, -step),
    "+": () => setZoom(zoom * 1.3), "=": () => setZoom(zoom * 1.3), "-": () => setZoom(zoom / 1.3),
  };
  if (actions[e.key]) { e.preventDefault(); actions[e.key](); }
});

// Hover card: stays open while the pointer is on it, so its link can be clicked.
let tipTimer = 0, tipItem = null;
function hideTip() { clearTimeout(tipTimer); tip.hidden = true; tipItem = null; }
function hideTipSoon() { clearTimeout(tipTimer); tipTimer = setTimeout(() => { if (!tip.matches(":hover")) hideTip(); }, 300); }
tip.addEventListener("pointerenter", () => { clearTimeout(tipTimer); motion.hovering = true; });
tip.addEventListener("pointerleave", () => { motion.hovering = false; hideTipSoon(); });
const n2yo = (id) => `https://www.n2yo.com/satellite/?s=${id}`;
const plural = (n, word) => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;
// What the hover card says about a marker.
function describe({ key, item }) {
  if (LAYERS[key]?.sat) {
    return { title: item.it.n, url: n2yo(item.it.id),
      meta: [GROUP_LABEL[item.it.g], `${Math.round(item.alt)} km up`, `${item.vel.toFixed(2)} km/s`].join(" · ") };
  }
  if (key === "hotspots") return { title: "Fire hotspots", url: "", meta: `NASA FIRMS · ${plural(item.n, "detection")} in this half-degree cell · strongest ${item.frp} MW` };
  if (key === "snow") return { title: "Snowfall", url: "", meta: `Open-Meteo · about ${item.s} cm of snowfall in the latest model step` + (item.t == null ? "" : ` · ${item.t}°C`) + " · model value for a 4° grid cell" };
  if (key === "aircraft") return { title: item.c || item.i, url: "", meta: "OpenSky · estimated position from the hourly snapshot" };
  const note = item.note || item.category || (item.alert ? `${item.alert} alert` + (item.country ? ` · ${item.country}` : "") : "");
  return { title: item.title, url: item.url, meta: [srcName(key) || "OpenStreetMap", note, item.time && ago(item.time)].filter(Boolean).join(" · ") };
}

function showTip(dot, [x, y]) {
  if (!dot) { hideTipSoon(); return; }
  clearTimeout(tipTimer);
  const { item } = dot, info = describe(dot);
  if (tipItem !== item || LAYERS[dot.key]?.sat) {
    tipItem = item;
    const kids = [el("strong", info.title), el("div", info.meta, { class: "meta" })];
    if (info.url && /^https?:\/\//.test(info.url)) {
      kids.push(el("a", "Open source \u2197", { href: info.url, target: "_blank", rel: "noopener noreferrer" }));
    }
    tip.replaceChildren(...kids);
  }
  tip.hidden = false;
  // Placed right beside the dot, so the pointer can move onto the card without a gap.
  const gap = dot.r + 3, w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = Math.max(0, x + gap + w > width - 4 ? x - gap - w : x + gap) + "px";
  tip.style.top = Math.max(0, Math.min(y - 10, height - h - 4)) + "px";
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

function layerCount(key) {
  const layer = LAYERS[key];
  if (layer.sat) return sats.by[key].length;
  if (key === "aircraft") return aircraftNow().length;
  return key === "night" || key === "aurora" ? null : visible(key).length;
}

const LAYER_INFO = {
  quakes: "Earthquakes of magnitude 2.5 and above, from the USGS feed.",
  natural: "Open natural events such as storms, floods, volcanoes and wildfires, tracked by NASA.",
  outbreaks: "Disease outbreak news published by the World Health Organization.",
  storms: "Tropical cyclones from the Global Disaster Alert and Coordination System.",
  volcanoes: "Volcanic eruption alerts from the Global Disaster Alert and Coordination System.",
  wildfires: "Large wildfire alerts from the Global Disaster Alert and Coordination System.",
  snow: "Where it is snowing now: land turns white where the model shows snowfall, on a 4 degree grid excluding Antarctica. Not station measurements.",
  hotspots: "Heat detections from satellites, grouped into grid cells. Each is a likely fire, not a confirmed one.",
  stations: "The ISS, Tiangong and the Hubble Space Telescope, with their orbits. Orbit heights are not to scale.",
  satsci: "Weather, science and Earth observation satellites.",
  nav: "GPS, Galileo, GLONASS and BeiDou navigation satellites.",
  starlink: "The Starlink constellation. Positions are calculated in your browser from orbital elements.",
  geo: "Satellites in geostationary orbit, about 36,000 km up, which stay over one spot on Earth.",
  aurora: "Where the aurora may be visible, from the NOAA Ovation forecast.",
  aircraft: "Hourly snapshot from OpenSky. Planes are moved along their heading, so positions are estimates, not live.",
  datacenters: "Data center locations mapped by volunteers. Coverage is uneven, so this is not a full list.",
  night: "The night side of the Earth, calculated from the current position of the sun. No external source.",
};
function layerTip(key) {
  const src = srcName(key);
  return (LAYER_INFO[key] || "") + (src ? `\nSource: ${src}` : "");
}

function renderLayers() {
  const box = $("layers");
  let group = null;
  box.replaceChildren(...Object.entries(LAYERS).flatMap(([key, layer]) => {
    const label = el("label", null, { class: "layer" });
    const input = el("input", null, { type: "checkbox", id: "layer-" + key });
    input.checked = layer.on;
    input.addEventListener("change", () => {
      layer.on = input.checked;
      if (layer.sat) renderLayers();
      renderFeed(); redraw();
    });
    const dot = el("span", null, { class: "dot" });
    dot.style.background = layer.color;
    label.append(input, dot, el("span", layer.label));
    const count = layerCount(key);
    const stale = key === "aircraft" && count === 0 && state.data.aircraft?.items?.length;
    label.title = layerTip(key);
    if (stale) label.title = "The aircraft snapshot is more than two hours old, so the planes are hidden until the next update.\nSource: OpenSky";
    if (count != null) label.append(el("span", stale ? "old data" : count.toLocaleString("en"), { class: "n" }));
    const head = layer.group && layer.group !== group ? [el("h3", layer.group)] : [];
    group = layer.group || group;
    return [...head, label];
  }));
}

// Space tab: where the stations are now, then the sun's activity.
const kpWord = (kp) => kp >= 5 ? `storm level G${Math.min(5, Math.floor(kp) - 4)}` : kp >= 4 ? "active" : "quiet to unsettled";
const fmtPos = (lat, lon) => `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`;
function spaceRows() {
  const rows = [];
  for (const s of sats.by.stations) {
    if (!isFinite(s.lon)) continue;
    const major = CRAFT[s.it.n];
    rows.push({ key: "stations", order: major ? 0 : 1, item: { title: major ? `${s.it.n}` : s.it.n, url: n2yo(s.it.id), ref: s,
      note: `${Math.round(s.alt)} km up · ${s.vel.toFixed(2)} km/s · over ${fmtPos(s.lat, s.lon)}`, where: [s.lon, s.lat] } });
  }
  rows.sort((a, b) => a.order - b.order);
  const sw = state.data.spaceweather?.items || [];
  const kp = sw.filter((i) => i.kind === "kp").at(-1), scale = sw.find((i) => i.kind === "scale");
  const swUrl = "https://www.swpc.noaa.gov/";
  if (kp) rows.push({ key: "spaceweather", item: { title: `Geomagnetic activity Kp ${kp.value.toFixed(1)}: ${kpWord(kp.value)}`, url: swUrl, time: kp.time, note: "3-hour index, 0 to 9" } });
  if (scale) rows.push({ key: "spaceweather", item: { title: `NOAA scales now: radio blackout R${scale.R}, radiation storm S${scale.S}, geomagnetic storm G${scale.G}`, url: swUrl, note: "0 means none, 5 is extreme" } });
  for (const f of sw.filter((i) => i.kind === "flare").reverse()) {
    rows.push({ key: "spaceweather", item: { title: `Solar flare, class ${f.class}`, url: swUrl, time: f.time, note: "X-ray peak" } });
  }
  return rows;
}

function feedRows() {
  if (state.tab === "space") return spaceRows();
  if (state.tab === "events") {
    return EVENT_KEYS.filter((k) => LAYERS[k].on)
      .flatMap((key) => visible(key).map((item) => ({ key, item })))
      .concat(state.selected && dots.some((d) => d.item === state.selected && d.key === "datacenters")
        ? [{ key: "datacenters", item: state.selected }] : []);
  }
  const keys = { headlines: ["headlines"], tech: ["tech"], research: ["biomed", "arxiv"] }[state.tab];
  return keys.flatMap((key) => (state.data[key]?.items || []).map((item) => ({ key, item })));
}

function renderFeed() {
  for (const b of document.querySelectorAll("[data-tab]")) b.setAttribute("aria-pressed", b.dataset.tab === state.tab);
  const rows = feedRows();
  if (state.tab !== "space") rows.sort((a, b) => (Date.parse(b.item.time) || 0) - (Date.parse(a.item.time) || 0));
  let shown = rows.slice(0, 150);
  const picked = rows.find((r) => r.item === state.selected || r.item.ref === state.selected);
  if (picked && !shown.includes(picked)) shown = [picked, ...shown];
  let selectedNode = null;
  const nodes = shown.map(({ key, item }) => {
    const li = el("li");
    const title = item.url && /^https?:\/\//.test(item.url)
      ? el("a", item.title, { href: item.url, target: "_blank", rel: "noopener noreferrer" })
      : el("span", item.title);
    const meta = el("div", null, { class: "meta" });
    meta.append(el("span", [srcName(key), item.note || item.category || (item.alert ? `${item.alert} alert` : ""), item.time && ago(item.time)].filter(Boolean).join(" · ")));
    const where = item.where || places(key, item)[0];
    if ((state.tab === "events" || state.tab === "space") && where) {
      const button = el("button", "Show", { "aria-label": "Show on map: " + item.title });
      button.addEventListener("click", () => {
        state.selected = item.ref || item;
        center = [where[0], Math.max(-85, Math.min(85, where[1]))];
        zoom = Math.max(zoom, item.ref ? 2.5 : 6);
        renderFeed();
        redraw();
      });
      meta.append(button);
    }
    li.append(title, meta);
    if (item === state.selected || item.ref === state.selected) { li.className = "sel"; selectedNode = li; }
    return li;
  });
  if (!nodes.length) nodes.push(el("li", state.tab === "space" ? "Satellite data is still loading or unavailable." : "Nothing to show for this selection."));
  $("feed").replaceChildren(...nodes);
  selectedNode?.scrollIntoView({ block: "nearest" });
}

function renderSources() {
  $("sources").replaceChildren(...Object.entries(NAMES).map(([key, name]) => {
    const doc = state.data[key];
    const li = el("li");
    const note = !doc ? "no data" : doc.live ? "live" : doc.ok ? ago(doc.fetched_at)
      : doc.fetched_at ? "stale, " + ago(doc.fetched_at) : "failed";
    li.title = `${name}: ${!doc ? "no data" : doc.ok ? "loaded " + ago(doc.fetched_at) : doc.error || "unavailable"}`;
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

function renderAll() { noteNew(); renderLayers(); renderFeed(); renderSources(); renderStatus(); renderTicker(); redraw(); }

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
      if (key === "satellites") initSats();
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

function goHome() {
  zoom = 1;
  center = [0, 20];
  state.selected = null;
  interact(); renderFeed();
}
for (const b of document.querySelectorAll("[data-days]")) {
  b.addEventListener("click", () => {
    state.days = +b.dataset.days;
    for (const o of document.querySelectorAll("[data-days]")) o.setAttribute("aria-pressed", o === b);
    glide(b.parentElement, true);
    renderLayers(); renderFeed(); redraw();
  });
}
for (const b of document.querySelectorAll("[data-view]")) {
  b.addEventListener("click", () => {
    state.view = b.dataset.view;
    for (const o of document.querySelectorAll("[data-view]")) o.setAttribute("aria-pressed", o === b);
    glide(b.parentElement, true);
    goHome();
  });
}

// "Tap pill glide": the edge facing the target runs ahead, the other one follows, so the
// pill stretches, overshoots a little and settles. Progress of each edge per 1/30 s.
const LEAD  = [0, .1, .31, .54, .75, .92, 1.03, 1.08, 1.09, 1.1, 1.09, 1.08, 1.06, 1.03, 1.01, 1, .99, .99, .99, 1, 1, 1, 1, 1, 1, 1, 1];
const TRAIL = [0, .06, .15, .3, .43, .57, .7, .81, .86, .91, .97, 1.03, 1.05, 1.07, 1.08, 1.08, 1.07, 1.06, 1.055, 1.05, 1.04, 1.03, 1.02, 1.01, 1.005, 1, 1];
const MAX_OVERSHOOT = 10; // px, so a long jump does not fly out of the track
const calm = window.matchMedia("(prefers-reduced-motion: reduce)");

function glide(seg, animate) {
  const on = seg.querySelector('[aria-pressed="true"]');
  const pill = seg.querySelector(".pill");
  const hidden = pill.style.opacity === "0";
  pill.style.opacity = on ? "1" : "0";
  if (!on) return pill.getAnimations().forEach((a) => a.cancel());
  // Read the position before cancelling, so a tap during a glide continues from there.
  const from = { l: pill.offsetLeft, r: pill.offsetLeft + pill.offsetWidth };
  const to = { l: on.offsetLeft, r: on.offsetLeft + on.offsetWidth };
  pill.getAnimations().forEach((a) => a.cancel());
  pill.style.left = to.l + "px";
  pill.style.width = on.offsetWidth + "px";
  if (!animate || hidden || calm.matches) return;
  const right = to.l + to.r > from.l + from.r;
  const edge = (a, b, p) => p <= 1 ? a + (b - a) * p : b + Math.sign(b - a) * Math.min(Math.abs(b - a) * (p - 1), MAX_OVERSHOOT);
  const frames = LEAD.map((lead, i) => {
    const l = edge(from.l, to.l, right ? TRAIL[i] : lead);
    const r = edge(from.r, to.r, right ? lead : TRAIL[i]);
    return { left: l + "px", width: r - l + "px" };
  });
  pill.animate(frames, { duration: (LEAD.length - 1) * 1000 / 30, easing: "linear" });
}
for (const seg of document.querySelectorAll(".seg")) new ResizeObserver(() => glide(seg, false)).observe(seg);
for (const b of document.querySelectorAll("[data-tab]")) {
  b.addEventListener("click", () => { state.tab = b.dataset.tab; renderFeed(); });
}
$("zin").addEventListener("click", () => setZoom(zoom * 1.4));
$("zout").addEventListener("click", () => setZoom(zoom / 1.4));
$("reset").addEventListener("click", goHome);
$("spin").addEventListener("click", () => {
  motion.spin = !motion.spin;
  $("spin").setAttribute("aria-pressed", String(motion.spin));
  redraw();
});
$("spin").setAttribute("aria-pressed", String(motion.spin));

new ResizeObserver(([entry]) => {
  const ratio = window.devicePixelRatio || 1;
  width = entry.contentRect.width;
  height = entry.contentRect.height;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  redraw();
}).observe($("mapwrap"));

getJSON("vendor/countries-110m.json").then((t) => {
  coarse = topojson.merge(t, t.objects.countries.geometries);
  coarseBorders = topojson.mesh(t, t.objects.countries, (a, b) => a !== b);
  redraw();
}).catch(() => {});

getJSON("vendor/countries-50m.json").then((topology) => {
  const countries = topology.objects.countries;
  land = topojson.merge(topology, countries.geometries);
  borders = topojson.mesh(topology, countries, (a, b) => a !== b);
  countryFeats = topojson.feature(topology, countries).features.map((f) => ({ f, box: d3.geoBounds(f) }));
  for (const f of topojson.feature(topology, countries).features) {
    // Use the largest piece so overseas territories do not drag the marker into the sea.
    const parts = f.geometry.type === "MultiPolygon"
      ? f.geometry.coordinates.map((c) => ({ type: "Polygon", coordinates: c })) : [f.geometry];
    centroids.set(f.properties.name, d3.geoCentroid(parts.reduce((a, b) => (d3.geoArea(b) > d3.geoArea(a) ? b : a))));
  }
  renderFeed();
  redraw();
}).catch(() => { $("status").textContent = "The map outline could not be loaded."; });

getJSON("vendor/marine.json").then((c) => { marineFeats = c.features; }).catch(() => {});

loadData().then(loadLiveQuakes);
// ---------- corner readouts ----------
const pad2 = (n) => String(n).padStart(2, "0");
const setText = (id, text) => { const n = $(id); if (n && n.textContent !== text) n.textContent = text; };
// Which country or sea is a point over? Countries from the 50 m outline, seas from Natural Earth's marine areas.
const properName = (s) => (s === s.toUpperCase() ? s.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase()) : s);
let whereCache = { lon: 999, lat: 999, name: "" };
function whereIs(lon, lat) {
  if (Math.abs(lon - whereCache.lon) < .15 && Math.abs(lat - whereCache.lat) < .15) return whereCache.name;
  let name = "";
  for (const { f, box: [[w, s], [e, n]] } of countryFeats) {
    if (lat < s || lat > n || (w <= e ? lon < w || lon > e : lon < w && lon > e)) continue;
    if (d3.geoContains(f, [lon, lat])) { name = f.properties.name; break; }
  }
  if (!name) {
    const sea = marineFeats.find((f) => d3.geoContains(f, [lon, lat]));
    if (sea) name = properName(sea.properties.n);
    else if (lat > 66.5) name = "Arctic Ocean";
    else if (lat < -60) name = "Southern Ocean";
  }
  whereCache = { lon, lat, name };
  return name;
}
function renderHud() {
  const now = new Date();
  setText("h-clock", `${pad2(now.getUTCHours())}:${pad2(now.getUTCMinutes())}:${pad2(now.getUTCSeconds())}`);
  setText("h-date", now.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }));
  const sub = subsolar(now);
  setText("h-sun", `Sun over ${fmtPos(sub[1], sub[0])}`);
  // ISS
  const iss = sats.by.stations.find((s) => s.it.n === "ISS (ZARYA)");
  if (iss && isFinite(iss.lon)) {
    const over = countryFeats.length ? whereIs(iss.lon, iss.lat) || "open water" : "";
    const horizon = Math.PI / 2 + Math.acos(6371 / (6371 + iss.alt));
    const sunlit = d3.geoDistance([iss.lon, iss.lat], sub) < horizon;
    setText("h-iss1", `${Math.round(iss.alt)} km up · ${(iss.vel * 3600).toLocaleString("en", { maximumFractionDigits: 0 })} km/h`);
    setText("h-iss2", fmtPos(iss.lat, iss.lon));
    setText("h-iss3", over ? `Over ${over}` : "");
    setText("h-iss4", sunlit ? "In sunlight" : "In Earth's shadow");
  } else { setText("h-iss1", "Locating..."); setText("h-iss2", ""); setText("h-iss3", ""); setText("h-iss4", ""); }
  // Space weather
  const sw = state.data.spaceweather?.items || [];
  const kp = sw.filter((i) => i.kind === "kp").at(-1);
  const flare = sw.filter((i) => i.kind === "flare").at(-1), aur = sw.find((i) => i.kind === "aurora");
  const bar = $("h-kpbar");
  if (bar) {
    if (!bar.children.length) for (let i = 0; i < 9; i++) bar.append(el("i"));
    [...bar.children].forEach((c, i) => {
      const on = kp && i < Math.round(kp.value), tone = i < 4 ? "#5be37d" : i < 6 ? "#ffd23f" : "#ff6b5e";
      c.style.background = on ? tone : "#223040";
    });
  }
  setText("h-kp", kp ? `Kp ${kp.value.toFixed(1)} · ${kpWord(kp.value)}` : "No data");
  setText("h-flare", flare ? `Last flare ${flare.class} · ${ago(flare.time)}` : sw.length ? "No flares this week" : "");
  const top = aur ? Math.max(...aur.points.map((p) => p[2])) : null;
  setText("h-aur", top != null ? `Aurora chance up to ${Math.round(top)}%` : "");
  // Earthquakes in the chosen range
  const qs = visible("quakes"), range = state.days === 1 ? "24 hours" : `${state.days} days`;
  setText("h-qk", `Quakes, last ${range}`);
  setText("h-qn", qs.length ? qs.length.toLocaleString("en") : "-");
  if (qs.length) {
    const big = qs.reduce((m, q) => (q.mag > m.mag ? q : m));
    setText("h-qmax", `Strongest M ${big.mag.toFixed(1)}`);
    setText("h-qplace", (big.title || "").replace(/^M\s*[\d.]+\s*-\s*/, ""));
  } else { setText("h-qmax", ""); setText("h-qplace", ""); }
}
// ---------- the live ticker ----------
function flyToItem(key, item) {
  const where = places(key, item)[0];
  if (!where) { state.tab = "space"; renderFeed(); return; }
  state.selected = item;
  center = [where[0], Math.max(-85, Math.min(85, where[1]))];
  zoom = Math.max(zoom, 4);
  motion.idleAt = performance.now() + 8000;
  renderFeed(); redraw();
}
let tickerSig = "";
function renderTicker() {
  const track = $("t-track");
  if (!track) return;
  const rows = [];
  const add = (key, items, take, text) => {
    for (const item of items.slice(0, take)) rows.push({ key, item, time: item.time ? Date.parse(item.time) : 0, text: text(item) });
  };
  const byTime = (list) => list.slice().sort((x, y) => Date.parse(y.time) - Date.parse(x.time));
  const quakes = byTime(visible("quakes"));
  const strong = quakes.filter((q) => q.mag >= 4.5);
  add("quakes", strong.length >= 4 ? strong : quakes, 8, (q) => `M ${q.mag.toFixed(1)} ${(q.title || "").replace(/^M\s*[\d.]+\s*-\s*/, "")}`);
  add("outbreaks", byTime(visible("outbreaks")), 3, (o) => o.title);
  add("storms", byTime(visible("storms")), 3, (s) => s.title);
  add("volcanoes", byTime(visible("volcanoes")), 2, (v) => v.title);
  add("wildfires", byTime(visible("wildfires")), 2, (w) => w.title);
  add("natural", byTime(visible("natural")), 3, (n) => n.title);
  const flare = (state.data.spaceweather?.items || []).filter((i) => i.kind === "flare").at(-1);
  if (flare) rows.push({ key: "flare", item: flare, time: Date.parse(flare.time) || 0, text: `Solar flare ${flare.class}` });
  rows.sort((x, y) => y.time - x.time);
  const shown = rows.slice(0, 26);
  const sig = shown.map((r) => r.key + r.text + (r.item.time || "")).join("|");
  if (sig === tickerSig) return;
  tickerSig = sig;
  if (!shown.length) { track.replaceChildren(el("span", "Waiting for data...", { class: "t-item" })); track.style.animation = "none"; return; }
  const make = (r) => {
    const colour = r.key === "flare" ? "#ffd23f" : LAYERS[r.key]?.color || "#9fb3c8";
    const node = el("button", null, { class: "t-item", type: "button", title: "Show on the globe" });
    node.append(el("i", null, { style: `background:${colour}` }), el("span", r.text), el("em", r.time ? ago(new Date(r.time).toISOString()) : ""));
    node.addEventListener("click", () => (r.key === "flare" ? (state.tab = "space", renderFeed()) : flyToItem(r.key, r.item)));
    return node;
  };
  track.replaceChildren(...shown.map(make), ...shown.map(make));
  const seconds = Math.max(30, track.scrollWidth / 2 / 38); // about 38 pixels a second
  track.style.animation = REDUCED ? "none" : `ticker-scroll ${seconds}s linear infinite`;
}
setInterval(renderTicker, 30000);

// ---------- floating panels: drag them anywhere, resize them, they remember where you left them ----------
const PANEL_KEY = "wm.panels";
const panelState = () => { try { return JSON.parse(localStorage.getItem(PANEL_KEY) || "{}"); } catch { return {}; } };
const panelSave = (obj) => { try { localStorage.setItem(PANEL_KEY, JSON.stringify(obj)); } catch { /* storage can be unavailable */ } };
let panelTop = 5;
function floatPanel(node) {
  const id = node.dataset.panel, wrap = $("mapwrap");
  const clamp = (x, y) => {
    const w = wrap.clientWidth, h = wrap.clientHeight;
    return [Math.max(0, Math.min(x, w - Math.min(node.offsetWidth, w))), Math.max(0, Math.min(y, h - Math.min(node.offsetHeight, h)))];
  };
  const place = (x, y) => {
    [x, y] = clamp(x, y);
    Object.assign(node.style, { left: x + "px", top: y + "px", right: "auto", bottom: "auto" });
    return [x, y];
  };
  const save = () => {
    const box = node.getBoundingClientRect(), outer = wrap.getBoundingClientRect(), all = panelState();
    all[id] = { x: Math.round(box.left - outer.left), y: Math.round(box.top - outer.top), w: Math.round(box.width), h: Math.round(box.height) };
    panelSave(all);
  };
  const saved = panelState()[id];
  if (saved) {
    if (saved.w) node.style.width = saved.w + "px";
    if (saved.h && id !== "ticker") node.style.height = saved.h + "px";
    place(saved.x, saved.y);
  }
  let drag = null;
  node.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button, a")) return;
    const box = node.getBoundingClientRect();
    if (e.clientX > box.right - 18 && e.clientY > box.bottom - 18) return; // the corner is the resize handle
    drag = { dx: e.clientX - box.left, dy: e.clientY - box.top };
    node.style.zIndex = ++panelTop;
    node.setPointerCapture(e.pointerId);
    node.classList.add("dragging");
    e.preventDefault();
  });
  node.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const outer = wrap.getBoundingClientRect();
    place(e.clientX - outer.left - drag.dx, e.clientY - outer.top - drag.dy);
  });
  const stop = () => { if (!drag) return; drag = null; node.classList.remove("dragging"); save(); };
  node.addEventListener("pointerup", stop);
  node.addEventListener("pointercancel", stop);
  let timer = 0, first = true;
  new ResizeObserver(() => {
    if (first) { first = false; return; }
    clearTimeout(timer); timer = setTimeout(() => { if (node.style.left) place(parseFloat(node.style.left), parseFloat(node.style.top)); save(); }, 250);
  }).observe(node);
  new ResizeObserver(() => { if (node.style.left) place(parseFloat(node.style.left), parseFloat(node.style.top)); }).observe(wrap);
}
document.querySelectorAll("[data-panel]").forEach(floatPanel);
$("panels-reset").addEventListener("click", () => {
  try { localStorage.removeItem(PANEL_KEY); } catch { /* ignore */ }
  document.querySelectorAll("[data-panel]").forEach((n) => { n.removeAttribute("style"); n.style.zIndex = ""; });
});

setInterval(renderHud, 1000);

setInterval(loadData, 10 * 60000);
setInterval(loadLiveQuakes, 5 * 60000);
setInterval(redraw, 60000);
setInterval(() => { if (state.tab === "space") renderFeed(); }, 15000);
