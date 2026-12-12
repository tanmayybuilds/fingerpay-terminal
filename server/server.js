// FingerPay wallet server (v2)
// Customers pay at a merchant's terminal with: card only, fingerprint only,
// or card + fingerprint (each customer picks their own security mode).
//
// Run:  node server.js        (Node 22.5+, `npm install` once for web-push)
//
// Pages:   /app.html      installable app: customer wallet + merchant mode
//          /admin.html    accounts, top-ups, card/finger enrolment, terminals
//          /terminal.html software terminal for testing (admin only)
// Forgot the admin PIN? Restart once with ADMIN_PIN=<new pin>.

const http = require('node:http');
const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
let webpush = null;
if (process.env.FINGERPAY_PUSH_ENABLED !== '0') {
  try { webpush = require('web-push'); } catch { console.warn('web-push not installed: run `npm install` for notifications'); }
}

const PORT = Number(process.env.PORT) || 3000;
const MAX_PAYMENT_PAISE = 10000 * 100;
const MAX_FINGER_ID = 127;
const PENDING_TTL_MS = 60_000;      // terminal must pick a payment up within 60 s
const STEP_TTL_MS = 30_000;         // each auth step (card / finger) must happen within 30 s
const ENROLL_TTL_MS = 90_000;
const SESSION_DAYS = 30;
const MODES = { card: 'Card only', finger: 'Fingerprint only', both: 'Card + fingerprint' };

// ================================================================ database
const db = new DatabaseSync(process.env.FINGERPAY_DB_PATH || path.join(__dirname, 'fingerpay.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
const SCHEMA_VERSION = 2;
if (db.prepare('PRAGMA user_version').get().user_version < SCHEMA_VERSION) {
  // v1 was a throwaway demo schema: start clean.
  db.exec(`DROP TABLE IF EXISTS transactions; DROP TABLE IF EXISTS payments; DROP TABLE IF EXISTS enrollments;
           DROP TABLE IF EXISTS users;`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      pin_hash TEXT NOT NULL,
      finger_id INTEGER UNIQUE,
      card_uid TEXT UNIQUE,
      auth_mode TEXT NOT NULL DEFAULT 'finger',
      balance INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS merchants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      pin_hash TEXT NOT NULL,
      balance INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS terminals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      key TEXT NOT NULL UNIQUE,
      merchant_id INTEGER REFERENCES merchants(id) ON DELETE SET NULL,
      last_seen INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      terminal_id INTEGER NOT NULL,
      merchant_id INTEGER,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL,              -- pending|processing|paid|declined|expired|cancelled
      customer_id INTEGER,
      card_ok INTEGER NOT NULL DEFAULT 0,
      finger_ok INTEGER NOT NULL DEFAULT 0,
      auth_mode TEXT,
      reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL,             -- customer|merchant
      account_id INTEGER NOT NULL,
      type TEXT NOT NULL,                -- topup|payment|receipt
      amount INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      description TEXT,
      payment_id INTEGER,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      terminal_id INTEGER NOT NULL,
      kind TEXT NOT NULL,                -- finger|card
      finger_id INTEGER,
      card_uid TEXT,
      status TEXT NOT NULL,              -- pending|in_progress|done|failed|cancelled
      reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, role TEXT NOT NULL, account_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS push_subs (
      endpoint TEXT PRIMARY KEY, role TEXT NOT NULL, account_id INTEGER NOT NULL, sub TEXT NOT NULL, created_at INTEGER NOT NULL);
  `);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

const now = () => Date.now();
const rupees = (p) => (p / 100).toFixed(2);
const q = (sql) => db.prepare(sql);
function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
const getSetting = (k) => q('SELECT value FROM settings WHERE key=?').get(k)?.value;
const setSetting = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);

// first-run secrets
let newPin = null;
if (!getSetting('admin_pin') && !process.env.ADMIN_PIN) {
  newPin = String(crypto.randomInt(100000, 1000000));
  setSetting('admin_pin', newPin);
}
if (process.env.ADMIN_PIN) setSetting('admin_pin', process.env.ADMIN_PIN);
if (!q('SELECT 1 FROM terminals').get()) {
  q('INSERT INTO terminals (name, key) VALUES (?, ?)').run('Terminal 1', process.env.TERMINAL_KEY || crypto.randomBytes(12).toString('hex'));
}
if (webpush) {
  if (!getSetting('vapid_public')) {
    const k = webpush.generateVAPIDKeys();
    setSetting('vapid_public', k.publicKey); setSetting('vapid_private', k.privateKey);
  }
  webpush.setVapidDetails('mailto:fingerpay-demo@example.com', getSetting('vapid_public'), getSetting('vapid_private'));
}

// ================================================================ helpers
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };

function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pin, salt, 32).toString('hex');
}
function checkPin(pin, stored) {
  const [salt, hash] = String(stored).split(':');
  const h = crypto.scryptSync(String(pin), Buffer.from(salt, 'hex'), 32);
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
}
function validPin(v) {
  const s = String(v ?? '');
  if (!/^\d{4,6}$/.test(s)) fail(400, 'PIN must be 4–6 digits');
  return s;
}
function validPhone(v) {
  const s = String(v ?? '').replace(/\D/g, '');
  if (s.length < 10 || s.length > 13) fail(400, 'Enter a valid phone number');
  return s.slice(-10);
}
function cleanName(v, max = 16) {
  const s = String(v ?? '').replace(/[^\x20-\x7E]/g, '').trim().slice(0, max);  // ASCII only: shown on the LCD
  if (!s) fail(400, 'Name is required');
  return s;
}
function parseAmount(v) {
  const n = Math.round(Number(v) * 100);
  if (!Number.isFinite(n) || n <= 0) fail(400, 'Enter an amount greater than 0');
  if (n > MAX_PAYMENT_PAISE) fail(400, `Max Rs ${rupees(MAX_PAYMENT_PAISE)} per transaction`);
  return n;
}
function normUid(v) {
  const hex = String(v ?? '').toUpperCase().replace(/[^0-9A-F]/g, '');
  if (hex.length < 8 || hex.length > 20 || hex.length % 2) fail(400, 'Bad card UID');
  return hex.match(/../g).join(':');
}
function phoneTaken(phone) {
  return q('SELECT 1 FROM customers WHERE phone=?').get(phone) || q('SELECT 1 FROM merchants WHERE phone=?').get(phone);
}
function nextFreeFingerId() {
  const used = new Set([
    ...q('SELECT finger_id FROM customers WHERE finger_id IS NOT NULL').all().map((r) => r.finger_id),
    ...q(`SELECT finger_id FROM enrollments WHERE kind='finger' AND status IN ('pending','in_progress')`).all().map((r) => r.finger_id),
  ]);
  for (let i = 1; i <= MAX_FINGER_ID; i++) if (!used.has(i)) return i;
  fail(409, 'Fingerprint sensor is full');
}
function addLedger(account, id, type, amount, balanceAfter, description, paymentId = null) {
  q(`INSERT INTO ledger (account, account_id, type, amount, balance_after, description, payment_id, created_at)
     VALUES (?,?,?,?,?,?,?,?)`).run(account, id, type, amount, balanceAfter, description, paymentId, now());
}
function ledgerView(account, id) {
  return q('SELECT * FROM ledger WHERE account=? AND account_id=? ORDER BY id DESC LIMIT 50').all(account, id)
    .map((t) => ({ id: t.id, type: t.type, amount: rupees(t.amount), balance_after: rupees(t.balance_after),
                   description: t.description, created_at: t.created_at }));
}

// ================================================================ sessions
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
// Admin and app users get separate cookies so both can be signed in in one browser.
const cookieFor = (role) => (role === 'admin' ? 'fp_admin' : 'fp_session');
function session(req, role = 'app') {
  const tok = parseCookies(req)[cookieFor(role)];
  if (!tok) return null;
  const s = q('SELECT * FROM sessions WHERE token=?').get(tok);
  if (!s || now() - s.created_at > SESSION_DAYS * 864e5) return null;
  return s;
}
function requireRole(req, role) {
  const s = session(req, role);
  if (!s || s.role !== role) fail(401, 'Please sign in');
  return s;
}
function startSession(req, res, role, accountId) {
  const token = crypto.randomBytes(32).toString('hex');
  q('INSERT INTO sessions (token, role, account_id, created_at) VALUES (?,?,?,?)').run(token, role, accountId, now());
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${cookieFor(role)}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}
// simple brute-force guard for PIN logins
const attempts = new Map();
function guardLogin(key) {
  const a = attempts.get(key);
  if (a && a.until > now()) fail(429, `Too many tries. Wait ${Math.ceil((a.until - now()) / 1000)} s`);
}
function noteFailure(key) {
  const a = attempts.get(key) || { fails: 0, until: 0 };
  a.fails++;
  if (a.fails >= 5) { a.until = now() + 5 * 60_000; a.fails = 0; }
  attempts.set(key, a);
}

// ================================================================ live updates + push
// Pushed over SSE where it works, and kept in a short log for /api/changes polling
// (Cloudflare quick tunnels don't pass SSE through).
const clients = new Set();
let changeSeq = 0;
const recentChanges = [];
function broadcast(type, data = {}) {
  const ev = { seq: ++changeSeq, type, ...data };
  recentChanges.push(ev);
  if (recentChanges.length > 300) recentChanges.shift();
  const msg = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(msg);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20_000);

function push(role, accountId, payload) {
  if (!webpush) return;
  for (const row of q('SELECT * FROM push_subs WHERE role=? AND account_id=?').all(role, accountId)) {
    webpush.sendNotification(JSON.parse(row.sub), JSON.stringify(payload), { TTL: 3600 })
      .catch((err) => {
        if (err.statusCode === 404 || err.statusCode === 410) q('DELETE FROM push_subs WHERE endpoint=?').run(row.endpoint);
        else console.warn('push failed:', err.statusCode || err.message);
      });
  }
}

// ================================================================ expiry sweeper
setInterval(() => {
  const t = now();
  for (const p of q(`SELECT id FROM payments WHERE (status='pending' AND created_at < ?) OR (status='processing' AND updated_at < ?)`)
    .all(t - PENDING_TTL_MS, t - STEP_TTL_MS)) {
    q(`UPDATE payments SET status='expired', reason='Timed out', updated_at=? WHERE id=?`).run(t, p.id);
    broadcast('payment', { id: p.id });
  }
  for (const e of q(`SELECT id FROM enrollments WHERE status IN ('pending','in_progress') AND updated_at < ?`).all(t - ENROLL_TTL_MS)) {
    q(`UPDATE enrollments SET status='failed', reason='Timed out', updated_at=? WHERE id=?`).run(t, e.id);
    broadcast('enroll', { id: e.id });
  }
}, 2000);

// ================================================================ views
const customerView = (c) => c && {
  id: c.id, name: c.name, phone: c.phone, balance: rupees(c.balance), auth_mode: c.auth_mode,
  auth_mode_label: MODES[c.auth_mode], has_card: !!c.card_uid, has_finger: !!c.finger_id,
  card_uid: c.card_uid, finger_id: c.finger_id,
};
const merchantView = (m) => m && { id: m.id, shop_name: m.shop_name, phone: m.phone, balance: rupees(m.balance) };
function paymentView(p) {
  if (!p) return null;
  const c = p.customer_id ? q('SELECT name FROM customers WHERE id=?').get(p.customer_id) : null;
  const m = p.merchant_id ? q('SELECT shop_name FROM merchants WHERE id=?').get(p.merchant_id) : null;
  return { id: p.id, amount: rupees(p.amount), status: p.status, reason: p.reason, payer: c?.name || null,
           shop: m?.shop_name || null, card_ok: !!p.card_ok, finger_ok: !!p.finger_ok,
           auth_mode: p.auth_mode, auth_mode_label: MODES[p.auth_mode] || null,
           created_at: p.created_at, updated_at: p.updated_at };
}
// Keyset pagination stays stable when newer payments arrive during browsing.
function paymentPage(merchantId = null, before = null) {
  const where = [], args = [];
  if (merchantId !== null) { where.push('merchant_id=?'); args.push(merchantId); }
  if (before !== null) { where.push('id<?'); args.push(before); }
  const rows = q(`SELECT * FROM payments${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 6`).all(...args);
  return { payments: rows.slice(0, 5).map(paymentView), has_more: rows.length > 5 };
}
function paymentCursor(ctx) {
  const value = ctx.query.get('before');
  if (value === null) return null;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) fail(400, 'Invalid payment cursor');
  return Number(value);
}
function enrollView(e) {
  if (!e) return null;
  const c = q('SELECT name FROM customers WHERE id=?').get(e.customer_id);
  return { id: e.id, customer_id: e.customer_id, name: c?.name || '?', kind: e.kind, finger_id: e.finger_id,
           card_uid: e.card_uid, status: e.status, reason: e.reason, updated_at: e.updated_at };
}
const terminalOnline = (t) => now() - t.last_seen < 30_000;   // terminal stops polling while waiting for a finger

// ================================================================ routing
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });

// ---------- public
route('GET', '/api/health', () => ({ app: 'fingerpay', version: '2.0.0' }));

route('POST', '/api/login', (ctx) => {
  const phone = validPhone(ctx.body.phone);
  guardLogin(phone);
  const pin = String(ctx.body.pin ?? '');
  const c = q('SELECT * FROM customers WHERE phone=?').get(phone);
  const m = q('SELECT * FROM merchants WHERE phone=?').get(phone);
  const acct = c ? { role: 'customer', row: c } : m ? { role: 'merchant', row: m } : null;
  if (!acct || !checkPin(pin, acct.row.pin_hash)) { noteFailure(phone); fail(401, 'Wrong phone number or PIN'); }
  attempts.delete(phone);
  startSession(ctx.req, ctx.res, acct.role, acct.row.id);
  return { role: acct.role };
});
route('POST', '/api/logout', (ctx) => {
  const tok = parseCookies(ctx.req).fp_session;
  if (tok) q('DELETE FROM sessions WHERE token=?').run(tok);
  ctx.res.setHeader('Set-Cookie', 'fp_session=; Path=/; Max-Age=0');
  return { ok: true };
});
route('GET', '/api/push/key', () => ({ key: webpush ? getSetting('vapid_public') : null }));
route('GET', '/api/changes', (ctx) => {
  const since = Number(ctx.query.get('since'));
  if (!Number.isFinite(since) || since < 0 || since > changeSeq) return { seq: changeSeq, events: [], reset: since > changeSeq };
  return { seq: changeSeq, events: recentChanges.filter((e) => e.seq > since) };
});

// ---------- signed-in customer / merchant
route('GET', '/api/me', (ctx) => {
  const s = session(ctx.req);
  if (!s || s.role === 'admin') return { role: null };
  if (s.role === 'customer') {
    const c = q('SELECT * FROM customers WHERE id=?').get(s.account_id);
    if (!c) return { role: null };
    return { role: 'customer', ...customerView(c), history: ledgerView('customer', c.id), modes: MODES };
  }
  const m = q('SELECT * FROM merchants WHERE id=?').get(s.account_id);
  if (!m) return { role: null };
  const t = q('SELECT * FROM terminals WHERE merchant_id=?').get(m.id);
  const recent = paymentPage(m.id);
  return {
    role: 'merchant', ...merchantView(m),
    terminal: t ? { name: t.name, online: terminalOnline(t) } : null,
    sales: recent.payments, sales_has_more: recent.has_more,
  };
});
route('POST', '/api/me/mode', (ctx) => {
  const s = requireRole(ctx.req, 'customer');
  const mode = String(ctx.body.mode);
  if (!MODES[mode]) fail(400, 'Unknown mode');
  const c = q('SELECT * FROM customers WHERE id=?').get(s.account_id);
  if ((mode === 'card' || mode === 'both') && !c.card_uid) fail(409, 'No card linked yet. Ask the admin to link your card.');
  if ((mode === 'finger' || mode === 'both') && !c.finger_id) fail(409, 'No fingerprint enrolled yet. Ask the admin to enrol your finger.');
  q('UPDATE customers SET auth_mode=? WHERE id=?').run(mode, c.id);
  broadcast('customers', { id: c.id });
  return customerView({ ...c, auth_mode: mode });
});
route('POST', '/api/me/pin', (ctx) => {
  const s = session(ctx.req);
  if (!s || s.role === 'admin') fail(401, 'Please sign in');
  const table = s.role === 'customer' ? 'customers' : 'merchants';
  const row = q(`SELECT * FROM ${table} WHERE id=?`).get(s.account_id);
  if (!checkPin(String(ctx.body.old ?? ''), row.pin_hash)) fail(401, 'Current PIN is wrong');
  q(`UPDATE ${table} SET pin_hash=? WHERE id=?`).run(hashPin(validPin(ctx.body.new)), row.id);
  return { ok: true };
});
route('POST', '/api/push/subscribe', (ctx) => {
  const s = session(ctx.req);
  if (!s || s.role === 'admin') fail(401, 'Please sign in');
  const sub = ctx.body.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh) fail(400, 'Bad subscription');
  q(`INSERT INTO push_subs (endpoint, role, account_id, sub, created_at) VALUES (?,?,?,?,?)
     ON CONFLICT(endpoint) DO UPDATE SET role=excluded.role, account_id=excluded.account_id, sub=excluded.sub`)
    .run(sub.endpoint, s.role, s.account_id, JSON.stringify(sub), now());
  return { ok: true };
});
route('POST', '/api/push/test', (ctx) => {
  const s = session(ctx.req);
  if (!s || s.role === 'admin') fail(401, 'Please sign in');
  push(s.role, s.account_id, { title: 'FingerPay', body: 'Notifications are working ✓', tag: 'test' });
  return { ok: true };
});

// ---------- merchant mode
function myTerminal(merchantId) {
  const t = q('SELECT * FROM terminals WHERE merchant_id=?').get(merchantId);
  if (!t) fail(409, 'No terminal is linked to your shop yet. Ask the admin.');
  return t;
}
route('GET', '/api/merchant/payments', (ctx) => {
  const s = requireRole(ctx.req, 'merchant');
  return paymentPage(s.account_id, paymentCursor(ctx));
});
route('POST', '/api/merchant/charge', (ctx) => {
  const s = requireRole(ctx.req, 'merchant');
  const amount = parseAmount(ctx.body.amount);
  const t = myTerminal(s.account_id);
  const ts = now();
  q(`UPDATE payments SET status='cancelled', reason='Replaced', updated_at=? WHERE terminal_id=? AND status IN ('pending','processing')`).run(ts, t.id);
  const r = q(`INSERT INTO payments (terminal_id, merchant_id, amount, status, created_at, updated_at) VALUES (?,?,?,'pending',?,?)`)
    .run(t.id, s.account_id, amount, ts, ts);
  broadcast('payment', { id: Number(r.lastInsertRowid) });
  return paymentView(q('SELECT * FROM payments WHERE id=?').get(r.lastInsertRowid));
});
route('GET', '/api/merchant/payments/(\\d+)', (ctx) => {
  const s = requireRole(ctx.req, 'merchant');
  const p = q('SELECT * FROM payments WHERE id=? AND merchant_id=?').get(Number(ctx.params[0]), s.account_id);
  if (!p) fail(404, 'No such payment');
  return paymentView(p);
});
route('POST', '/api/merchant/payments/(\\d+)/cancel', (ctx) => {
  const s = requireRole(ctx.req, 'merchant');
  q(`UPDATE payments SET status='cancelled', reason='Cancelled by merchant', updated_at=?
     WHERE id=? AND merchant_id=? AND status IN ('pending','processing')`).run(now(), Number(ctx.params[0]), s.account_id);
  broadcast('payment', { id: Number(ctx.params[0]) });
  return { ok: true };
});

// ---------- admin
route('POST', '/api/admin/login', (ctx) => {
  guardLogin('admin');
  if (String(ctx.body.pin ?? '') !== getSetting('admin_pin')) { noteFailure('admin'); fail(401, 'Wrong admin PIN'); }
  attempts.delete('admin');
  startSession(ctx.req, ctx.res, 'admin', 0);
  return { ok: true };
});
route('GET', '/api/admin/overview', (ctx) => {
  requireRole(ctx.req, 'admin');
  const recent = paymentPage();
  return {
    customers: q('SELECT * FROM customers ORDER BY name COLLATE NOCASE').all().map(customerView),
    merchants: q('SELECT * FROM merchants ORDER BY shop_name COLLATE NOCASE').all().map(merchantView),
    terminals: q('SELECT * FROM terminals ORDER BY id').all().map((t) => ({
      id: t.id, name: t.name, key: t.key, merchant_id: t.merchant_id, online: terminalOnline(t) })),
    payments: recent.payments, payments_has_more: recent.has_more,
    enrollment: enrollView(q('SELECT * FROM enrollments ORDER BY id DESC LIMIT 1').get()),
    urls: lanUrls(),
    push_enabled: !!webpush,
  };
});
route('GET', '/api/admin/payments', (ctx) => {
  requireRole(ctx.req, 'admin');
  return paymentPage(null, paymentCursor(ctx));
});
route('POST', '/api/admin/customers', (ctx) => {
  requireRole(ctx.req, 'admin');
  const b = ctx.body;
  const name = cleanName(b.name), phone = validPhone(b.phone), pin = validPin(b.pin);
  if (phoneTaken(phone)) fail(409, 'That phone number is already registered');
  const start = b.balance ? Math.round(Number(b.balance) * 100) : 0;
  if (!Number.isFinite(start) || start < 0 || start > 100000 * 100) fail(400, 'Bad opening balance');
  const c = tx(() => {
    const r = q('INSERT INTO customers (name, phone, pin_hash, balance, created_at) VALUES (?,?,?,?,?)')
      .run(name, phone, hashPin(pin), start, now());
    if (start > 0) addLedger('customer', Number(r.lastInsertRowid), 'topup', start, start, 'Opening balance');
    return q('SELECT * FROM customers WHERE id=?').get(r.lastInsertRowid);
  });
  broadcast('customers');
  return customerView(c);
});
route('POST', '/api/admin/merchants', (ctx) => {
  requireRole(ctx.req, 'admin');
  const shop = cleanName(ctx.body.shop_name), phone = validPhone(ctx.body.phone), pin = validPin(ctx.body.pin);
  if (phoneTaken(phone)) fail(409, 'That phone number is already registered');
  const r = q('INSERT INTO merchants (shop_name, phone, pin_hash, created_at) VALUES (?,?,?,?)').run(shop, phone, hashPin(pin), now());
  // first merchant gets the first unassigned terminal automatically
  q('UPDATE terminals SET merchant_id=? WHERE id=(SELECT id FROM terminals WHERE merchant_id IS NULL ORDER BY id LIMIT 1)')
    .run(r.lastInsertRowid);
  broadcast('customers');
  return merchantView(q('SELECT * FROM merchants WHERE id=?').get(r.lastInsertRowid));
});
route('POST', '/api/admin/customers/(\\d+)/topup', (ctx) => {
  requireRole(ctx.req, 'admin');
  const amt = parseAmount(ctx.body.amount);
  const c = tx(() => {
    const c = q('SELECT * FROM customers WHERE id=?').get(Number(ctx.params[0]));
    if (!c) fail(404, 'No such customer');
    const bal = c.balance + amt;
    q('UPDATE customers SET balance=? WHERE id=?').run(bal, c.id);
    addLedger('customer', c.id, 'topup', amt, bal, 'Wallet top-up');
    return { ...c, balance: bal };
  });
  push('customer', c.id, { title: `${inrText(rupees(amt))} added to your wallet`, body: `Balance ${inrText(rupees(c.balance))}`, tag: 'topup' });
  broadcast('customers', { id: c.id });
  return customerView(c);
});
route('POST', '/api/admin/customers/(\\d+)/pin', (ctx) => {
  requireRole(ctx.req, 'admin');
  q('UPDATE customers SET pin_hash=? WHERE id=?').run(hashPin(validPin(ctx.body.pin)), Number(ctx.params[0]));
  return { ok: true };
});
route('POST', '/api/admin/customers/(\\d+)/enroll', (ctx) => {
  requireRole(ctx.req, 'admin');
  const kind = ctx.body.kind === 'card' ? 'card' : 'finger';
  const c = q('SELECT * FROM customers WHERE id=?').get(Number(ctx.params[0]));
  if (!c) fail(404, 'No such customer');
  if (q(`SELECT 1 FROM enrollments WHERE status IN ('pending','in_progress')`).get()) fail(409, 'Another enrolment is already running');
  const t = q('SELECT * FROM terminals ORDER BY id LIMIT 1').get();
  const fid = kind === 'finger' ? (c.finger_id || nextFreeFingerId()) : null;
  const r = q(`INSERT INTO enrollments (customer_id, terminal_id, kind, finger_id, status, created_at, updated_at)
               VALUES (?,?,?,?,'pending',?,?)`).run(c.id, t.id, kind, fid, now(), now());
  broadcast('enroll', { id: Number(r.lastInsertRowid) });
  return enrollView(q('SELECT * FROM enrollments WHERE id=?').get(r.lastInsertRowid));
});
route('POST', '/api/admin/enrollments/(\\d+)/cancel', (ctx) => {
  requireRole(ctx.req, 'admin');
  q(`UPDATE enrollments SET status='cancelled', updated_at=? WHERE id=? AND status IN ('pending','in_progress')`).run(now(), Number(ctx.params[0]));
  broadcast('enroll', { id: Number(ctx.params[0]) });
  return { ok: true };
});
route('POST', '/api/admin/customers/(\\d+)/unlink', (ctx) => {
  requireRole(ctx.req, 'admin');
  const id = Number(ctx.params[0]);
  const c = q('SELECT * FROM customers WHERE id=?').get(id);
  if (!c) fail(404, 'No such customer');
  if (ctx.body.kind === 'card') q('UPDATE customers SET card_uid=NULL WHERE id=?').run(id);
  else q('UPDATE customers SET finger_id=NULL WHERE id=?').run(id);
  fixMode(id);
  broadcast('customers', { id });
  return { ok: true };
});
route('DELETE', '/api/admin/customers/(\\d+)', (ctx) => {
  requireRole(ctx.req, 'admin');
  const id = Number(ctx.params[0]);
  q('DELETE FROM customers WHERE id=?').run(id);
  q(`DELETE FROM sessions WHERE role='customer' AND account_id=?`).run(id);
  q(`DELETE FROM push_subs WHERE role='customer' AND account_id=?`).run(id);
  broadcast('customers');
  return { ok: true };
});
route('DELETE', '/api/admin/merchants/(\\d+)', (ctx) => {
  requireRole(ctx.req, 'admin');
  const id = Number(ctx.params[0]);
  q('UPDATE terminals SET merchant_id=NULL WHERE merchant_id=?').run(id);
  q('DELETE FROM merchants WHERE id=?').run(id);
  q(`DELETE FROM sessions WHERE role='merchant' AND account_id=?`).run(id);
  q(`DELETE FROM push_subs WHERE role='merchant' AND account_id=?`).run(id);
  broadcast('customers');
  return { ok: true };
});
route('POST', '/api/admin/terminals/(\\d+)', (ctx) => {
  requireRole(ctx.req, 'admin');
  const mid = ctx.body.merchant_id ? Number(ctx.body.merchant_id) : null;
  if (mid && !q('SELECT 1 FROM merchants WHERE id=?').get(mid)) fail(404, 'No such merchant');
  q('UPDATE terminals SET merchant_id=? WHERE id=?').run(mid, Number(ctx.params[0]));
  broadcast('customers');
  return { ok: true };
});

// If a customer loses a factor their mode needs, fall back to what they still have.
function fixMode(id) {
  const c = q('SELECT * FROM customers WHERE id=?').get(id);
  if (!c) return;
  const ok = { card: !!c.card_uid, finger: !!c.finger_id, both: !!(c.card_uid && c.finger_id) };
  if (!ok[c.auth_mode]) q('UPDATE customers SET auth_mode=? WHERE id=?').run(c.finger_id ? 'finger' : c.card_uid ? 'card' : 'finger', id);
}

// ---------- terminal
function requireTerminal(req) {
  const key = String(req.headers['x-terminal-key'] || '');
  const t = key && q('SELECT * FROM terminals WHERE key=?').get(key);
  if (!t) fail(401, 'Bad terminal key');
  q('UPDATE terminals SET last_seen=? WHERE id=?').run(now(), t.id);
  return t;
}

route('GET', '/api/terminal/poll', (ctx) => {
  const t = requireTerminal(ctx.req);
  const e = q(`SELECT * FROM enrollments WHERE terminal_id=? AND status IN ('pending','in_progress') ORDER BY id LIMIT 1`).get(t.id);
  if (e) {
    if (e.status === 'pending') {
      q(`UPDATE enrollments SET status='in_progress', updated_at=? WHERE id=?`).run(now(), e.id);
      broadcast('enroll', { id: e.id });
    }
    return { cmd: 'enroll', id: e.id, kind: e.kind, finger_id: e.finger_id, name: enrollView(e).name };
  }
  const p = q(`SELECT * FROM payments WHERE terminal_id=? AND status IN ('pending','processing') ORDER BY id DESC LIMIT 1`).get(t.id);
  if (p) {
    if (p.status === 'pending') {
      q(`UPDATE payments SET status='processing', updated_at=? WHERE id=?`).run(now(), p.id);
      broadcast('payment', { id: p.id });
    }
    const v = paymentView(p);
    return { cmd: 'pay', id: p.id, amount: v.amount, merchant: v.shop || 'Merchant' };
  }
  const fids = q('SELECT finger_id FROM customers WHERE finger_id IS NOT NULL ORDER BY finger_id').all().map((r) => r.finger_id);
  return { cmd: 'idle', merchant: t.merchant_id ? q('SELECT shop_name FROM merchants WHERE id=?').get(t.merchant_id)?.shop_name : null, finger_ids: fids };
});

// One authentication step: {method:"card", uid:"A1:B2:C3:D4"} or {method:"finger", finger_id:3} (-1 = no match).
// Replies: {status:"next", need:"finger"|"card", name}  |  {status:"paid", ...}  |  {status:"declined", reason}
route('POST', '/api/terminal/pay/(\\d+)/auth', (ctx) => {
  const t = requireTerminal(ctx.req);
  const method = ctx.body.method === 'card' ? 'card' : 'finger';
  const notes = [];   // push notifications to send after commit
  const result = tx(() => {
    const p = q('SELECT * FROM payments WHERE id=? AND terminal_id=?').get(Number(ctx.params[0]), t.id);
    if (!p) fail(404, 'No such payment');
    if (p.status !== 'processing' && p.status !== 'pending') {
      return { status: 'declined', reason: { cancelled: 'Cancelled', paid: 'Already paid', declined: 'Declined' }[p.status] || 'Timed out' };
    }
    const shop = paymentView(p).shop || 'Merchant';
    const decline = (reason, customer = null) => {
      q(`UPDATE payments SET status='declined', reason=?, customer_id=COALESCE(?, customer_id), updated_at=? WHERE id=?`)
        .run(reason, customer?.id ?? null, now(), p.id);
      if (customer) notes.push(['customer', customer.id, {
        title: '⚠️ Payment blocked', body: `${inrText(rupees(p.amount))} at ${shop}: ${reason.toLowerCase()}`, tag: `pay-${p.id}` }]);
      return { status: 'declined', reason };
    };

    // who does this card / finger belong to?
    let who = null;
    if (method === 'card') {
      let uid; try { uid = normUid(ctx.body.uid); } catch { return decline('Unknown card'); }
      who = q('SELECT * FROM customers WHERE card_uid=?').get(uid);
      if (!who) return decline('Unknown card');
    } else {
      const fid = Number(ctx.body.finger_id);
      who = fid > 0 ? q('SELECT * FROM customers WHERE finger_id=?').get(fid) : null;
      if (!who && !p.customer_id) return decline('Unknown finger');
    }

    let c;
    if (!p.customer_id) {
      // first factor identifies the customer
      c = who;
      if (c.auth_mode === 'card' && method === 'finger') return decline('Use your card', c);
      if (c.auth_mode === 'finger' && method === 'card') return decline('Use your finger', c);
      q(`UPDATE payments SET customer_id=?, auth_mode=?, updated_at=? WHERE id=?`).run(c.id, c.auth_mode, now(), p.id);
      p.customer_id = c.id; p.auth_mode = c.auth_mode;
    } else {
      // second factor must belong to the same customer
      c = q('SELECT * FROM customers WHERE id=?').get(p.customer_id);
      if (!c) return decline('Account removed');
      if (!who || who.id !== c.id) return decline(method === 'card' ? 'Card mismatch' : 'Finger mismatch', c);
    }
    if (method === 'card') p.card_ok = 1; else p.finger_ok = 1;
    q('UPDATE payments SET card_ok=?, finger_ok=?, updated_at=? WHERE id=?').run(p.card_ok, p.finger_ok, now(), p.id);

    const need = p.auth_mode === 'both' ? (!p.card_ok ? 'card' : !p.finger_ok ? 'finger' : null) : null;
    if (need) return { status: 'next', need, name: c.name };

    // fully authenticated: move the money
    if (c.balance < p.amount) return decline('Low balance', c);
    const bal = c.balance - p.amount;
    q('UPDATE customers SET balance=? WHERE id=?').run(bal, c.id);
    addLedger('customer', c.id, 'payment', p.amount, bal, `Paid to ${shop}`, p.id);
    if (p.merchant_id) {
      const m = q('SELECT * FROM merchants WHERE id=?').get(p.merchant_id);
      if (m) {
        const mbal = m.balance + p.amount;
        q('UPDATE merchants SET balance=? WHERE id=?').run(mbal, m.id);
        addLedger('merchant', m.id, 'receipt', p.amount, mbal, `From ${c.name}`, p.id);
        notes.push(['merchant', m.id, { title: `Received ${inrText(rupees(p.amount))}`, body: `From ${c.name} · ${MODES[p.auth_mode]}`, tag: `pay-${p.id}` }]);
      }
    }
    q(`UPDATE payments SET status='paid', reason=NULL, updated_at=? WHERE id=?`).run(now(), p.id);
    notes.push(['customer', c.id, {
      title: `${inrText(rupees(p.amount))} paid to ${shop}`,
      body: `Verified by ${MODES[p.auth_mode].toLowerCase()} · Balance ${inrText(rupees(bal))}`, tag: `pay-${p.id}` }]);
    return { status: 'paid', name: c.name, amount: rupees(p.amount), balance: rupees(bal) };
  });
  for (const [role, id, payload] of notes) push(role, id, { ...payload, url: '/app.html' });
  broadcast('payment', { id: Number(ctx.params[0]) });
  broadcast('customers');
  return result;
});

route('POST', '/api/terminal/pay/(\\d+)/timeout', (ctx) => {
  const t = requireTerminal(ctx.req);
  q(`UPDATE payments SET status='expired', reason='No card or finger', updated_at=?
     WHERE id=? AND terminal_id=? AND status IN ('pending','processing')`).run(now(), Number(ctx.params[0]), t.id);
  broadcast('payment', { id: Number(ctx.params[0]) });
  return { ok: true };
});

route('POST', '/api/terminal/enroll/(\\d+)', (ctx) => {
  const t = requireTerminal(ctx.req);
  const r = tx(() => {
    const e = q('SELECT * FROM enrollments WHERE id=? AND terminal_id=?').get(Number(ctx.params[0]), t.id);
    if (!e) fail(404, 'No such enrolment');
    if (e.status !== 'in_progress' && e.status !== 'pending') return { ok: false, reason: 'Cancelled' };
    const failE = (reason) => {
      q(`UPDATE enrollments SET status='failed', reason=?, updated_at=? WHERE id=?`).run(String(reason).slice(0, 40), now(), e.id);
      return { ok: false, reason };
    };
    if (!ctx.body.ok) return failE(ctx.body.reason || 'Failed');
    if (e.kind === 'card') {
      let uid; try { uid = normUid(ctx.body.card_uid); } catch { return failE('Bad card read'); }
      const owner = q('SELECT id FROM customers WHERE card_uid=?').get(uid);
      if (owner && owner.id !== e.customer_id) return failE('Card already in use');
      q('UPDATE customers SET card_uid=? WHERE id=?').run(uid, e.customer_id);
      q(`UPDATE enrollments SET status='done', card_uid=?, updated_at=? WHERE id=?`).run(uid, now(), e.id);
    } else {
      q('UPDATE customers SET finger_id=NULL WHERE finger_id=?').run(e.finger_id);   // slot reused
      q('UPDATE customers SET finger_id=? WHERE id=?').run(e.finger_id, e.customer_id);
      q(`UPDATE enrollments SET status='done', updated_at=? WHERE id=?`).run(now(), e.id);
    }
    return { ok: true };
  });
  broadcast('enroll', { id: Number(ctx.params[0]) });
  broadcast('customers');
  return r;
});

function inrText(r) { return '₹' + Number(r).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

// ================================================================ static files
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.json': 'application/json' };
function serveStatic(res, pathname) {
  let asset = pathname;
  if (pathname === '/') asset = 'index.html';
  const file = path.normalize(path.join(PUBLIC, asset));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return; }
    const headers = { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
    if (pathname === '/sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    res.end(data);
  });
}

// ================================================================ server
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new HttpError(400, 'Bad JSON')); } });
    req.on('error', reject);
  });
}
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  try {
    if (pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive',
                           'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (pathname.startsWith('/api/')) {
      for (const r of routes) {
        const m = r.method === req.method && pathname.match(r.re);
        if (m) {
          const body = req.method === 'POST' ? await readBody(req) : {};
          return send(res, 200, await r.handler({ req, res, body, params: m.slice(1), query: searchParams }));
        }
      }
      return send(res, 404, { error: 'Not found' });
    }
    if (req.method === 'GET') return serveStatic(res, pathname);
    res.writeHead(405).end();
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { error: e instanceof HttpError ? e.message : 'Server error' });
  }
});

function lanUrls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${PORT}`);
  return out;
}

server.listen(PORT, process.env.FINGERPAY_BIND || '0.0.0.0', () => {
  const t = q('SELECT * FROM terminals ORDER BY id LIMIT 1').get();
  console.log(`FingerPay server on port ${PORT}`);
  if (process.env.FINGERPAY_BIND !== '127.0.0.1') for (const u of lanUrls()) console.log(`  LAN:          ${u}   (ESP8266 terminal uses this)`);
  console.log(newPin ? `  admin PIN:    ${newPin}   (shown once: write it down)` : '  admin PIN:    as set before');
  console.log('  terminal key: on the Admin page, under connection settings');
  console.log(`  push:         ${webpush ? 'enabled' : 'disabled (npm install)'}`);
});

// UDP auto-discovery so the ESP8266 finds the laptop even when DHCP changes its LAN IP.
const udp = dgram.createSocket('udp4');
udp.on('message', (msg, rinfo) => {
  if (msg.toString().trim() !== 'FINGERPAY_DISCOVER') return;
  const urls = lanUrls();
  const prefix = rinfo.address.split('.').slice(0, 3).join('.');
  const match = urls.find((u) => u.includes(`://${prefix}.`)) || urls[0];
  if (match) udp.send(`FINGERPAY_URL ${match}`, rinfo.port, rinfo.address);
});
udp.on('error', (e) => console.warn('UDP discovery error:', e.message));
if (process.env.FINGERPAY_DISCOVERY_ENABLED !== '0') udp.bind(41234, '0.0.0.0');
