/**
 * config.js — central device configuration.
 *
 * Reads connection settings from environment variables, optionally loaded from
 * a local .env file (gitignored). No real credentials live in the committed
 * source — copy .env.example to .env and fill it in. See README.
 *
 * Env vars:
 *   EDA_HOST      device host/IP        (default 192.168.0.19)
 *   EDA_USER      Basic-auth username   (default freeway)
 *   EDA_PASS      Basic-auth password   (REQUIRED — no default)
 *   EDA_SLAVE_ID  Modbus slave id       (default 1)
 *   PORT          web server port       (default 3005)
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Minimal .env loader (no dependency). Existing process.env wins.
(function loadDotEnv() {
  const p = path.join(__dirname, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const DEVICE_HOST = process.env.EDA_HOST || '192.168.0.19';
const USERNAME = process.env.EDA_USER || 'freeway';
const PASSWORD = process.env.EDA_PASS || '';
const SLAVE_ID = Number(process.env.EDA_SLAVE_ID || 1);
const PORT = Number(process.env.PORT || 3005);

if (!PASSWORD) {
  console.warn('[config] EDA_PASS is not set — device auth will fail. Copy .env.example to .env and set it.');
}

/** Basic-auth header value for the device. */
function authHeader() {
  return 'Basic ' + Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');
}

module.exports = { DEVICE_HOST, USERNAME, PASSWORD, SLAVE_ID, PORT, authHeader };
