'use strict';
// Runs the real server on a free port with a temporary database, then plays the terminal, shop and customer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const KEY = 'test-terminal-key';
const PIN = '654321';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// One signed-in person (or the terminal). Returns { status, data }.
function client(base, headers = {}) {
  let cookie = '';
  return async (method, url, body) => {
    const res = await fetch(base + url, {
      method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
}

test('FingerPay payments', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fingerpay-test-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '../server/server.js')], {
    env: { ...process.env, PORT: String(port), FINGERPAY_BIND: '127.0.0.1', FINGERPAY_DB_PATH: path.join(dir, 'test.db'),
           ADMIN_PIN: PIN, TERMINAL_KEY: KEY, FINGERPAY_PUSH_ENABLED: '0', FINGERPAY_DISCOVERY_ENABLED: '0' },
    stdio: 'ignore',
  });
  t.after(async () => {
    const closed = new Promise((r) => server.once('exit', r));
    server.kill(); await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch { await sleep(50); } }

  const admin = client(base), shop = client(base), terminal = client(base, { 'X-Terminal-Key': KEY });
  const people = {};
  const enroll = async (id, kind, uid) => {
    const e = await admin('POST', `/api/admin/customers/${id}/enroll`, { kind });
    return (await terminal('POST', `/api/terminal/enroll/${e.data.id}`, { ok: true, card_uid: uid })).data;
  };
  const balance = async (who) => (await people[who].api('GET', '/api/me')).data.balance;
  const charge = async (amount) => {
    const p = await shop('POST', '/api/merchant/charge', { amount });
    const cmd = await terminal('GET', '/api/terminal/poll');
    assert.equal(cmd.data.cmd, 'pay');
    assert.equal(cmd.data.id, p.data.id);
    return p.data.id;
  };
  const tap = async (id, who) => (await terminal('POST', `/api/terminal/pay/${id}/auth`, { method: 'card', uid: people[who]?.uid || 'DE:AD:BE:EF' })).data;
  const touch = async (id, who) => (await terminal('POST', `/api/terminal/pay/${id}/auth`, { method: 'finger', finger_id: people[who]?.finger ?? -1 })).data;

  await t.test('private pages need a sign-in', async () => {
    assert.equal((await admin('GET', '/api/admin/overview')).status, 401);
    assert.equal((await shop('POST', '/api/merchant/charge', { amount: 1 })).status, 401);
    assert.equal((await client(base, { 'X-Terminal-Key': 'wrong' })('GET', '/api/terminal/poll')).status, 401);
  });

  await t.test('admin creates accounts and links cards and fingers', async () => {
    assert.equal((await admin('POST', '/api/admin/login', { pin: PIN })).status, 200);
    await admin('POST', '/api/admin/merchants', { shop_name: 'Corner Cafe', phone: '9000000002', pin: '2222' });
    await shop('POST', '/api/login', { phone: '9000000002', pin: '2222' });
    for (const [name, phone, uid] of [['Aarav', '9000000001', 'A1:B2:C3:D4'], ['Meera', '9000000003', '0A:1B:2C:3D']]) {
      const c = (await admin('POST', '/api/admin/customers', { name, phone, pin: '1111', balance: 100 })).data;
      assert.deepEqual(await enroll(c.id, 'card', uid), { ok: true });
      assert.deepEqual(await enroll(c.id, 'finger'), { ok: true });
      const api = client(base);
      await api('POST', '/api/login', { phone, pin: '1111' });
      people[name] = { api, uid, finger: (await api('GET', '/api/me')).data.finger_id };
    }
    assert.equal((await enroll(1, 'card', people.Meera.uid)).reason, 'Card already in use');
  });

  await t.test('card + fingerprint works in both orders', async () => {
    await people.Aarav.api('POST', '/api/me/mode', { mode: 'both' });
    let id = await charge(10);
    assert.equal((await tap(id, 'Aarav')).need, 'finger');
    assert.equal(await balance('Aarav'), '100.00', 'one check alone must not move money');
    assert.equal((await touch(id, 'Aarav')).status, 'paid');
    id = await charge(10);
    assert.equal((await touch(id, 'Aarav')).need, 'card');
    assert.equal((await tap(id, 'Aarav')).status, 'paid');
    assert.equal(await balance('Aarav'), '80.00');
    assert.equal((await shop('GET', '/api/me')).data.balance, '20.00');
  });

  await t.test('a second check from another person is declined', async () => {
    let id = await charge(10);
    await tap(id, 'Aarav');
    assert.equal((await touch(id, 'Meera')).reason, 'Finger mismatch');
    id = await charge(10);
    await touch(id, 'Aarav');
    assert.equal((await tap(id, 'Meera')).reason, 'Card mismatch');
    assert.equal(await balance('Aarav'), '80.00');
    assert.equal(await balance('Meera'), '100.00');
  });

  await t.test('card only and fingerprint only modes', async () => {
    await people.Meera.api('POST', '/api/me/mode', { mode: 'card' });
    assert.equal((await touch(await charge(5), 'Meera')).reason, 'Use your card');
    assert.equal((await tap(await charge(5), 'Meera')).status, 'paid');
    await people.Meera.api('POST', '/api/me/mode', { mode: 'finger' });
    assert.equal((await tap(await charge(5), 'Meera')).reason, 'Use your finger');
    assert.equal((await touch(await charge(5), 'Meera')).status, 'paid');
    assert.equal(await balance('Meera'), '90.00');
  });

  await t.test('unknown card, unknown finger and low balance are declined', async () => {
    assert.equal((await tap(await charge(5))).reason, 'Unknown card');
    assert.equal((await touch(await charge(5))).reason, 'Unknown finger');
    assert.equal((await touch(await charge(5000), 'Meera')).reason, 'Low balance');
    assert.equal(await balance('Meera'), '90.00');
  });

  await t.test('a cancelled or finished payment cannot be paid again', async () => {
    let id = await charge(5);
    await shop('POST', `/api/merchant/payments/${id}/cancel`);
    assert.equal((await touch(id, 'Meera')).reason, 'Cancelled');
    id = await charge(5);
    assert.equal((await touch(id, 'Meera')).status, 'paid');
    assert.equal((await touch(id, 'Meera')).reason, 'Already paid');
    assert.equal(await balance('Meera'), '85.00');
  });

  await t.test('five wrong PINs lock the account for a while', async () => {
    const stranger = client(base);
    for (let i = 0; i < 5; i++) assert.equal((await stranger('POST', '/api/login', { phone: '9000000001', pin: '0000' })).status, 401);
    assert.equal((await stranger('POST', '/api/login', { phone: '9000000001', pin: '1111' })).status, 429);
  });
});
