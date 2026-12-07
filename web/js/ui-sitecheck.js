/* global L */
// Step 5: weather, light, airspace and obstacle checks for the planned area.

import { fetchWeather, fetchObstacles, fetchAirspace, fetchKp, fetchNationalPark, judgeHour, kpAt, kpSummary, kpWords, kpLevel, laancAdvice, FAA_VIEWER, FAA_TFR_SITE, FAA_LAANC_PAGE } from './sitecheck.js';
import { goodLightWindow, sunTimes } from './sun.js';
import { centroid, convexHull } from './geo.js';
import { weatherDays, nowVerdict, obstacleWarnings, airspaceWarnings, metresToFeet } from './presets.js';
import { $, state, areaList, on, emit, esc, debounce, fmtLen } from './state.js';
import * as store from './store.js';
import { settings } from './plan.js';
import { layers } from './ui-map.js';

const S = { weather: null, wkey: null, obstacles: null, airspace: null, kp: null, parks: null, gkey: null, busy: {}, err: {}, savedAt: {} };
const hm = d => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const LABEL = { good: 'Good', ok: 'OK', bad: 'Not good' };

export function siteArea() {
  if (areaList().length > 1) return convexHull(areaList().flat()); // several areas: one outline around all of them
  if (state.polygon.length >= 3) return state.polygon;
  if (state.waypoints.length) return state.waypoints;
  if (state.line.length >= 2) return state.line;
  if (state.center) return [state.center];
  return null;
}

// Flight height above ground used for the checks.
export function flightAgl() {
  const s = settings();
  return state.source && !state.plan && state.waypoints.length ? Math.max(...state.waypoints.map(w => w.height)) : s.alt;
}

// A saved forecast may be old and for another flight height: keep the hours still ahead and judge them again.
const upcoming = hours => {
  const agl = flightAgl();
  return hours.filter(h => new Date(h.time).getTime() >= Date.now() - 3600000)
    .map(h => { const x = { ...h, time: new Date(h.time) }; x.kp = kpAt(S.kp, x.time.getTime() + 1800000); return { ...x, ...judgeHour(x, agl, state.unit) }; });
};

const pill = v => `<span class="pill ${v}">${LABEL[v] || '—'}</span>`;

// Results are saved per area so the checks can still be shown with no signal.
// A fresh answer replaces the saved one; a failed check falls back to the saved copy and says how old it is.
async function check(kind, key, fetcher, isCurrent) {
  const skey = kind + ':' + key;
  S.busy[kind] = true; S.err[kind] = null; S.savedAt[kind] = null;
  render();
  try {
    const data = await fetcher();
    if (!isCurrent()) return false;
    S[kind] = data;
    await store.set('site', skey, { at: Date.now(), data });
    return true;
  } catch (e) {
    if (!isCurrent()) return false;
    const saved = await store.get('site', skey);
    if (saved) { S[kind] = saved.data; S.savedAt[kind] = saved.at; }
    else { S[kind] = null; S.err[kind] = e.message; }
    return false;
  } finally {
    if (isCurrent()) { S.busy[kind] = false; render(); }
  }
}

function run(force = false) {
  const area = siteArea();
  if (!area) { render(); return Promise.resolve(); }
  const c = centroid(area);
  const agl = flightAgl();
  const gkey = JSON.stringify([c.lat.toFixed(3), c.lon.toFixed(3), area.length]);
  const wkey = gkey + Math.round(agl / 10);
  const jobs = [];
  if (force || wkey !== S.wkey) {
    S.wkey = wkey;
    // Saved by location only: the hours are judged again for the current height when shown.
    jobs.push(check('weather', gkey, () => fetchWeather(c.lat, c.lon, agl), () => S.wkey === wkey));
    // Kp is one worldwide forecast, saved under one key.
    jobs.push(check('kp', 'world', fetchKp, () => S.wkey === wkey));
  }
  if (force || gkey !== S.gkey) {
    S.gkey = gkey;
    jobs.push(check('obstacles', gkey, () => fetchObstacles(area), () => S.gkey === gkey));
    jobs.push(check('airspace', gkey, () => fetchAirspace(area), () => S.gkey === gkey));
    jobs.push(check('parks', gkey, () => fetchNationalPark(area), () => S.gkey === gkey));
  }
  render();
  return Promise.all(jobs);
}

const ago = t => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 90 ? `${Math.max(1, m)} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `on ${new Date(t).toLocaleDateString()}`;
};
const savedNote = kind => S.savedAt[kind] ? `<p class="small saved-note">Offline: saved ${ago(S.savedAt[kind])}</p>` : '';

function weatherCard(c) {
  if (S.busy.weather && !S.weather) return '<p class="muted small">Checking…</p>';
  if (S.err.weather) return `<p class="small">${esc(S.err.weather)}</p>`;
  if (!S.weather) return '<p class="muted small">Waiting for an area.</p>';
  const hours = upcoming(S.weather.hours);
  if (!hours.length) return `${savedNote('weather')}<p class="small">Saved forecast expired. Refresh with signal.</p>`;
  const now = nowVerdict(hours);
  const days = weatherDays(hours, new Date(), 7);
  const rows = days.slice(0, 2).map(d => `<div class="wxrow"><b>${d.label}</b> ${d.verdict ? pill(d.verdict) : ''}
    <span class="small">${d.windows.length ? d.windows.map(w => `${hm(w.start)}–${hm(w.end)}`).join(', ') : d.verdict ? 'no good window' : 'no data'}</span>
    <div class="strip">${d.hours.map(h => `<i class="${h.verdict}" title="${esc(hm(h.time) + ': ' + (h.reasons.join('; ') || 'looks good'))}"></i>`).join('')}</div></div>`).join('');
  const later = days.slice(2).filter(d => d.verdict).map(d => `<li><b>${d.label}</b> ${pill(d.verdict)} <span class="small">${d.windows.length ? d.windows.map(w => `${hm(w.start)}–${hm(w.end)}`).join(', ') : 'no good window'}</span></li>`).join('');
  const rest = later ? `<p class="small" title="Forecasts get less sure further ahead"><b>Later this week</b></p><ul class="small tight nobullet">${later}</ul>` : '';
  const sun = sunTimes(new Date(), c.lat, c.lon), light = goodLightWindow(new Date(), c.lat, c.lon, 30);
  return `${savedNote('weather')}<div class="row between"><b>Right now</b> ${now ? pill(now.verdict) : ''}</div>
    ${now?.reasons.length ? `<p class="small muted">${esc(now.reasons.join('; '))}</p>` : ''}${rows}${rest}
    <p class="small">Sun ${sun.sunrise ? `${hm(sun.sunrise)}–${hm(sun.sunset)}` : 'up or down all day'} · ${light ? `<span title="Sun above 30°">best light ${hm(light.start)}–${hm(light.end)}</span>` : 'low sun, long shadows'}</p>`;
}

function kpCard() {
  if (S.busy.kp && !S.kp) return '<p class="muted small">Checking…</p>';
  if (S.err.kp) return `<p class="small">${esc(S.err.kp)}</p>`;
  const sum = S.kp && kpSummary(S.kp, new Date(), 24);
  if (!sum) return S.kp ? `${savedNote('kp')}<p class="small">Saved forecast expired. Refresh with signal.</p>` : '<p class="muted small">Waiting for an area.</p>';
  const num = k => (Math.round(k * 10) / 10);
  const now = sum.now != null ? `<div class="row between"><b>Right now</b> ${pill(kpLevel(sum.now))}</div><p class="small">Kp ${num(sum.now)}: ${kpWords(sum.now)}.</p>` : '';
  const next = sum.peak != null ? `<p class="small">Next 24 hours: at most Kp ${num(sum.peak)} (${kpWords(sum.peak)}${sum.peak >= 5 ? ` around ${hm(sum.peakAt)}` : ''}).</p>` : '';
  return savedNote('kp') + now + next +
    '<p class="small muted" title="Geomagnetic storms disturb GPS and the compass, so the drone may drift. 5+ is a caution, 7+ is bad.">Kp 5+ caution · 7+ bad</p>';
}

function laancNote(agl) {
  const a = laancAdvice(S.airspace, agl);
  if (!a) return '';
  const ceil = a.lowestFt === 0 ? '0 ft' : `${a.lowestFt} ft`;
  const where = a.airports.length ? ` near ${esc(a.airports.slice(0, 3).join(', '))}` : '';
  const why = a.zero
    ? `The FAA grid ceiling here is ${ceil}${where}: that cell cannot be approved automatically, so you must ask the FAA for authorisation through FAA DroneZone and wait for an answer.`
    : a.overCeiling
      ? `The lowest FAA grid ceiling here is ${ceil}${where}, under your flight height of ${Math.round(a.aglFt)} ft. Lower the flight height to the ceiling, or get authorisation for the full height.`
      : `This is controlled airspace${where}. The lowest FAA grid ceiling is ${ceil}, and your flight height of ${Math.round(a.aglFt)} ft is under it.`;
  return `<p class="bad-note"><b>You need FAA authorisation (LAANC) to fly here.</b> ${why}</p>
    <p class="small">How: open an FAA-approved LAANC app (the list is on <a href="${FAA_LAANC_PAGE}" target="_blank" rel="noopener">the FAA's LAANC page</a>), pick the date, time, place and height, and you usually get an answer within seconds. Do it before you fly, and do not exceed the approved height.</p>`;
}

function parkNote() {
  if (S.err.parks || !S.parks?.length) return '';
  return `<p class="bad-note"><b>This area is inside a US National Park Service area (${esc(S.parks.slice(0, 3).join(', '))}).</b> Launching, landing or flying a drone there is prohibited without a permit from the park.</p>`;
}

function tfrNote() {
  return `<p class="small"><a href="${FAA_TFR_SITE}" target="_blank" rel="noopener" title="Temporary flight restrictions can appear at short notice. Check on the day (US).">Check TFRs ↗</a></p>`;
}

function airspaceCard(agl) {
  const link = `<a href="${FAA_VIEWER}" target="_blank" rel="noopener">FAA facility map ↗</a>`;
  if (S.busy.airspace && !S.airspace) return '<p class="muted small">Checking…</p>';
  if (S.err.airspace) return `${parkNote()}<p class="small">${esc(S.err.airspace)}</p><p class="small">${link}</p>${tfrNote()}`;
  if (!S.airspace) return '<p class="muted small">Waiting for an area.</p>';
  return savedNote('airspace') + parkNote() + laancNote(agl) + airspaceBody(agl, link) + tfrNote();
}

function airspaceBody(agl, link) {
  if (!S.airspace.length) return `<p class="small" title="FAA data covers the US only, and not every airport, park or no-fly zone. Elsewhere use your country's airspace app.">No FAA ceilings here</p><p class="small">${link}</p>`;
  const low = airspaceWarnings(S.airspace, agl);
  const ceil = c => c.ceiling === 0 ? '0 ft (no flying without FAA authorisation)' : `${c.ceiling} ft`;
  return (low.length
    ? `<p class="bad-note"><b>Check before you fly:</b> the lowest ceiling here is ${ceil(low[0])}${low[0].airport ? ` near ${esc(low[0].airport)}` : ''}, below your flight height of ${Math.round(metresToFeet(agl))} ft. Lower the flight height or get authorisation (LAANC).</p>`
    : `<p class="small">${Math.round(metresToFeet(agl))} ft is under the ceilings on the map.</p>`) +
    `<p class="small">${link}</p>`;
}

function obstacleCard(agl) {
  if (S.busy.obstacles && !S.obstacles) return '<p class="muted small">Finding obstacles…</p>';
  if (S.err.obstacles) return `<p class="small">${esc(S.err.obstacles)}</p>`;
  if (!S.obstacles) return '<p class="muted small">Waiting for an area.</p>';
  const warn = obstacleWarnings(S.obstacles, siteArea(), agl);
  return savedNote('obstacles') + `<p class="small" title="OpenStreetMap is not complete: always look around on site.">${S.obstacles.length} mapped nearby</p>` +
    (warn.length ? `<p class="bad-note"><b>${warn.length} obstacle${warn.length === 1 ? '' : 's'} reach${warn.length === 1 ? 'es' : ''} your flight height:</b></p><ul class="small tight">${warn.slice(0, 6).map(o => `<li>${esc(o.type)}${o.name ? ' ' + esc(o.name) : ''}, about ${fmtLen(o.height)} tall</li>`).join('')}${warn.length > 6 ? `<li>…and ${warn.length - 6} more</li>` : ''}</ul>` +
      `<p class="small">Fly ${fmtLen(10)}+ above them, or keep clear.</p>`
      : '');
}

function drawLayers(agl) {
  layers.site.clearLayers();
  (S.airspace || []).forEach(cell => {
    const low = Number.isFinite(cell.ceiling) && cell.ceiling < metresToFeet(agl);
    const color = low ? '#e5484d' : '#f5a524';
    cell.geometry.forEach(ring => {
      const poly = L.polygon(ring.map(p => [p.lat, p.lon]), { color, weight: 1, fillOpacity: low ? 0.18 : 0.08, interactive: false }).addTo(layers.site);
      poly.bindTooltip(`${cell.ceiling} ft`, { permanent: true, direction: 'center', className: 'ceil-label' });
    });
  });
  const warn = new Set(obstacleWarnings(S.obstacles || [], siteArea(), agl));
  (S.obstacles || []).forEach(o => {
    const color = warn.has(o) ? '#e5484d' : '#8b95a5';
    const tip = `${o.type}${o.name ? ' ' + o.name : ''}, ~${fmtLen(o.height)}`;
    if (o.geometry && o.geometry.length > 1) L.polyline(o.geometry.map(p => [p.lat, p.lon]), { color, weight: 2, dashArray: '4 4', interactive: false }).addTo(layers.site);
    L.circleMarker([o.lat, o.lon], { radius: warn.has(o) ? 6 : 3, color, weight: 1.5, fillColor: color, fillOpacity: 0.7 }).bindTooltip(tip).addTo(layers.site);
  });
}

// The one-line verdict shown on each closed card: [pill verdict, text].
function weatherLine() {
  if (!S.weather) return [null, S.busy.weather ? 'Checking…' : ''];
  const hours = upcoming(S.weather.hours);
  if (!hours.length) return [null, 'Expired'];
  const now = nowVerdict(hours), today = weatherDays(hours, new Date(), 1)[0];
  const w = today?.windows[0];
  return [now?.verdict, w ? `best ${hm(w.start)}–${hm(w.end)}` : 'no good window today'];
}
function kpLine() {
  const sum = S.kp && kpSummary(S.kp, new Date(), 24);
  if (!sum || sum.now == null) return [null, S.busy.kp ? 'Checking…' : ''];
  return [kpLevel(Math.max(sum.now, sum.peak ?? 0)), `Kp ${Math.round(sum.now * 10) / 10}`];
}
function airLine(agl, low) {
  if (!S.airspace) return [null, S.busy.airspace ? 'Checking…' : S.err.airspace ? 'Not checked' : ''];
  if (S.parks?.length) return ['bad', 'National Park'];
  const a = laancAdvice(S.airspace, agl);
  if (low.length) return ['bad', `${low[0].ceiling} ft ceiling`];
  if (a) return ['ok', 'LAANC needed'];
  if (!S.airspace.length) return [null, 'No FAA data'];
  return ['good', `${Math.min(...S.airspace.map(c => c.ceiling))} ft ceiling`];
}
function obsLine(agl, obs) {
  if (!S.obstacles) return [null, S.busy.obstacles ? 'Checking…' : S.err.obstacles ? 'Not checked' : ''];
  return obs.length ? ['bad', `${obs.length} above ${fmtLen(agl)}`] : ['good', `None above ${fmtLen(agl)}`];
}

function render() {
  const box = $('siteBody');
  const area = siteArea();
  const agl = flightAgl();
  const low = airspaceWarnings(S.airspace, agl);
  const obs = obstacleWarnings(S.obstacles || [], area, agl);
  state.site = { airspaceBlock: low, obstacleWarn: obs, laanc: !!laancAdvice(S.airspace, agl), nationalPark: !!(S.parks && S.parks.length), now: S.weather ? nowVerdict(upcoming(S.weather.hours)) : null };
  drawLayers(agl);
  if (!area) {
    box.innerHTML = '<p class="muted">Draw an area to run checks.</p>';
  } else {
    const c = centroid(area);
    // One verdict line per check; a card opens by itself when something needs attention.
    const open = new Set([...box.querySelectorAll('details[open]')].map(d => d.dataset.k));
    const card = (k, title, [verdict, line], body) => `<details class="card site-card" data-k="${k}"${verdict === 'bad' || open.has(k) ? ' open' : ''}>
      <summary><b>${title}</b>${verdict ? pill(verdict) : ''}<span class="small muted">${esc(line || '')}</span></summary>${body}</details>`;
    box.innerHTML = card('wx', 'Weather', weatherLine(), weatherCard(c)) + card('kp', 'Kp', kpLine(), kpCard()) +
      card('air', 'Airspace', airLine(agl, low), airspaceCard(agl)) + card('obs', 'Obstacles', obsLine(agl, obs), obstacleCard(agl));
  }
  emit('site');
}

export function initSiteCheck() {
  const later = debounce(() => run(false), 1500);
  on('plan', later);
  $('btnSiteRefresh').onclick = () => run(true);
  $('alt').addEventListener('change', later);
  let shownUnit = state.unit;
  on('render', () => { if (state.unit !== shownUnit) { shownUnit = state.unit; render(); } }); // wind speeds follow the m / ft switch
  render();
}

export const siteCheckNow = () => run(false);
/** Runs every check again and waits for them, so the results are saved for offline use. Resolves to [true, …] per check that worked. */
export const siteCheckSave = () => run(true);
