// Flight tracks for the fire perimeter tool: read a track from the files a DJI flight leaves behind,
// find the loop flown round the fire, and write the perimeter as KML.
//
// Pure functions (no DOM), so they run in tests. Every point is {lat, lon, t?} with t in ms since 1970 (UTC).
// Sources:
// - DJI video subtitles (.SRT), written next to each video when Video Subtitles is on. Readable offline.
// - KML (LineString, gx:Track, Points), GPX, and CSV with latitude / longitude columns
//   (Airdata, PhantomHelp, DJI Flight Log Viewer, dji-log-parser and most other tools).
// - Frames decoded from a DJI .txt log by dji-log-parser (see ui-perimeter.js).
// - Photos with GPS in their EXIF / XMP, in time order.

// Local projection on the WGS84 ellipsoid (meridian and prime-vertical radii at the origin): areas and
// lengths within about 0.01% over a few kilometres, which matters when acres are reported.
const RAD = Math.PI / 180, A = 6378137, E2 = 0.00669437999014;
export function makeProjection(lat0, lon0) {
  const s = Math.sin(lat0 * RAD), w = 1 - E2 * s * s;
  const M = A * (1 - E2) / (w * Math.sqrt(w)), N = A / Math.sqrt(w), k = N * Math.cos(lat0 * RAD);
  return { toXY: (lat, lon) => [(lon - lon0) * RAD * k, (lat - lat0) * RAD * M] };
}

function centroid(points) {
  let lat = 0, lon = 0;
  for (const p of points) { lat += p.lat; lon += p.lon; }
  return { lat: lat / points.length, lon: lon / points.length };
}

const okLatLon = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6);

// "2026-12-04 14:05:09.123" (local clock of the drone, zone unknown: read as local time).
function parseLocalStamp(s) {
  const m = s.match(/(\d{4})[-.\/](\d{2})[-.\/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?/);
  if (!m) return null;
  const t = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7] ? +m[7].padEnd(3, '0') : 0).getTime();
  return Number.isFinite(t) ? t : null;
}

// ---------- DJI video subtitles (.SRT) ----------

/**
 * Read the GPS position of each subtitle block. Handles the DJI layouts:
 * "[latitude: 38.1] [longitude: -84.1]" (Mavic 3, Air, Mini; "longtitude" on some enterprise firmware),
 * "[latitude : 38.1]" and the older "GPS(-84.1, 38.1, 15)" (longitude first).
 */
export function parseSrt(text) {
  const out = [];
  for (const block of text.replace(/\r/g, '').split(/\n\s*\n/)) {
    let lat = null, lon = null;
    const la = block.match(/\blat(?:itude)?\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
    const lo = block.match(/\b(?:lon|lng|long|longitude|longtitude)\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
    if (la && lo) { lat = +la[1]; lon = +lo[1]; }
    else {
      const g = block.match(/\bGPS\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i);
      if (g) { lon = +g[1]; lat = +g[2]; }
    }
    if (!okLatLon(lat, lon)) continue;
    const t = parseLocalStamp(block);
    out.push(t !== null ? { lat, lon, t } : { lat, lon });
  }
  return out;
}

// ---------- CSV ----------

function splitCsvLine(line, sep) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

// Pick the drone's own latitude / longitude columns, not the home point's, the controller's or the app's.
function pickColumn(headers, re) {
  const norm = headers.map(h => h.toLowerCase().replace(/\s+/g, ''));
  const bad = /home|rc\.|app\.|^rc|takeoff|pilot|mobile|phone|gimbal|target/;
  const ranked = [/^(osd\.)?latitude$|^(osd\.)?longitude$|^lat$|^lon$|^lng$/, /^osd\./, /./];
  for (const r of ranked) {
    const i = norm.findIndex(h => re.test(h) && r.test(h) && !bad.test(h));
    if (i >= 0) return i;
  }
  return -1;
}

export function parseCsv(text) {
  const lines = text.replace(/^﻿/, '').replace(/\r/g, '').split('\n').filter(l => l.trim());
  let sep = ',';
  if (/^sep=/i.test(lines[0] || '')) { sep = lines.shift().slice(4, 5) || ','; }
  else if ((lines[0] || '').split(';').length > (lines[0] || '').split(',').length) sep = ';';
  if (lines.length < 2) return [];
  const headers = splitCsvLine(lines[0], sep);
  const iLat = pickColumn(headers, /lat/), iLon = pickColumn(headers, /lon|lng/);
  if (iLat < 0 || iLon < 0) throw new Error('This CSV has no latitude and longitude columns.');
  const norm = headers.map(h => h.toLowerCase());
  const iTime = norm.findIndex(h => /datetime\(utc\)|date.*utc|time.*utc/.test(h));
  const out = [];
  for (let k = 1; k < lines.length; k++) {
    const f = splitCsvLine(lines[k], sep);
    const lat = parseFloat(f[iLat]), lon = parseFloat(f[iLon]);
    if (!okLatLon(lat, lon)) continue;
    const p = { lat, lon };
    if (iTime >= 0 && f[iTime]) {
      const t = Date.parse(f[iTime].replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(f[iTime]) ? '' : 'Z'));
      if (Number.isFinite(t)) p.t = t;
    }
    out.push(p);
  }
  return out;
}

// ---------- KML / GPX ----------

const coordList = s => s.trim().split(/\s+/).map(c => c.split(',').map(Number)).filter(c => okLatLon(c[1], c[0])).map(([lon, lat]) => ({ lat, lon }));
const allMatches = (text, re) => [...text.matchAll(re)].map(m => m[1]);

/** The track in a KML: gx:Track points, else LineStrings, else Points in order, else the first polygon. */
export function parseKmlTrack(text) {
  const gx = allMatches(text, /<gx:coord>([^<]*)<\/gx:coord>/g);
  if (gx.length) {
    const whens = allMatches(text, /<when>([^<]*)<\/when>/g);
    return gx.map((c, i) => {
      const [lon, lat] = c.trim().split(/\s+/).map(Number);
      const t = whens.length === gx.length ? Date.parse(whens[i]) : NaN;
      return Number.isFinite(t) ? { lat, lon, t } : { lat, lon };
    }).filter(p => okLatLon(p.lat, p.lon));
  }
  const lines = allMatches(text, /<LineString[^>]*>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/g);
  if (lines.length) return lines.flatMap(coordList);
  const pts = allMatches(text, /<Point[^>]*>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/g);
  if (pts.length > 2) return pts.flatMap(coordList);
  const ring = allMatches(text, /<LinearRing[^>]*>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/g);
  if (ring.length) return coordList(ring[0]);
  return [];
}

export function parseGpx(text) {
  const read = tag => [...text.matchAll(new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g'))].map(m => {
    const attr = n => { const a = m[1].match(new RegExp(`\\b${n}\\s*=\\s*["']([^"']+)`)); return a ? parseFloat(a[1]) : NaN; };
    const lat = attr('lat'), lon = attr('lon');
    const tm = m[2]?.match(/<time>([^<]*)<\/time>/);
    const t = tm ? Date.parse(tm[1]) : NaN;
    return Number.isFinite(t) ? { lat, lon, t } : { lat, lon };
  }).filter(p => okLatLon(p.lat, p.lon));
  for (const tag of ['trkpt', 'rtept', 'wpt']) { const r = read(tag); if (r.length) return r; }
  return [];
}

/** Read a text file by its name. Returns points in flight order. */
export function parseTrackText(name, text) {
  const n = name.toLowerCase();
  if (n.endsWith('.srt')) return parseSrt(text);
  if (n.endsWith('.csv')) return parseCsv(text);
  if (n.endsWith('.kml')) return parseKmlTrack(text);
  if (n.endsWith('.gpx')) return parseGpx(text);
  throw new Error(`GridFly can't read ${name} as a flight track.`);
}

// ---------- DJI logs and photos ----------

/** Frames from dji-log-parser: drone positions while it is flying. */
export function framesToTrack(frames) {
  const out = [];
  for (const f of frames) {
    const o = f.osd;
    if (!o || !okLatLon(o.latitude, o.longitude)) continue;
    if (o.isGPSUsed === false) continue;
    const t = f.custom?.dateTime ? Date.parse(f.custom.dateTime) : NaN;
    const p = { lat: o.latitude, lon: o.longitude, h: o.height };
    if (Number.isFinite(t)) p.t = t;
    out.push(p);
  }
  // Drop the time on the ground before takeoff and after landing.
  const air = out.findIndex(p => p.h > 2), last = out.findLastIndex(p => p.h > 2);
  const flown = air >= 0 ? out.slice(air, last + 1) : out;
  return flown.map(({ h, ...p }) => p);
}

/** Photo metadata (photocheck.readPhotoMeta) with names, sorted by time then name. */
export function photosToTrack(metas) {
  return metas.filter(m => okLatLon(m.lat, m.lon))
    .sort((a, b) => ((a.time?.getTime?.() ?? 0) - (b.time?.getTime?.() ?? 0)) || String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true }))
    .map(m => (m.time ? { lat: m.lat, lon: m.lon, t: m.time.getTime() } : { lat: m.lat, lon: m.lon }));
}

/** Join tracks from several files (video clips, logs) in time order, or in the order given. */
export function joinTracks(tracks) {
  const list = tracks.filter(t => t.length);
  if (list.every(t => t[0].t != null)) list.sort((a, b) => a[0].t - b[0].t);
  return list.flat();
}

// ---------- Cleaning ----------

/**
 * Drop repeated points (a hovering drone, 30 subtitles a second) and GPS jumps.
 * minStep: metres between kept points. maxSpeed: m/s; a point that needs a faster hop is a glitch.
 */
export function cleanTrack(points, { minStep = 1, maxSpeed = 40 } = {}) {
  if (points.length < 2) return points.slice();
  const proj = makeProjection(points[0].lat, points[0].lon);
  const out = [];
  let last = null, lastXY = null;
  for (const p of points) {
    const xy = proj.toXY(p.lat, p.lon);
    if (lastXY) {
      const d = Math.hypot(xy[0] - lastXY[0], xy[1] - lastXY[1]);
      if (d < minStep) continue;
      if (p.t != null && last.t != null && p.t > last.t && d / ((p.t - last.t) / 1000) > maxSpeed && d > 50) continue;
      if (p.t == null && d > 2000) continue;
    }
    out.push(p);
    last = p; lastXY = xy;
  }
  return out;
}

// ---------- The loop round the fire ----------

/**
 * Find the loop flown round the fire, leaving out the legs to and from it.
 * Looks for two points of the track close together (the loop's start and end) that enclose the most area;
 * among loops with nearly that area, the shortest, so an out-and-back leg on the same line is cut off.
 * Returns {start, end, closed, gap}: indices into points (inclusive), whether the ends meet, and the gap in metres.
 */
export function findLoop(points, { maxPoints = 1500 } = {}) {
  const n = points.length;
  if (n < 3) return { start: 0, end: Math.max(0, n - 1), closed: false, gap: 0 };
  const stride = Math.max(1, Math.ceil(n / maxPoints));
  const idx = [];
  for (let i = 0; i < n; i += stride) idx.push(i);
  if (idx.at(-1) !== n - 1) idx.push(n - 1);
  const proj = makeProjection(points[0].lat, points[0].lon);
  const xy = idx.map(i => proj.toXY(points[i].lat, points[i].lon));
  const m = xy.length;
  const C = new Float64Array(m), L = new Float64Array(m); // prefix sums: shoelace terms and path length
  for (let k = 1; k < m; k++) {
    const [x1, y1] = xy[k - 1], [x2, y2] = xy[k];
    C[k] = C[k - 1] + x1 * y2 - x2 * y1;
    L[k] = L[k - 1] + Math.hypot(x2 - x1, y2 - y1);
  }
  const cands = [];
  let best = 0;
  for (let i = 0; i < m; i++) {
    const [xi, yi] = xy[i];
    for (let j = i + 2; j < m; j++) {
      const len = L[j] - L[i];
      if (len < 150) continue;
      const d = Math.hypot(xy[j][0] - xi, xy[j][1] - yi);
      if (d > Math.max(30, 0.05 * len)) continue;
      const area = Math.abs(C[j] - C[i] + xy[j][0] * yi - xi * xy[j][1]) / 2;
      // A real loop is round-ish: its area is a fair part of a circle of the same length.
      if (area < 0.1 * len * len / (4 * Math.PI)) continue;
      cands.push([i, j, area, len, d]);
      if (area > best) best = area;
    }
  }
  if (!cands.length) {
    const p0 = proj.toXY(points[0].lat, points[0].lon), p1 = proj.toXY(points[n - 1].lat, points[n - 1].lon);
    return { start: 0, end: n - 1, closed: false, gap: Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) };
  }
  let pick = null;
  for (const c of cands) if (c[2] >= 0.97 * best && (!pick || c[3] < pick[3])) pick = c;
  return { start: idx[pick[0]], end: idx[pick[1]], closed: true, gap: pick[4] };
}

/** Douglas-Peucker in metres: the indices of the points to keep (always the first and last). */
export function simplifyIdx(points, tol = 1) {
  const n = points.length;
  if (n < 3) return points.map((_, k) => k);
  const proj = makeProjection(points[0].lat, points[0].lon);
  const xy = points.map(p => proj.toXY(p.lat, p.lon));
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a], [bx, by] = xy[b];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let far = -1, fd = tol;
    for (let k = a + 1; k < b; k++) {
      const [px, py] = xy[k];
      let d;
      if (!len2) d = Math.hypot(px - ax, py - ay);
      else {
        const u = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        d = Math.hypot(px - ax - u * dx, py - ay - u * dy);
      }
      if (d > fd) { fd = d; far = k; }
    }
    if (far >= 0) { keep[far] = 1; stack.push([a, far], [far, b]); }
  }
  const out = [];
  for (let k = 0; k < n; k++) if (keep[k]) out.push(k);
  return out;
}

export const simplify = (points, tol = 1) => simplifyIdx(points, tol).map(k => points[k]);

/** Distance in metres between two points (local projection; fine for the few km of a flight). */
export function dist(a, b) {
  const [x, y] = makeProjection(a.lat, a.lon).toXY(b.lat, b.lon);
  return Math.hypot(x, y);
}

/** Area (m2) and length (m) of a closed ring given as an open list of points. */
export function ringStats(ring) {
  if (ring.length < 3) return { areaM2: 0, lengthM: 0 };
  const c = centroid(ring), proj = makeProjection(c.lat, c.lon);
  const xy = ring.map(p => proj.toXY(p.lat, p.lon));
  let len = 0, area = 0;
  for (let k = 0; k < xy.length; k++) {
    const [x1, y1] = xy[k], [x2, y2] = xy[(k + 1) % xy.length];
    len += Math.hypot(x2 - x1, y2 - y1);
    area += x1 * y2 - x2 * y1;
  }
  return { areaM2: Math.abs(area) / 2, lengthM: len };
}

/** Length in metres of an open line. */
export function lineLength(points) {
  let len = 0;
  for (let k = 1; k < points.length; k++) len += dist(points[k - 1], points[k]);
  return len;
}

/** The perimeter polygon (open ring) for a slice of the track, simplified, with its area and length. */
export function makePerimeter(points, start, end, tol = 1) {
  let ring = simplify(points.slice(start, end + 1), tol);
  if (ring.length > 3 && dist(ring[0], ring.at(-1)) < 0.01) ring = ring.slice(0, -1);
  if (ring.length < 3) return { ring: [], areaM2: 0, lengthM: 0 };
  return { ring, ...ringStats(ring) };
}

// ---------- Fire edges from several flights ----------

/**
 * Where the fire edge starts and ends in one flight: the flight out to the fire and back home are left out.
 * The transit legs are long straight stretches at the start and end: the first and last pieces of the track
 * simplified at 10 m, when they are longer than 250 m. What is left is the fire edge; if its ends meet round the
 * fire, it is a loop (findLoop). Returns {start, end, loop} (indices, inclusive; loop: the ends meet).
 */
export function trimLegs(points) {
  const n = points.length;
  if (n < 3) return { start: 0, end: Math.max(0, n - 1), loop: false };
  const idx = simplifyIdx(points, 10);
  let start = 0, end = n - 1;
  if (idx.length >= 3) {
    if (dist(points[idx[0]], points[idx[1]]) > 250) start = idx[1];
    if (dist(points[idx.at(-2)], points[idx.at(-1)]) > 250) end = idx.at(-2);
    if (end - start < 2) { start = 0; end = n - 1; }
  }
  const loop = findLoop(points.slice(start, end + 1));
  if (loop.closed) return { start: start + loop.start, end: start + loop.end, loop: true };
  return { start, end, loop: false };
}

/**
 * Join fire-edge pieces into one ring: start with the first piece, then repeatedly take the piece whose nearer end
 * is closest to where the ring has got to (turned round if needed). The straight joins between pieces, and the one
 * that closes the ring, are returned so they can be shown as "not flown".
 * pieces: arrays of points. Returns {ring, joins: [{a, b, lengthM}], order: [{index, reversed}]}.
 */
export function chainPieces(pieces) {
  const list = pieces.map((p, index) => ({ p, index })).filter(x => x.p.length >= 2);
  if (!list.length) return { ring: [], joins: [], order: [] };
  const first = list.shift();
  const ring = first.p.slice(), order = [{ index: first.index, reversed: false }], joins = [];
  while (list.length) {
    const tail = ring.at(-1);
    let best = 0, bestD = Infinity, rev = false;
    list.forEach((x, k) => {
      const d0 = dist(tail, x.p[0]), d1 = dist(tail, x.p.at(-1));
      if (d0 < bestD) { bestD = d0; best = k; rev = false; }
      if (d1 < bestD) { bestD = d1; best = k; rev = true; }
    });
    const x = list.splice(best, 1)[0];
    const seg = rev ? x.p.slice().reverse() : x.p;
    joins.push({ a: tail, b: seg[0], lengthM: bestD });
    ring.push(...seg);
    order.push({ index: x.index, reversed: rev });
  }
  joins.push({ a: ring.at(-1), b: ring[0], lengthM: dist(ring.at(-1), ring[0]) });
  return { ring, joins: joins.filter(j => j.lengthM >= 1), order };
}

// ---------- KML ----------

export const ACRE_M2 = 4046.8564224;
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const kmlCoords = pts => pts.map(p => `${p.lon.toFixed(7)},${p.lat.toFixed(7)},0`).join(' ');

/** "2026-12-04 14:05" in the device's time zone. */
export function fmtStamp(t) {
  const d = new Date(t), z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
}

const fmtNum = (v, small) => v.toFixed(v < small ? 2 : 1);

/**
 * KML for a fire: the flown fire edge as red lines, and optionally
 *  - ring: the closed perimeter as a red polygon, with acres (areaM2) and its length (lengthM),
 *  - joins: straight lines that close gaps nobody flew, in orange, so they are not mistaken for observed edge,
 *  - tracks: the whole flights as thin yellow lines.
 * edges: [{name, points}]. time: ms of the first flight, shown in the names and as the KML TimeStamp.
 */
export function fireKml({ name = 'Fire', time = null, edges = [], ring = null, areaM2 = 0, lengthM = 0, joins = [], tracks = [], source = '' }) {
  const when = time != null ? fmtStamp(time) : '';
  const suffix = when ? ' ' + when : '';
  const title = `${name} ${ring ? 'perimeter' : 'fire line'}${suffix}`;
  const stamp = time != null ? `<TimeStamp><when>${new Date(time).toISOString()}</when></TimeStamp>` : '';
  const flownM = edges.reduce((s, e) => s + lineLength(e.points), 0);
  const joinM = joins.reduce((s, j) => s + j.lengthM, 0);
  const note = ' Traced from the drone track by GridFly: lines are where the drone flew, not a ground survey.' + (source ? ` From ${source}.` : '');
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<kml xmlns="http://www.opengis.net/kml/2.2">', '<Document>', `<name>${esc(title)}</name>`,
    '<Style id="perimeter"><LineStyle><color>ff0000ff</color><width>3</width></LineStyle><PolyStyle><color>400000ff</color></PolyStyle></Style>',
    '<Style id="edge"><LineStyle><color>ff0000ff</color><width>4</width></LineStyle></Style>',
    '<Style id="join"><LineStyle><color>ff00a5ff</color><width>3</width></LineStyle></Style>',
    '<Style id="track"><LineStyle><color>ff00ffff</color><width>2</width></LineStyle></Style>'];
  if (ring && ring.length >= 3) {
    const acres = areaM2 / ACRE_M2, ha = areaM2 / 10000;
    const desc = `${fmtNum(acres, 10)} acres (${fmtNum(ha, 10)} ha). Perimeter ${(lengthM / 1609.344).toFixed(2)} mi (${(lengthM / 1000).toFixed(2)} km)` +
      (joinM >= 1 ? `, of which ${(joinM / 1609.344).toFixed(2)} mi (${Math.round(joinM)} m) is straight lines across gaps that were not flown, so the area is approximate.` : '.') + (when ? ` Flown ${when}.` : '') + note;
    out.push(`<Placemark><name>${esc(title)}</name><description>${esc(desc)}</description>${stamp}<styleUrl>#perimeter</styleUrl>` +
      `<ExtendedData><Data name="acres"><value>${acres.toFixed(2)}</value></Data><Data name="hectares"><value>${ha.toFixed(2)}</value></Data><Data name="perimeter_m"><value>${Math.round(lengthM)}</value></Data><Data name="not_flown_m"><value>${Math.round(joinM)}</value></Data></ExtendedData>` +
      `<Polygon><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><outerBoundaryIs><LinearRing><coordinates>${kmlCoords(ring.concat([ring[0]]))}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>`);
  }
  const folder = (label, items) => { if (items.length) out.push(`<Folder><name>${esc(label)}</name>`, ...items, '</Folder>'); };
  folder('Fire edge (flown)', edges.filter(e => e.points.length >= 2).map(e =>
    `<Placemark><name>${esc(e.name)}</name><description>${esc(`Fire edge flown by the drone, ${(lineLength(e.points) / 1609.344).toFixed(2)} mi.`)}</description>${stamp}<styleUrl>#edge</styleUrl><LineString><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><coordinates>${kmlCoords(e.points)}</coordinates></LineString></Placemark>`));
  folder('Not flown (straight joins)', joins.map((j, k) =>
    `<Placemark><name>Gap ${k + 1} (not flown)</name><description>${esc(`Straight line across ${Math.round(j.lengthM)} m that was not flown.`)}</description><styleUrl>#join</styleUrl><LineString><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><coordinates>${kmlCoords([j.a, j.b])}</coordinates></LineString></Placemark>`));
  folder('Flight tracks', tracks.filter(t => t.points.length >= 2).map(t =>
    `<Placemark><name>${esc(t.name)}</name><styleUrl>#track</styleUrl><LineString><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><coordinates>${kmlCoords(t.points)}</coordinates></LineString></Placemark>`));
  if (!ring && flownM) out.splice(4, 0, `<description>${esc(`Fire line flown: ${(flownM / 1609.344).toFixed(2)} mi (${(flownM / 1000).toFixed(2)} km).${note}`)}</description>`);
  out.push('</Document>', '</kml>');
  return out.join('\n');
}

/** A safe file name: "Smith Fire" at 14:05 on 4 Dec 2026 -> "Smith-Fire-perimeter-2026-12-04-1405.kml". */
export function perimeterFileName(name, time, suffix = 'perimeter') {
  const base = (String(name || 'fire').trim().replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'fire');
  const stamp = time != null ? '-' + fmtStamp(time).replace(' ', '-').replace(':', '') : '';
  return `${base}-${suffix}${stamp}.kml`;
}
