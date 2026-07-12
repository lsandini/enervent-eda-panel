/* Enervent EDA clone — frontend logic (vanilla, no dependencies) */
'use strict';

const $ = (id) => document.getElementById(id);
const LIVE_INTERVAL = 5000;

// ---- Tabs ------------------------------------------------------------------

function activateTab(name) {
  const btn = document.querySelector(`.tab[data-tab="${name}"]`);
  if (!btn) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (name === 'trends') loadTrends();
  if (name === 'controls') loadControls();
}

$('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  const name = btn.dataset.tab;
  if (history.replaceState) history.replaceState(null, '', `#${name}`);
  activateTab(name);
});

// Deep-link support: open the tab named in the URL hash (e.g. #controls).
window.addEventListener('hashchange', () => activateTab(location.hash.slice(1)));
if (location.hash) activateTab(location.hash.slice(1));

// ---- Helpers ---------------------------------------------------------------

/** Map a temperature to a cold→warm colour. */
function tempColor(t) {
  if (t == null || Number.isNaN(t)) return 'var(--muted)';
  const clamped = Math.max(-15, Math.min(45, t));
  const h = 210 - ((clamped + 15) / 60) * 210; // 210=blue -> 0=red
  return `hsl(${h}, 85%, 60%)`;
}

function fmt(v, digits = 1) {
  return v == null || Number.isNaN(v) ? '—' : Number(v).toFixed(digits).replace(/\.0$/, '');
}

function setStatus(ok, text) {
  const dot = $('statusDot');
  dot.className = 'dot ' + (ok ? 'ok' : 'err');
  $('statusText').textContent = text;
}

// ---- Live snapshot ---------------------------------------------------------

async function fetchLive() {
  try {
    const r = await fetch('/api/live');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const snap = await r.json();
    renderLive(snap);
    setStatus(true, 'live');
    $('updated').textContent = new Date().toLocaleTimeString();
  } catch (e) {
    setStatus(false, 'offline');
  }
}

function renderLive(snap) {
  lastLive = snap; // shared with the control layer (liveValueFor)
  const h = snap.holding || {};
  const val = (k) => (h[k] && h[k].error == null ? h[k].value : null);

  // House diagram
  const setFlow = (id, k, unit = ' °C') => {
    const g = $(id); if (!g) return;
    const v = val(k);
    const label = g.querySelector('.flow-val');
    label.textContent = v == null ? '—' + unit : fmt(v) + unit;
    if (k !== 'RH_MEAN') g.style.color = tempColor(v);
  };
  setFlow('flowFresh', 'T_FRS');
  setFlow('flowSupply', 'T_SPLY');
  setFlow('flowExtract', 'T_EXT');
  setFlow('flowWaste', 'T_WST');
  $('valFresh') && ($('valFresh').textContent = val('T_FRS') == null ? '— °C' : fmt(val('T_FRS')) + ' °C');
  $('valRH').textContent = val('RH_MEAN') == null ? '—% RH' : fmt(val('RH_MEAN'), 0) + '% RH';

  // Mode banner — driven by the unit's own control-state register (reg 45),
  // falling back to the cascade sign. Values: 0 idle, 1 cooling, 2 heat
  // recovery, 4 heating.
  const casc = val('CASCADE_I');
  const state = val('CTRL_STATE');
  let icon = '🌀', title = 'Idle', sub = 'no active heating or cooling', color = 'var(--muted)';
  const cooling = state === 1 || (state == null && casc != null && casc < -1);
  const heating = state === 4 || (state == null && casc != null && casc > 1);
  if (cooling) { icon = '❄️'; title = 'Cooling'; sub = 'unit is cooling the supply air'; color = 'var(--cold)'; }
  else if (heating) { icon = '🔥'; title = 'Heating'; sub = 'unit is heating the supply air'; color = 'var(--warm)'; }
  else if (state === 2) { icon = '♻️'; title = 'Heat recovery'; sub = 'recovering heat, no active heat/cool'; color = 'var(--good)'; }
  $('modeIcon').textContent = icon;
  $('modeTitle').textContent = title;
  $('modeSub').textContent = sub;
  $('modeDemand').textContent = casc == null ? '—' : (casc > 0 ? '+' : '') + fmt(casc, 0) + '%';
  $('modeDemand').style.color = color;

  // Overview KPI cards — NOT the four air temps/humidity (on the diagram) nor
  // setpoint/fan-target (now interactive controls above). Just the read-only
  // extras: actual fan output and heat-recovery efficiency.
  const cards = [
    { k: 'Fan actual', v: val('VENT_ACT'), u: '%', c: 'var(--text)', digits: 0 },
    { k: 'Heat recovery', v: val('LTO_N_SPLY'), u: '%', c: 'var(--warm)', digits: 0 },
  ];
  $('overviewCards').innerHTML = cards.map((c) =>
    `<div class="card"><div class="k">${c.k}</div>
      <div class="v" style="color:${c.c}">${fmt(c.v, c.digits ?? 1)}<span class="u"> ${c.u}</span></div></div>`
  ).join('');

  // Interactive setpoint + fan controls on the overview (built once, then only
  // their "current" line is refreshed so an in-progress adjustment isn't lost).
  if (!overviewControlsInit) { overviewControlsInit = true; initOverviewControls(); }
  else updateOverviewControlCurrents();

  // Measurements grid (all mapped registers)
  $('measGrid').innerHTML = Object.entries(h).map(([key, p]) => {
    if (p.error) return `<div class="card err"><div class="k">${key}</div><div class="v">error</div><div class="sub">${p.name}</div></div>`;
    const conf = p.conf && p.conf !== 'high' ? `<span class="badge ${p.conf}">${p.conf}</span>` : '';
    const col = p.unit === '°C' ? tempColor(p.value) : 'var(--text)';
    return `<div class="card"><div class="k">${key} ${conf}</div>
      <div class="v" style="color:${col}">${fmt(p.value, p.unit === '%' ? 0 : 1)}<span class="u"> ${p.unit}</span></div>
      <div class="sub">${p.name}</div></div>`;
  }).join('');

  // Coils
  const coils = snap.coils || {};

  // Presence mode in the house diagram (same logic as the original UI:
  // Present = away and away-long both off).
  const cv = (k) => (coils[k] && coils[k].error == null ? coils[k].value : null);
  const away = cv('AWAY'), awayLong = cv('AWAY_LONG');
  $('valMode').textContent =
    awayLong ? 'Away long' : away ? 'Away' : away == null ? '' : 'Present';
  $('coilGrid').innerHTML = Object.entries(coils).map(([key, c]) => {
    if (c.error) return `<div class="card err"><div class="k">${key}</div><div class="v">error</div></div>`;
    return `<div class="card"><div class="k">${key} <span class="badge ${c.value ? 'on' : 'off'}">${c.value ? 'on' : 'off'}</span></div>
      <div class="v" style="color:${c.value ? 'var(--good)' : 'var(--dim)'}">${c.value ? 'ON' : 'OFF'}</div>
      <div class="sub">${c.name}</div></div>`;
  }).join('') || '<p class="hint">no coils mapped</p>';
}

$('refreshBtn').addEventListener('click', fetchLive);

// ---- Trends chart ----------------------------------------------------------

const METRICS = [
  { key: '__airtemps', label: 'Air temperatures (all)', series: ['T_FRS', 'T_SPLY', 'T_EXT', 'T_WST'], unit: '°C' },
  { key: 'T_FRS', label: 'Fresh air temp', unit: '°C' },
  { key: 'T_SPLY', label: 'Supply air temp', unit: '°C' },
  { key: 'T_EXT', label: 'Extract air temp', unit: '°C' },
  { key: 'T_WST', label: 'Waste air temp', unit: '°C' },
  { key: 'T_EXT_LTO', label: 'Removed air before heat rec.', unit: '°C' },
  { key: 'T_SPLY_LTO', label: 'Air temp after heat rec.', unit: '°C' },
  { key: 'RH_MEAN', label: 'Relative humidity', unit: '%' },
  { key: 'HumEXT', label: 'Extract humidity', unit: '%' },
  { key: 'CASCADE_I', label: 'Heating/Cooling demand', unit: '%' },
  { key: 'LTO_N_SPLY', label: 'Heat-recovery eff. (supply)', unit: '%' },
];
const SERIES_COLORS = ['#4a9eff', '#3ddc84', '#ff7a45', '#ff5470', '#c084fc', '#ffd24a'];

let historyCache = { res: null, data: null };

function initMetricSelect() {
  $('metricSel').innerHTML = METRICS.map((m) => `<option value="${m.key}">${m.label}</option>`).join('');
}

async function loadTrends() {
  const res = $('resSel').value;
  $('chartEmpty').style.display = 'grid';
  $('chartEmpty').textContent = 'loading history…';
  try {
    if (historyCache.res !== res) {
      const r = await fetch(`/api/history?res=${res}`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      historyCache = { res, data: await r.json() };
    }
    drawChart();
  } catch (e) {
    $('chartEmpty').textContent = 'failed to load history';
  }
}

function drawChart() {
  const data = historyCache.data;
  if (!data || !data.rows.length) { $('chartEmpty').style.display = 'grid'; return; }

  const metric = METRICS.find((m) => m.key === $('metricSel').value) || METRICS[0];
  const seriesKeys = metric.series || [metric.key];
  const range = parseInt($('rangeSel').value, 10);
  let rows = data.rows;
  if (range > 0) rows = rows.slice(-range);

  const canvas = $('chart');
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const pad = { l: 46, r: 14, t: 14, b: 34 };
  ctx.clearRect(0, 0, W, H);

  // gather values
  const vals = [];
  seriesKeys.forEach((k) => rows.forEach((r) => { const v = r[k]; if (typeof v === 'number') vals.push(v); }));
  if (!vals.length) { $('chartEmpty').style.display = 'grid'; $('chartEmpty').textContent = 'no data for this metric'; return; }
  $('chartEmpty').style.display = 'none';

  let min = Math.min(...vals), max = Math.max(...vals);
  if (min === max) { min -= 1; max += 1; }
  const yPad = (max - min) * 0.1; min -= yPad; max += yPad;

  const css = getComputedStyle(document.body);
  const lineCol = css.getPropertyValue('--line').trim() || '#26344f';
  const textCol = css.getPropertyValue('--muted').trim() || '#93a3bd';

  const x = (i) => pad.l + (i / (rows.length - 1 || 1)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - min) / (max - min)) * (H - pad.t - pad.b);

  // gridlines + y labels
  ctx.strokeStyle = lineCol; ctx.fillStyle = textCol; ctx.lineWidth = 1;
  ctx.font = '12px system-ui, sans-serif'; ctx.textBaseline = 'middle';
  for (let g = 0; g <= 4; g++) {
    const v = min + (g / 4) * (max - min);
    const yy = y(v);
    ctx.globalAlpha = 0.5; ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(W - pad.r, yy); ctx.stroke(); ctx.globalAlpha = 1;
    ctx.textAlign = 'right'; ctx.fillText(v.toFixed(1), pad.l - 6, yy);
  }
  // x labels (first, middle, last)
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  [0, Math.floor(rows.length / 2), rows.length - 1].forEach((i) => {
    const ts = (rows[i].Timestamp || '').replace('.', ' ');
    ctx.fillText(ts, x(i), H - pad.b + 8);
  });

  // series
  seriesKeys.forEach((k, si) => {
    ctx.strokeStyle = SERIES_COLORS[si % SERIES_COLORS.length];
    ctx.lineWidth = 2; ctx.beginPath();
    let started = false;
    rows.forEach((r, i) => {
      const v = r[k];
      if (typeof v !== 'number') { started = false; return; }
      const px = x(i), py = y(v);
      if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
    });
    ctx.stroke();
  });

  // legend
  $('chartLegend').innerHTML = seriesKeys.map((k, si) =>
    `<span style="--sw:${SERIES_COLORS[si % SERIES_COLORS.length]}">${k}</span>`
  ).join('') + `<span style="--sw:transparent">${rows.length} points · ${metric.unit}</span>`;
}

['metricSel', 'rangeSel'].forEach((id) => $(id).addEventListener('change', drawChart));
$('resSel').addEventListener('change', loadTrends);

// ---- Controls (write layer, dry-run by default) ----------------------------

let lastLive = null;

// Cache the writable/armed list (it doesn't change without a server restart).
let writableCache = null;
async function getWritable() {
  if (!writableCache) writableCache = await (await fetch('/api/writable')).json();
  return writableCache;
}

async function loadControls() {
  try {
    const [{ writable, armed }, sRes] = await Promise.all([getWritable(), fetch('/api/live')]);
    lastLive = await sRes.json();

    const banner = $('armBanner');
    banner.classList.toggle('armed', armed);
    $('armBanner').querySelector('.arm-icon').textContent = armed ? '⚠️' : '🔒';
    $('armTitle').textContent = armed ? 'Writes ARMED — changes are sent to the unit' : 'Dry-run mode';
    $('armSub').innerHTML = armed
      ? 'Applying a control will write to the live heat pump. Every action is range-checked, verified by read-back, and audited.'
      : 'Changes are validated and logged but <b>not sent</b> to the unit. To arm writes, restart the server with <code>ENABLE_WRITES=1</code>.';

    // Render controls grouped into labelled sections. Order + titles below;
    // anything without a known group falls into "Other".
    const GROUPS = [
      { key: 'levels', title: 'Setpoints & levels', hint: 'Room temperature and fan speed' },
      { key: 'modes', title: 'Modes', hint: 'One at a time — Present is all off' },
      { key: 'enables', title: 'Function enables', hint: 'Allow heating / cooling / heat recovery' },
      { key: 'autoboost', title: 'Automatic boost', hint: 'Unit boosts itself on a sensor threshold' },
    ];
    const used = new Set();
    let html = '';
    for (const g of GROUPS) {
      const items = writable.filter((w) => w.group === g.key);
      if (!items.length) continue;
      items.forEach((w) => used.add(w.key));
      html += `<section class="ctrl-group">
        <div class="ctrl-group-head"><h3>${g.title}</h3><span>${g.hint}</span></div>
        <div class="cards">${items.map(renderControl).join('')}</div>
      </section>`;
    }
    const rest = writable.filter((w) => !used.has(w.key));
    if (rest.length) {
      html += `<section class="ctrl-group">
        <div class="ctrl-group-head"><h3>Other</h3></div>
        <div class="cards">${rest.map(renderControl).join('')}</div>
      </section>`;
    }
    const container = $('controlCards');
    container.innerHTML = html;
    writable.forEach((w) => wireControl(w, container));
  } catch (e) {
    $('controlCards').innerHTML = '<p class="hint">Failed to load control layer.</p>';
  }
}

// ---- Overview quick controls (setpoint + fan, duplicated from Controls) -----

const OVERVIEW_CONTROL_KEYS = ['SP_ROOM', 'VENT_TGT'];
const OVERVIEW_CONTROL_NAMES = { SP_ROOM: 'Room temperature', VENT_TGT: 'Fan speed' };
let overviewControlsInit = false;

async function initOverviewControls() {
  const { writable } = await getWritable();
  const items = OVERVIEW_CONTROL_KEYS
    .map((k) => writable.find((w) => w.key === k))
    .filter(Boolean)
    .map((w) => ({ ...w, name: OVERVIEW_CONTROL_NAMES[w.key] || w.name }));
  const container = $('overviewControls');
  container.innerHTML = items.map(renderControl).join('');
  items.forEach((w) => wireControl(w, container));
}

// Refresh only the "current …" line of the overview controls, so the live
// poll doesn't wipe a target the user is adjusting.
function updateOverviewControlCurrents() {
  if (!overviewControlsInit) return;
  const writable = writableCache?.writable || [];
  $('overviewControls').querySelectorAll('.ctrl-card').forEach((card) => {
    const w = writable.find((x) => x.key === card.dataset.key);
    if (!w) return;
    const cur = liveValueFor(w);
    const el = card.querySelector('[data-cur]');
    if (el) el.textContent = cur == null ? 'current —' : `current ${cur}${w.unit}`;
  });
}

function liveValueFor(w) {
  // Match a writable point to a live reading by address WITHIN its own kind —
  // coil and holding-register address spaces overlap (e.g. coil 13 vs reg 13).
  if (!lastLive) return null;
  const pool = w.kind === 'coil' ? lastLive.coils : lastLive.holding;
  for (const p of Object.values(pool || {})) if (p.addr === w.addr && p.error == null) return p.value;
  return null;
}

function renderControl(w) {
  const cur = liveValueFor(w);
  const curTxt = cur == null ? '—' : `${cur}${w.unit}`;
  const note = w.note ? `<div class="ctrl-note">${w.note}</div>` : '';
  const inactive = w.inactive ? ' inactive' : '';
  if (w.kind === 'coil') {
    const on = cur === 1 || cur === true;
    const stateCls = cur == null ? '' : on ? ' on' : ' off';
    return `<div class="card ctrl-card toggle-card${inactive}" data-key="${w.key}">
      <div class="ctrl-row">
        <div class="ctrl-label"><span class="ctrl-name">${w.name}</span>${note}</div>
        <button class="switch${stateCls}" data-toggle role="switch" aria-checked="${on}" aria-label="${w.name}" title="Toggle ${w.name}">
          <span class="switch-track"><span class="switch-thumb"></span></span>
          <span class="switch-state">${cur == null ? '—' : on ? 'ON' : 'OFF'}</span>
        </button>
      </div>
      <div class="ctrl-result" data-result></div></div>`;
  }
  return `<div class="card ctrl-card${inactive}" data-key="${w.key}">
    <div class="ctrl-name"><span>${w.name}</span></div>${note}
    <div class="ctrl-cur" data-cur>current ${curTxt}</div>
    <div class="stepper">
      <button data-dec>−</button>
      <span class="target" data-target>${cur == null ? w.min : cur}</span>
      <button data-inc>+</button>
    </div>
    <button class="apply-btn" data-apply>Apply</button>
    <div class="ctrl-result" data-result></div></div>`;
}

function setSwitchVisual(card, on) {
  const sw = card.querySelector('.switch');
  if (!sw) return;
  sw.classList.toggle('on', !!on);
  sw.setAttribute('aria-checked', String(!!on));
  const st = sw.querySelector('.switch-state');
  if (st) st.textContent = on ? 'ON' : 'OFF';
}

function wireControl(w, root = document) {
  // Scoped to `root` because the same control (same data-key) can appear in
  // more than one place (e.g. setpoint/fan on both Overview and Controls).
  const card = root.querySelector(`.ctrl-card[data-key="${w.key}"]`);
  if (!card) return;
  const resEl = card.querySelector('[data-result]');
  const post = async (value) => {
    resEl.className = 'ctrl-result';
    resEl.textContent = 'applying…';
    try {
      const r = await fetch('/api/set', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: w.key, value }) });
      const j = await r.json();
      resEl.className = 'ctrl-result ' + (j.result || (j.error ? 'failed' : ''));
      resEl.textContent = j.message || j.error || JSON.stringify(j);
      if (j.result === 'ok' || j.result === 'pending') {
        // Reflect the new state immediately (optimistic); the device confirmed
        // the write, or accepted it with a slow apply. A refresh reconciles it.
        if (w.kind === 'coil') setSwitchVisual(card, value);
        setTimeout(loadControls, 8000);
      }
    } catch (e) { resEl.className = 'ctrl-result failed'; resEl.textContent = e.message; }
  };

  if (w.kind === 'coil') {
    const sw = card.querySelector('[data-toggle]');
    sw.addEventListener('click', () => {
      // Read the switch's own visual state so repeated toggles stay consistent
      // before the periodic refresh reconciles against the device.
      const cur = sw.classList.contains('on') ? 1 : 0;
      post(cur ? 0 : 1);
    });
    return;
  }
  const targetEl = card.querySelector('[data-target]');
  const clamp = (v) => Math.min(w.max, Math.max(w.min, Math.round(v / w.step) * w.step));
  const get = () => parseFloat(targetEl.textContent);
  card.querySelector('[data-dec]').addEventListener('click', () => { targetEl.textContent = clamp(get() - w.step); });
  card.querySelector('[data-inc]').addEventListener('click', () => { targetEl.textContent = clamp(get() + w.step); });
  card.querySelector('[data-apply]').addEventListener('click', () => {
    post(clamp(get()));
  });
}

// ---- Boot ------------------------------------------------------------------

initMetricSelect();
fetchLive();
setInterval(fetchLive, LIVE_INTERVAL);
