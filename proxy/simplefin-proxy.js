// Tally's Cloudflare Worker. Three small jobs:
//   1. SimpleFIN proxy — lets Tally talk to SimpleFIN from a browser (only forwards to simplefin.org).
//   2. Widget box      — one small budget summary (totals per category) for the Scriptable widget.
//   5. Notifications   — sends iPhone push alerts (month-end goal check-in, budget warnings).
//                        Needs a Cron Trigger: Settings → Triggers → Cron → "0 * * * *" (hourly).
//   4. Home value      — monthly home estimate from RentCast (needs the RENTCAST_KEY secret).
//   3. Household sync  — stores your Tally data *encrypted on your devices* with your household code.
//                        The worker can't read it; it only keeps the latest copy and a revision number.
//   6. Plaid           — faster bank connection. Plaid tells this worker the moment new transactions
//                        appear; Tally picks them up within a minute. Needs the PLAID_CLIENT_ID and
//                        PLAID_SECRET secrets (and PLAID_ENV = production, or sandbox for testing).
//                        Your bank tokens stay on this worker — they never go to a phone or browser.
//
// Setup (dash.cloudflare.com):
//   • Workers & Pages → your worker → Edit code → paste this file → Deploy.
//   • Settings → Variables and Secrets → add a *Secret* named WIDGET_KEY (copy it from Tally → Settings → Widget).
//   • Storage & Databases → KV → Create namespace "tally". Then worker → Settings → Bindings →
//     Add binding → KV namespace → Variable name TALLY_KV → namespace "tally" → Deploy.
//   • Set ALLOWED_ORIGIN below to your GitHub Pages origin (no path).

const ALLOWED_ORIGIN = 'https://peekmeek.github.io';

const app = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Tally-Key, X-Base-Rev',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });

    /* ---------- Quick check: open https://<your-worker>/version in any browser ---------- */
    if (url.pathname === '/version') {
      return new Response(JSON.stringify({
        tally_worker: '1.22.0',
        plaid_keys: !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET),
        plaid_env: (env.PLAID_ENV || 'production').toLowerCase(),
        storage: !!env.TALLY_KV, widget_key: !!env.WIDGET_KEY,
      }, null, 2), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }

    /* ---------- Plaid webhook (called by Plaid, not by Tally) ---------- */
    if (url.pathname === '/plaid/webhook' && request.method === 'POST') return plaidWebhook(request, env, ctx);

    if (request.method === 'OPTIONS') {
      return origin === ALLOWED_ORIGIN ? new Response(null, { status: 204, headers: cors }) : new Response('Forbidden', { status: 403 });
    }

    /* ---------- Widget summary ---------- */
    if (url.pathname === '/summary') {
      if (!env.WIDGET_KEY || !env.TALLY_KV) return json({ error: 'Widget storage not set up on the worker (WIDGET_KEY / TALLY_KV).' }, 500);
      if (!safeEqual(request.headers.get('X-Tally-Key') || '', env.WIDGET_KEY)) return json({ error: 'Wrong widget key' }, 401);
      if (request.method === 'GET') {
        const body = await env.TALLY_KV.get('summary');
        return body ? new Response(body, { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }) : json({ error: 'No summary yet — open Tally once.' }, 404);
      }
      if (request.method === 'PUT') {
        const text = await request.text();
        if (text.length > 20000) return json({ error: 'Too large' }, 413);
        try { JSON.parse(text); } catch { return json({ error: 'Not JSON' }, 400); }
        await env.TALLY_KV.put('summary', text);
        return json({ ok: true });
      }
      return json({ error: 'Method not allowed' }, 405);
    }

    /* ---------- Household sync (encrypted blobs) ---------- */
    const m = url.pathname.match(/^\/sync\/([a-f0-9]{40})$/);
    if (m) {
      if (origin !== ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403 });
      if (!env.TALLY_KV) return json({ error: 'Sync storage not set up on the worker (TALLY_KV binding).' }, 500);
      const key = 'sync:' + m[1];
      if (request.method === 'GET') {
        const body = await env.TALLY_KV.get(key);
        return body ? new Response(body, { headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }) : json({ error: 'empty' }, 404);
      }
      if (request.method === 'PUT') {
        const text = await request.text();
        if (text.length > 20_000_000) return json({ error: 'Too large' }, 413);
        let env_;
        try { env_ = JSON.parse(text); } catch { return json({ error: 'Not JSON' }, 400); }
        if (!env_ || typeof env_.ct !== 'string' || typeof env_.iv !== 'string') return json({ error: 'Bad envelope' }, 400);
        // Only accept a write made on top of the latest copy, so two devices can't overwrite each other.
        const base = Number(request.headers.get('X-Base-Rev') || 0);
        const current = await env.TALLY_KV.get(key);
        const rev = current ? JSON.parse(current).rev || 0 : 0;
        if (rev !== base) return json({ error: 'conflict', rev }, 409);
        const next = { ...env_, rev: rev + 1, at: Date.now() };
        await env.TALLY_KV.put(key, JSON.stringify(next));
        return json({ ok: true, rev: next.rev });
      }
      return json({ error: 'Method not allowed' }, 405);
    }

    /* ---------- Push notifications ---------- */
    if (url.pathname.startsWith('/push/')) {
      if (origin !== ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403 });
      return pushRoutes(request, env, url, json);
    }

    /* ---------- Plaid (Tally → worker) ---------- */
    if (url.pathname.startsWith('/plaid/')) {
      if (origin !== ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403 });
      return plaidRoutes(request, env, url, json, ctx);
    }

    /* ---------- Home value (RentCast estimate, cached a week) ---------- */
    if (url.pathname === '/home-value') {
      if (origin !== ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403 });
      if (!env.RENTCAST_KEY) return json({ error: 'Home estimates aren’t set up on the worker yet (add the RENTCAST_KEY secret).' }, 500);
      const address = (url.searchParams.get('address') || '').trim();
      if (address.length < 8 || address.length > 200) return json({ error: 'Enter the full street address' }, 400);
      const ck = 'home:' + address.toLowerCase().replace(/\s+/g, ' ');
      if (env.TALLY_KV) {
        const hit = await env.TALLY_KV.get(ck);
        if (hit) { const o = JSON.parse(hit); if (Date.now() - o.at < 7 * 86400000) return json({ ...o, cached: true }); }
      }
      const r = await fetch('https://api.rentcast.io/v1/avm/value?address=' + encodeURIComponent(address), { headers: { 'X-Api-Key': env.RENTCAST_KEY, Accept: 'application/json' } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.price) return json({ error: d.message || `RentCast couldn’t value that address (${r.status})` }, 502);
      const out = { price: d.price, low: d.priceRangeLow, high: d.priceRangeHigh, at: Date.now(), source: 'RentCast' };
      if (env.TALLY_KV) await env.TALLY_KV.put(ck, JSON.stringify(out));
      return json(out);
    }

    /* ---------- SimpleFIN proxy ---------- */
    if (origin !== ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403 });
    const target = url.searchParams.get('target');
    let dest;
    try { dest = new URL(target); } catch { return new Response('Bad target', { status: 400, headers: cors }); }
    if (dest.protocol !== 'https:' || !(dest.hostname === 'simplefin.org' || dest.hostname.endsWith('.simplefin.org'))) {
      return new Response('Target not allowed', { status: 403, headers: cors });
    }
    const headers = {};
    const auth = request.headers.get('Authorization');
    if (auth) headers.Authorization = auth;
    if (request.method === 'POST') headers['Content-Length'] = '0';
    const upstream = await fetch(dest.toString(), { method: request.method, headers });
    return new Response(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: { ...cors, 'Content-Type': upstream.headers.get('Content-Type') || 'text/plain', 'Cache-Control': 'no-store' },
    });
  },
};

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* =========================================================================
   Push notifications (Web Push to iPhone home-screen Tally)
   ========================================================================= */
const b64u = {
  enc: buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s); return Uint8Array.from(b, c => c.charCodeAt(0)); },
};
const te = new TextEncoder();
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };

// VAPID keys are made once and kept in KV.
async function vapidKeys(env) {
  const saved = await env.TALLY_KV.get('push:vapid');
  if (saved) return JSON.parse(saved);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const keys = { privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey), publicKey: b64u.enc(await crypto.subtle.exportKey('raw', kp.publicKey)) };
  await env.TALLY_KV.put('push:vapid', JSON.stringify(keys));
  return keys;
}
async function vapidAuth(endpoint, keys) {
  const aud = new URL(endpoint).origin;
  const header = b64u.enc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u.enc(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:tally@example.com' })));
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64u.enc(sig)}, k=${keys.publicKey}`;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
// RFC 8291 (aes128gcm) message encryption.
async function encryptPush(sub, payload) {
  const uaPublic = b64u.dec(sub.keys.p256dh), authSecret = b64u.dec(sub.keys.auth);
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));
  const ikm = await hkdf(authSecret, ecdh, concat(te.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(te.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}
async function sendPush(env, sub, msg) {
  const keys = await vapidKeys(env);
  const body = await encryptPush(sub, JSON.stringify(msg));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(sub.endpoint, keys), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal' },
    body,
  });
  return res.status;
}
async function pushAll(env, msg) {
  const subs = JSON.parse(await env.TALLY_KV.get('push:subs') || '[]');
  const keep = [];
  let sent = 0;
  for (const s of subs) {
    const status = await sendPush(env, s, msg).catch(() => 0);
    if (status === 404 || status === 410) continue; // phone turned notifications off — forget it
    keep.push(s); if (status >= 200 && status < 300) sent++;
  }
  if (keep.length !== subs.length) await env.TALLY_KV.put('push:subs', JSON.stringify(keep));
  return { sent, devices: keep.length };
}

async function pushRoutes(request, env, url, json) {
  if (!env.TALLY_KV) return json({ error: 'Storage not set up on the worker (TALLY_KV binding).' }, 500);
  if (!env.WIDGET_KEY || !safeEqual(request.headers.get('X-Tally-Key') || '', env.WIDGET_KEY)) return json({ error: 'Wrong or missing widget key — set it under Tally → Settings → Widget' }, 401);
  const path = url.pathname;
  if (path === '/push/key' && request.method === 'GET') return json({ publicKey: (await vapidKeys(env)).publicKey });
  const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));
  if (path === '/push/subscribe' && request.method === 'POST') {
    const sub = body.subscription;
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return json({ error: 'Bad subscription' }, 400);
    const subs = JSON.parse(await env.TALLY_KV.get('push:subs') || '[]').filter(s => s.endpoint !== sub.endpoint);
    subs.push({ endpoint: sub.endpoint, keys: sub.keys, label: String(body.label || 'Device').slice(0, 40), at: Date.now() });
    await env.TALLY_KV.put('push:subs', JSON.stringify(subs.slice(-10)));
    return json({ ok: true, devices: subs.length });
  }
  if (path === '/push/unsubscribe' && request.method === 'POST') {
    const subs = JSON.parse(await env.TALLY_KV.get('push:subs') || '[]').filter(s => s.endpoint !== body.endpoint);
    await env.TALLY_KV.put('push:subs', JSON.stringify(subs));
    return json({ ok: true, devices: subs.length });
  }
  if (path === '/push/config' && request.method === 'PUT') {
    await env.TALLY_KV.put('push:config', JSON.stringify(body));
    return json({ ok: true });
  }
  if (path === '/push/test' && request.method === 'POST') {
    return json(await pushAll(env, { title: '🔔 Tally', body: 'Notifications are working on this device.', tag: 'test' }));
  }
  if (path === '/push/status' && request.method === 'GET') {
    const subs = JSON.parse(await env.TALLY_KV.get('push:subs') || '[]');
    return json({ devices: subs.map(s => s.label), cron: JSON.parse(await env.TALLY_KV.get('push:lastrun') || 'null') });
  }
  return json({ error: 'Not found' }, 404);
}

/* ---------- scheduled checks (Cron Trigger, hourly) ---------- */
function localParts(tz, date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(date).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, iso: `${p.year}-${p.month}-${p.day}` };
}
// Same as Tally's merchantKey(), so "always use this category" rules match here too.
function merchantKey(desc) {
  return String(desc || '').toLowerCase()
    .replace(/(pos|debit|purchase|ach|recurring|card|visa|mc|checkcard)\s/g, ' ')
    .replace(/[#*0-9]+/g, ' ').replace(/[^a-z&' .\/-]/g, ' ')
    .replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ');
}
// Tally's categorizing, same order as the app: your merchant rules → keyword rules → Plaid's category.
function categorizer(cfg) {
  const kw = (cfg.keywordRules || []).map(([src, flags, id]) => [new RegExp(src, flags), id]);
  return (desc, pfc) => {
    let c = cfg.rules?.[merchantKey(desc)];
    if (!c) for (const [re, id] of kw) if (re.test(desc)) { c = id; break; }
    if (!c && pfc) c = cfg.pfcMap?.[pfc[0]] || cfg.pfcMap?.[pfc[1]];
    return c || 'uncategorized';
  };
}
// Turns a list of {key, alt, date, amount (negative = money out), desc, pfc} into spending per category.
function spendFrom(cfg, list) {
  const catOf = categorizer(cfg);
  const skipCats = new Set(['transfer', 'income', ...(cfg.excludedCats || [])]);
  const spent = {};
  for (const t of list) {
    if (!(t.amount < 0) || !t.date || t.date.slice(0, 7) !== cfg.month) continue;
    const known = cfg.known?.[t.key] || (t.alt && cfg.known?.[t.alt]);
    let catId;
    if (known) { if (known.x || known.g) continue; catId = known.c; }
    else catId = catOf(t.desc, t.pfc);
    if (skipCats.has(catId)) continue;
    spent[catId] = (spent[catId] || 0) - t.amount;
  }
  return spent;
}
function simplefinList(cfg, data) {
  const out = [];
  for (const a of data.accounts || []) {
    if (!cfg.spendAccounts?.includes(a.id)) continue;
    for (const t of a.transactions || []) {
      const ts = t.transacted_at > 0 ? t.transacted_at : t.posted;
      if (!ts) continue;
      out.push({ key: `sf:${a.id}:${t.id}`, date: localParts(cfg.tz, new Date(ts * 1000)).iso, amount: Number(t.amount), desc: t.payee || t.description || t.memo || '' });
    }
  }
  return out;
}
async function plaidList(env, cfg) {
  const spend = new Set(cfg.plaidSpend || []);
  if (!spend.size) return [];
  const out = [];
  for (const it of await plaidItems(env)) {
    const d = await plaidData(env, it.item_id);
    for (const t of Object.values(d.txns)) {
      if (!spend.has(t.a)) continue;
      out.push({ key: 'pl:' + t.i, alt: t.pid ? 'pl:' + t.pid : null, date: t.ad || t.d, amount: -t.amt, desc: t.m || t.n, pfc: [t.cd, t.c] });
    }
  }
  return out;
}
// Budget warnings. fetchSimplefin: also ask SimpleFIN (rate-limited, so only from the hourly check).
async function checkBudgets(env, cfg, sent, now, month, log, { fetchSimplefin }) {
  if (cfg.month !== month) { cfg.month = month; cfg.known = {}; } // new month: same budgets, fresh start
  let sfSpent = {};
  const cached = JSON.parse(await env.TALLY_KV.get('push:sfspent') || 'null');
  if (cached && cached.month === month) sfSpent = cached.spent;
  if (fetchSimplefin && cfg.sfAccess && cfg.spendAccounts?.length) {
    const last = Number(await env.TALLY_KV.get('push:lastfetch') || 0);
    if (Date.now() - last > 2.75 * 3600 * 1000) {
      await env.TALLY_KV.put('push:lastfetch', String(Date.now()));
      const u = new URL(cfg.sfAccess);
      const auth = 'Basic ' + btoa(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password));
      u.username = ''; u.password = '';
      const start = Math.floor(Date.UTC(now.y, now.m - 1, 1) / 1000) - 86400;
      const res = await fetch(`${u.toString().replace(/\/$/, '')}/accounts?pending=1&start-date=${start}`, { headers: { Authorization: auth } });
      if (res.ok) {
        sfSpent = spendFrom(cfg, simplefinList(cfg, await res.json()));
        await env.TALLY_KV.put('push:sfspent', JSON.stringify({ month, spent: sfSpent }));
        log.checked.push('SimpleFIN read');
      } else log.checked.push(`SimpleFIN returned ${res.status}`);
    }
  }
  const plSpent = spendFrom(cfg, await plaidList(env, cfg));
  const spent = { ...sfSpent };
  for (const [k, v] of Object.entries(plSpent)) spent[k] = (spent[k] || 0) + v;

  const threshold = (cfg.threshold || 90) / 100;
  const alerts = [];
  for (const c of cfg.budgets || []) {
    if (!(c.budget > 0)) continue;
    const s = spent[c.id] || 0, r = s / c.budget;
    const level = r >= 1 ? 100 : r >= threshold ? Math.round(threshold * 100) : 0;
    if (!level || (sent['b:' + c.id] || 0) >= level) continue;
    sent['b:' + c.id] = level;
    alerts.push(r >= 1
      ? `${c.emoji} ${c.name} is over budget — $${Math.round(s - c.budget)} over $${Math.round(c.budget)}`
      : `${c.emoji} ${c.name} is at ${Math.round(r * 100)}% — $${Math.round(c.budget - s)} left of $${Math.round(c.budget)}`);
  }
  if (alerts.length) await pushAll(env, { title: alerts.length === 1 ? 'Budget alert' : `${alerts.length} budget alerts`, body: alerts.join('\n'), tag: 'budget-' + month, url: cfg.appUrl });
  log.checked.push(`budget checked: ${alerts.length} alert(s)`);
}
async function runScheduled(env) {
  if (!env.TALLY_KV) return;
  await plaidBackstop(env).catch(e => console.warn('plaid backstop', e));
  const cfg = JSON.parse(await env.TALLY_KV.get('push:config') || 'null');
  if (!cfg || !cfg.enabled) return;
  const now = localParts(cfg.tz || 'America/New_York');
  const month = `${now.y}-${String(now.m).padStart(2, '0')}`;
  const sentKey = 'push:sent:' + month;
  const sent = JSON.parse(await env.TALLY_KV.get(sentKey) || '{}');
  const log = { at: Date.now(), checked: [] };

  // 1) Month-end goal check-in: last day of the month, from 6 pm.
  const lastDay = new Date(Date.UTC(now.y, now.m, 0)).getUTCDate();
  if (cfg.goalCheckin && cfg.goals?.length && now.d === lastDay && now.h >= 18 && !sent.goalCheckin) {
    const list = cfg.goals.slice(0, 3).map(g => `${g.emoji} ${g.name} ($${Math.round(g.monthly)})`).join(', ');
    await pushAll(env, { title: '🎯 Goal check-in', body: `The month ends today — add this month’s contributions? ${list}${cfg.goals.length > 3 ? '…' : ''}`, tag: 'goal-checkin', url: cfg.appUrl });
    sent.goalCheckin = true; log.checked.push('goal check-in sent');
  }

  // 2) Budget warnings between 7 am and 10 pm (SimpleFIN every ~3 hours; Plaid banks are also checked the moment they change).
  if (cfg.budgetAlerts && now.h >= 7 && now.h <= 22) await checkBudgets(env, cfg, sent, now, month, log, { fetchSimplefin: true });
  await env.TALLY_KV.put(sentKey, JSON.stringify(sent), { expirationTtl: 70 * 86400 });
  await env.TALLY_KV.put('push:lastrun', JSON.stringify(log));
}

/* =========================================================================
   Plaid
   ========================================================================= */
const PLAID_HOSTS = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
const KEEP_DAYS = 400; // how much Plaid history the worker keeps for Tally

class PlaidError extends Error {
  constructor(d, status) { super(d.display_message || d.error_message || `Plaid returned ${status}`); this.code = d.error_code || ''; this.type = d.error_type || ''; this.status = status; }
}
function plaidHost(env) { return env.PLAID_BASE || PLAID_HOSTS[(env.PLAID_ENV || 'production').toLowerCase()] || PLAID_HOSTS.production; }
async function plaidCall(env, path, body = {}) {
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) throw new PlaidError({ display_message: 'Plaid isn’t set up on the worker yet (add the PLAID_CLIENT_ID and PLAID_SECRET secrets).' }, 500);
  const res = await fetch(plaidHost(env) + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Plaid-Version': '2020-09-14' },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new PlaidError(d, res.status);
  return d;
}
async function plaidItems(env) { return JSON.parse(await env.TALLY_KV.get('plaid:items') || '[]'); }
async function savePlaidItems(env, items) { await env.TALLY_KV.put('plaid:items', JSON.stringify(items)); }
async function plaidData(env, itemId) { return JSON.parse(await env.TALLY_KV.get('plaid:data:' + itemId) || 'null') || { accounts: [], txns: {} }; }
async function updatePlaidItem(env, itemId, patch) {
  const items = await plaidItems(env);
  const it = items.find(x => x.item_id === itemId);
  if (it) { Object.assign(it, patch); await savePlaidItems(env, items); }
  return it;
}
const publicItem = it => ({ item_id: it.item_id, institution: it.institution, status: it.status || 'ok', error: it.error || null, synced: it.synced || null, added: it.at });

function compactAccount(a) {
  return { id: a.account_id, name: a.official_name && a.name.length < 4 ? a.official_name : a.name, mask: a.mask || '', type: a.type, subtype: a.subtype || '',
    current: a.balances?.current, available: a.balances?.available, currency: a.balances?.iso_currency_code || 'USD' };
}
function compactTxn(t) {
  const o = { i: t.transaction_id, a: t.account_id, d: t.date, ad: t.authorized_date || null, n: t.name || t.original_description || '', m: t.merchant_name || '',
    amt: t.amount, p: !!t.pending, pid: t.pending_transaction_id || null,
    c: t.personal_finance_category?.primary || '', cd: t.personal_finance_category?.detailed || '' };
  // Extra detail for the transaction window (only what Plaid actually has).
  const L = t.location || {};
  const loc = { ad: L.address, ci: L.city, rg: L.region, pc: L.postal_code, lat: L.lat, lon: L.lon, sn: L.store_number };
  for (const k in loc) if (loc[k] == null || loc[k] === '') delete loc[k];
  if (Object.keys(loc).length) o.loc = loc;
  if (t.original_description && t.original_description !== o.n) o.od = t.original_description;
  if (t.logo_url) o.logo = t.logo_url;
  if (t.website) o.web = t.website;
  if (t.payment_channel) o.ch = t.payment_channel; // 'in store' | 'online' | 'other'
  const cp = (t.counterparties || []).find(c => c.type === 'marketplace' || c.type === 'payment_app' || c.type === 'payment_terminal');
  if (cp?.name && cp.name !== o.m) o.via = cp.name;  // e.g. paid through PayPal / Square
  return o;
}
const DATA_VERSION = 2; // bump when compactTxn keeps more detail → the next sync re-reads history once

// Pulls everything new for one bank login. Returns the transactions that are new to the worker.
async function syncPlaidItem(env, itemId) {
  const items = await plaidItems(env);
  const it = items.find(x => x.item_id === itemId);
  if (!it) return { added: [] };
  const data = await plaidData(env, itemId);
  // Older copies lack the extra detail: read the whole history again once (no alerts for it).
  const refill = data.v !== DATA_VERSION;
  const firstSync = !it.cursor || refill;
  let cursor = refill ? null : it.cursor || null, tries = 0;
  const added = [];
  for (;;) {
    let pages = [], c = cursor;
    try {
      for (;;) {
        const r = await plaidCall(env, '/transactions/sync', { access_token: it.access_token, cursor: c || undefined, count: 500, options: { include_original_description: true } });
        pages.push(r); c = r.next_cursor;
        if (!r.has_more) break;
      }
    } catch (e) {
      // Plaid changed the data while we were paging — start again from the last saved point.
      if (e.code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && ++tries < 3) continue;
      const login = ['ITEM_LOGIN_REQUIRED', 'PENDING_EXPIRATION', 'ACCESS_NOT_GRANTED', 'ITEM_LOCKED', 'INVALID_CREDENTIALS', 'USER_SETUP_REQUIRED'].includes(e.code);
      await updatePlaidItem(env, itemId, { status: login ? 'login' : 'error', error: e.message });
      throw e;
    }
    for (const r of pages) {
      if (r.accounts?.length) data.accounts = r.accounts.map(compactAccount);
      for (const t of [...(r.added || []), ...(r.modified || [])]) {
        const replacesPending = t.pending_transaction_id && data.txns[t.pending_transaction_id];
        if (!data.txns[t.transaction_id] && !replacesPending) added.push(compactTxn(t));
        data.txns[t.transaction_id] = compactTxn(t);
      }
      for (const t of r.removed || []) delete data.txns[t.transaction_id];
    }
    cursor = c;
    break;
  }
  if (!data.accounts.length) {
    try { data.accounts = (await plaidCall(env, '/accounts/get', { access_token: it.access_token })).accounts.map(compactAccount); } catch {}
  }
  data.v = DATA_VERSION;
  // Keep about 13 months.
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  for (const [id, t] of Object.entries(data.txns)) if (t.d < cutoff) delete data.txns[id];
  await env.TALLY_KV.put('plaid:data:' + itemId, JSON.stringify(data));
  await updatePlaidItem(env, itemId, { cursor, synced: Date.now(), status: 'ok', error: null });
  await env.TALLY_KV.put('plaid:updated', String(Date.now()));
  // Only recent charges count as "new" (the first full history load shouldn't set off alerts).
  const recent = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  return { added: firstSync ? [] : added.filter(t => (t.ad || t.d) >= recent), accounts: data.accounts };
}

async function plaidPayload(env, from) {
  const items = await plaidItems(env);
  const out = [];
  for (const it of items) {
    const d = await plaidData(env, it.item_id);
    out.push({ ...publicItem(it), accounts: d.accounts, txns: Object.values(d.txns).filter(t => !from || (t.ad || t.d) >= from) });
  }
  return { updated: Number(await env.TALLY_KV.get('plaid:updated') || 0), items: out };
}

async function plaidRoutes(request, env, url, json, ctx) {
  if (!env.TALLY_KV) return json({ error: 'Storage not set up on the worker (TALLY_KV binding).' }, 500);
  if (!env.WIDGET_KEY || !safeEqual(request.headers.get('X-Tally-Key') || '', env.WIDGET_KEY)) return json({ error: 'Wrong or missing widget key — set it under Tally → Settings → Home-screen widget' }, 401);
  const path = url.pathname;
  const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));
  try {
    // Anything in Tally that just wants to know "is there news?"
    if (path === '/plaid/data' && request.method === 'GET') {
      // First request after an update that keeps more detail: re-read history in the background.
      if (!(await env.TALLY_KV.get('plaid:refilled:' + DATA_VERSION))) {
        await env.TALLY_KV.put('plaid:refilled:' + DATA_VERSION, '1');
        const job = (async () => { for (const it of await plaidItems(env)) if (it.status !== 'login') await syncPlaidItem(env, it.item_id).catch(e => console.warn('refill', e.message)); })();
        if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
      }
      const updated = Number(await env.TALLY_KV.get('plaid:updated') || 0);
      const since = Number(url.searchParams.get('since') || 0);
      if (since && updated <= since) return json({ updated, unchanged: true });
      return json(await plaidPayload(env, url.searchParams.get('from')));
    }
    if (path === '/plaid/items' && request.method === 'GET') return json({ items: (await plaidItems(env)).map(publicItem) });

    if (path === '/plaid/link-token' && request.method === 'POST') {
      const req = {
        client_name: 'Tally', language: 'en', country_codes: ['US'],
        user: { client_user_id: 'tally-household' },
        webhook: url.origin + '/plaid/webhook',
      };
      if (body.redirect_uri) req.redirect_uri = body.redirect_uri;
      if (body.item_id) { // reconnect an existing bank login
        const it = (await plaidItems(env)).find(x => x.item_id === body.item_id);
        if (!it) return json({ error: 'That bank isn’t connected anymore' }, 404);
        req.access_token = it.access_token;
      } else {
        req.products = ['transactions'];
        req.transactions = { days_requested: 365 };
      }
      const r = await plaidCall(env, '/link/token/create', req);
      return json({ link_token: r.link_token, expiration: r.expiration });
    }

    if (path === '/plaid/exchange' && request.method === 'POST') {
      if (!body.public_token) return json({ error: 'Missing public_token' }, 400);
      const ex = await plaidCall(env, '/item/public_token/exchange', { public_token: body.public_token });
      const items = (await plaidItems(env)).filter(x => x.item_id !== ex.item_id);
      const inst = body.institution || {};
      items.push({ item_id: ex.item_id, access_token: ex.access_token, institution: String(inst.name || 'Bank').slice(0, 60), institution_id: inst.institution_id || null, cursor: null, status: 'ok', at: Date.now() });
      await savePlaidItems(env, items);
      let accounts = [];
      try { accounts = (await syncPlaidItem(env, ex.item_id)).accounts || []; } catch (e) { console.warn('first sync', e); }
      return json({ item_id: ex.item_id, institution: inst.name || 'Bank', accounts });
    }

    if (path === '/plaid/sync' && request.method === 'POST') {
      const errors = [];
      for (const it of await plaidItems(env)) {
        if (body.item_id && it.item_id !== body.item_id) continue;
        try { await syncPlaidItem(env, it.item_id); } catch (e) { errors.push(`${it.institution}: ${e.message}`); }
      }
      return json({ ...(await plaidPayload(env, body.from)), errors });
    }

    // Ask the banks right now. Plaid bills this separately; it may not be on your plan.
    if (path === '/plaid/refresh' && request.method === 'POST') {
      const errors = []; let asked = 0;
      for (const it of await plaidItems(env)) {
        try { await plaidCall(env, '/transactions/refresh', { access_token: it.access_token }); asked++; }
        catch (e) {
          if (['INVALID_PRODUCT', 'PRODUCTS_NOT_SUPPORTED', 'PRODUCT_NOT_ENABLED'].includes(e.code) || e.type === 'INVALID_INPUT')
            return json({ error: 'On-demand refresh isn’t turned on for your Plaid account. New transactions still arrive on their own as Plaid sees them.' }, 400);
          errors.push(`${it.institution}: ${e.message}`);
        }
      }
      return json({ asked, errors });
    }

    if (path === '/plaid/remove' && request.method === 'POST') {
      const items = await plaidItems(env);
      const it = items.find(x => x.item_id === body.item_id);
      if (!it) return json({ ok: true });
      try { await plaidCall(env, '/item/remove', { access_token: it.access_token }); } catch (e) { console.warn('item/remove', e); }
      await savePlaidItems(env, items.filter(x => x.item_id !== body.item_id));
      await env.TALLY_KV.delete?.('plaid:data:' + body.item_id);
      await env.TALLY_KV.put('plaid:updated', String(Date.now()));
      return json({ ok: true });
    }
  } catch (e) {
    const bad = /redirect_uri/i.test(e.message) || e.code === 'INVALID_FIELD';
    return json({ error: bad && body.redirect_uri ? `Plaid doesn’t know Tally’s address yet. In the Plaid Dashboard → Developers → API → Allowed redirect URIs, add: ${body.redirect_uri}` : e.message, code: e.code || undefined }, e.status && e.status < 500 ? 400 : 502);
  }
  return json({ error: 'Not found' }, 404);
}

/* ---------- Plaid webhook: verify it really came from Plaid, then fetch the news ---------- */
async function sha256Hex(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(text)));
  return [...h].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function verifyPlaidWebhook(env, request, text) {
  const jwt = request.headers.get('Plaid-Verification') || '';
  const parts = jwt.split('.');
  if (parts.length !== 3) return false;
  let header, claims;
  try { header = JSON.parse(new TextDecoder().decode(b64u.dec(parts[0]))); claims = JSON.parse(new TextDecoder().decode(b64u.dec(parts[1]))); } catch { return false; }
  if (header.alg !== 'ES256' || !header.kid) return false;
  let jwk = JSON.parse(await env.TALLY_KV.get('plaid:jwk:' + header.kid) || 'null');
  if (!jwk) {
    try { jwk = (await plaidCall(env, '/webhook_verification_key/get', { key_id: header.kid })).key; } catch { return false; }
    await env.TALLY_KV.put('plaid:jwk:' + header.kid, JSON.stringify(jwk), { expirationTtl: 86400 });
  }
  if (jwk.expired_at) return false;
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64u.dec(parts[2]), te.encode(parts[0] + '.' + parts[1]));
  if (!ok) return false;
  if (!(Math.abs(Date.now() / 1000 - claims.iat) < 5 * 60)) return false;
  return claims.request_body_sha256 === await sha256Hex(text);
}
async function plaidWebhook(request, env, ctx) {
  const text = await request.text();
  if (!env.TALLY_KV || !(await verifyPlaidWebhook(env, request, text))) return new Response('Forbidden', { status: 403 });
  let w; try { w = JSON.parse(text); } catch { return new Response('Bad JSON', { status: 400 }); }
  const job = async () => {
    const type = w.webhook_type, code = w.webhook_code;
    if (type === 'TRANSACTIONS' && code !== 'RECURRING_TRANSACTIONS_UPDATE') {
      const { added } = await syncPlaidItem(env, w.item_id);
      if (added.length) await afterNewPlaidTxns(env, added);
    } else if (type === 'ITEM') {
      if (code === 'LOGIN_REPAIRED') await updatePlaidItem(env, w.item_id, { status: 'ok', error: null });
      else if (['ERROR', 'PENDING_EXPIRATION', 'PENDING_DISCONNECT', 'USER_PERMISSION_REVOKED', 'USER_ACCOUNT_REVOKED'].includes(code)) {
        const it = await updatePlaidItem(env, w.item_id, { status: 'login', error: w.error?.display_message || w.error?.error_message || 'Sign in to your bank again to keep transactions coming.' });
        if (it) await env.TALLY_KV.put('plaid:updated', String(Date.now()));
      }
    }
  };
  if (ctx?.waitUntil) ctx.waitUntil(job().catch(e => console.warn('plaid webhook', e))); else await job().catch(e => console.warn('plaid webhook', e));
  return new Response('ok');
}
// New charges just arrived: optional "new transaction" alert, then an instant budget check.
async function afterNewPlaidTxns(env, added) {
  const cfg = JSON.parse(await env.TALLY_KV.get('push:config') || 'null');
  if (!cfg || !cfg.enabled) return;
  const now = localParts(cfg.tz || 'America/New_York');
  if (cfg.newTxns) {
    const names = {};
    for (const it of await plaidItems(env)) for (const a of (await plaidData(env, it.item_id)).accounts) names[a.id] = a.mask ? `${it.institution} ··${a.mask}` : it.institution;
    const fmt = t => `${t.amt > 0 ? '−' : '+'}$${Math.abs(t.amt).toFixed(2)} ${t.m || t.n}`;
    const list = added.slice().sort((a, b) => Math.abs(b.amt) - Math.abs(a.amt));
    const msg = list.length === 1
      ? { title: `${fmt(list[0])}`, body: `${names[list[0].a] || 'New transaction'}${list[0].p ? ' · pending' : ''}` }
      : { title: `${list.length} new transactions`, body: list.slice(0, 4).map(fmt).join('\n') + (list.length > 4 ? '\n…' : '') };
    await pushAll(env, { ...msg, tag: 'new-txn-' + Date.now(), url: cfg.appUrl ? cfg.appUrl + '#transactions' : undefined });
  }
  if (cfg.budgetAlerts && now.h >= 7 && now.h <= 22) {
    const month = `${now.y}-${String(now.m).padStart(2, '0')}`;
    const sentKey = 'push:sent:' + month;
    const sent = JSON.parse(await env.TALLY_KV.get(sentKey) || '{}');
    await checkBudgets(env, cfg, sent, now, month, { checked: [] }, { fetchSimplefin: false });
    await env.TALLY_KV.put(sentKey, JSON.stringify(sent), { expirationTtl: 70 * 86400 });
  }
}
// Hourly safety net in case a webhook was missed: catch up any bank not synced for 6 hours.
async function plaidBackstop(env) {
  for (const it of await plaidItems(env)) {
    if (it.status === 'login' || (it.synced && Date.now() - it.synced < 6 * 3600 * 1000)) continue;
    try { const { added } = await syncPlaidItem(env, it.item_id); if (added.length) await afterNewPlaidTxns(env, added); } catch (e) { console.warn('backstop', it.institution, e.message); }
  }
}

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled: (event, env, ctx) => ctx.waitUntil(runScheduled(env)),
};
