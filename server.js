#!/usr/bin/env node
/**
 * server.js — backend for the Enervent EDA clone web app.
 *
 * A zero-dependency Node proxy that sits between the browser and the heat-pump
 * gateway. It centralises all four device quirks (trailing '&', slave_id-first,
 * insecureHTTPParser, Modbus retries — see PROTOCOL.md) and exposes a clean
 * JSON API, plus serves the responsive frontend in ./public.
 *
 *   GET /api/health                     -> { ok: true }
 *   GET /api/live                        -> live snapshot (mapped regs + coils)
 *   GET /api/history?res=hourly|10min[&points=N]
 *                                        -> { columns, rows } parsed log
 *   GET /  (and static assets)           -> ./public
 *
 * Run:  node server.js         (listens on http://localhost:3005)
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { snapshot } = require('./eda-live');
const { listWritable, controlState, setPoint } = require('./control');

// ---- Config ----------------------------------------------------------------

const PORT = process.env.PORT || 3005;
const DEVICE_HOST = '192.168.0.19';
const USERNAME = 'freeway';
const PASSWORD = 'myk553';
const PUBLIC_DIR = path.join(__dirname, 'public');

const HISTORY_TTL_MS = 5 * 60 * 1000; // cache logs 5 min (they update slowly)
const historyCache = new Map(); // file -> { at, data }

// ---- Device helpers (history via create_csv.cgi) ---------------------------

function authHeader() {
  return 'Basic ' + Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');
}

/** GET a device URL path, tolerating the gateway's malformed headers. */
function deviceGet(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: DEVICE_HOST, path: pathname, headers: { Authorization: authHeader() }, insecureHTTPParser: true },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve(body));
      }
    );
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('device timeout')));
  });
}

/** Parse the tab-separated log into { columns, rows } with typed values. */
function parseTsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const hdrIdx = lines.findIndex((l) => /^Timestamp\t/i.test(l));
  if (hdrIdx === -1) return { columns: [], rows: [] };
  const columns = lines[hdrIdx].split('\t').map((h) => h.trim());
  const rows = lines.slice(hdrIdx + 1).map((line) => {
    const cells = line.split('\t');
    const row = {};
    columns.forEach((col, i) => {
      const raw = (cells[i] ?? '').trim();
      if (raw === '') row[col] = null;
      else if (col.toLowerCase() === 'timestamp') row[col] = raw;
      else {
        const n = Number(raw.replace(',', '.'));
        row[col] = Number.isNaN(n) ? raw : n;
      }
    });
    return row;
  });
  return { columns, rows };
}

async function getHistory(file) {
  const cached = historyCache.get(file);
  const now = Date.now();
  if (cached && now - cached.at < HISTORY_TTL_MS) return cached.data;
  const text = await deviceGet(`/create_csv.cgi?file=${encodeURIComponent(file)}&decimalSep=comma&`);
  const data = parseTsv(text);
  historyCache.set(file, { at: now, data });
  return data;
}

// ---- Tiny HTTP framework ----------------------------------------------------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  // Prevent path traversal.
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---- Routes ----------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;

  try {
    if (p === '/api/health') return sendJson(res, 200, { ok: true, ts: new Date().toISOString() });

    if (p === '/api/live') {
      const snap = await snapshot();
      snap.ts = new Date().toISOString();
      return sendJson(res, 200, snap);
    }

    if (p === '/api/history') {
      const res_ = url.searchParams.get('res') === '10min' ? '10-minute.txt' : 'hourly.txt';
      const data = await getHistory(res_);
      const points = parseInt(url.searchParams.get('points') || '0', 10);
      const rows = points > 0 ? data.rows.slice(-points) : data.rows;
      return sendJson(res, 200, { columns: data.columns, rows });
    }

    // ---- Control layer (guarded; writes disarmed unless ENABLE_WRITES=1) ----
    if (p === '/api/writable') return sendJson(res, 200, { writable: listWritable(), ...controlState() });
    if (p === '/api/control-state') return sendJson(res, 200, controlState());

    if (p === '/api/set') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 1e4) req.destroy(); });
      req.on('end', async () => {
        try {
          const { target, value } = JSON.parse(body || '{}');
          if (typeof target !== 'string' || typeof value !== 'number')
            return sendJson(res, 400, { error: 'body must be { target: string, value: number }' });
          const result = await setPoint(target, value); // enforces allowlist + arm state
          const code = result.result === 'rejected' ? 400 : 200;
          return sendJson(res, code, result);
        } catch (e) {
          return sendJson(res, 400, { error: e.message });
        }
      });
      return;
    }

    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'unknown endpoint' });

    return serveStatic(res, req.url);
  } catch (e) {
    return sendJson(res, 502, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Enervent EDA clone running at http://localhost:${PORT}`);
  console.log(`Proxying device at http://${DEVICE_HOST}`);
});
