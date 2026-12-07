// Tally's Cloudflare Worker. Three small jobs:
//   1. SimpleFIN proxy — lets Tally talk to SimpleFIN from a browser (only forwards to simplefin.org).
//   2. Widget box      — one small budget summary (totals per category) for the Scriptable widget.
//   5. Notifications   — sends iPhone push alerts (month-end goal check-in, budget warnings).
//                        Needs a Cron Trigger: Settings → Triggers → Cron → "0 * * * *" (hourly).
//   4. Home value      — monthly home estimate from RentCast (needs the RENTCAST_KEY secret).
//   3. Household sync  — stores your Tally data *encrypted on your devices* with your household code.
//                        The worker can't read it; it only keeps the latest copy and a revision number.
//
// Setup (dash.cloudflare.com):
//   • Workers & Pages → your worker → Edit code → paste this file → Deploy.
//   • Settings → Variables and Secrets → add a *Secret* named WIDGET_KEY (copy it from Tally → Settings → Widget).
//   • Storage & Databases → KV → Create namespace "tally". Then worker → Settings → Bindings →
//     Add binding → KV namespace → Variable name TALLY_KV → namespace "tally" → Deploy.
//   • Set ALLOWED_ORIGIN below to your GitHub Pages origin (no path).

const ALLOWED_ORIGIN = 'https://peekmeek.github.io';

const app = {
  async fetch(request, env) {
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
function budgetSpending(cfg, data) {
  const kw = (cfg.keywordRules || []).map(([src, flags, id]) => [new RegExp(src, flags), id]);
  const skipCats = new Set(['transfer', 'income', ...(cfg.excludedCats || [])]);
  const spent = {};
  for (const a of data.accounts || []) {
    if (!cfg.spendAccounts?.includes(a.id)) continue;
    for (const t of a.transactions || []) {
      const amount = Number(t.amount);
      if (!(amount < 0)) continue;
      const ts = t.transacted_at > 0 ? t.transacted_at : t.posted;
      if (!ts || localParts(cfg.tz, new Date(ts * 1000)).iso.slice(0, 7) !== cfg.month) continue;
      const known = cfg.known?.[`sf:${a.id}:${t.id}`];
      let catId;
      if (known) { if (known.x || known.g) continue; catId = known.c; }
      else {
        const desc = t.payee || t.description || t.memo || '';
        catId = cfg.rules?.[merchantKey(desc)];
        if (!catId) for (const [re, id] of kw) if (re.test(desc)) { catId = id; break; }
        if (!catId) catId = 'uncategorized';
      }
      if (skipCats.has(catId)) continue;
      spent[catId] = (spent[catId] || 0) - amount;
    }
  }
  return spent;
}
async function runScheduled(env) {
  if (!env.TALLY_KV) return;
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

  // 2) Budget warnings: every 3 hours between 7 am and 10 pm, using the budget Tally sent for this month.
  if (cfg.budgetAlerts && cfg.sfAccess && now.h >= 7 && now.h <= 22) {
    if (cfg.month !== month) { cfg.month = month; cfg.known = {}; } // new month: same budgets, fresh start
    const last = Number(await env.TALLY_KV.get('push:lastfetch') || 0);
    if (Date.now() - last > 2.75 * 3600 * 1000) {
      await env.TALLY_KV.put('push:lastfetch', String(Date.now()));
      const u = new URL(cfg.sfAccess);
      const auth = 'Basic ' + btoa(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password));
      u.username = ''; u.password = '';
      const start = Math.floor(Date.UTC(now.y, now.m - 1, 1) / 1000) - 86400;
      const res = await fetch(`${u.toString().replace(/\/$/, '')}/accounts?pending=1&start-date=${start}`, { headers: { Authorization: auth } });
      if (res.ok) {
        const spent = budgetSpending(cfg, await res.json());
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
      } else log.checked.push(`SimpleFIN returned ${res.status}`);
    }
  }
  await env.TALLY_KV.put(sentKey, JSON.stringify(sent), { expirationTtl: 70 * 86400 });
  await env.TALLY_KV.put('push:lastrun', JSON.stringify(log));
}

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled: (event, env, ctx) => ctx.waitUntil(runScheduled(env)),
};
