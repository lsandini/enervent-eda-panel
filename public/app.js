/* Enervent EDA clone — frontend logic (vanilla, no dependencies) */
'use strict';

const $ = (id) => document.getElementById(id);
const LIVE_INTERVAL = 5000;

// ---- Tabs ------------------------------------------------------------------

$('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
  const name = btn.dataset.tab;
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (name === 'trends') loadTrends();
});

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

  // Mode banner from cascade sign
  const casc = val('CASCADE_I');
  const banner = $('modeBanner');
  let icon = '🌀', title = 'Idle', sub = 'no active heating or cooling', color = 'var(--muted)';
  if (casc != null) {
    if (casc < -1) { icon = '❄️'; title = 'Cooling'; sub = 'unit is cooling the supply air'; color = 'var(--cold)'; }
    else if (casc > 1) { icon = '🔥'; title = 'Heating'; sub = 'unit is heating the supply air'; color = 'var(--warm)'; }
  }
  $('modeIcon').textContent = icon;
  $('modeTitle').textContent = title;
  $('modeSub').textContent = sub;
  $('modeDemand').textContent = casc == null ? '—' : (casc > 0 ? '+' : '') + fmt(casc, 0) + '%';
  $('modeDemand').style.color = color;

  // Overview quick cards
  const cards = [
    { k: 'Supply air', v: val('T_SPLY'), u: '°C', c: tempColor(val('T_SPLY')) },
    { k: 'Extract air', v: val('T_EXT'), u: '°C', c: tempColor(val('T_EXT')) },
    { k: 'Fresh air', v: val('T_FRS'), u: '°C', c: tempColor(val('T_FRS')) },
    { k: 'Humidity', v: val('RH_MEAN'), u: '%', c: 'var(--accent)', digits: 0 },
  ];
  $('overviewCards').innerHTML = cards.map((c) =>
    `<div class="card"><div class="k">${c.k}</div>
      <div class="v" style="color:${c.c}">${fmt(c.v, c.digits ?? 1)}<span class="u"> ${c.u}</span></div></div>`
  ).join('');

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
  { key: 'T_EXT_LTO', label: 'Extract after heat rec.', unit: '°C' },
  { key: 'T_SPLY_LTO', label: 'Supply after heat rec.', unit: '°C' },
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

// ---- Boot ------------------------------------------------------------------

initMetricSelect();
fetchLive();
setInterval(fetchLive, LIVE_INTERVAL);
