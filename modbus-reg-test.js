#!/usr/bin/env node
/**
 * modbus-reg-test.js — FC06-vs-FC16 holding-register write probe over Modbus/TCP.
 *
 * Sibling to modbus-coil-test.js. That script proved the gateway's Modbus/TCP →
 * RTU path drops "Write Single Coil" (FC05) but honours "Write Multiple Coils"
 * (FC15). This one tests the exact register analogue for the temperature
 * setpoint (reg 135): does the unit honour "Write Single Register" (FC06) — the
 * function jalle19's bridge uses (modbusClient.writeRegister) — or only "Write
 * Multiple Registers" (FC16, modbusClient.writeRegisters)?
 *
 * If FC06 fails to stick but FC16 sticks, number.eda_temperaturetarget not
 * moving in Home Assistant has the same one-line fix as the coils:
 *   tryWriteHoldingRegister:  writeRegister(addr, v)  ->  writeRegisters(addr, [v])
 *
 * SAFE BY DESIGN: reads the current setpoint first, nudges it by +1 °C to probe,
 * then RESTORES the original value before exiting (via whichever FC worked).
 *
 *   node modbus-reg-test.js                 # full A/B probe on reg 135, auto-restore
 *   node modbus-reg-test.js read            # just read reg 135
 *   node modbus-reg-test.js --reg 100       # probe another holding register
 *   node modbus-reg-test.js --raw 175       # target raw value to write (default = current+10)
 *
 * Config via env or flags (same as the coil probe):
 *   EDA_HOST (default 192.168.0.19) / --host <ip>
 *   MODBUS_TCP_PORT (default 502)   / --port <n>
 *   EDA_SLAVE_ID (default 1)        / --slave <n>
 */

'use strict';

const net = require('net');

const argv = process.argv.slice(2);
const flag = (name, def) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : def; };

const HOST = flag('--host', process.env.EDA_HOST || '192.168.0.19');
const PORT = Number(flag('--port', process.env.MODBUS_TCP_PORT || 502));
const SLAVE_ID = Number(flag('--slave', process.env.EDA_SLAVE_ID || 1));
const TIMEOUT_MS = 8000;
const RETRIES = 4;
const SETPOINT_REG = Number(flag('--reg', 135)); // temperatureTarget, x10

// ---- Raw Modbus/TCP transport (identical to modbus-coil-test.js) -----------

let TXID = 0;
const nextTxId = () => (TXID = (TXID + 1) & 0xffff);

function transact(pdu) {
  return new Promise((resolve, reject) => {
    const txid = nextTxId();
    const header = Buffer.alloc(7);
    header.writeUInt16BE(txid, 0);
    header.writeUInt16BE(0, 2);
    header.writeUInt16BE(pdu.length + 1, 4);
    header.writeUInt8(SLAVE_ID, 6);
    const frame = Buffer.concat([header, pdu]);

    const sock = new net.Socket();
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      sock.destroy();
      err ? reject(err) : resolve(val);
    };

    sock.setTimeout(TIMEOUT_MS, () => finish(new Error('socket timeout')));
    sock.on('error', (e) => finish(e));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 6) return;
      const total = 6 + buf.readUInt16BE(4);
      if (buf.length < total) return;
      const respPdu = buf.subarray(7, total);
      const fc = respPdu[0];
      if (fc & 0x80) {
        return finish(new Error(`Modbus exception fc=0x${(fc & 0x7f).toString(16)} code=${respPdu[1]}`));
      }
      finish(null, respPdu);
    });

    sock.connect(PORT, HOST, () => sock.write(frame));
  });
}

async function transactRetry(pdu, what) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try { return await transact(pdu); }
    catch (e) { lastErr = e; }
  }
  throw new Error(`${what} failed after ${RETRIES} tries: ${lastErr.message}`);
}

// ---- Modbus function codes -------------------------------------------------

/** FC03 Read Holding Registers — one register. */
async function readReg(addr) {
  const pdu = Buffer.from([0x03, addr >> 8, addr & 0xff, 0x00, 0x01]);
  const resp = await transactRetry(pdu, `readReg ${addr}`);
  // resp: [0x03, byteCount, hi, lo]
  return resp.readUInt16BE(2);
}

/** FC06 Write Single Register — jalle19's current method. */
async function writeRegFC06(addr, value) {
  const pdu = Buffer.from([0x06, addr >> 8, addr & 0xff, value >> 8, value & 0xff]);
  await transactRetry(pdu, `writeRegFC06 ${addr}`);
}

/** FC16 Write Multiple Registers — the proposed fix. Writes a single register. */
async function writeRegFC16(addr, value) {
  const pdu = Buffer.from([
    0x10, addr >> 8, addr & 0xff, // function, starting address
    0x00, 0x01,                   // quantity of registers = 1
    0x02,                         // byte count = 2
    value >> 8, value & 0xff,     // register value
  ]);
  await transactRetry(pdu, `writeRegFC16 ${addr}`);
}

// ---- High-level: write a register and verify it stuck ----------------------

/** Write via the given FC, then poll the read-back for up to ~12 s. */
async function setReg(addr, value, fc16) {
  const before = await readReg(addr).catch(() => null);
  if (fc16) await writeRegFC16(addr, value);
  else await writeRegFC06(addr, value);

  let after = null;
  for (let i = 0; i < 6; i++) {
    after = await readReg(addr).catch(() => after);
    if (after === value) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { addr, want: value, fc: fc16 ? 'FC16' : 'FC06', before, after, persisted: after === value };
}

module.exports = { readReg, writeRegFC06, writeRegFC16, setReg };

// ---- CLI -------------------------------------------------------------------

if (require.main === module) {
  // First non-flag token that isn't a flag's value.
  const flagValueIdx = new Set();
  for (const f of ['--reg', '--raw', '--host', '--port', '--slave']) {
    const i = argv.indexOf(f);
    if (i >= 0) flagValueIdx.add(i + 1);
  }
  const cmd = argv.find((a, i) => !a.startsWith('--') && !flagValueIdx.has(i)) || 'probe';
  const rawFlag = flag('--raw', null);

  const line = (r) => {
    const dec = (v) => v == null ? '?' : `${v} (${(v / 10).toFixed(1)}°C)`;
    console.log(`  reg ${r.addr}  ${r.fc}  ${dec(r.before)} -> want ${dec(r.want)} -> reads ${dec(r.after)}  ${r.persisted ? '✅ STUCK' : '❌ ignored'}`);
  };

  (async () => {
    console.log(`Target ${HOST}:${PORT} slave ${SLAVE_ID} — Modbus/TCP (NOT the CGI)\n`);

    if (cmd === 'read') {
      const v = await readReg(SETPOINT_REG);
      console.log(`reg ${SETPOINT_REG} = ${v} (${(v / 10).toFixed(1)}°C)`);
      return;
    }

    // Full A/B probe with auto-restore.
    const original = await readReg(SETPOINT_REG);
    const target = rawFlag != null ? Number(rawFlag) : original + 10; // +1.0 °C
    console.log(`Current setpoint: ${original} (${(original / 10).toFixed(1)}°C). Probe target: ${target} (${(target / 10).toFixed(1)}°C)\n`);

    console.log('A) jalle19 method — FC06 Write Single Register:');
    const a = await setReg(SETPOINT_REG, target, false);
    line(a);

    let b = null;
    if (!a.persisted) {
      console.log('\nB) proposed fix — FC16 Write Multiple Registers:');
      b = await setReg(SETPOINT_REG, target, true);
      line(b);
    }

    // Restore original value using whichever FC just proved it works.
    console.log(`\nRestoring setpoint to ${original} (${(original / 10).toFixed(1)}°C)...`);
    const restoreFC16 = b ? b.persisted : false; // if FC16 was the winner, restore with it
    const restored = await setReg(SETPOINT_REG, original, restoreFC16);
    line(restored);

    console.log('\n— Verdict —');
    if (a.persisted) {
      console.log('  FC06 already works over Modbus/TCP → the HA problem is NOT the function code.');
    } else if (b && b.persisted) {
      console.log('  FC06 is DROPPED, FC16 STICKS → same bug class as the coils.');
      console.log('  Fix jalle19 tryWriteHoldingRegister: writeRegister(addr, v) -> writeRegisters(addr, [v]).');
    } else {
      console.log('  Neither stuck — investigate (value out of min/max 10–30 °C? wrong reg? link down?).');
    }
  })().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}
