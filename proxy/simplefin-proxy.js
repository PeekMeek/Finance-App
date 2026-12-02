// Tally's Cloudflare Worker. Three small jobs:
//   1. SimpleFIN proxy — lets Tally talk to SimpleFIN from a browser (only forwards to simplefin.org).
//   2. Widget box      — one small budget summary (totals per category) for the Scriptable widget.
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

export default {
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
