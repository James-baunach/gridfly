/* global L */
// Step 6: get the mission onto the drone (controller-specific), plus the pre-flight checklist.

import { readFile, buildKmz } from './wpml.js';
import { gridMetrics } from './grid.js';
import { microSdPackage, microSdReadme } from './exporters.js';
import { buildChecklist, checklistHtml, checklistText } from './checklist.js';
import { movingPhotos } from './blur.js';
import * as helper from './installer.js';
import { CONTROLLERS, HELPER_CONTROLLERS } from './presets.js';
import { $, state, on, emit, toast, esc, fmtTime, download } from './state.js';
import { computeMissions, settings, exportOpts, buildMissionFiles, photoEstimate, setFlown, setResume } from './plan.js';
import { layers, fitTo } from './ui-map.js';

const FINISH = { goHome: 'return to home', noAction: 'hover', autoLand: 'land', gotoFirstWaypoint: 'go to the first point' };
let results = [];      // install result lines (kept across re-renders)
let backups = null;
let experimental = false;
let busy = false;
let resumeOpen = null;  // mission index whose "where did it stop?" form is open

export function checklistCtx() {
  const s = settings();
  const missions = computeMissions();
  const m = gridMetrics(s.cam, s.alt, s.front, s.side);
  return {
    missions, home: state.home || state.waypoints[0] || null, homeGround: state.homeGround, droneKey: s.droneKey, controller: s.controller,
    captureMode: state.plan?.captureMode || 'waypoint', interval: state.plan?.interval ?? null, alt: s.alt, gsd: state.plan?.gsd ?? m.gsd,
    photoCount: photoEstimate(missions), finishAction: FINISH[s.finish] || s.finish,
    unit: state.unit, speed: state.plan?.speed ?? s.speed, moving: movingPhotos({ turnMode: s.turnMode, captureMode: state.plan?.captureMode }),
  };
}

// Things that should stop you from flying yet.
export function blockers() {
  const out = [];
  const s = settings();
  const c = buildChecklist(checklistCtx());
  for (const sec of c.sections) for (const i of sec.items) if (i.level === 'stop') out.push(i.text);
  if (state.waypoints.length) {
    if (state.terrainStale) out.push('Points or takeoff moved since heights were set. Re-apply heights.');
    else if (s.terrain && state.plan?.goal !== 'orbit' && state.waypoints.every(w => w.ground === undefined)) out.push('Terrain follow is on but heights aren\'t worked out yet.');
  }
  for (const a of state.site.airspaceBlock || []) {
    out.push(`Airspace ceiling ${a.ceiling} ft is below your height. Lower it or get authorisation.`);
    break;
  }
  return { list: out, checklist: c };
}

const slotsOf = () => state.controllers.flatMap((c, ci) => c.missions.map(m => ({ ...m, ci, key: `${ci}|${m.id}`, label: `${c.device}: ${m.id.slice(0, 8)} · ${m.modified ? new Date(m.modified).toLocaleString() : '?'}` })));

function steps(lines) {
  return `<ol class="small">${lines.map(l => `<li>${l}</li>`).join('')}</ol>`;
}

function readmeSteps(missions) {
  const text = microSdReadme(missions.map((m, i) => ({ name: `${i + 1}` }))).split('\r\n');
  const items = [];
  for (const l of text) {
    if (/^\d+\.\s/.test(l)) items.push(l.replace(/^\d+\.\s/, ''));
    else if (/^\s+\S/.test(l) && items.length) items[items.length - 1] += ' ' + l.trim();
  }
  return steps(items.map(esc));
}

function missionRows(missions, withSelect) {
  const slots = slotsOf();
  return missions.map(m => {
    const opts = `<option value="">Don't install</option>` +
      slots.map(s => `<option value="${s.key}" ${state.targets[m.index] === s.key ? 'selected' : ''}>${esc(s.label)}</option>`).join('') +
      (experimental ? state.controllers.map((c, ci) => `<option value="new|${ci}" ${state.targets[m.index] === `new|${ci}` ? 'selected' : ''}>New mission slot on ${esc(c.device)} (experimental)</option>`).join('') : '');
    const status = m.flown ? ' <span class="pill good">Flown</span>'
      : m.resumedFrom ? ` <span class="pill ok">Rest from point ${m.resumedFrom + 1}</span>` : '';
    return `<div class="mission-row${m.flown ? ' flown' : ''}">
      <span class="swatch" style="background:${m.color}"></span>
      <span class="name">Mission ${m.index + 1}${Number.isInteger(m.zone) ? ` <span class="small">from L${m.zone + 1}</span>` : ''}${status}<br><span class="muted small">${m.resumedFrom ? `points ${m.resumedFrom + 1}–${m.fullCount} of ${m.fullCount}` : `${m.points.length} points`} · ${fmtTime(m.time)}</span></span>
      ${withSelect && state.controllers.length ? `<select data-target="${m.index}" aria-label="Where to install mission ${m.index + 1}">${opts}</select>` : ''}
      <button data-dl="${m.index}" title="Download this mission as a KMZ file">KMZ</button>
      <div class="mission-progress">
        <label class="check small"><input type="checkbox" data-flown="${m.index}" ${m.flown ? 'checked' : ''}> Flown</label>
        ${m.flown ? '' : m.resumedFrom
          ? `<button class="link" data-unresume="${m.index}" title="Fly the whole mission again">Reset</button>`
          : `<button class="link" data-resume="${m.index}" title="Stopped early? Make a mission of the part that is left">Resume…</button>`}
      </div>
      ${resumeOpen === m.index && !m.flown ? resumeForm(m) : ''}
    </div>`;
  }).join('');
}

function resumeForm(m) {
  const sel = state.selected - m.fullStart;
  const guess = sel >= 0 && sel < m.fullCount ? sel + 1 : '';
  return `<div class="card resume-form">
    <label title="The waypoint number DJI Fly showed, 1–${m.fullCount}. The new mission starts there and re-takes its photo. Take off from the same H.">Last waypoint reached
      <input type="number" id="resumeAt" min="2" max="${m.fullCount}" step="1" value="${guess}" placeholder="or tap the waypoint on the map"></label>
    <div class="row"><button class="primary" id="btnResumeGo">Resume from here</button><button id="btnResumeCancel">Cancel</button></div>
  </div>`;
}

function progressHtml(missions) {
  const flown = missions.filter(m => m.flown).length;
  if (!flown && !missions.some(m => m.resumedFrom)) return '';
  const left = missions.filter(m => !m.flown);
  return `<p class="small progress-line"><b>${flown} of ${missions.length} mission${missions.length > 1 ? 's' : ''} flown.</b> ` +
    (left.length ? `Next: mission ${left[0].index + 1}${left[0].resumedFrom ? ` (the rest, from waypoint ${left[0].resumedFrom + 1})` : ''}.`
      : 'All done. Check photos before you leave.') + '</p>';
}

function timerNotice() {
  const p = state.plan;
  return p?.captureMode === 'timer'
    ? `<div class="notice"><b>Set Timed Shot to ${p.interval} s and start it with each mission.</b></div>` : '';
}

function helperBlock(missions) {
  const h = state.helper;
  if (!h.installer) {
    return `<div class="card"><div class="row"><span class="small"><b>Helper off</b>${h.helper ? ' (USB install is Windows only)' : ''}</span><button id="btnKmzAll" class="primary">Download KMZ</button></div>
      <details><summary class="small">Manual install</summary>
      ${h.helper ? '' : '<p class="small">For one-tap install, run <b>GridFly.exe</b> (or <code>start.bat</code>) and use the address it opens.</p>'}
      ${steps([
        'In DJI Fly, save one 2-point mission per battery.',
        'Connect by USB. On a phone choose <i>File transfer</i>.',
        'Copy each KMZ to <code>Android/data/dji.go.v5/files/waypoint/&lt;ID&gt;/</code> as <code>&lt;ID&gt;.kmz</code>.',
        'Reopen DJI Fly and check each mission.'])}</details></div>${progressHtml(missions)}${missionRows(missions, false)}`;
  }
  const hasCtl = state.controllers.length > 0;
  return `<div class="card">${steps([
      `Save ${missions.length} placeholder mission${missions.length > 1 ? 's' : ''} in DJI Fly`,
      'Close DJI Fly',
      `Connect USB${settings().controller === 'rcn-android' ? ' (<i>File transfer</i>)' : ''}`])}
    <div class="row"><button id="btnScan" class="${hasCtl ? '' : 'primary'}">Scan</button></div>
    <div id="controllerList">${controllersHtml()}</div></div>
    ${progressHtml(missions)}${missionRows(missions, true)}
    ${h.experimentalCreate && !state.easy ? `<label class="check" title="Untested: asks the helper to make new mission folders on the controller. DJI Fly may not show them."><input id="expCreate" type="checkbox" ${experimental ? 'checked' : ''}> Create new mission slots (experimental)</label>` : ''}
    <div class="row"><button id="btnInstall" class="primary" ${canInstall(missions) ? '' : 'disabled'}>Install</button>
      <span class="small muted">${canInstall(missions) ? 'Originals are backed up first.' : hasCtl ? 'Pick a placeholder.' : 'Scan first.'}</span></div>
    <div id="installResults">${results.map(r => `<div class="card small">${r}</div>`).join('')}</div>
    <details><summary>Backups &amp; restore</summary><div id="backupBox">${backupsHtml()}</div></details>`;
}

function controllersHtml() {
  if (!state.controllers.length) return state.scanned ? '<p class="small">No DJI Fly missions found. Check it\'s connected (phone: <i>File transfer</i>), DJI Fly is closed and one mission is saved.</p>' : '';
  return state.controllers.map((c, ci) => `<div class="controller"><b>${esc(c.device)}</b> <span class="muted">${esc(c.storage)}</span>
    <table>${c.missions.map(m => `<tr><td><code>${m.id.slice(0, 8)}…</code></td><td>${m.modified ? new Date(m.modified).toLocaleString() : ''}</td>
      <td><button class="link" data-show="${ci}|${m.id}" title="Download this mission from the controller and outline it on the map">Show on map</button></td></tr>`).join('') || '<tr><td>No saved missions</td></tr>'}</table></div>`).join('') +
    `<button class="link" id="btnClearOutline">Clear outlines</button>`;
}

function backupsHtml() {
  if (!state.helper.installer) return '';
  if (!backups) return '<button id="btnBackups">Show backups</button>';
  if (!backups.length) return '<p class="small muted">No backups yet. One is made on every install.</p>';
  const slots = slotsOf();
  return `<table class="small">${backups.slice(0, 12).map((b, i) => `<tr><td>${esc(new Date(b.created).toLocaleString())}</td><td><code>${esc(String(b.mission).slice(0, 8))}</code></td>
    <td>${slots.length ? `<select data-bslot="${i}">${slots.map(s => `<option value="${s.key}" ${s.id === b.mission ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}</select> <button data-restore="${i}">Restore</button>` : '<span class="muted">scan first</span>'}</td></tr>`).join('')}</table>`;
}

const canInstall = missions => !busy && Object.entries(state.targets).some(([k, v]) => v && +k < missions.length);

function deployHtml(missions) {
  const c = settings().controller;
  if (!missions.length) return '<p class="muted">Plan a mission first.</p>';
  const head = `<button class="link small ctl-chip" data-go-drone title="Change controller">${esc(CONTROLLERS[c] || c)} · change</button>${timerNotice()}`;
  if (HELPER_CONTROLLERS.includes(c)) return head + helperBlock(missions);
  if (c === 'rc') {
    return head + `<div class="card"><div class="row"><button id="btnSd" class="primary">Download microSD package</button></div><details><summary class="small">Steps</summary>${readmeSteps(missions)}</details></div>${progressHtml(missions)}${missionRows(missions, false)}`;
  }
  return head + `<div class="card">
    <div class="row"><button id="btnKmzAll" class="primary">Download KMZ${missions.length > 1 ? ' files' : ''}</button></div>
    ${steps([
      'In DJI Fly, save one 2-point mission per battery.',
      'Download the KMZ, or AirDrop it.',
      'Files › On My iPad (or iPhone) › <b>DJI Fly</b> › <i>wayline</i>.',
      'Replace the placeholder KMZ, keep its name.',
      'Force-close DJI Fly, reopen, check the mission.'])}
    <p class="small muted">Folder names can differ between DJI Fly versions.</p></div>${progressHtml(missions)}${missionRows(missions, false)}`;
}

function render() {
  const missions = computeMissions();
  const { list, checklist } = blockers();
  const ready = missions.length > 0 && list.length === 0 && checklist.ready;
  $('readyBanner').innerHTML = !missions.length ? ''
    : ready ? '<div class="ready ok"><b>Ready to fly</b></div>'
      : `<div class="ready no"><b>Not ready yet</b><ul>${list.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>`;
  $('deployBody').innerHTML = deployHtml(missions);
  $('checklistBox').innerHTML = missions.length ? checklistHtml(checklist) : '';
  $('checklistBtns').hidden = !missions.length;
  wire(missions);
}

function wire(missions) {
  const body = $('deployBody');
  const on1 = (id, fn) => { const e = $(id); if (e) e.onclick = fn; };
  const files = () => buildMissionFiles(state.source);
  body.querySelectorAll('[data-dl]').forEach(b => b.onclick = async () => {
    const f = (await files())[+b.dataset.dl];
    download(f.blob, f.name);
  });
  body.querySelectorAll('[data-flown]').forEach(c => c.onchange = () => {
    const k = +c.dataset.flown;
    if (resumeOpen === k) resumeOpen = null;
    setFlown(k, c.checked);
    if (c.checked) delete state.targets[k];
  });
  body.querySelectorAll('[data-resume]').forEach(b => b.onclick = () => { resumeOpen = +b.dataset.resume; render(); $('resumeAt')?.focus(); });
  body.querySelectorAll('[data-unresume]').forEach(b => b.onclick = () => setResume(+b.dataset.unresume, 0));
  on1('btnResumeCancel', () => { resumeOpen = null; render(); });
  on1('btnResumeGo', () => {
    const m = missions[resumeOpen];
    const n = Math.round(+$('resumeAt').value);
    if (!m || !(n >= 2 && n <= m.fullCount)) return toast(`Enter 2 to ${m?.fullCount}. At 1, just fly it again.`, 5000);
    resumeOpen = null;
    setResume(m.index, n - 1);
    toast(`Mission ${m.index + 1} starts at waypoint ${n}. Install it again.`, 5000);
  });
  body.querySelectorAll('[data-target]').forEach(sel => sel.onchange = () => { state.targets[sel.dataset.target] = sel.value; render(); });
  on1('btnScan', scan);
  on1('btnInstall', install);
  on1('btnBackups', loadBackups);
  on1('btnClearOutline', () => layers.preview.clearLayers());
  on1('btnSd', async () => {
    const fs = await files();
    download(await microSdPackage(fs.map(f => ({ blob: f.blob })), { baseName: (state.fileName || 'gridfly').replace(/\.kmz$/i, '') }), 'GridFly-microSD.zip');
  });
  on1('btnKmzAll', async () => { for (const f of await files()) { download(f.blob, f.name); await new Promise(r => setTimeout(r, 500)); } });
  body.querySelectorAll('[data-go-drone]').forEach(b => b.onclick = () => { emit('goStep', 1); $('controller').scrollIntoView({ behavior: 'smooth', block: 'center' }); });
  body.querySelectorAll('[data-show]').forEach(b => b.onclick = () => showOnMap(b.dataset.show));
  body.querySelectorAll('[data-restore]').forEach(b => b.onclick = () => restore(+b.dataset.restore));
  if ($('expCreate')) $('expCreate').onchange = e => { experimental = e.target.checked; render(); };
}

// ---------- Helper actions ----------

async function scan() {
  const btn = $('btnScan');
  btn.disabled = true;
  $('controllerList').innerHTML = '<p class="muted small">Scanning…</p>';
  try {
    state.controllers = await helper.listControllers();
    state.scanned = true;
    state.targets = {};
    const slots = slotsOf().sort((a, b) => (Date.parse(b.modified) || 0) - (Date.parse(a.modified) || 0));
    computeMissions().filter(m => !m.flown).forEach((m, i) => { if (slots[i]) state.targets[m.index] = slots[i].key; });
    render();
  } catch (e) {
    $('controllerList').innerHTML = `<p class="small">Scan failed: ${esc(e.message)}</p>`;
    btn.disabled = false;
  }
}

async function showOnMap(key) {
  const [ci, id] = key.split('|');
  try {
    toast('Copying mission from the controller…');
    const res = await readFile(await helper.fetchMission(state.controllers[+ci], id));
    if (res.kind !== 'mission' || !res.waypoints.length) return toast('That mission has no points yet.');
    layers.preview.clearLayers();
    const pts = res.waypoints.map(w => [w.lat, w.lon]);
    L.polyline(pts, { color: '#f72585', weight: 3, dashArray: '6 6' }).addTo(layers.preview);
    pts.forEach(p => L.circleMarker(p, { radius: 4, color: '#f72585', fillOpacity: 1 }).addTo(layers.preview));
    fitTo(res.waypoints);
    toast(`${res.waypoints.length} points outlined in pink.`);
  } catch (e) { toast('Could not read mission: ' + e.message, 6000); }
}

async function install() {
  const missions = computeMissions();
  const jobs = Object.entries(state.targets).filter(([k, v]) => v && +k < missions.length);
  const used = jobs.map(([, v]) => v).filter(v => !v.startsWith('new|'));
  if (new Set(used).size !== used.length) return toast('Each mission needs its own placeholder.');
  const news = jobs.filter(([, v]) => v.startsWith('new|')).length;
  if (!confirm(`Install ${jobs.length} mission${jobs.length > 1 ? 's' : ''} on the controller?\n${used.length ? 'Placeholders are backed up on this computer first.' : ''}${news ? '\nNew mission slots are EXPERIMENTAL and untested.' : ''}`)) return;
  busy = true;
  render();
  const lines = [];
  for (const [k, v] of jobs) {
    const m = missions[+k];
    const [a, b] = v.split('|');
    try {
      toast(`Installing mission ${m.index + 1}…`, 20000);
      if (a === 'new') {
        const target = state.controllers[+b], tpl = target.missions[0];
        if (!tpl) throw new Error('needs at least one saved mission on the controller to copy from');
        const source = state.source || await readFile(await helper.fetchMission(target, tpl.id));
        const r = await helper.createMission(target, tpl.id, await buildKmz(m.points, exportOpts(m), source));
        lines.push(`Mission ${m.index + 1}: created new slot ${esc(String(r.id).slice(0, 8))}. ${r.verified ? '✓ verified' : '⚠ not verified'} (experimental: check DJI Fly lists it).${r.warning ? ' ' + esc(r.warning) : ''}`);
      } else {
        const target = state.controllers[+a];
        const source = state.source || await readFile(await helper.fetchMission(target, b));
        const r = await helper.installMission(target, b, await buildKmz(m.points, exportOpts(m), source));
        lines.push(`Mission ${m.index + 1} → ${esc(b.slice(0, 8))}: installed. ${r.verified ? '✓ verified (read back and matched)' : '⚠ could not verify'}${r.warning ? ' ' + esc(r.warning) : ''}${r.backup ? ` Backup: ${esc(r.backup)}` : ''}`);
      }
    } catch (e) {
      lines.push(`Mission ${m.index + 1}: FAILED. ${esc(e.message)}`);
    }
  }
  results = [...lines, 'Reopen DJI Fly and check each mission before flying.'].map(l => l);
  busy = false;
  toast('Install finished.', 3000);
  render();
}

async function loadBackups() {
  try { backups = await helper.listBackups(); } catch (e) { return toast('Could not list backups: ' + e.message); }
  render();
  document.querySelector('#deployBody details')?.setAttribute('open', '');
}

async function restore(i) {
  const b = backups[i];
  const key = document.querySelector(`[data-bslot="${i}"]`).value;
  const [ci, id] = key.split('|');
  if (!confirm(`Put the backup from ${new Date(b.created).toLocaleString()} back onto ${id.slice(0, 8)}? The file there now is backed up first.`)) return;
  try {
    const r = await helper.restoreBackup(state.controllers[+ci], id, b.folder);
    results = [`Restored backup onto ${esc(id.slice(0, 8))}. ${r.verified ? '✓ verified' : '⚠ could not verify'}${r.warning ? ' ' + esc(r.warning) : ''}`];
  } catch (e) { results = [`Restore FAILED. ${esc(e.message)}`]; }
  render();
}

// ---------- Checklist buttons ----------

function printChecklist() {
  const html = checklistHtml(buildChecklist(checklistCtx()));
  const w = window.open('', '_blank');
  if (!w) return toast('Pop-up blocked. Allow pop-ups and retry.', 5000);
  w.document.write(`<!doctype html><meta charset="utf-8"><title>GridFly pre-flight checklist</title><body style="margin:1.5em">${html}</body>`);
  w.document.close();
  w.focus();
  w.print();
}

async function copyChecklist() {
  const text = checklistText(buildChecklist(checklistCtx()));
  try { await navigator.clipboard.writeText(text); toast('Checklist copied.'); } catch {
    const t = document.createElement('textarea');
    t.value = text; document.body.appendChild(t); t.select();
    try { document.execCommand('copy'); toast('Checklist copied.'); } catch { toast('Copy failed. Try Print.'); }
    t.remove();
  }
}

export async function initInstall() {
  state.helper = await helper.status();
  $('btnPrintCl').onclick = printChecklist;
  $('btnCopyCl').onclick = copyChecklist;
  on('render', () => { if (!busy) renderSoon(); });
  // Tapping a waypoint on the map fills in the "where did it stop?" form.
  on('selection', () => {
    const m = resumeOpen !== null && computeMissions()[resumeOpen];
    const i = state.selected - (m ? m.fullStart : 0);
    if (m && $('resumeAt') && i >= 0 && i < m.fullCount) $('resumeAt').value = i + 1;
  });
  on('site', renderSoon);
  render();
}

let t;
function renderSoon() { clearTimeout(t); t = setTimeout(render, 120); }
