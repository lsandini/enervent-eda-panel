#!/usr/bin/env node
/**
 * download-eda.js
 *
 * Downloads logged data from the Enervent EDA controller and saves it as JSON.
 *
 * The controller exposes its logs via a CGI endpoint that returns
 * tab-separated values with a comma as the decimal separator, e.g.:
 *   http://192.168.0.19/create_csv.cgi?file=hourly.txt&decimalSep=comma&
 *
 * Two functions are provided:
 *   downloadHourly()    -> file=hourly.txt
 *   download10Minute()  -> file=10-minute.txt
 *
 * Requires Node.js (uses the built-in http module).
 *
 * NOTE: the EDA controller's web server is not fully HTTP/1.1 compliant — it
 * ends header lines with a bare "\n" instead of "\r\n". Node's strict parser
 * (and global fetch/undici) reject this, so we use the http module with
 * `insecureHTTPParser: true`, which tolerates the malformed headers.
 *
 * Usage:
 *   node download-eda.js            # downloads both
 *   node download-eda.js hourly     # hourly only
 *   node download-eda.js 10min      # 10-minute only
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

// ---- Configuration ---------------------------------------------------------

const HOST = 'http://192.168.0.19';
const USERNAME = 'freeway';
const PASSWORD = 'myk553';

// Where to write the JSON files (defaults to this script's folder).
const OUTPUT_DIR = __dirname;

// ---- Core helpers ----------------------------------------------------------

/** Basic-auth header value for the controller. */
function authHeader() {
  const token = Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');
  return `Basic ${token}`;
}

/**
 * GET a URL from the controller and return the body as text.
 * Uses insecureHTTPParser to tolerate the controller's malformed headers.
 * @param {string} url
 * @returns {Promise<string>}
 */
function httpGetText(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      url,
      {
        headers: { Authorization: authHeader() },
        insecureHTTPParser: true,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} ${res.statusMessage}`));
          return;
        }
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(body));
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Request timed out')));
  });
}

/**
 * Parse the controller's tab-separated output into an array of objects.
 * - First row is the header (column names).
 * - Numeric fields use a comma decimal separator ("4,8" -> 4.8).
 * - The Timestamp column is kept as a string.
 * - Empty cells become null.
 */
function parseTsv(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return [];

  // Skip any leading noise; the real header row starts with "Timestamp".
  const headerIdx = lines.findIndex((line) => /^Timestamp\t/i.test(line));
  if (headerIdx === -1) return [];

  const headers = lines[headerIdx].split('\t').map((h) => h.trim());

  return lines.slice(headerIdx + 1).map((line) => {
    const cells = line.split('\t');
    const row = {};

    headers.forEach((header, i) => {
      let raw = (cells[i] ?? '').trim();

      if (raw === '') {
        row[header] = null;
      } else if (header.toLowerCase() === 'timestamp') {
        row[header] = raw;
      } else {
        // Numeric: swap comma decimal for a dot, then parse.
        const num = Number(raw.replace(',', '.'));
        row[header] = Number.isNaN(num) ? raw : num;
      }
    });

    return row;
  });
}

/**
 * Fetch one log file from the controller, parse it, and write it as JSON.
 * @param {string} file    controller file name, e.g. "hourly.txt"
 * @param {string} outName output JSON file name, e.g. "eda-hourly.json"
 * @returns {Promise<object[]>} the parsed rows
 */
async function fetchLog(file, outName) {
  const url = `${HOST}/create_csv.cgi?file=${encodeURIComponent(file)}&decimalSep=comma&`;
  console.log(`Fetching ${url}`);

  const text = await httpGetText(url);
  const rows = parseTsv(text);

  const outPath = path.join(OUTPUT_DIR, outName);
  fs.writeFileSync(outPath, JSON.stringify(rows, null, 2), 'utf8');

  const span =
    rows.length > 0
      ? ` (${rows[0].Timestamp} -> ${rows[rows.length - 1].Timestamp})`
      : '';
  console.log(`Saved ${rows.length} records${span} to ${outPath}`);

  return rows;
}

// ---- Public functions ------------------------------------------------------

/** Download the hourly log (file=hourly.txt) as JSON. */
function downloadHourly() {
  return fetchLog('hourly.txt', 'eda-hourly.json');
}

/** Download the 10-minute log (file=10-minute.txt) as JSON. */
function download10Minute() {
  return fetchLog('10-minute.txt', 'eda-10-minute.json');
}

// ---- CLI entry point -------------------------------------------------------

async function main() {
  const arg = (process.argv[2] || 'both').toLowerCase();

  try {
    if (arg === 'hourly') {
      await downloadHourly();
    } else if (arg === '10min' || arg === '10-minute' || arg === '10minute') {
      await download10Minute();
    } else {
      await downloadHourly();
      await download10Minute();
    }
  } catch (err) {
    console.error('Download failed:', err.message);
    process.exit(1);
  }
}

// Run only when executed directly (not when required as a module).
if (require.main === module) {
  main();
}

module.exports = { downloadHourly, download10Minute, fetchLog, parseTsv };
