// Shared helpers for all FingerPay pages.

async function api(method, url, body) {
  let res;
  try { res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  }); } catch { throw new Error('Unable to connect. Check your internet and try again.'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.status = res.status; throw e; }
  return data;
}

// Live updates. fn receives {type, id?}. Uses server-sent events where they
// work (local Wi-Fi) and also polls /api/changes, because Cloudflare quick
// tunnels don't pass SSE through. Events are de-duplicated by sequence number.
function onLive(fn) {
  let last = null;
  const deliver = (ev) => {
    if (ev.seq) { if (last !== null && ev.seq <= last) return; last = Math.max(last ?? 0, ev.seq); }
    Promise.resolve(fn(ev)).catch(() => {});
  };
  try {
    const es = new EventSource('/api/events');
    es.onmessage = (e) => { try { deliver(JSON.parse(e.data)); } catch {} };
  } catch {}
  async function poll() {
    try {
      const r = await fetch(`/api/changes?since=${last ?? -1}`, { cache: 'no-store' }).then((x) => x.json());
      if (r.reset) { last = r.seq; fn({ type: 'reset' }); }
      else if (last === null) last = r.seq;
      else for (const ev of r.events) deliver(ev);
    } catch {}
    setTimeout(poll, document.hidden ? 5000 : 1500);
  }
  poll();
}

function inr(v) {
  return '₹' + Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function when(ts) {
  const d = new Date(ts), diff = (Date.now() - ts) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400 && d.getDate() === new Date().getDate())
    return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

let toastTimer;
function toast(msg, isErr = false) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role','status'); el.setAttribute('aria-live','polite'); document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.toggle('err', isErr);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
}

const FINGER_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
  <path d="M6.5 13.5v-2.2a5.5 5.5 0 0 1 9.4-3.9"/><path d="M17.5 11.3v1.9c0 1.6-.3 3.1-.8 4.4"/>
  <path d="M8.2 18.2c.5-1.3.8-2.8.8-4.3v-2.6a3 3 0 0 1 6 0v1"/><path d="M15 15.4c-.2 1.6-.6 3-1.1 4.2"/>
  <path d="M12 11.3v1.6c0 2.7-.6 5-1.7 6.9"/>
</svg>`;
const CARD_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <rect x="3" y="6" width="18" height="12.5" rx="2.2"/><path d="M3 10h18"/><path d="M7 14.5h4"/>
</svg>`;
const BOTH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M12 3l7 3v5.5c0 4.3-2.9 8-7 9.5-4.1-1.5-7-5.2-7-9.5V6z"/><path d="M9 12.2l2.1 2.1L15.3 10"/>
</svg>`;
const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const CROSS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function brand(sub = '') {
  return `<a class="brand" href="/app.html"><img src="/icons/icon-192.png" alt=""><span>FingerPay${sub ? `<small>${esc(sub)}</small>` : ''}</span></a>`;
}

// A shared receipt layout keeps long names, method labels and amounts readable.
function paymentRow(payment, { showShop = false } = {}) {
  const states = {
    paid: ['Paid', 'paid'],
    pending: ['Requested', 'pending'],
    processing: ['Verifying', 'pending'],
    declined: ['Declined', 'declined'],
    cancelled: ['Cancelled', 'neutral'],
    expired: ['Expired', 'neutral'],
  };
  const [label, tone] = states[payment.status] || ['Unknown status', 'neutral'];
  const waiting = ['pending', 'processing'].includes(payment.status);
  const name = payment.payer || (waiting ? 'Awaiting customer' : 'Customer not identified');
  const method = payment.auth_mode_label || ({ card: 'Card only', finger: 'Fingerprint only', both: 'Card + fingerprint' }[payment.auth_mode] || '');
  const reason = payment.status === 'declined' ? payment.reason : '';
  const date = new Date(payment.updated_at);
  const validDate = !Number.isNaN(date.getTime());
  return `<li class="payment-row">
    <div class="payment-row__main"><span class="payment-row__name">${esc(name)}</span><span class="payment-row__amount">${inr(payment.amount)}</span></div>
    ${showShop && payment.shop ? `<div class="payment-row__shop">To ${esc(payment.shop)}</div>` : ''}
    <div class="payment-row__meta"><span class="payment-status is-${tone}">${label}</span>${validDate ? `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString('en-IN'))}">${when(payment.updated_at)}</time>` : ''}</div>
    ${method || reason ? `<div class="payment-row__detail">${method ? `<span>${esc(method)}</span>` : ''}${reason ? `<span class="payment-row__reason">${esc(reason)}</span>` : ''}</div>` : ''}
  </li>`;
}

function createPaymentList({ listId, buttonId, url, showShop = false }) {
  const list = document.getElementById(listId), button = document.getElementById(buttonId);
  let payments = [], hasMore = false, loading = false, expanded = false, owner = null, generation = 0;
  function render() {
    list.innerHTML = payments.length ? payments.map(p => paymentRow(p, { showShop })).join('')
      : '<li class="empty">No payments yet.<br>Your latest requests will appear here.</li>';
    button.classList.toggle('hidden', !hasMore);
    button.disabled = loading;
    button.textContent = loading ? 'Loading payments…' : 'Load more payments';
    button.setAttribute('aria-busy', String(loading));
  }
  function merge(rows) {
    payments = [...new Map([...payments, ...rows].map(p => [p.id, p])).values()].sort((a, b) => b.id - a.id);
  }
  function reset() {
    generation++; owner = null; payments = []; hasMore = false; loading = false; expanded = false; render();
  }
  function update(recent, more, account) {
    // Preserve expanded history through ordinary live refreshes. If the newest
    // page has no overlap, restart at that page so no unseen gap is skipped.
    const overlap = recent.some(p => payments.some(old => old.id === p.id));
    if (owner !== account || (payments.length && recent.length === 5 && !overlap)) {
      reset(); owner = account;
    }
    if (!expanded) { payments = recent.slice(0, 5); hasMore = !!more; }
    else merge(recent);
    render();
  }
  button.addEventListener('click', async () => {
    if (loading || !hasMore || !payments.length) return;
    loading = true; const requestGeneration = generation;
    const cursor = payments[payments.length - 1].id;
    render();
    try {
      const page = await api('GET', `${url}?before=${cursor}`);
      if (requestGeneration !== generation) return;
      expanded = true; merge(page.payments); hasMore = page.has_more;
    } catch (err) { if (requestGeneration === generation) toast('Could not load older payments. Please try again.', true); }
    finally { if (requestGeneration === generation) { loading = false; render(); } }
  });
  return { update, reset };
}
