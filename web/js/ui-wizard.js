// The guided Easy-mode flow (steps 1 to 7), the Easy / Advanced switch, goal and quality presets, and automatic planning.

import { gridMetrics } from './grid.js';
import { solveForDetail, solveForBatteries } from './targets.js';
import { FT, fmtSmall } from './units.js';
import { pathLength } from './geo.js';
import { netAreaM2 } from './avoid.js';
import { GOALS, QUALITY, qualityParams, qualityMatch, detailWords, CONTROLLERS } from './presets.js';
import { $, state, areaList, keepoutList, on, emit, toast, esc, debounce, setPref, pref, setLen, getGsd, fmtTime, fmtLen, fmtDist, fmtArea, fmtSpeed } from './state.js';
import { settings, saveSettings, generate, applyHeights, computeMissions, missionsForAlt, missingInput, geometryReady, photoEstimate, currentAngle } from './plan.js';
import { startTool, setMode } from './ui-map.js';

const STEPS = ['Drone', 'Area', 'Goal', 'Quality', 'Site', 'Install', 'Photos'];
// The seven steps fall into three phases: at home (plan), before the flight (prepare) and after it.
const PHASES = [
  { name: 'Plan', steps: [1, 2, 3, 4] },
  { name: 'Prepare', steps: [5, 6] },
  { name: 'After', steps: [7] },
];
// After the first run the drone and controller sit on a chip on the mission card, so guided mode starts at Area.
const droneSet = () => pref('droneSet', false);
const firstStep = () => droneSet() ? 2 : 1;
// Inputs that change the generated waypoints.
export const PLAN_IDS = ['camera', 'camW', 'camH', 'camF', 'camPx', 'alt', 'speed', 'front', 'side', 'angle', 'overshoot', 'margin', 'marginAuto',
  'gimbal', 'terrain', 'densify', 'tol', 'captureMode', 'crosshatch', 'oblique', 'orbitRadius', 'bldgHeight', 'corridorWidth',
  'trees', 'speedAuto', 'lockHeading', 'rangeSplit', 'maxRange', 'turnMode'];

const anyGeometry = () => areaList().length > 0 || !!state.center || state.line.length >= 2 || state.waypoints.length > 0;

function canNext(n) {
  if (n === 2 && !anyGeometry()) return 'Draw an area first.';
  if (n === 3 && !state.waypoints.length && missingInput()) return missingInput();
  if (n === 4 && !state.waypoints.length) return missingInput() || 'Planning…';
  return '';
}

// ---------- Mode and steps ----------

export function setUi(easy) {
  state.easy = easy;
  document.body.dataset.ui = easy ? 'easy' : 'adv';
  document.querySelectorAll('#modeSeg button').forEach(b => b.classList.toggle('active', (b.dataset.ui === 'easy') === easy));
  setPref('easy', easy);
  goStep(state.step);
  emit('render');
}

export function goStep(n) {
  n = Math.max(1, Math.min(7, n));
  if (state.step === 1 && n > 1 && !droneSet()) setPref('droneSet', true);
  if (n !== state.step && state.mode && state.mode !== 'add') setMode(null);
  state.step = n;
  document.querySelectorAll('.step').forEach(s => s.classList.toggle('cur', +s.dataset.step === n));
  $('panel').scrollTop = 0;
  setPref('step', n);
  if (n === 5) emit('plan', {});
  renderWizard();
  emit('step', n);
}

function buildNav() {
  $('stepper').innerHTML = PHASES.map(p => `<button class="phase" data-go="${p.steps[0]}" title="${p.steps.map(n => STEPS[n - 1]).join(', ')}">
    <b>${p.name}</b><small></small><span class="dots">${p.steps.map(n => `<i data-dot="${n}"></i>`).join('')}</span></button>`).join('');
  $('stepper').onclick = e => { const b = e.target.closest('[data-go]'); if (b) goStep(+b.dataset.go === 1 ? firstStep() : +b.dataset.go); };
  document.querySelectorAll('.step').forEach(sec => {
    const n = +sec.dataset.step;
    sec.insertAdjacentHTML('beforeend', `<div class="stepnav easy-only">
      ${n > 1 ? '<button data-nav="-1">Back</button>' : ''}${n < 7 ? '<button class="primary" data-nav="1">Next</button>' : ''}</div><p class="why small muted easy-only"></p>`);
    sec.querySelectorAll('[data-nav]').forEach(b => b.onclick = () => goStep(n + +b.dataset.nav));
  });
}

// ---------- Goals and quality ----------

const ico = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const GOAL_ICONS = {
  grid: ico('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 10h16M4 16h16M10 4v16M16 4v16"/>'),
  '3d': ico('<path d="M12 3 4 7v10l8 4 8-4V7z"/><path d="M4 7l8 4 8-4M12 11v10"/>'),
  orbit: ico('<rect x="9" y="9" width="6" height="8"/><ellipse cx="12" cy="13" rx="9" ry="5" stroke-dasharray="3 3"/>'),
  corridor: ico('<path d="M4 20C8 14 9 8 14 4M10 20c4-6 5-12 10-16"/>'),
};

function buildGoals() {
  $('goalCards').innerHTML = Object.entries(GOALS).map(([id, g]) =>
    `<button class="goal" data-goal="${id}" title="${esc(g.text)}">${GOAL_ICONS[id] || ''}<b>${esc(g.title)}</b></button>`).join('');
  $('goalCards').onclick = e => { const b = e.target.closest('[data-goal]'); if (b) setGoal(b.dataset.goal); };
}

function qualityLevel() {
  const s = settings();
  const m = qualityMatch(state.goal, s.alt, s.front, s.side, s.trees);
  return m >= 0 ? m : +$('quality').value;
}

export function applyQuality(level = +$('quality').value) {
  const p = qualityParams(state.goal, level, $('trees').checked);
  $('quality').value = level;
  setLen('alt', p.alt);
  $('front').value = p.front;
  $('side').value = p.side;
}

export function setGoal(goal) {
  if (!GOALS[goal]) return;
  state.goal = goal;
  applyQuality(qualityLevel());
  $('crosshatch').checked = !!GOALS[goal].crosshatch;
  if (goal !== '3d') $('oblique').checked = false;
  saveSettings();
  emit('render');
  emit('plan', { geometry: true });
  const need = missingInput();
  if (need && !state.waypoints.length) {
    if (goal === 'orbit') { startTool('center'); toast('Click the building you want to orbit.'); }
    else if (goal === 'corridor') { startTool('line'); toast('Click points along the road, river or fence, then press Done.'); }
  }
}

// ---------- Targets: detail I need, batteries I have ----------

const say = msg => { $('targetNote').textContent = msg; };
const altStep = () => state.unit === 'ft' ? FT : 1;

function setHeightFromTarget() {
  saveSettings();
  emit('render');
  emit('plan', {});
}

function applyDetailTarget() {
  const box = $('targetGsd');
  if (box.value === '') return say('');
  const gsd = getGsd('targetGsd');
  if (!(gsd > 0)) return say('Enter a number above zero.');
  const r = solveForDetail(settings().cam, gsd, { step: altStep() });
  setLen('alt', r.alt);
  const got = gridMetrics(settings().cam, r.alt, 75, 65).gsd;
  say(r.clamped
    ? `${fmtSmall(gsd, state.unit)}/px needs ${fmtLen(r.raw)}, too ${r.clamped === 'low' ? 'low' : 'high'}. Set to ${fmtLen(r.alt)} (${fmtSmall(got, state.unit)}/px).`
    : `→ ${fmtLen(r.alt)} (${fmtSmall(got, state.unit)}/px)`);
  setHeightFromTarget();
}

function applyBatteryTarget() {
  const n = Math.floor(+$('targetBatteries').value);
  if ($('targetBatteries').value === '') return say('');
  if (!(n >= 1)) return say('Enter 1 or more.');
  if (!geometryReady()) return say('Draw an area first.');
  say('Working it out…');
  setTimeout(() => {
    const r = solveForBatteries(n, missionsForAlt, { step: altStep() });
    const plural = k => `${k} ${k === 1 ? 'battery' : 'batteries'}`;
    if (!r.fits) {
      return say(Number.isFinite(r.missions)
        ? `Needs ${plural(r.missions)} even at ${fmtLen(r.alt)}. Shrink the area or raise Min/battery (All view).`
        : 'Area too big to plan.');
    }
    setLen('alt', r.alt);
    say(`→ ${fmtLen(r.alt)} fits ${plural(r.missions)}`);
    setHeightFromTarget();
  }, 30);
}

// ---------- Rendering ----------

function areaText() {
  const parts = [];
  const areas = areaList(), holes = keepoutList();
  if (areas.length) {
    const a = netAreaM2(areas, holes);
    const what = areas.length > 1 ? `${areas.length} areas` : `${areas[0].length} corners`;
    const less = holes.length ? ` · ${holes.length} keep-out` : '';
    parts.push(`<b>${fmtArea(a)}</b> · ${what}${less}`);
  }
  if (state.line.length >= 2) parts.push(`Line <b>${fmtDist(pathLength(state.line))}</b> · ${state.line.length} points`);
  if (state.center) parts.push('Orbit point set');
  return parts.join('<br>');
}

function renderNotices() {
  const p = state.plan, s = settings();
  const timer = p?.captureMode === 'timer';
  $('timerNotice').hidden = !timer;
  if (timer) {
    $('timerNotice').innerHTML = `<span class="pill ok">Timer · ${p.interval} s</span>` + (p.recommendedTimer ? ' <span class="small muted">chosen for this big plan</span>' : '');
  }
  const tip = p?.tip && !timer;
  $('captureNote').textContent = tip ? 'Big plan: Timer needs far fewer waypoints.'
    : (state.goal === '3d' && s.oblique && s.captureMode !== 'waypoint') ? 'Oblique passes always use Waypoint photos.' : '';
}

export function renderWizard() {
  const s = settings();
  document.querySelectorAll('[data-goal]').forEach(b => b.classList.toggle('sel', b.dataset.goal === state.goal));
  document.querySelectorAll('[data-for]').forEach(el => { el.hidden = !el.dataset.for.split(' ').includes(state.goal); });
  $('qualityBox').hidden = state.goal === 'orbit';
  const lvl = qualityMatch(state.goal, s.alt, s.front, s.side, s.trees);
  $('qualityName').textContent = lvl >= 0 ? QUALITY[lvl].label : 'Custom';
  if (lvl >= 0) $('quality').value = lvl;
  const gm = gridMetrics(s.cam, s.alt, s.front, s.side);
  $('qualityInfo').textContent = `${fmtLen(s.alt)} · ${fmtSmall(gm.gsd, state.unit)}/px · ${s.front}/${s.side}%`;
  $('maxRange').disabled = !s.rangeSplit;
  const nl = state.launches?.length;
  $('rangeNote').textContent = !s.rangeSplit ? '' : nl
    ? `${nl} zones · drag L1–L${nl} to reachable spots`
    : state.waypoints.length && state.generated ? `All within ${fmtLen(s.maxRange)} of takeoff` : '';
  document.querySelectorAll('#dirSeg button').forEach(b => b.classList.toggle('active', b.dataset.dir === state.dir));
  $('angleWrap').hidden = state.dir !== 'custom';
  $('angleVal').textContent = `${currentAngle()}°`;
  $('areaInfo').innerHTML = areaText();
  $('controllerNote').textContent = {
    rc: 'Installs via microSD.',
    rc2: 'Installs over USB (Windows helper).',
    'rcn-android': 'Installs over USB (Windows helper).',
    'rcn-ios': 'Copy with the Files app.',
  }[s.controller] || '';
  renderNotices();
  $('btnGenerate').hidden = state.easy && !(state.waypoints.length && !state.generated && geometryReady());
  $('btnGenerate').textContent = 'Re-plan';

  document.querySelectorAll('#stepper .phase').forEach((b, k) => {
    const p = PHASES[k], cur = p.steps.includes(state.step);
    b.classList.toggle('cur', cur);
    b.querySelector('small').textContent = cur ? STEPS[state.step - 1] : '';
    b.querySelectorAll('[data-dot]').forEach(d => {
      const n = +d.dataset.dot;
      d.classList.toggle('cur', n === state.step);
      d.classList.toggle('done', n < state.step);
    });
  });
  document.querySelectorAll('.step').forEach(sec => {
    const n = +sec.dataset.step, why = canNext(n), next = sec.querySelector('[data-nav="1"]');
    const back = sec.querySelector('[data-nav="-1"]');
    if (back) back.hidden = n === 2 && droneSet();
    if (next) next.disabled = !!why;
    const w = sec.querySelector('.why');
    if (w) w.textContent = why;
  });
}

// ---------- Automatic planning ----------

let pending = {};

const autoPlan = debounce(async () => {
  const e = pending;
  pending = {};
  if (e.restored || state.mode === 'draw' || state.mode === 'line') return;
  const ready = geometryReady();
  if (state.easy) {
    if (ready && (state.generated || !state.waypoints.length)) await generate({ auto: true });
    else if (e.home && settings().terrain && state.waypoints.length) await applyHeights(false);
  } else if (e.geometry && state.generated && ready) await generate({ auto: true });
  else if (e.home && settings().terrain && state.waypoints.length) await applyHeights(false);
}, 600);

// ---------- Init ----------

export function initWizard() {
  buildNav();
  buildGoals();
  $('droneKey').onchange = () => { $('camera').value = 'mavic3'; };
  $('targetGsd').onchange = applyDetailTarget;
  $('targetBatteries').onchange = applyBatteryTarget;
  $('alt').addEventListener('change', () => say(''));
  $('quality').oninput = () => { say(''); applyQuality(); saveSettings(); emit('render'); emit('plan', {}); };
  $('trees').addEventListener('change', () => { applyQuality(+$('quality').value); saveSettings(); emit('render'); emit('plan', {}); });
  document.querySelectorAll('#modeSeg button').forEach(b => b.onclick = () => setUi(b.dataset.ui === 'easy'));
  document.querySelectorAll('#dirSeg button').forEach(b => b.onclick = () => {
    state.dir = b.dataset.dir;
    if (state.dir === 'custom') $('angle').value = currentAngle();
    saveSettings();
    emit('render');
    emit('plan', { geometry: true });
  });
  $('angle').oninput = () => { $('angleVal').textContent = `${$('angle').value}°`; };
  $('angle').onchange = () => { saveSettings(); emit('plan', { geometry: true }); };
  $('btnGenerate').onclick = () => { if (state.easy && !confirm('Re-plan and discard your hand edits?')) return; generate(); };

  on('render', renderWizard);
  on('goal', () => { applyQuality(qualityLevel()); renderWizard(); });
  on('plan', e => { Object.assign(pending, e || {}); autoPlan(); });
  on('goStep', goStep);
  on('uiState', ui => {
    if (typeof ui.step === 'number') state.step = ui.step;
    if (typeof ui.easy === 'boolean' && ui.easy !== state.easy) setUi(ui.easy);
  });

  state.step = Math.max(firstStep(), pref('step', 1));
  setUi(pref('easy', true));
}
