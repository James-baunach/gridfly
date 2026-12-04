/* global L, JSZip */
// Fire line and perimeter from drone flights: open one or more flights, trim the trips out to the fire and back,
// then export the flown fire edge as lines, or close it into a perimeter (acres) that can be edited on the map.
// Everything here works with no signal. DJI .txt logs are encrypted, so they are converted at PhantomHelp first
// (which needs a connection), and the KML or CSV it gives back is opened here.

import { parseTrackText, photosToTrack, joinTracks, cleanTrack, trimLegs, chainPieces, ringStats, lineLength, simplify, dist, fireKml, perimeterFileName, fmtStamp, ACRE_M2 } from './track.js';
import { readPhotoMeta } from './photocheck.js';
import { $, state, emit, toast, esc, pref, setPref, dropPref, download, fmtDist, ll } from './state.js';
import { pushUndo } from './plan.js';
import { map, hillshade } from './ui-map.js';
import { layerCovers, boundsOf } from './offline.js';

export const PHANTOMHELP = 'https://www.phantomhelp.com/logviewer/upload/';
const KML_TYPE = 'application/vnd.google-earth.kml+xml';
const MAX_SAVED = 4000;     // points kept per flight between visits
const MAX_EDIT = 80;        // corners when editing a perimeter by hand (more is too crowded to drag on a tablet)
const COLORS = { track: '#ffd400', edge: '#ff2d2d', join: '#ff9f1c' };

const layer = L.layerGroup().addTo(map);
const editLayer = L.layerGroup().addTo(map);

// flights: [{name, track, start, end, auto: {start, end, loop}, on}]; mode: 'line' | 'perimeter';
// edited: the perimeter ring after editing by hand, or null.
let cur = { flights: [], mode: 'line', edited: null };
let editing = false, busy = false, selFlight = 0;

export function toggle(show = $('perimeter').hidden) {
  $('perimeter').hidden = !show;
  if (show && cur.flights.length) { draw(); fit(); }
  if (!show && editing) stopEdit();
}

// ---------- Reading files ----------

class TxtLog extends Error {}

async function readOne(file) {
  const n = file.name.toLowerCase();
  if (n.endsWith('.txt')) throw new TxtLog(file.name);
  if (n.endsWith('.kmz')) {
    const zip = await JSZip.loadAsync(file);
    const kml = Object.keys(zip.files).find(p => /\.kml$/i.test(p));
    if (!kml) throw new Error(`${file.name} has no KML inside.`);
    return parseTrackText('a.kml', await zip.file(kml).async('string'));
  }
  return parseTrackText(file.name, await file.text());
}

const prettyName = name => name.replace(/\.(kml|kmz|csv|gpx|srt)$/i, '').replace(/^DJIFlightRecord_/i, '');

async function openFiles(fileList) {
  if (busy) return;
  const files = [...fileList];
  if (!files.length) return;
  busy = true;
  $('perStatus').textContent = `Reading ${files.length} file${files.length > 1 ? 's' : ''}…`;
  const added = [], problems = [], txt = [];
  try {
    // Video subtitles and photos from one flight come as many files: they make one flight each.
    const photos = files.filter(f => /\.jpe?g$/i.test(f.name));
    const srts = files.filter(f => /\.srt$/i.test(f.name));
    const others = files.filter(f => !/\.(jpe?g|srt)$/i.test(f.name));
    for (const f of others) {
      try { added.push({ name: prettyName(f.name), track: await readOne(f) }); }
      catch (e) { if (e instanceof TxtLog) txt.push(e.message); else problems.push(`${f.name}: ${e.message}`); }
    }
    if (srts.length) {
      const tracks = [];
      for (const f of srts) { try { tracks.push(parseTrackText(f.name, await f.text())); } catch (e) { problems.push(`${f.name}: ${e.message}`); } }
      added.push({ name: srts.length > 1 ? `${srts.length} videos` : prettyName(srts[0].name), track: joinTracks(tracks) });
    }
    if (photos.length) {
      const metas = [];
      for (const f of photos) metas.push({ ...readPhotoMeta(await f.slice(0, 256 * 1024).arrayBuffer()), name: f.name });
      added.push({ name: `${photos.length} photos`, track: photosToTrack(metas) });
    }
    let n = 0;
    for (const a of added) {
      const track = cleanTrack(a.track);
      if (track.length < 3) { problems.push(`${a.name}: no GPS positions found.`); continue; }
      const auto = trimLegs(track);
      cur.flights.push({ name: a.name, track, start: auto.start, end: auto.end, auto, on: true });
      n++;
    }
    if (n) {
      cur.flights.sort((a, b) => (a.track[0].t ?? 0) - (b.track[0].t ?? 0));
      cur.edited = null;
      // One flight right round the fire is a perimeter; anything else starts as fire line.
      const on = cur.flights.filter(f => f.on);
      cur.mode = on.length === 1 && on[0].auto.loop ? 'perimeter' : (cur.mode === 'perimeter' && on.length > 1 ? 'perimeter' : 'line');
      autoHillshade();
      save();
    }
    render();
    if (n) { draw(); fit(); }
    if (txt.length) showTxtHelp(txt);
    else if (problems.length) $('perMsg').innerHTML = `<p class="bad-note small">${problems.map(esc).join('<br>')}</p>`;
    else $('perMsg').innerHTML = '';
  } finally {
    busy = false;
    $('perStatus').textContent = '';
  }
}

function showTxtHelp(names) {
  $('perMsg').innerHTML = `<div class="ready mid"><b>Convert ${names.length > 1 ? 'these logs' : 'this log'} at PhantomHelp first</b><span>${esc(names.join(', '))}</span></div>
    <p class="small">DJI encrypts its flight logs, and only DJI's server can unlock them, so this step needs signal.
    Open <a href="${PHANTOMHELP}" target="_blank" rel="noopener">PhantomHelp's DJI Flight Log Viewer</a>, upload the .txt file, then tap <b>Download KML</b> (or Download CSV) under the map.
    Open that file here with <b>Open flights</b>. You can open several at once.</p>`;
}

// ---------- Saving between visits ----------

function save() {
  if (!cur.flights.length) return dropPref('perimeterLast');
  const flights = cur.flights.map(f => {
    const stride = Math.max(1, Math.ceil(f.track.length / MAX_SAVED));
    if (stride === 1) return f;
    const keepIdx = f.track.map((_, i) => i).filter(i => i % stride === 0 || [f.start, f.end, f.auto.start, f.auto.end, f.track.length - 1].includes(i));
    const at = i => keepIdx.indexOf(i);
    return { ...f, track: keepIdx.map(i => f.track[i]), start: at(f.start), end: at(f.end), auto: { ...f.auto, start: at(f.auto.start), end: at(f.auto.end) } };
  });
  cur.flights = flights;
  const pack = p => [+p.lat.toFixed(7), +p.lon.toFixed(7), p.t ?? null];
  if (!setPref('perimeterLast', { ...cur, flights: flights.map(f => ({ ...f, track: f.track.map(pack) })), edited: cur.edited?.map(pack) || null })) {
    toast('This device is out of storage space, so the flights will not be kept if you close GridFly.', 6000);
  }
}

function restore() {
  const s = pref('perimeterLast', null);
  if (!s?.flights?.length) return;
  const unpack = ([lat, lon, t]) => (t == null ? { lat, lon } : { lat, lon, t });
  cur = { ...s, flights: s.flights.map(f => ({ ...f, track: f.track.map(unpack) })), edited: s.edited?.map(unpack) || null };
}

// ---------- The fire edge and perimeter ----------

const onFlights = () => cur.flights.filter(f => f.on && f.end - f.start >= 1);
const piece = f => simplify(f.track.slice(f.start, f.end + 1), 1);
const firstTime = () => onFlights().map(f => f.track[f.start]?.t ?? f.track.find(p => p.t != null)?.t).find(t => t != null) ?? null;

/** {edges, ring, joins, areaM2, lengthM, flownM} for the current flights and mode. */
function result() {
  const fl = onFlights();
  const edges = fl.map(f => ({ name: f.name, points: piece(f) }));
  const flownM = edges.reduce((s, e) => s + lineLength(e.points), 0);
  if (cur.mode !== 'perimeter' || !edges.length) return { edges, ring: null, joins: [], flownM };
  // The gaps between flights stay marked as not flown, even after the shape is edited by hand.
  let { ring, joins } = chainPieces(edges.map(e => e.points));
  if (ring.length > 3 && dist(ring[0], ring.at(-1)) < 0.5) ring = ring.slice(0, -1);
  if (cur.edited) ring = cur.edited;
  if (ring.length < 3) return { edges, ring: null, joins: [], flownM };
  return { edges, ring, joins, flownM, ...ringStats(ring) };
}

const fmtNum = v => v.toLocaleString(undefined, { maximumFractionDigits: v < 10 ? 2 : 1, minimumFractionDigits: v < 10 ? 2 : 1 });

// ---------- Panel ----------

function render() {
  const box = $('perResult');
  if (!cur.flights.length) { box.innerHTML = ''; return; }
  const r = result();
  const t = firstTime();
  const joinM = r.joins.reduce((s, j) => s + j.lengthM, 0);
  const head = r.ring
    ? `<div class="ready ${joinM > 0.05 * r.lengthM ? 'mid' : 'ok'}"><b>${fmtNum(r.areaM2 / ACRE_M2)} acres${joinM >= 1 ? ' (approx.)' : ''}</b><span>${fmtNum(r.areaM2 / 10000)} ha · perimeter ${fmtDist(r.lengthM)}${t != null ? ' · flown ' + esc(fmtStamp(t)) : ''}</span></div>`
    : `<div class="ready ok"><b>${fmtDist(r.flownM)} of fire line</b><span>${r.edges.length} flight${r.edges.length === 1 ? '' : 's'}${t != null ? ' · from ' + esc(fmtStamp(t)) : ''}</span></div>`;
  const note = r.ring
    ? cur.edited ? `You edited the shape by hand. The flown fire edge is still exported as lines, unchanged${joinM >= 1 ? ', and the gaps nobody flew are still marked' : ''}.`
      : joinM >= 1 ? `${r.joins.length} gap${r.joins.length > 1 ? 's' : ''} that nobody flew (${fmtDist(joinM)} in all) ${r.joins.length > 1 ? 'are' : 'is'} closed with straight lines, shown dashed orange. The KML marks them "not flown". Drag the corners to follow the fire where you know it.`
      : 'The flights close into one loop round the fire.'
    : 'Each flight is exported as a line along the edge you flew. Choose Perimeter to close them into a shape with acres.';
  box.innerHTML = `${head}
    <div class="seg2 per-mode" role="group" aria-label="Export as">
      <button data-mode="line" class="${cur.mode === 'line' ? 'active' : ''}" aria-pressed="${cur.mode === 'line'}" title="Only the edges you flew, as lines">Fire line</button>
      <button data-mode="perimeter" class="${cur.mode === 'perimeter' ? 'active' : ''}" aria-pressed="${cur.mode === 'perimeter'}" title="Close the flown edges into one shape and work out the acres">Perimeter</button>
    </div>
    <p class="small">${esc(note)}</p>
    ${r.ring ? `<div class="row">${editing ? '<button id="perEditDone" class="primary">Done editing</button>' : '<button id="perEdit" title="Drag corners, tap a corner to remove it, tap a small circle to add one">Edit shape</button>'}${cur.edited ? '<button id="perEditReset" class="link">Undo my edits</button>' : ''}</div>` : ''}
    <h3>Flights</h3>
    <div id="perFlights">${cur.flights.map((f, i) => flightRow(f, i)).join('')}</div>
    <label class="check" id="perHillRow"${layerCovers('kyHillshade', boundsOf(cur.flights.flatMap(f => [f.track[0], f.track.at(-1)])) || { s: 0, n: 0, w: 0, e: 0 }) ? '' : ' hidden'}><input id="perHill" type="checkbox"${map.hasLayer(hillshade) ? ' checked' : ''}> Show the Kentucky LiDAR hillshade</label>
    <label>Fire name<input id="perName" type="search" autocomplete="off" placeholder="for example Smith Fire" value="${esc(pref('perimeterName', ''))}"></label>
    <label class="check"><input id="perTrack" type="checkbox"${pref('perimeterTrack', false) ? ' checked' : ''}> Also include the whole flights (trips out and back)</label>
    <div class="row">
      <button id="perShare" class="primary" title="AirDrop, Messages, Mail, Save to Files and other apps">Share KML…</button>
      <button id="perSave" title="Save the KML to this device">Save KML</button>
    </div>
    <div class="row">
      ${r.ring ? '<button id="perArea" title="Plan a photo-mapping flight over the burned area">Map this area</button>' : ''}
      <button id="perClear" class="link">Remove all flights</button>
    </div>`;
  if (!canShareFiles()) { $('perShare').hidden = true; $('perSave').classList.add('primary'); }
  box.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
    if (cur.mode === b.dataset.mode) return;
    if (editing) stopEdit();
    cur.mode = b.dataset.mode; save(); render(); draw();
  });
  bindFlights();
  if ($('perEdit')) $('perEdit').onclick = startEdit;
  if ($('perEditDone')) $('perEditDone').onclick = () => { stopEdit(); render(); };
  if ($('perEditReset')) $('perEditReset').onclick = () => { cur.edited = null; if (editing) stopEdit(); save(); render(); draw(); };
  $('perHill').onchange = e => { e.target.checked ? hillshade.addTo(map) : hillshade.remove(); setPref('perimeterHill', e.target.checked); };
  $('perName').onchange = e => setPref('perimeterName', e.target.value.trim());
  $('perTrack').onchange = e => setPref('perimeterTrack', e.target.checked);
  $('perShare').onclick = () => exportKml(true);
  $('perSave').onclick = () => exportKml(false);
  if ($('perArea')) $('perArea').onclick = useAsArea;
  $('perClear').onclick = () => {
    if (!confirm('Remove all flights from the fire tool?')) return;
    if (editing) stopEdit();
    cur = { flights: [], mode: 'line', edited: null }; save(); layer.clearLayers(); render();
  };
}

function flightRow(f, i) {
  const n = f.track.length;
  const lenM = lineLength(piece(f));
  const trimmed = f.start !== f.auto.start || f.end !== f.auto.end;
  return `<div class="per-flight${i === selFlight ? ' sel' : ''}" data-i="${i}">
    <div class="row between"><label class="check"><input type="checkbox" data-on="${i}"${f.on ? ' checked' : ''}> <b>${esc(f.name)}</b></label>
      <span class="small muted">${fmtDist(lenM)} of edge${f.auto.loop ? ' · full loop' : ''}</span></div>
    <details data-trim="${i}"${i === selFlight && trimmed ? ' open' : ''}><summary class="small">Trim the trip out and back</summary>
      <label class="small">Fire edge starts <span class="muted" data-lbl="s${i}"></span><input type="range" data-s="${i}" min="0" max="${n - 1}" value="${f.start}"></label>
      <label class="small">Fire edge ends <span class="muted" data-lbl="e${i}"></span><input type="range" data-e="${i}" min="0" max="${n - 1}" value="${f.end}"></label>
      <div class="row"><button class="link" data-reset="${i}">Back to GridFly's trim</button><button class="link" data-all="${i}">Use the whole flight</button><button class="link" data-rm="${i}">Remove this flight</button></div>
    </details>
  </div>`;
}

function bindFlights() {
  const box = $('perFlights');
  const lbl = (i) => {
    const f = cur.flights[i];
    const tx = k => { const t = f.track[k]?.t; return `(point ${k + 1} of ${f.track.length}${t != null ? ', ' + fmtStamp(t).slice(11) : ''})`; };
    box.querySelector(`[data-lbl="s${i}"]`).textContent = tx(f.start);
    box.querySelector(`[data-lbl="e${i}"]`).textContent = tx(f.end);
  };
  cur.flights.forEach((_, i) => lbl(i));
  const changed = () => { if (cur.edited) { cur.edited = null; toast('Your edits to the shape were undone because the flights changed.', 5000); } };
  box.querySelectorAll('[data-on]').forEach(c => c.onchange = () => { cur.flights[+c.dataset.on].on = c.checked; changed(); save(); render(); draw(); });
  box.querySelectorAll('[data-trim]').forEach(d => d.addEventListener('toggle', () => { if (d.open) { selFlight = +d.dataset.trim; draw(); } }));
  const slide = (attr, key) => box.querySelectorAll(`[data-${attr}]`).forEach(inp => {
    const i = +inp.dataset[attr];
    inp.addEventListener('input', () => {
      const f = cur.flights[i];
      f[key] = +inp.value;
      if (f.end - f.start < 2) { if (key === 'start') f.start = Math.max(0, f.end - 2); else f.end = Math.min(f.track.length - 1, f.start + 2); inp.value = f[key]; }
      selFlight = i; lbl(i); draw();
    });
    inp.addEventListener('change', () => { changed(); save(); render(); });
  });
  slide('s', 'start');
  slide('e', 'end');
  box.querySelectorAll('[data-reset]').forEach(b => b.onclick = () => { const f = cur.flights[+b.dataset.reset]; f.start = f.auto.start; f.end = f.auto.end; changed(); save(); render(); draw(); });
  box.querySelectorAll('[data-all]').forEach(b => b.onclick = () => { const f = cur.flights[+b.dataset.all]; f.start = 0; f.end = f.track.length - 1; changed(); save(); render(); draw(); });
  box.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { cur.flights.splice(+b.dataset.rm, 1); selFlight = 0; changed(); save(); render(); draw(); });
}

// ---------- Map ----------

function draw() {
  layer.clearLayers();
  if (!cur.flights.length) return;
  const r = result();
  if (r.ring && !editing) L.polygon(r.ring.map(ll), { color: COLORS.edge, weight: 1, opacity: 0.6, fillColor: COLORS.edge, fillOpacity: 0.15, interactive: false }).addTo(layer);
  cur.flights.forEach(f => L.polyline(f.track.map(ll), { color: COLORS.track, weight: 2, opacity: f.on ? 0.85 : 0.35, dashArray: '4 6', interactive: false }).addTo(layer));
  for (const j of r.joins) L.polyline([ll(j.a), ll(j.b)], { color: COLORS.join, weight: 3, dashArray: '8 6', interactive: false }).addTo(layer);
  for (const e of r.edges) L.polyline(e.points.map(ll), { color: COLORS.edge, weight: 4, interactive: false }).addTo(layer);
  const f = cur.flights[selFlight];
  if (f?.on) {
    const dot = (p, text) => L.circleMarker(ll(p), { radius: 6, color: '#fff', weight: 2, fillColor: COLORS.edge, fillOpacity: 1 }).bindTooltip(text).addTo(layer);
    dot(f.track[f.start], `${f.name}: edge starts`);
    dot(f.track[f.end], `${f.name}: edge ends`);
  }
}

function fit() {
  const pts = cur.flights.flatMap(f => f.track);
  if (!pts.length) return;
  const wide = window.matchMedia('(min-width: 700px)').matches;
  const dock = $('perimeter').querySelector('.dialog').getBoundingClientRect();
  // Keep the flights clear of the planning panel (left) and of this panel (right, or the bottom on phones).
  const panel = document.getElementById('panel')?.getBoundingClientRect();
  const left = wide && panel && panel.width > 0 && !document.body.classList.contains('panel-hidden') ? Math.round(panel.right) + 20 : 20;
  const pad = wide ? { paddingTopLeft: [left, 80], paddingBottomRight: [Math.round(window.innerWidth - dock.left) + 20, 20] } : { paddingTopLeft: [20, 80], paddingBottomRight: [20, Math.round(window.innerHeight - dock.top) + 20] };
  map.fitBounds(L.latLngBounds(pts.map(ll)).pad(0.05), { maxZoom: 18, ...pad });
}

function autoHillshade() {
  const b = boundsOf(cur.flights.flatMap(f => [f.track[0], f.track.at(-1)]));
  if (b && layerCovers('kyHillshade', b) && pref('perimeterHill', true) && !map.hasLayer(hillshade)) hillshade.addTo(map);
}

// ---------- Editing the perimeter by hand ----------

const icon = (cls, size) => L.divIcon({ className: '', html: `<div class="${cls}" style="width:${size}px;height:${size}px"></div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
const COARSE = window.matchMedia?.('(pointer: coarse)').matches;

function startEdit() {
  const r = result();
  if (!r.ring) return;
  if (!cur.edited) {
    // Few enough corners to drag by hand.
    let tol = 4, ring = simplify(r.ring.concat([r.ring[0]]), 4).slice(0, -1);
    while (ring.length > MAX_EDIT && tol < 200) { ring = simplify(r.ring.concat([r.ring[0]]), tol).slice(0, -1); tol *= 1.6; }
    cur.edited = ring;
  }
  editing = true;
  render();
  drawEdit();
}

function stopEdit() {
  editing = false;
  editLayer.clearLayers();
  save();
  draw();
}

function drawEdit() {
  editLayer.clearLayers();
  draw();
  const ring = cur.edited;
  const poly = L.polygon(ring.map(ll), { color: COLORS.edge, weight: 2, fillColor: COLORS.edge, fillOpacity: 0.15, interactive: false }).addTo(editLayer);
  const big = COARSE ? 18 : 12;
  ring.forEach((p, i) => {
    const m = L.marker(ll(p), { icon: icon('vertex-icon', big), draggable: true, autoPan: true }).addTo(editLayer);
    m.on('drag', e => { const q = e.target.getLatLng(); ring[i] = { lat: q.lat, lon: q.lng }; poly.setLatLngs(ring.map(ll)); });
    m.on('dragend', () => { save(); drawEdit(); refreshHead(); });
    m.on('click', () => {
      if (ring.length <= 3) return toast('A perimeter needs at least 3 corners.');
      ring.splice(i, 1); save(); drawEdit(); refreshHead();
    });
  });
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length];
    const mid = { lat: (p.lat + q.lat) / 2, lon: (p.lon + q.lon) / 2 };
    L.marker(ll(mid), { icon: icon('mid-icon', COARSE ? 14 : 10) }).addTo(editLayer)
      .on('click', () => { ring.splice(i + 1, 0, mid); save(); drawEdit(); refreshHead(); });
  });
}

// Update the acres while editing without rebuilding the panel (which would drop the slider focus).
function refreshHead() {
  const r = result();
  const b = document.querySelector('#perResult .ready b');
  if (b && r.ring) b.textContent = `${fmtNum(r.areaM2 / ACRE_M2)} acres${r.joins.length ? ' (approx.)' : ''}`;
  const s = document.querySelector('#perResult .ready span');
  if (s && r.ring) s.textContent = `${fmtNum(r.areaM2 / 10000)} ha · perimeter ${fmtDist(r.lengthM)}`;
}

// ---------- Export ----------

const canShareFiles = () => {
  try { return !!navigator.canShare?.({ files: [new File(['x'], 'x.kml', { type: KML_TYPE })] }); } catch { return false; }
};

function buildKml() {
  const r = result();
  if (!r.edges.length) throw new Error('Tick at least one flight first.');
  const typed = ($('perName')?.value || '').trim();
  const name = typed || 'Fire';
  const time = firstTime();
  const tracks = $('perTrack')?.checked ? onFlights().map(f => ({ name: `${f.name} (whole flight)`, points: simplify(f.track, 0.5) })) : [];
  const source = onFlights().map(f => f.name).join(', ') + (cur.edited ? '; perimeter edited by hand' : '');
  const text = fireKml({ name, time, edges: r.edges.map(e => ({ name: `Fire edge: ${e.name}`, points: e.points })), ring: r.ring, areaM2: r.areaM2, lengthM: r.lengthM, joins: r.joins, tracks, source });
  return { blob: new Blob([text], { type: KML_TYPE }), file: perimeterFileName(typed || 'fire', time, r.ring ? 'perimeter' : 'fire-line') };
}

async function exportKml(share) {
  let k;
  try { k = buildKml(); } catch (e) { return toast(e.message, 5000); }
  if (share) {
    try {
      await navigator.share({ files: [new File([k.blob], k.file, { type: KML_TYPE })], title: k.file });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
      toast('Sharing did not work here, so the KML was saved instead.', 5000);
    }
  }
  await download(k.blob, k.file);
}

function useAsArea() {
  const r = result();
  if (!r.ring) return;
  // Fewer corners are easier to edit: 3 m is far below the edge margin of any mapping flight.
  let ring = simplify(r.ring.concat([r.ring[0]]), 3).slice(0, -1);
  if (ring.length < 3) ring = r.ring;
  pushUndo();
  state.polygon = ring;
  if (state.goal === 'orbit' || state.goal === 'corridor') state.goal = 'grid';
  toggle(false);
  emit('render');
  emit('plan', { geometry: true });
  emit('fit', ring);
  toast('The fire perimeter is now the area to map. Pick the quality in the panel.', 5000);
}

// ---------- Start ----------

export function initPerimeter() {
  restore();
  $('btnPerimeter').onclick = () => { $('mainMenu').open = false; toggle(true); };
  $('btnPerimeterClose').onclick = () => toggle(false);
  $('btnPerOpen').onclick = () => $('perFiles').click();
  $('perFiles').onchange = e => { openFiles(e.target.files); e.target.value = ''; };
  $('perPhantom').href = PHANTOMHELP;
  const z = $('perimeter').querySelector('.dialog');
  ['dragenter', 'dragover'].forEach(t => z.addEventListener(t, e => { e.preventDefault(); e.stopPropagation(); z.classList.add('over'); }));
  z.addEventListener('dragleave', () => z.classList.remove('over'));
  z.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); z.classList.remove('over'); openFiles(e.dataTransfer.files); });
  if (cur.flights.length) { autoHillshade(); draw(); }
  render();
}

/** Flight files dropped on the map (.srt, .txt, .gpx, .csv). */
export function openPerimeterFiles(files) {
  toggle(true);
  openFiles(files);
}

