// "?" tooltips, the keyboard shortcuts dialog and the first-run tour.

import { $, state, emit, on, pref, setPref } from './state.js';

// ---------- Tooltips ----------

function initTips() {
  const pop = $('tipPop');
  document.querySelectorAll('[data-help]').forEach(el => {
    const text = el.dataset.help;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tip';
    b.textContent = '?';
    b.title = text;
    b.setAttribute('aria-label', 'Help: ' + text);
    b.onclick = e => {
      e.preventDefault();
      e.stopPropagation();
      if (!pop.hidden && pop._for === b) { pop.hidden = true; return; }
      pop.textContent = text;
      pop._for = b;
      pop.hidden = false;
      const r = b.getBoundingClientRect();
      const w = Math.min(260, window.innerWidth - 24);
      pop.style.width = w + 'px';
      pop.style.left = Math.max(12, Math.min(window.innerWidth - w - 12, r.left - 20)) + 'px';
      const below = r.bottom + 8;
      pop.style.top = (below + pop.offsetHeight > window.innerHeight ? Math.max(8, r.top - pop.offsetHeight - 8) : below) + 'px';
    };
    const ctrl = el.tagName === 'LABEL' && !el.classList.contains('check') ? el.querySelector('input,select') : null;
    ctrl ? el.insertBefore(b, ctrl) : el.appendChild(b);
  });
  document.addEventListener('click', () => { pop.hidden = true; });
}

// ---------- Shortcuts ----------

export function toggleHelp(show = $('help').hidden) { $('help').hidden = !show; }

// ---------- Tour ----------

const TOUR = [
  { title: 'Draw an area', step: 2, text: 'Search, tap Map this view, then drag the corners.' },
  { title: 'Read the card', step: 4, text: 'Time, batteries and detail. Slide Quality to trade speed for detail.' },
  { title: 'Check, install, fly', step: 6, text: 'Then add your photos. Everything else is in ☰.' },
];
let tourAt = 0;

function showTour() {
  const t = TOUR[tourAt];
  $('tour').hidden = false;
  $('tourCount').textContent = `${tourAt + 1} / ${TOUR.length}`;
  $('tourTitle').textContent = t.title;
  $('tourText').textContent = t.text;
  $('btnTourNext').textContent = tourAt === TOUR.length - 1 ? 'Done' : 'Next';
  if (state.easy) emit('goStep', t.step);
}

function endTour() {
  $('tour').hidden = true;
  setPref('tourDone', true);
  if (state.easy) emit('goStep', pref('droneSet', false) ? 2 : 1);
}

export function startTour() { tourAt = 0; showTour(); }

export function initHelp({ firstRun }) {
  initTips();
  $('btnHelp').onclick = () => toggleHelp();
  $('btnHelpClose').onclick = () => toggleHelp(false);
  $('help').onclick = e => { if (e.target === $('help')) toggleHelp(false); };
  $('btnTour').onclick = startTour;
  $('btnTourSkip').onclick = endTour;
  $('btnTourNext').onclick = () => { if (++tourAt >= TOUR.length) endTour(); else showTour(); };
  if (firstRun && !pref('tourDone', false)) {
    // Only in the planner: the home page explains itself.
    let shown = false;
    const go = () => { if (!shown && document.documentElement.dataset.view === 'app') { shown = true; setTimeout(() => { if (!pref('tourDone', false)) startTour(); }, 500); } };
    go();
    on('view', go);
  }
}
