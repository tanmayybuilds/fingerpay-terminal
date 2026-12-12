// Try FingerPay without any hardware:  npm run demo
// Starts the server on this computer only, with demo accounts and a separate demo database.
'use strict';
const path = require('node:path');
const PORT = process.env.PORT || '3000';
const PIN = '123456';
Object.assign(process.env, {
  PORT, ADMIN_PIN: PIN, FINGERPAY_BIND: '127.0.0.1', FINGERPAY_DISCOVERY_ENABLED: '0',
  FINGERPAY_DB_PATH: path.join(__dirname, 'demo.db'),
});
require('./server.js');

const base = `http://127.0.0.1:${PORT}`;
let cookie = '';
async function call(method, url, body, headers = {}) {
  const res = await fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${url}: ${data.error}`);
  return data;
}

async function seed() {
  for (let i = 0; i < 50; i++) {
    try { await fetch(base + '/api/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  await call('POST', '/api/admin/login', { pin: PIN });
  const overview = await call('GET', '/api/admin/overview');
  if (!overview.customers.length && !overview.merchants.length) {
    await call('POST', '/api/admin/merchants', { shop_name: 'Corner Cafe', phone: '9000000002', pin: '2222' });
    const key = { 'X-Terminal-Key': overview.terminals[0].key };
    const people = [['Aarav', '9000000001', '1111', 'both', 'A1:B2:C3:D4'], ['Meera', '9000000003', '3333', 'card', '0A:1B:2C:3D']];
    for (const [name, phone, pin, mode, uid] of people) {
      const c = await call('POST', '/api/admin/customers', { name, phone, pin, balance: 500 });
      for (const kind of ['card', 'finger']) {
        const e = await call('POST', `/api/admin/customers/${c.id}/enroll`, { kind });
        await call('POST', `/api/terminal/enroll/${e.id}`, { ok: true, card_uid: uid }, key);
      }
      await call('POST', '/api/login', { phone, pin });
      await call('POST', '/api/me/mode', { mode });
      await call('POST', '/api/admin/login', { pin: PIN });
    }
  }
  console.log(`
FingerPay demo is ready (demo money only, on this computer only)

  1. Terminal   ${base}/admin.html      sign in with PIN ${PIN}, then open ${base}/terminal.html
                and tick "Simulator connected"
  2. Shop       ${base}/app.html        phone 9000000002, PIN 2222
  3. Customer   same page, in a private window   phone 9000000001, PIN 1111

Ask for a payment as the shop, then use Aarav's card and finger on the terminal page.
Press Ctrl+C to stop. Delete server/demo.db to start again.`);
}
seed().catch((e) => { console.error('Demo setup failed:', e.message); process.exit(1); });
