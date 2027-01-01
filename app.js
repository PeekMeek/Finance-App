/* Tally — personal finance PWA.
 * All data lives on this device (localStorage). Bank data comes from Plaid (through your own
 * Cloudflare Worker), SimpleFIN Bridge (read-only) or CSV imports. Nothing is sent anywhere else.
 */
'use strict';

/* =========================================================================
   Constants
   ========================================================================= */
const STORE_KEY = 'tally.v1';
const APP_VERSION = '1.22.3';
// ?mini=1 → compact view for the Windows tray flyout
const MINI = new URLSearchParams(location.search).has('mini');
// Running inside the Windows tray window (WebView2) → it can hide / quit the window for us.
const HOST = !!(window.chrome && window.chrome.webview);
const hostSend = msg => { try { window.chrome.webview.postMessage(msg); } catch {} };

const ACCOUNT_TYPES = {
  checking:   { label: 'Checking',    group: 'cash',   asset: true },
  savings:    { label: 'Savings',     group: 'cash',   asset: true },
  credit:     { label: 'Credit card', group: 'debt',   asset: false },
  retirement: { label: 'Retirement',  group: 'retire', asset: true },
  investment: { label: 'Investment',  group: 'invest', asset: true },
  loan:       { label: 'Loan',        group: 'debt',   asset: false },
  other:      { label: 'Other asset', group: 'other',  asset: true },
  property:   { label: 'Home / real estate', group: 'home', asset: true },
  homeloan:   { label: 'Mortgage loan', group: 'home', asset: false },
};
const GROUPS = {
  cash:   { label: 'Checking & savings', color: 'var(--c-cash)' },
  retire: { label: 'Retirement',         color: 'var(--c-retire)' },
  invest: { label: 'Investments',        color: 'var(--c-invest)' },
  other:  { label: 'Other assets',       color: 'var(--c-other)' },
  debt:   { label: 'Credit cards & loans', color: 'var(--c-debt)' },
  home:   { label: 'Real estate',        color: 'var(--c-home)' },
};
// Account types whose transactions count toward the budget.
const SPENDING_TYPES = new Set(['checking', 'savings', 'credit']);

// Matches the user's Copilot setup. `group` is the parent category ('' = stands alone).
const DEFAULT_CATEGORIES = [
  { id: 'misc',           name: 'Other',             emoji: '🙋', group: '',                budget: 50 },
  { id: 'household',      name: 'Home',              emoji: '🏡', group: 'Household',       budget: 100 },
  { id: 'utilities',      name: 'Utilities',         emoji: '🔌', group: 'Household',       budget: 300 },
  { id: 'mortgage',       name: 'Mortgage',          emoji: '🔑', group: 'Household',       budget: 2350, dueDay: 1 },
  { id: 'groceries',      name: 'Groceries',         emoji: '🥑', group: 'Food & Drink',    budget: 600 },
  { id: 'eating-out',     name: 'Restaurants',       emoji: '🍔', group: 'Food & Drink',    budget: 100 },
  { id: 'shopping',       name: 'Shops',             emoji: '🛍️', group: 'Shopping',        budget: 200 },
  { id: 'subscriptions',  name: 'Subscriptions',     emoji: '💳', group: '',                budget: 50 },
  { id: 'pets',           name: 'Pets',              emoji: '🐶', group: '',                budget: 150 },
  { id: 'gas',            name: 'Car',               emoji: '🚗', group: 'Car & Transport', budget: 150 },
  { id: 'transportation', name: 'Transportation',    emoji: '🚌', group: 'Car & Transport', budget: 0 },
  { id: 'health',         name: 'Healthcare',        emoji: '💊', group: '',                budget: 30 },
  { id: 'travel',         name: 'Travel & Vacation', emoji: '🏖️', group: '',                budget: 100 },
  { id: 'work',           name: 'Work Expenses',     emoji: '💼', group: 'Excluded',        budget: 0, excluded: true },
  { id: 'eop',            name: 'EOP',               emoji: '💸', group: 'Excluded',        budget: 0, excluded: true },
];
// Old Tally categories → where they live in the Copilot layout.
const CATEGORY_MOVES = { phone: 'utilities', insurance: 'gas', entertainment: 'misc', gifts: 'misc' };
function parentNames() { return [...new Set(state.categories.filter(c => !c.excluded && c.group).map(c => c.group))]; }
// Not budgeted: money in, money moved between your own accounts, and not-yet-sorted.
const SYSTEM_CATEGORIES = [
  { id: 'income',        name: 'Income',            emoji: '💰', system: true },
  { id: 'transfer',      name: 'Transfer / card payment', emoji: '🔄', system: true },
  { id: 'uncategorized', name: 'Uncategorized',     emoji: '❔', system: true },
];

// First match wins. Your own "remember this merchant" choices always override these.
const KEYWORD_RULES = [
  [/payment.*thank|autopay|auto pay|epayment|online payment|card payment|pymt|amex epayment|applecard gsbank|apple card payment|citi card|payment received/i, 'transfer'],
  [/transfer|xfer|to share|from share|internal|withdrawal to|deposit from/i, 'transfer'],
  [/payroll|direct dep|salary|paycheck|dir dep|irs treas|tax ref|interest paid|dividend/i, 'income'],
  [/mortgage|mtg|loan servic|mr\.? ?cooper|rocket mort|home loan|escrow/i, 'mortgage'],
  [/\bdte\b|consumers energy|electric|water|sewer|gas co|semco|utility|trash|waste mgmt/i, 'utilities'],
  [/comcast|xfinity|verizon|t-?mobile|at&t|spectrum|wow!|internet|wireless/i, 'utilities'],
  [/insurance|geico|progressive|state farm|allstate|auto-owners|usaa ins|frankenmuth/i, 'gas'],
  [/chewy|petco|petsmart|pet supplies|veterinar|\bvet\b|banfield|rover\.com|barkbox/i, 'pets'],
  [/uber trip|uber \*trip|lyft|parking|park mobile|parkmobile|toll|e-?zpass|transit|metro|bus pass/i, 'transportation'],
  [/kroger|meijer|aldi|whole foods|trader joe|costco whse|costco wholesale|sam'?s club|walmart grocery|safeway|publix|wegmans|heb|grocery|market|spartan|busch'?s|fresh thyme|instacart/i, 'groceries'],
  [/restaurant|mcdonald|starbucks|chipotle|doordash|uber ?eats|grubhub|pizza|cafe|coffee|taco|panera|chick-?fil|wendy|burger|subway|tim hortons|culver|grill|kitchen|bar &|diner|sushi|bistro|tst\*|sq \*.*(cafe|coffee)/i, 'eating-out'],
  [/shell|bp#|\bbp\b|speedway|exxon|mobil|marathon|sunoco|costco gas|citgo|circle k|chevron|valero|gas station|fuel|jiffy|autozone|oil change|car wash|tire/i, 'gas'],
  [/netflix|spotify|hulu|disney|apple\.com\/bill|youtube|prime video|amazon prime|max\.com|hbo|paramount|peacock|icloud|patreon|subscription|adobe|microsoft 365|chatgpt|claude\.ai|anthropic/i, 'subscriptions'],
  [/pharmacy|cvs|walgreens|rite aid|doctor|dental|dentist|clinic|hospital|medical|optical|vision|urgent care|labcorp|quest diag/i, 'health'],
  [/airline|delta air|united air|southwest|american air|airbnb|hotel|marriott|hilton|hyatt|expedia|booking\.com|amtrak/i, 'travel'],
  [/movie|cinema|amc |regal|theater|theatre|ticketmaster|stubhub|steam|playstation|xbox|nintendo|bowling|museum|concert/i, 'misc'],
  [/home depot|lowe'?s|menards|ace hardware|ikea|bed bath|target|walmart|dollar|cleaning/i, 'household'],
  [/amazon|amzn|etsy|ebay|best buy|apple store|apple\.com(?!\/bill)|nike|old navy|gap|kohl|macy|tj ?maxx|marshalls|rei |clothing/i, 'shopping'],
  [/salon|barber|haircut|spa|nail|gym|fitness|planet fitness/i, 'misc'],
  [/donation|church|charity|gofundme|giving|gift/i, 'misc'],
];

/* =========================================================================
   State
   ========================================================================= */
let state = loadState();
let ui = {
  tab: 'overview',
  settingsOpen: false,
  range: '1M',
  reviewPage: 0,
  txnSearch: '',
  txnAccount: 'all',
  txnFilter: 'all',
  txnLimit: 150,
  budgetMonth: monthKey(new Date()),
  syncing: false,
};

function freshState() {
  return {
    version: 1,
    demo: false,
    reviewMigrated: true,
    categoriesV2: true,
    dueDaysV1: true,
    recurringIgnored: {},
    recurringManual: {},      // { merchantKey: { freq } } — bills you marked as recurring yourself
    accounts: [],
    transactions: [],
    categories: DEFAULT_CATEGORIES.map(c => ({ ...c })),
    budgetOverrides: {},      // { 'YYYY-MM': { catId: amount } }
    rules: {},                // { merchantKey: catId }
    goals: [],
    snapshots: [],            // [{ d, nw, cash, retire, invest, other, debt }]
    settings: {
      sfAccess: null,         // SimpleFIN access URL (contains credentials — stays on device)
      proxy: '',
      autoSyncHours: 4,
      lastSync: null,
      lastSyncError: null,
      privacy: false,
      includeRetirement: false, // retirement stays out of net worth unless switched on
      includeHome: false,       // so does your home (value minus any mortgage loan)
      push: { enabled: false, goalCheckin: true, budgetAlerts: true, threshold: 90, newTxns: true }, // shared by every device
      plaidOn: false,           // a Plaid bank is linked on the worker → every device checks it
      plaidMap: {},             // { plaidAccountId: tallyAccountId | 'new' } — which Tally account each Plaid account fills
      notDup: {},               // { 'idA|idB': true } — you said these two accounts are different
      plaidSeen: 0,             // this device: the worker's last Plaid update already merged here
      pushDevice: { endpoint: null },                                                 // this device only
      pay: null,                 // { amount, freq } — take-home pay per paycheck
      widget: { enabled: false, url: '', key: '', selected: [], showSynced: true, lastPush: null, lastError: null },
      cloud: { url: '', code: '', rev: 0, last: null, error: null }, // household sync — stays on this device
    },
  };
}
function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    const base = freshState();
    const st = { ...base, ...s, settings: { ...base.settings, ...(s.settings || {}) } };
    st.settings.widget = { ...base.settings.widget, ...(st.settings.widget || {}) };
    st.settings.cloud = { ...base.settings.cloud, ...(st.settings.cloud || {}) };
    st.settings.push = { ...base.settings.push, ...(st.settings.push || {}) };
    st.settings.pushDevice = { ...base.settings.pushDevice, ...(st.settings.pushDevice || {}) };
    // One-time updates: check what was actually saved (the defaults above already say "done").
    st.reviewMigrated = !!s.reviewMigrated; st.categoriesV2 = !!s.categoriesV2; st.dueDaysV1 = !!s.dueDaysV1;
    if (!st.reviewMigrated) {
      // Everything older than a week counts as already looked at.
      const cutoff = isoDate(new Date(Date.now() - 7 * 86400000));
      for (const t of st.transactions) if (t.reviewed == null) t.reviewed = t.date < cutoff;
      st.reviewMigrated = true;
    }
    // Switch by what's actually there (a synced 'done' marker can't be trusted): any old-layout category left → switch.
    if (needsCopilotLayout(st)) migrateToCopilotCategories(st);
    if (!st.dueDaysV1) { const mc = st.categories.find(c => c.id === 'mortgage'); if (mc && !mc.dueDay) mc.dueDay = 1; st.dueDaysV1 = true; }
    return st;
  } catch (e) {
    console.error('Could not load saved data', e);
    return null;
  }
}
// One-time switch to the Copilot category layout and budgets. Keeps every transaction, moving
// old categories to their closest Copilot match and merging any custom ones with the same name.
function needsCopilotLayout(st) {
  const old = { misc: 'Everything else', household: 'Household', 'eating-out': 'Eating out', gas: 'Gas & auto', health: 'Health', travel: 'Travel', shopping: 'Shopping' };
  return (st.categories || []).some(c => CATEGORY_MOVES[c.id] || old[c.id] === c.name);
}
// Moves your categories into the Copilot layout. Every transaction keeps its money; your budget amounts
// carry over, and categories that merge (e.g. Phone & internet into Utilities) add their budgets together.
function migrateToCopilotCategories(st) {
  const oldById = Object.fromEntries((st.categories || []).map(c => [c.id, c]));
  const fresh = DEFAULT_CATEGORIES.map(d => {
    const o = oldById[d.id];
    return { ...d, budget: o ? (o.budget || 0) : 0, ...(o?.dueDay ? { dueDay: o.dueDay } : {}), ...(o?.excluded ? { excluded: true, group: 'Excluded' } : {}) };
  });
  const byId = Object.fromEntries(fresh.map(c => [c.id, c]));
  const remap = { ...CATEGORY_MOVES };
  for (const c of st.categories || []) {
    if (byId[c.id]) continue;
    let target = remap[c.id] || fresh.find(f => f.name.toLowerCase() === c.name.toLowerCase())?.id;
    if (target) {
      remap[c.id] = target;
      // A category you made yourself with the same name (e.g. your own Pets) brings its budget along.
      if (!CATEGORY_MOVES[c.id] && byId[target].budget === (DEFAULT_CATEGORIES.find(d => d.id === target)?.budget ?? -1)) byId[target].budget = 0;
      byId[target].budget = (byId[target].budget || 0) + (c.budget || 0);
    } else {
      const own = { ...c, group: c.excluded ? 'Excluded' : '' };
      fresh.push(own); byId[own.id] = own; // your own categories stay, standing alone
    }
  }
  for (const t of st.transactions || []) if (remap[t.category]) t.category = remap[t.category];
  for (const k in st.rules || {}) if (remap[st.rules[k]]) st.rules[k] = remap[st.rules[k]];
  for (const m in st.budgetOverrides || {}) {
    const o = st.budgetOverrides[m];
    for (const id of Object.keys(o)) if (remap[id]) { const to = remap[id]; o[to] = (o[to] ?? oldById[to]?.budget ?? 0) + o[id]; delete o[id]; }
  }
  const w = st.settings?.widget;
  if (w?.selected) w.selected = [...new Set(w.selected.map(id => remap[id] || id))].filter(id => byId[id]);
  st.categories = fresh;
  st.categoriesV2 = true;
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
  catch (e) { toast('Could not save — device storage is full'); console.error(e); }
  queueWidgetPush();
  if (typeof queueCloudSync === 'function') queueCloudSync();
  if (typeof queuePushConfig === 'function') queuePushConfig();
}

/* ---------- Home-screen widget (Scriptable) ---------- */
// Sends a small summary — budget totals per category, nothing else — to your Cloudflare Worker.
let widgetTimer = null;
function widgetReady() { const w = state?.settings?.widget; return !!(w && w.enabled && w.url && w.key && !state.demo); }
function queueWidgetPush() {
  if (!widgetReady()) return;
  clearTimeout(widgetTimer);
  widgetTimer = setTimeout(() => pushWidget(), 3000);
}
function widgetSummary() {
  const month = monthKey(new Date());
  const { byCat } = monthSpending(month);
  const cats = budgetCategories().map(c => ({ id: c.id, name: c.name, emoji: c.emoji, budget: round2(budgetFor(c.id, month)), spent: round2(byCat[c.id] || 0) }))
    .filter(c => c.budget > 0 || c.spent > 0);
  const budgeted = cats.reduce((a, c) => a + c.budget, 0);
  const spent = Object.entries(byCat).reduce((a, [, v]) => a + v, 0);
  const w = state.settings.widget;
  return {
    v: 1, month, monthLabel: new Date().toLocaleDateString('en-US', { month: 'long' }),
    pushed: Date.now(), synced: bankSyncedAt() || null,
    budgeted: round2(budgeted), spent: round2(spent), left: round2(budgeted - spent),
    pace: new Date().getDate() / daysInMonth(),
    showSynced: w.showSynced !== false,
    selected: (w.selected || []).filter(id => cats.some(c => c.id === id)),
    categories: cats,
  };
}
async function pushWidget({ manual = false } = {}) {
  const w = state.settings.widget;
  if (!w.url || !w.key) { if (manual) toast('Add your worker URL and widget key first'); return; }
  try {
    const res = await fetch(w.url.replace(/\/$/, '') + '/summary', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Tally-Key': w.key }, body: JSON.stringify(widgetSummary()),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Worker returned ${res.status}`);
    w.lastPush = Date.now(); w.lastError = null;
    if (manual) toast('Widget updated');
  } catch (e) {
    w.lastError = e.message === 'Failed to fetch' ? 'Couldn’t reach the worker — check the URL and that ALLOWED_ORIGIN matches this site.' : e.message;
    if (manual) toast(w.lastError);
  }
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch {}
  if (ui.settingsOpen) render();
}
function newWidgetKey() {
  const b = new Uint8Array(18); crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}
async function copyWidgetScript() {
  const w = state.settings.widget;
  if (!w.url || !w.key) return toast('Add your worker URL and widget key first');
  try {
    const tpl = await (await fetch('widget/tally-widget.js', { cache: 'no-store' })).text();
    const appUrl = location.href.split('#')[0].split('?')[0];
    const script = tpl.replace('__WORKER_URL__', w.url.replace(/\/$/, '')).replace('__WIDGET_KEY__', w.key).replace('__TALLY_URL__', appUrl);
    await navigator.clipboard.writeText(script);
    toast('Widget script copied — paste it into a new Scriptable script');
  } catch (e) { toast('Couldn’t copy the script: ' + e.message); }
}
function widgetSettingsCard() {
  const w = state.settings.widget;
  const cats = budgetCategories();
  const sel = w.selected || [];
  return `<section class="card">
    <details ${ui.widgetOpen ? 'open' : ''} id="widget-details">
      <summary class="card-head" style="cursor:pointer;list-style:none"><h2>📱 Home-screen widget</h2><span class="pill">${w.enabled ? (w.lastError ? '⚠︎ Error' : w.lastPush ? 'Updated ' + timeAgo(w.lastPush) : 'On') : 'Off'}</span></summary>
      <p class="faint">Shows what’s left in your budget on your iPhone home screen, using the free <a href="https://apps.apple.com/app/scriptable/id1405459188" target="_blank" rel="noopener">Scriptable</a> app. Tally sends only your budget totals to your own Cloudflare Worker — no transactions or account details.</p>
      ${w.lastError ? `<div class="note warn">${esc(w.lastError)}</div>` : ''}
      <label class="check"><input type="checkbox" id="wg-enabled" ${w.enabled ? 'checked' : ''}> Send my budget to the widget</label>
      <label class="field"><span>Worker URL</span><input class="input" id="wg-url" type="url" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://tally-proxy.yourname.workers.dev" value="${esc(w.url || state.settings.proxy || '')}"></label>
      <label class="field"><span>Widget key</span>
        <div class="row"><input class="input" id="wg-key" value="${esc(w.key)}" placeholder="Generate one →" style="font-family:ui-monospace,monospace;font-size:12px"><button class="btn small" style="flex:0 0 auto" data-act="wg-genkey">Generate</button><button class="btn small" style="flex:0 0 auto" data-act="wg-copykey">Copy</button></div>
      </label>
      <label class="check"><input type="checkbox" id="wg-synced" ${w.showSynced !== false ? 'checked' : ''}> Show “last synced” on the widget</label>
      <div class="field"><span>Categories on the widget <span class="faint">(medium shows the first 4, large the first 8 — in the order you tick them)</span></span>
        <div class="wg-cats">${cats.map(c => { const i = sel.indexOf(c.id); return `<button type="button" class="cat-opt ${i >= 0 ? 'active' : ''}" data-act="wg-cat" data-id="${c.id}">${i >= 0 ? `<b>${i + 1}</b> ` : ''}${c.emoji} ${esc(c.name)}</button>`; }).join('')}</div>
      </div>
      <div class="btn-row">
        <button class="btn primary" data-act="wg-save">Save & update widget</button>
        <button class="btn" data-act="wg-copyscript">Copy widget script</button>
      </div>
      <p class="faint" style="margin-top:10px">The widget refreshes every 30–60 minutes (iOS decides exactly when) and shows what Tally knew the last time you opened it.</p>
    </details>
  </section>`;
}

/* =========================================================================
   Helpers
   ========================================================================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const round2 = n => Math.round(n * 100) / 100;

const fmtUSD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const fmtUSD0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
function money(n, { cents = true, sign = false } = {}) {
  const v = Number(n) || 0;
  const s = (cents ? fmtUSD : fmtUSD0).format(Math.abs(v));
  if (v < 0) return '−' + s;
  return (sign && v > 0 ? '+' : '') + s;
}
function compact(n) {
  const a = Math.abs(n);
  const sgn = n < 0 ? '−' : '';
  if (a >= 1e6) return sgn + '$' + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2) + 'M';
  if (a >= 1e4) return sgn + '$' + Math.round(a / 1e3) + 'k';
  return sgn + fmtUSD0.format(a);
}
function pad(n) { return String(n).padStart(2, '0'); }
function isoDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function monthKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
function parseISO(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d || 1); }
function monthLabel(key) { return parseISO(key + '-01').toLocaleDateString('en-US', { month: 'long', year: 'numeric' }); }
function addMonths(key, n) { const d = parseISO(key + '-01'); d.setMonth(d.getMonth() + n); return monthKey(d); }
function dayLabel(iso) {
  const d = parseISO(iso), t = new Date(); t.setHours(0, 0, 0, 0);
  const diff = Math.round((t - d) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' });
}
function timeAgo(ts) {
  if (!ts) return '';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}
function allCategories() { return [...state.categories, ...SYSTEM_CATEGORIES]; }
function cat(id) { return allCategories().find(c => c.id === id) || SYSTEM_CATEGORIES[2]; }
function acct(id) { return state.accounts.find(a => a.id === id); }
function acctName(a) { return a ? (a.nickname || a.name) : 'Unknown account'; }
function merchantKey(desc) {
  return String(desc || '').toLowerCase()
    .replace(/(pos|debit|purchase|ach|recurring|card|visa|mc|checkcard)\s/g, ' ')
    .replace(/[#*0-9]+/g, ' ').replace(/[^a-z&' .\/-]/g, ' ')
    .replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ');
}
function prettyDesc(desc) {
  const s = String(desc || '').replace(/\s{2,}/g, ' ').trim();
  if (s === s.toUpperCase() && /[A-Z]/.test(s)) return s.toLowerCase().replace(/\b([a-z])/g, m => m.toUpperCase());
  return s;
}
function orgColor(name) {
  const n = (name || '').toLowerCase();
  if (n.includes('american express') || n.includes('amex')) return '#2671b9';
  if (n.includes('apple')) return '#1d1d1f';
  if (n.includes('costco') || n.includes('citi')) return '#c8102e';
  if (n.includes('loc')) return '#00563f';
  let h = 0; for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 40% 40%)`;
}
function initials(name) {
  const n = (name || '?').replace(/[^A-Za-z0-9 ]/g, ' ').trim();
  if (/american express|amex/i.test(n)) return 'AX';
  return n.split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase() || '?';
}

/* =========================================================================
   Categorizing
   ========================================================================= */
// Remember when you last changed a transaction, so sync knows which device's edit is newest.
function touch(t) { t.edited = Date.now(); return t; }
function isBankSource(src) { return src === 'simplefin' || src === 'plaid'; }
// Plaid's own category (personal_finance_category) → Tally category. Detailed codes win over primary ones.
const PLAID_CATEGORY_MAP = {
  INCOME: 'income', TRANSFER_IN: 'transfer', TRANSFER_OUT: 'transfer',
  LOAN_PAYMENTS: 'transfer', LOAN_PAYMENTS_MORTGAGE_PAYMENT: 'mortgage', LOAN_PAYMENTS_CAR_PAYMENT: 'gas',
  BANK_FEES: 'misc', ENTERTAINMENT: 'misc', ENTERTAINMENT_TV_AND_MOVIES: 'subscriptions', ENTERTAINMENT_MUSIC_AND_AUDIO: 'subscriptions',
  FOOD_AND_DRINK: 'eating-out', FOOD_AND_DRINK_GROCERIES: 'groceries',
  GENERAL_MERCHANDISE: 'shopping', HOME_IMPROVEMENT: 'household', MEDICAL: 'health', PERSONAL_CARE: 'misc',
  GENERAL_SERVICES: 'misc', GENERAL_SERVICES_INSURANCE: 'gas', GENERAL_SERVICES_AUTOMOTIVE: 'gas',
  GOVERNMENT_AND_NON_PROFIT: 'misc',
  TRANSPORTATION: 'transportation', TRANSPORTATION_GAS: 'gas', TRANSPORTATION_PARKING: 'transportation', TRANSPORTATION_TOLLS: 'transportation',
  TRAVEL: 'travel', RENT_AND_UTILITIES: 'utilities', RENT_AND_UTILITIES_RENT: 'misc',
};
// Only categories that still exist (you may have deleted some).
function plaidCategoryMap() {
  const ok = new Set(allCategories().map(c => c.id));
  return Object.fromEntries(Object.entries(PLAID_CATEGORY_MAP).filter(([, id]) => ok.has(id)));
}
function autoCategory(t, account, pfc) {
  const key = merchantKey(t.desc);
  if (state.rules[key]) return state.rules[key];
  for (const [re, id] of KEYWORD_RULES) if (re.test(t.desc)) return id;
  if (pfc) { const m = plaidCategoryMap(); const id = m[pfc[0]] || m[pfc[1]]; if (id) return id; }
  if (t.amount > 0) {
    if (account && (account.type === 'credit' || account.type === 'loan')) return 'transfer';
    return 'income';
  }
  return 'uncategorized';
}

/* =========================================================================
   Totals
   ========================================================================= */
function visibleAccounts() { return state.accounts.filter(a => !a.hidden); }
function totals() {
  const t = { cash: 0, retire: 0, invest: 0, other: 0, debt: 0, home: 0, homeDebt: 0 };
  for (const a of visibleAccounts()) {
    const g = ACCOUNT_TYPES[a.type]?.group || 'other';
    if (a.type === 'homeloan') t.homeDebt -= a.balance;
    else if (g === 'debt') t.debt -= a.balance; // owed balances are negative
    else t[g] += a.balance;
  }
  t.equity = t.home - t.homeDebt;
  t.assets = t.cash + t.retire + t.invest + t.other;
  t.nwAll = t.assets - t.debt + t.equity;
  t.nw = t.assets - t.debt - (state.settings.includeRetirement ? 0 : t.retire) + (state.settings.includeHome ? t.equity : 0);
  return t;
}
function snapNW(s) {
  return (s.cash || 0) + (s.invest || 0) + (s.other || 0) - (s.debt || 0) + (state.settings.includeRetirement ? (s.retire || 0) : 0);
}
function takeSnapshot() {
  if (!state.accounts.length) return;
  const t = totals();
  const d = isoDate(new Date());
  const snap = { d, nw: round2(t.nw), cash: round2(t.cash), retire: round2(t.retire), invest: round2(t.invest), other: round2(t.other), debt: round2(t.debt), home: round2(t.home), homeDebt: round2(t.homeDebt) };
  const i = state.snapshots.findIndex(s => s.d === d);
  if (i >= 0) state.snapshots[i] = snap; else state.snapshots.push(snap);
  state.snapshots.sort((a, b) => a.d.localeCompare(b.d));
}
function isExcluded(catId) { return !!cat(catId).excluded; }
function budgetCategories() { return state.categories.filter(c => !c.excluded); }
function budgetFor(catId, month) {
  if (isExcluded(catId)) return 0;
  const o = state.budgetOverrides[month];
  if (o && o[catId] != null) return o[catId];
  return cat(catId).budget || 0;
}
function monthTxns(month) {
  return state.transactions.filter(t => {
    if (!t.date.startsWith(month)) return false;
    const a = acct(t.accountId);
    return a && !a.hidden && SPENDING_TYPES.has(a.type);
  });
}
// byCat holds budgeted spending only; excluded categories (e.g. work expenses) are tallied separately.
function monthSpending(month) {
  const byCat = {}, excluded = {};
  let income = 0, fromGoals = 0, excludedTxns = 0;
  for (const t of monthTxns(month)) {
    if (t.category === 'transfer') continue;
    if (t.category === 'income') { income += t.amount; continue; }
    if (t.amount >= 0) continue;                                              // budgets only track money going out
    if (t.excluded) { excludedTxns -= t.amount; continue; }                    // excluded one at a time
    if (t.goalId && goalById(t.goalId)) { fromGoals -= t.amount; continue; } // paid out of a savings goal
    const bucket = isExcluded(t.category) ? excluded : byCat;
    bucket[t.category] = (bucket[t.category] || 0) - t.amount; // outflow is negative → positive spend
  }
  return { byCat, excluded, income, fromGoals, excludedTxns };
}

/* =========================================================================
   SimpleFIN
   ========================================================================= */
function sfParse(accessUrl) {
  const u = new URL(accessUrl.trim());
  const auth = 'Basic ' + btoa(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password));
  u.username = ''; u.password = '';
  return { base: u.toString().replace(/\/$/, ''), auth };
}
function viaProxy(url) {
  const p = (state.settings.proxy || '').trim().replace(/\/$/, '');
  return p ? `${p}/?target=${encodeURIComponent(url)}` : url;
}
async function sfClaim(setupToken) {
  let claimUrl;
  try { claimUrl = atob(setupToken.trim()); new URL(claimUrl); }
  catch { throw new Error('That doesn’t look like a SimpleFIN setup token. Copy the whole token from the Bridge.'); }
  let res;
  try { res = await fetch(viaProxy(claimUrl), { method: 'POST' }); }
  catch { throw new Error(corsHelp()); }
  if (res.status === 403) throw new Error('This setup token was already used or has expired. Create a new one in SimpleFIN Bridge.');
  if (!res.ok) throw new Error(`SimpleFIN returned ${res.status} while claiming the token.`);
  const access = (await res.text()).trim();
  if (!/^https?:\/\//.test(access)) throw new Error('Unexpected reply from SimpleFIN while claiming the token.');
  return access;
}
function corsHelp() {
  return state.settings.proxy
    ? 'Couldn’t reach SimpleFIN through your proxy. Check the proxy URL in Settings.'
    : 'Your browser blocked the request to SimpleFIN. Add a sync proxy in Settings (see README — it’s a free 5-minute Cloudflare Worker), then try again.';
}
async function sfFetchAccounts(startTs) {
  const { base, auth } = sfParse(state.settings.sfAccess);
  const url = `${base}/accounts?pending=1&start-date=${Math.floor(startTs / 1000)}`;
  let res;
  try { res = await fetch(viaProxy(url), { headers: { Authorization: auth } }); }
  catch { throw new Error(corsHelp()); }
  if (res.status === 403 || res.status === 401) throw new Error('SimpleFIN refused access. The connection may have been revoked — reconnect in Settings.');
  if (res.status === 402) throw new Error('SimpleFIN says payment is required on your Bridge account.');
  if (!res.ok) throw new Error(`SimpleFIN returned ${res.status}.`);
  return res.json();
}
function guessType(name, orgName, balance) {
  const s = `${name} ${orgName}`.toLowerCase().replace(/credit union|federal credit/g, 'cu');
  const n = name.toLowerCase();
  if (/401\s*\(?k|403\s*\(?b|457|\bira\b|roth|retire|pension|tsp|\bsep\b|simple ira|savings plan|thrift plan|alight|july services|july business|empower|netbenefits|voya|transamerica|tiaa|ascensus|principal financial|guideline|human interest|vanguard retirement/.test(s)) return 'retirement';
  if (/brokerage|invest|individual|stock|hsa|529/.test(s)) return 'investment';
  if (/mortgage|loan|heloc|line of credit/.test(n)) return 'loan';
  if (/checking|share draft|spend/.test(n)) return 'checking';
  if (/saving|money market|\bshare\b|certificate|\bcd\b/.test(n)) return 'savings';
  if (/american express|amex|apple card|costco|citi|visa|mastercard|credit|card|platinum|gold|blue cash|sapphire|discover/.test(s)) return 'credit';
  return balance < 0 ? 'credit' : 'checking';
}
function unixToISO(ts) { return isoDate(new Date(ts * 1000)); }

async function syncNow({ quiet = false } = {}) {
  if (ui.syncing) return;
  const sf = !!state.settings.sfAccess, pl = plaidReady();
  if (!sf && !pl) {
    if (!quiet) { ui.settingsOpen = true; render(); toast('Connect your accounts first'); }
    return;
  }
  ui.syncing = true; renderSyncStatus();
  let added = 0, problem = false;
  try {
    if (pl) {
      try { added += await plaidPull({ sync: true, quiet: true }); }
      catch (e) { problem = true; if (!quiet) toast(e.message); }
    }
    if (sf) {
      try {
        const last = state.settings.lastSync;
        const start = last ? last - 10 * 86400000 : Date.now() - 60 * 86400000;
        const data = await sfFetchAccounts(start);
        const errs = (data.errors || []).concat((data.errlist || []).map(e => e.msg || e.message || JSON.stringify(e)));
        added += mergeSimpleFIN(data, start).added;
        state.settings.lastSync = Date.now();
        state.settings.lastSyncError = errs.length ? errs.join(' • ') : null;
        if (errs.length) problem = true;
      } catch (e) {
        state.settings.lastSyncError = e.message; problem = true;
        if (!quiet) toast(e.message);
        console.warn(e);
      }
    }
    takeSnapshot(); save(); render();
    if (!quiet || added) toast(added ? `${added} new transaction${added === 1 ? '' : 's'}` : problem ? 'Some accounts need attention — see Settings' : 'Up to date');
  } finally {
    ui.syncing = false; renderSyncStatus();
    if (ui.settingsOpen) render();
  }
}
function mergeSimpleFIN(data, windowStart) {
  if (state.demo) clearDemo();
  const orgs = {};
  for (const c of data.connections || []) orgs[c.conn_id] = c.name;
  let added = 0;
  const windowStartISO = isoDate(new Date(windowStart));
  for (const sa of data.accounts || []) {
    const orgName = sa.org?.name || orgs[sa.conn_id] || sa.org?.domain || '';
    if (state.accounts.some(x => x.source === 'plaid' && x.sfExtId === sa.id)) continue; // this account now comes from Plaid
    let a = state.accounts.find(x => x.source === 'simplefin' && x.extId === sa.id);
    const balance = Number(sa.balance);
    if (!a) {
      a = { id: uid(), source: 'simplefin', extId: sa.id, name: sa.name, org: orgName, type: guessType(sa.name, orgName, balance), hidden: false };
      state.accounts.push(a);
    }
    a.name = sa.name; a.org = orgName;
    if (!a.typeLocked) a.type = guessType(sa.name, orgName, balance);
    a.balance = balance;
    a.available = sa['available-balance'] != null ? Number(sa['available-balance']) : null;
    a.balanceDate = sa['balance-date'] ? sa['balance-date'] * 1000 : Date.now();
    a.currency = sa.currency;

    const seen = new Set();
    for (const st of sa.transactions || []) {
      const id = `sf:${sa.id}:${st.id}`;
      seen.add(id);
      const ts = st.posted && st.posted > 0 ? st.posted : (st.transacted_at || Date.now() / 1000);
      const fields = {
        accountId: a.id,
        date: unixToISO(st.transacted_at && st.transacted_at > 0 ? st.transacted_at : ts),
        amount: Number(st.amount),
        desc: st.payee || st.description || st.memo || 'Transaction',
        raw: st.description || '',
        pending: !!st.pending || !(st.posted > 0),
      };
      const existing = state.transactions.find(t => t.id === id);
      if (existing) Object.assign(existing, fields);
      else {
        const t = { id, source: 'simplefin', note: '', reviewed: false, ...fields };
        t.category = autoCategory(t, a);
        state.transactions.push(t);
        added++;
      }
    }
    // Pending charges that vanished from the feed were replaced by posted ones — drop them.
    state.transactions = state.transactions.filter(t =>
      !(t.accountId === a.id && t.source === 'simplefin' && t.pending && t.date >= windowStartISO && !seen.has(t.id)));
  }
  sortTxns();
  return { added };
}
function sortTxns() {
  state.transactions.sort((a, b) => b.date.localeCompare(a.date) || (b.pending - a.pending));
}
function maybeAutoSync() {
  if (!state) return;
  const s = state.settings;
  if (!s.sfAccess || !s.autoSyncHours || ui.syncing || !navigator.onLine) return;
  if (!s.lastSync || Date.now() - s.lastSync > s.autoSyncHours * 3600000) syncNow({ quiet: true });
}

/* =========================================================================
   Plaid — your worker holds the bank tokens and hears from Plaid the moment
   something changes; Tally asks the worker for news every minute while open.
   ========================================================================= */
const PLAID_RETIREMENT = /401|403|457|ira|roth|pension|retirement|sep|simple|thrift|keogh|profit sharing|tsp|sarsep|lif|rrsp|rrif|stock plan/;
function plaidReady() { return !!(state?.settings?.plaidOn && pushReady()); }
function plaidSyncedAt() { return state?.settings?.plaidPulled || 0; }
function bankSyncedAt() { return Math.max(state?.settings?.lastSync || 0, plaidSyncedAt()); }
function bankError() { return state?.settings?.lastSyncError || ui.plaidError || null; }
async function plaidApi(method, path, body) {
  let res;
  try { res = await fetch(workerUrl() + path, { method, headers: { 'Content-Type': 'application/json', 'X-Tally-Key': state.settings.widget.key }, body: body ? JSON.stringify(body) : undefined }); }
  catch { throw new Error('Couldn’t reach your worker — check your connection'); }
  const text = await res.text().catch(() => '');
  let d = null; try { d = JSON.parse(text); } catch {}
  if (!res.ok || !d) {
    if (d?.error) throw new Error(d.error);
    if (res.status === 401) throw new Error('Wrong widget key');
    // Plain text back (e.g. "Bad target") = that worker isn't running the Plaid code yet.
    const host = (() => { try { return new URL(workerUrl()).host; } catch { return workerUrl() || '(no worker URL)'; } })();
    throw new Error(`${host} replied “${text.trim().slice(0, 60) || res.status}” (${res.status}). That worker isn’t running the Plaid code yet — check it’s the worker you updated, then open ${host}/version to confirm.`);
  }
  return d;
}
function plaidType(pa, orgName) {
  const sub = (pa.subtype || '').toLowerCase();
  if (pa.type === 'credit') return 'credit';
  if (pa.type === 'loan') return sub === 'mortgage' || sub === 'home equity' ? 'homeloan' : 'loan';
  if (pa.type === 'investment' || pa.type === 'brokerage') return PLAID_RETIREMENT.test(sub) || guessType(pa.name, orgName, 1) === 'retirement' ? 'retirement' : 'investment';
  if (pa.type === 'depository') return sub === 'checking' || sub === 'prepaid' || sub === 'paypal' || sub === 'cash management' ? 'checking' : sub === 'hsa' ? 'investment' : 'savings';
  return guessType(pa.name, orgName, pa.current || 0);
}
function plaidBalance(pa, type) {
  const v = Number(pa.current ?? pa.available ?? 0);
  return ACCOUNT_TYPES[type]?.asset ? v : -Math.abs(v); // Plaid reports what you owe as a positive number
}
// An existing Tally account this Plaid account probably is (same last 4 digits, or same bank + kind of account).
function plaidCandidate(pa, inst) {
  const type = plaidType(pa, inst), group = ACCOUNT_TYPES[type]?.group;
  const pool = state.accounts.filter(a => a.source !== 'plaid' && a.type !== 'property' && ACCOUNT_TYPES[a.type]?.group === group
    && !Object.values(state.settings.plaidMap || {}).includes(a.id));
  if (pa.mask) {
    const hit = pool.find(a => new RegExp(`\\b${pa.mask}\\b|[x•·*]${pa.mask}`).test(`${a.name} ${a.nickname || ''}`));
    if (hit) return { a: hit, sure: true };
  }
  const word = inst.toLowerCase().replace(/[^a-z ]/g, '').split(' ').find(w => w.length > 2 && !['the', 'bank', 'credit', 'union', 'federal'].includes(w));
  const same = pool.filter(a => word && `${a.org} ${a.name}`.toLowerCase().includes(word));
  return same.length === 1 ? { a: same[0], sure: false } : null;
}
// Returns how many new transactions arrived.
function mergePlaid(payload, from) {
  if (state.demo) clearDemo();
  const map = state.settings.plaidMap ||= {};
  let added = 0;
  const unmapped = [];
  const reviewCutoff = addDaysISO(isoDate(new Date()), -14);
  const byPlaid = new Map(), loose = new Map(); // loose: transactions from other sources, by account + amount
  for (const t of state.transactions) {
    if (t.plaidId) byPlaid.set(t.plaidId, t);
    else if (t.source !== 'plaid') { const k = t.accountId + '|' + t.amount.toFixed(2); (loose.get(k) || loose.set(k, []).get(k)).push(t); }
  }
  for (const item of payload.items || []) {
    const acctOf = {};
    for (const pa of item.accounts || []) {
      let a = state.accounts.find(x => x.source === 'plaid' && x.extId === pa.id);
      if (!a) {
        const target = map[pa.id];
        if (target && target !== 'new' && acct(target)) {
          a = acct(target); // fill your existing account from Plaid from now on
          if (a.source === 'simplefin') a.sfExtId = a.extId;
          a.source = 'plaid'; a.extId = pa.id;
        } else if (!target) {
          const cand = plaidCandidate(pa, item.institution) || overlapCandidate(pa, item);
          if (cand) { unmapped.push({ pa, item, cand }); continue; } // ask first
          map[pa.id] = 'new';
        }
        if (!a) {
          const type = plaidType(pa, item.institution);
          a = { id: uid(), source: 'plaid', extId: pa.id, name: pa.name, org: item.institution, type, hidden: false };
          state.accounts.push(a);
        }
      }
      a.plaidItem = item.item_id; a.org = item.institution; a.mask = pa.mask;
      a.name = pa.mask && !pa.name.includes(pa.mask) ? `${pa.name} ··${pa.mask}` : pa.name;
      if (!a.typeLocked) a.type = plaidType(pa, item.institution);
      a.balance = plaidBalance(pa, a.type);
      a.available = pa.available != null ? Number(pa.available) : null;
      a.balanceDate = Date.now();
      acctOf[pa.id] = a;
    }
    const seen = new Set();
    for (const pt of item.txns || []) {
      const a = acctOf[pt.a];
      if (!a) continue;
      seen.add(pt.i);
      const fields = { accountId: a.id, date: pt.ad || pt.d, amount: round2(-pt.amt), desc: pt.m || pt.n || 'Transaction', raw: pt.n, pending: !!pt.p,
        // details for the transaction window
        posted: pt.ad && pt.ad !== pt.d ? pt.d : undefined, loc: pt.loc, logo: pt.logo, web: pt.web, channel: pt.ch, via: pt.via, bankDesc: pt.od, pfc: pt.cd || pt.c || undefined };
      let t = byPlaid.get(pt.i);
      if (!t && pt.pid) t = byPlaid.get(pt.pid);  // the pending charge posted — keep your category, note and review
      if (!t) {
        // Same charge already here from SimpleFIN / CSV / Copilot? Take it over instead of adding a copy.
        let best = null, bestGap = 5;
        for (const x of loose.get(a.id + '|' + fields.amount.toFixed(2)) || []) {
          if (x.plaidId) continue;
          const gap = Math.abs(daysBetween(x.date, fields.date));
          if (gap < bestGap) { best = x; bestGap = gap; }
        }
        t = best;
      }
      const empty = Object.keys(fields).filter(k => fields[k] == null);
      for (const k of empty) delete fields[k];
      if (t) {
        if (t.plaidId && t.plaidId !== pt.i) byPlaid.delete(t.plaidId);
        for (const k of empty) delete t[k]; // e.g. a posted charge no longer has a separate posted date
        Object.assign(t, fields); t.plaidId = pt.i; byPlaid.set(pt.i, t);
      } else {
        // Plaid back-fills about a year of history; only recent charges need your review.
        t = { id: 'pl:' + pt.i, source: 'plaid', plaidId: pt.i, note: '', reviewed: fields.date < reviewCutoff, ...fields };
        t.category = autoCategory(t, a, [pt.cd, pt.c]);
        state.transactions.push(t); byPlaid.set(pt.i, t);
        added++;
      }
    }
    // Plaid removed it (usually a pending charge that dropped off) → remove it here too.
    // Old SimpleFIN pending charges in an account Plaid took over never get updated again → drop them.
    const ids = new Set(Object.values(acctOf).map(a => a.id));
    state.transactions = state.transactions.filter(t => !ids.has(t.accountId) || !(
      (t.source === 'plaid' && (!from || t.date >= from) && !seen.has(t.plaidId)) ||
      (t.source === 'simplefin' && t.pending && !t.plaidId)));
  }
  sortTxns();
  ui.plaidUnmapped = unmapped;
  return added;
}

/* ---------- Same account twice (e.g. from SimpleFIN and Plaid) ---------- */
// How many charges two lists share: same amount, dates within 4 days, each charge used once.
function countOverlap(listA, listB) {
  const pool = new Map();
  for (const t of listB) { const k = t.amount.toFixed(2); (pool.get(k) || pool.set(k, []).get(k)).push(t); }
  let n = 0;
  for (const t of listA) {
    const c = pool.get(t.amount.toFixed(2)); if (!c) continue;
    const i = c.findIndex(x => Math.abs(daysBetween(x.date, t.date)) <= 4);
    if (i >= 0) { c.splice(i, 1); n++; }
  }
  return n;
}
const OVERLAP_DAYS = 90;
function recentOf(accountId) {
  const since = addDaysISO(isoDate(new Date()), -OVERLAP_DAYS);
  return state.transactions.filter(t => t.accountId === accountId && t.date >= since);
}
const looksSame = (n, a, b) => n >= 3 && n >= 0.5 * Math.min(a, b);
// First link: compare Plaid's incoming charges for this account with each existing account.
function overlapCandidate(pa, item) {
  const since = addDaysISO(isoDate(new Date()), -OVERLAP_DAYS);
  const incoming = (item.txns || []).filter(t => t.a === pa.id && (t.ad || t.d) >= since).map(t => ({ amount: round2(-t.amt), date: t.ad || t.d }));
  if (incoming.length < 3) return null;
  const group = ACCOUNT_TYPES[plaidType(pa, item.institution)]?.group;
  let best = null;
  for (const a of state.accounts) {
    if (a.source === 'plaid' || a.type === 'property' || ACCOUNT_TYPES[a.type]?.group !== group) continue;
    if (Object.values(state.settings.plaidMap || {}).includes(a.id)) continue;
    const mine = recentOf(a.id), n = countOverlap(incoming, mine);
    if (looksSame(n, incoming.length, mine.length) && (!best || n > best.n)) best = { a, n, sure: true };
  }
  return best;
}
// Accounts that look like the same real account showing up twice.
function duplicatePairs() {
  const notDup = state.settings.notDup || {};
  const out = [], used = new Set();
  const plaid = state.accounts.filter(a => a.source === 'plaid' && !a.hidden);
  for (const p of plaid) {
    if (used.has(p.id)) continue;
    const mine = recentOf(p.id);
    if (mine.length < 3) continue;
    let best = null;
    for (const o of state.accounts) {
      if (o.id === p.id || used.has(o.id) || o.hidden || o.type === 'property' || ACCOUNT_TYPES[o.type]?.group !== ACCOUNT_TYPES[p.type]?.group) continue;
      if (notDup[[p.id, o.id].sort().join('|')]) continue;
      if (o.source === 'plaid' && o.plaidItem === p.plaidItem) continue; // two accounts in the same bank login are never the same
      const theirs = recentOf(o.id), n = countOverlap(mine, theirs);
      if (looksSame(n, mine.length, theirs.length) && (!best || n > best.n)) best = { o, n };
    }
    if (!best) continue;
    // Keep the account with your history (the non-Plaid one, or the older Plaid login).
    let keep = best.o, drop = p;
    if (best.o.source === 'plaid') {
      const older = (state.transactions.filter(t => t.accountId === p.id).length >= state.transactions.filter(t => t.accountId === best.o.id).length) ? p : best.o;
      keep = older; drop = older === p ? best.o : p;
    }
    used.add(p.id); used.add(best.o.id);
    out.push({ keep, drop, n: best.n });
  }
  return out;
}
function duplicatesBanner() {
  const pairs = duplicatePairs();
  if (!pairs.length) return '';
  return `<section class="card dup-card">
    <div class="card-head"><h2>⚠︎ ${pairs.length === 1 ? 'An account is' : pairs.length + ' accounts are'} in Tally twice</h2></div>
    <p class="faint">These share the same charges, so their spending is counted twice. Merging keeps one account with all its history, categories and notes, removes the copies, and updates it from Plaid from now on.</p>
    ${pairs.map(({ keep, drop, n }) => `<div class="settings-acct">
      <div><div class="acct-name">${esc(acctName(keep))} <span class="faint">=</span> ${esc(acctName(drop))}</div>
      <div class="acct-sub">${esc(srcLabel(keep))} and ${esc(srcLabel(drop))} · ${n} matching charges in the last ${OVERLAP_DAYS} days</div></div>
      <div class="btn-row"><button class="btn small primary" data-act="dup-merge" data-keep="${keep.id}" data-drop="${drop.id}">Merge</button><button class="btn small" data-act="dup-ignore" data-keep="${keep.id}" data-drop="${drop.id}">Not the same</button></div>
    </div>`).join('')}
  </section>`;
}
function srcLabel(a) {
  const src = a.source === 'plaid' ? 'Plaid' : a.source === 'simplefin' ? 'SimpleFIN' : a.source === 'csv' ? 'CSV' : a.source === 'copilot' ? 'Copilot' : a.source === 'demo' ? 'Sample' : 'Manual';
  return [a.org, src].filter(Boolean).join(' · ');
}
// Fold `drop` into `keep`: matching charges become one (your edits win), the rest move over.
function mergeAccountsInto(keep, drop) {
  const keepTx = state.transactions.filter(t => t.accountId === keep.id);
  const pool = new Map();
  for (const t of keepTx) { const k = t.amount.toFixed(2); (pool.get(k) || pool.set(k, []).get(k)).push(t); }
  const gone = new Set();
  let matched = 0, moved = 0;
  for (const t of state.transactions.filter(x => x.accountId === drop.id)) {
    const c = pool.get(t.amount.toFixed(2)) || [];
    let bi = -1, bg = 5;
    c.forEach((x, i) => { const g = Math.abs(daysBetween(x.date, t.date)); if (g < bg) { bi = i; bg = g; } });
    if (bi >= 0) {
      const x = c.splice(bi, 1)[0];
      const fromPlaid = t.plaidId && !x.plaidId;
      if (fromPlaid) { x.plaidId = t.plaidId; x.date = t.date; x.desc = t.desc; x.raw = t.raw; x.pending = t.pending; }
      if (!x.note && t.note) x.note = t.note;
      if ((x.category === 'uncategorized' || !x.category) && t.category) x.category = t.category;
      x.reviewed = !!(x.reviewed || t.reviewed); touch(x);
      if (x.excluded == null && t.excluded) x.excluded = t.excluded;
      if (!x.goalId && t.goalId) x.goalId = t.goalId;
      gone.add(t.id); matched++;
    } else { t.accountId = keep.id; moved++; }
  }
  state.transactions = state.transactions.filter(t => !gone.has(t.id));
  // The kept account now follows Plaid (if the copy came from Plaid).
  if (drop.source === 'plaid' && keep.source !== 'plaid') {
    if (keep.source === 'simplefin') keep.sfExtId = keep.extId;
    keep.source = 'plaid'; keep.extId = drop.extId; keep.plaidItem = drop.plaidItem; keep.mask = drop.mask;
    keep.balance = drop.balance; keep.available = drop.available; keep.balanceDate = drop.balanceDate;
    state.settings.plaidMap[drop.extId] = keep.id;
    // Old SimpleFIN pending charges never update again.
    state.transactions = state.transactions.filter(t => !(t.accountId === keep.id && t.source === 'simplefin' && t.pending && !t.plaidId));
  } else if (drop.source === 'simplefin' && keep.source === 'plaid') {
    keep.sfExtId = drop.extId; // stop SimpleFIN re-adding it
  }
  if (drop.nickname && !keep.nickname) keep.nickname = drop.nickname;
  state.accounts = state.accounts.filter(a => a.id !== drop.id);
  for (const [k, v] of Object.entries(state.settings.plaidMap || {})) if (v === drop.id) state.settings.plaidMap[k] = keep.id;
  sortTxns(); takeSnapshot();
  return { matched, moved };
}
async function dupMerge(keepId, dropId) {
  const keep = acct(keepId), drop = acct(dropId);
  if (!keep || !drop) return;
  const twoLogins = keep.source === 'plaid' && drop.source === 'plaid' && keep.plaidItem && drop.plaidItem && keep.plaidItem !== drop.plaidItem;
  if (twoLogins) {
    // Same bank linked twice through Plaid: keep one login, disconnect the other.
    const dropItem = drop.plaidItem;
    const others = state.accounts.filter(a => a.plaidItem === dropItem && a.id !== drop.id);
    if (others.length && !confirmInline(`${drop.org} is linked twice. Merging disconnects the second link, which also has ${others.map(acctName).join(', ')}. Make sure those are in Tally from the other link too. Continue?`)) return;
    const r = mergeAccountsInto(keep, drop);
    try { await plaidApi('POST', '/plaid/remove', { item_id: dropItem }); } catch (e) { toast(e.message); }
    for (const a of state.accounts) if (a.plaidItem === dropItem) a.plaidItem = null;
    ui.plaidItems = null; save(); render();
    return toast(`Merged — ${r.matched} duplicate charges removed, second ${drop.org} link disconnected`);
  }
  const r = mergeAccountsInto(keep, drop);
  save(); render();
  toast(`Merged — ${r.matched} duplicate charge${r.matched === 1 ? '' : 's'} removed${r.moved ? `, ${r.moved} moved over` : ''}`);
  if (keep.sfExtId && state.settings.sfAccess) setTimeout(() => toast(`Tip: remove ${keep.org || 'this bank'} from SimpleFIN Bridge so you don’t pay for it twice`), 3200);
}

let plaidBusy = false;
// sync: ask the worker to check Plaid first (the sync button); otherwise just collect what the worker already has.
async function plaidPull({ sync = false, quiet = true, force = false } = {}) {
  if (!plaidReady() || plaidBusy) return 0;
  plaidBusy = true;
  try {
    const from = addDaysISO(isoDate(new Date()), -400);
    const since = force || sync ? 0 : state.settings.plaidSeen || 0;
    const d = sync ? await plaidApi('POST', '/plaid/sync', { from }) : await plaidApi('GET', `/plaid/data?since=${since}&from=${from}`);
    state.settings.plaidPulled = Date.now();
    ui.plaidItems = d.items ? d.items.map(({ txns, accounts, ...it }) => ({ ...it, accounts: accounts?.length || 0 })) : ui.plaidItems;
    const login = (d.items || []).filter(it => it.status === 'login').map(it => it.institution);
    ui.plaidError = login.length ? `${login.join(', ')} needs you to sign in again — Settings → Plaid → Reconnect` : (d.errors?.length ? d.errors.join(' • ') : null);
    if (d.unchanged) { persist(); return 0; }
    const added = mergePlaid(d, from);
    if (!ui.plaidUnmapped?.length) state.settings.plaidSeen = d.updated || Date.now(); // otherwise fetch again after you answer
    takeSnapshot(); save();
    if (!$('#modal')?.open) safeRender();
    if (ui.plaidUnmapped?.length) setTimeout(plaidMapDialog, 300);
    if (!quiet && added) toast(`${added} new transaction${added === 1 ? '' : 's'}`);
    return added;
  } finally { plaidBusy = false; }
}
function plaidMapDialog() {
  const list = ui.plaidUnmapped || [];
  if (!list.length || $('#modal')?.open) return;
  openModal(`
    <h2>New accounts from Plaid</h2>
    <p class="faint">These look like accounts Tally already has. Pick one to fill it from Plaid from now on — Tally keeps its history, categories and notes and won’t add duplicates. Or keep it as a separate account.</p>
    ${list.map(({ pa, item, cand }) => `
      <label class="field"><span><b>${esc(item.institution)}</b> · ${esc(pa.name)}${pa.mask ? ' ··' + esc(pa.mask) : ''}</span>
        <select class="input" name="m-${esc(pa.id)}">
          <option value="new">Add as a new account</option>
          ${state.accounts.filter(a => a.source !== 'plaid' && a.type !== 'property').map(a => `<option value="${a.id}" ${a.id === cand.a.id ? 'selected' : ''}>Use for: ${esc(acctName(a))}${a.org ? ' (' + esc(a.org) + ')' : ''}</option>`).join('')}
        </select></label>`).join('')}
    <div class="note">If you pick an account that comes from SimpleFIN, remove that bank from SimpleFIN Bridge afterwards so you’re not paying for it twice.</div>
    <div class="modal-actions"><span class="spacer"></span><button class="btn primary" value="ok">Done</button></div>`,
    form => {
      const used = new Set();
      for (const { pa } of list) {
        let v = form[`m-${pa.id}`]?.value || 'new';
        if (v !== 'new' && used.has(v)) v = 'new';
        used.add(v);
        state.settings.plaidMap[pa.id] = v;
      }
      ui.plaidUnmapped = [];
      save();
      plaidPull({ force: true, quiet: false }).catch(e => toast(e.message));
    });
}
function loadPlaidLink() {
  if (window.Plaid) return Promise.resolve();
  return new Promise((ok, fail) => {
    const sc = document.createElement('script');
    sc.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
    sc.onload = ok; sc.onerror = () => fail(new Error('Couldn’t load Plaid — check your connection'));
    document.head.appendChild(sc);
  });
}
const PLAID_LINK_KEY = 'tally.plaidLink';
function plaidRedirectUri() { return location.protocol === 'https:' ? location.origin + location.pathname : undefined; }
function openPlaidLink(token, itemId, receivedRedirectUri) {
  const handler = window.Plaid.create({
    token, receivedRedirectUri,
    onSuccess: async (publicToken, meta) => {
      localStorage.removeItem(PLAID_LINK_KEY);
      try {
        if (itemId) { toast('Reconnected'); }
        else {
          toast(`Linking ${meta?.institution?.name || 'your bank'}…`);
          await plaidApi('POST', '/plaid/exchange', { public_token: publicToken, institution: meta?.institution || null });
          state.settings.plaidOn = true; save();
        }
        ui.syncing = true; renderSyncStatus();
        const n = await plaidPull({ sync: true, quiet: true }).finally(() => { ui.syncing = false; renderSyncStatus(); });
        toast(n ? `${n} transactions added` : 'Linked — Plaid is collecting your history, it shows up here in a few minutes');
        ui.plaidItems = null; render();
      } catch (e) { toast(e.message); }
    },
    onExit: err => { localStorage.removeItem(PLAID_LINK_KEY); if (err) toast(err.display_message || err.error_message || 'Plaid closed with an error'); },
  });
  handler.open();
}
async function plaidConnect(itemId) {
  if (!pushReady()) return toast('Set up the worker URL and widget key first (Home-screen widget section) — Plaid uses the same ones');
  try {
    await loadPlaidLink();
    const { link_token } = await plaidApi('POST', '/plaid/link-token', { redirect_uri: plaidRedirectUri(), item_id: itemId || undefined });
    // Some banks (Chase, Citi…) send you to their own site and back — remember where we were.
    localStorage.setItem(PLAID_LINK_KEY, JSON.stringify({ token: link_token, itemId: itemId || null, at: Date.now() }));
    openPlaidLink(link_token, itemId);
  } catch (e) { toast(e.message); }
}
// Back from a bank's own sign-in page (OAuth): finish linking.
async function resumePlaidOAuth() {
  const q = new URLSearchParams(location.search);
  if (!q.has('oauth_state_id')) return;
  const saved = JSON.parse(localStorage.getItem(PLAID_LINK_KEY) || 'null');
  const back = location.href;
  history.replaceState(null, '', location.pathname + location.hash);
  if (!saved || Date.now() - saved.at > 30 * 60000 || !state) return;
  try { await loadPlaidLink(); openPlaidLink(saved.token, saved.itemId, back); } catch (e) { toast(e.message); }
}
async function plaidRemove(itemId) {
  const it = (ui.plaidItems || []).find(x => x.item_id === itemId);
  if (!confirmInline(`Disconnect ${it?.institution || 'this bank'} from Plaid? Its accounts and transactions stay in Tally; they just stop updating.`)) return;
  try {
    await plaidApi('POST', '/plaid/remove', { item_id: itemId });
    for (const a of state.accounts) if (a.plaidItem === itemId) a.plaidItem = null;
    const left = (await plaidApi('GET', '/plaid/items')).items;
    ui.plaidItems = left; state.settings.plaidOn = left.length > 0; save(); render(); toast('Disconnected');
  } catch (e) { toast(e.message); }
}
async function plaidRefreshNow(btn) {
  btn.disabled = true; btn.textContent = 'Asking your banks…';
  try {
    await plaidApi('POST', '/plaid/refresh', {});
    toast('Asked your banks — anything new shows up in a minute or two');
    setTimeout(() => plaidPull({ quiet: false }), 45000); setTimeout(() => plaidPull({ quiet: false }), 110000);
  } catch (e) { toast(e.message); }
  btn.disabled = false; btn.textContent = 'Ask banks now';
}
async function loadPlaidItems() {
  if (ui.plaidItems || ui.plaidLoading || !pushReady()) return;
  ui.plaidLoading = true;
  try {
    ui.plaidItems = (await plaidApi('GET', '/plaid/items')).items;
    if (ui.plaidItems.length && !state.settings.plaidOn) { state.settings.plaidOn = true; save(); }
  } catch (e) { ui.plaidItems = []; ui.plaidItemsError = e.message; }
  ui.plaidLoading = false;
  if (ui.settingsOpen) safeRender();
}
function plaidCard() {
  if (ui.settingsOpen && !ui.plaidItems && pushReady()) setTimeout(loadPlaidItems, 0);
  const items = ui.plaidItems || [];
  return `<section class="card" id="plaid-card">
    <div class="card-head"><h2>⚡ Plaid <span class="faint" style="font-weight:500">— fast updates</span></h2><span class="pill">${items.length ? items.length + ' bank' + (items.length === 1 ? '' : 's') : 'Not connected'}</span></div>
    <p class="faint">Plaid tells your worker as soon as a bank has new transactions (usually within minutes, pending charges included), and Tally picks them up within a minute while it’s open. Your bank tokens stay on your worker.</p>
    ${!pushReady() ? '<div class="note warn">Set up the worker URL and widget key first (Home-screen widget section) — Plaid uses the same ones.</div>' : ''}
    ${ui.plaidItemsError ? `<div class="note warn">${esc(ui.plaidItemsError)}</div>` : ''}
    ${HOST ? '<div class="note">Connect banks from a browser (Chrome/Edge/Safari) rather than this tray window — some banks open their own sign-in page.</div>' : ''}
    ${items.map(it => `<div class="settings-acct">
        <div><div class="acct-name">${esc(it.institution)} ${it.status === 'login' ? '<span class="pill warn-pill">sign in again</span>' : it.status === 'error' ? '<span class="pill warn-pill">problem</span>' : ''}</div>
        <div class="acct-sub">${it.synced ? 'Updated ' + timeAgo(it.synced) : 'Waiting for first update'}${it.error ? ' · ' + esc(it.error) : ''}</div></div>
        <div class="btn-row">${it.status !== 'ok' ? `<button class="btn small primary" data-act="plaid-reconnect" data-id="${esc(it.item_id)}">Reconnect</button>` : ''}<button class="btn small" data-act="plaid-remove" data-id="${esc(it.item_id)}">Disconnect</button></div>
      </div>`).join('')}
    <div class="btn-row" style="margin-top:10px">
      <button class="btn primary" data-act="plaid-connect" ${pushReady() ? '' : 'disabled'}>+ Connect a bank</button>
      ${items.length ? '<button class="btn" data-act="sync">Check now</button><button class="btn" data-act="plaid-refresh">Ask banks now</button>' : ''}
    </div>
    ${items.length ? `<p class="faint" style="margin-top:10px">Last checked ${plaidSyncedAt() ? timeAgo(plaidSyncedAt()) : 'never'} on this device. “Ask banks now” makes Plaid contact your banks right away — Plaid bills it separately, so it may not be on your plan.</p>` : ''}
  </section>`;
}

/* =========================================================================
   CSV import (Apple Card, any bank export)
   ========================================================================= */
function parseCSV(text) {
  const rows = []; let row = [], field = '', q = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v.trim() !== '')) rows.push(row);
  return rows;
}
function parseAnyDate(s) {
  s = String(s || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) { let y = +m[3]; if (y < 100) y += 2000; return `${y}-${pad(m[1])}-${pad(m[2])}`; }
  const d = new Date(s);
  return isNaN(d) ? null : isoDate(d);
}
function parseAmount(s) {
  if (s == null) return NaN;
  let v = String(s).trim();
  const neg = /^\(.*\)$/.test(v) || /^-/.test(v) || /-$/.test(v);
  v = v.replace(/[^0-9.]/g, '');
  const n = parseFloat(v);
  return isNaN(n) ? NaN : (neg ? -n : n);
}
function findCol(headers, patterns) {
  const h = headers.map(x => x.toLowerCase().trim());
  for (const p of patterns) { const i = h.findIndex(x => p.test(x)); if (i >= 0) return i; }
  return -1;
}

function openCSVImport(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const rows = parseCSV(reader.result);
    if (rows.length < 2) return toast('That file has no rows');
    const headers = rows[0];
    if (isCopilotCSV(headers)) { openCopilotImport(file); return; }
    const body = rows.slice(1);
    const isApple = headers.some(h => /clearing date/i.test(h)) && headers.some(h => /amount \(usd\)/i.test(h));
    const isAmex = !isApple && headers.some(h => /^date$/i.test(h.trim())) && headers.some(h => /^description$/i.test(h.trim())) && headers.some(h => /card member/i.test(h));
    const guess = {
      date: findCol(headers, [/^transaction date$/, /^trans\.? date$/, /^date$/, /posted/, /date/]),
      desc: findCol(headers, [/^merchant$/, /^description$/, /payee/, /memo/, /name/, /description/]),
      amount: findCol(headers, [/^amount \(usd\)$/, /^amount$/, /amount/]),
      debit: findCol(headers, [/^debit/, /withdrawal/]),
      credit: findCol(headers, [/^credit/, /deposit/]),
    };
    const opts = headers.map((h, i) => `<option value="${i}">${esc(h || `Column ${i + 1}`)}</option>`).join('');
    const sel = (name, v, allowNone) => `<select class="input" name="${name}">${allowNone ? '<option value="-1">—</option>' : ''}${opts.replace(`value="${v}"`, `value="${v}" selected`)}</select>`;
    const importable = state.accounts.filter(a => !isBankSource(a.source));
    const defaultName = isApple ? 'Apple Card' : isAmex ? 'American Express' : file.name.replace(/\.csv$/i, '');
    const preselect = importable.find(a => a.name.toLowerCase() === defaultName.toLowerCase());

    openModal(`
      <h2>Import ${esc(file.name)}</h2>
      <p class="faint">${body.length} rows found${isApple ? ' · recognized as an Apple Card export' : ''}${isAmex ? ' · looks like an American Express export' : ''}.</p>
      <label class="field"><span>Into account</span>
        <select class="input" name="target">
          <option value="new">+ New account…</option>
          ${importable.map(a => `<option value="${a.id}" ${preselect?.id === a.id ? 'selected' : ''}>${esc(acctName(a))}</option>`).join('')}
        </select>
      </label>
      <div class="row" id="new-acct-fields" ${preselect ? 'hidden' : ''}>
        <label class="field"><span>Account name</span><input class="input" name="newName" value="${esc(defaultName)}"></label>
        <label class="field"><span>Type</span><select class="input" name="newType">
          ${Object.entries(ACCOUNT_TYPES).map(([k, v]) => `<option value="${k}" ${k === (isApple || isAmex ? 'credit' : 'checking') ? 'selected' : ''}>${v.label}</option>`).join('')}
        </select></label>
      </div>
      <div class="row">
        <label class="field"><span>Date column</span>${sel('cDate', guess.date)}</label>
        <label class="field"><span>Description column</span>${sel('cDesc', guess.desc)}</label>
      </div>
      <div class="row">
        <label class="field"><span>Amount column</span>${sel('cAmt', guess.amount, true)}</label>
        <label class="field"><span>…or Debit / Credit</span>
          <div class="row">${sel('cDebit', guess.amount >= 0 ? -1 : guess.debit, true)}${sel('cCredit', guess.amount >= 0 ? -1 : guess.credit, true)}</div>
        </label>
      </div>
      <label class="check"><input type="checkbox" name="flip" ${isApple || isAmex ? 'checked' : ''}> Purchases are positive numbers in this file</label>
      <p class="faint">Duplicates are skipped, so it’s safe to import overlapping statements. Card balances aren’t in CSV files — set the current balance by tapping the account on Overview.</p>
      <div class="modal-actions">
        <button class="btn" value="cancel">Cancel</button>
        <button class="btn primary" value="ok" data-default>Import</button>
      </div>`,
      (form) => {
        const f = Object.fromEntries(new FormData(form));
        let a;
        if (f.target === 'new') {
          a = { id: uid(), source: 'csv', name: (f.newName || 'Imported account').trim(), org: '', type: f.newType, balance: 0, hidden: false, balanceDate: Date.now() };
          state.accounts.push(a);
        } else a = acct(f.target);
        if (state.demo) clearDemo(a);
        const ci = { date: +f.cDate, desc: +f.cDesc, amt: +f.cAmt, debit: +f.cDebit, credit: +f.cCredit };
        const existingKeys = new Set(state.transactions.filter(t => t.accountId === a.id).map(t => `${t.date}|${t.amount}|${t.desc}`));
        let added = 0, skipped = 0, bad = 0;
        for (const r of body) {
          const date = parseAnyDate(r[ci.date]);
          let amount;
          if (ci.amt >= 0) amount = parseAmount(r[ci.amt]);
          else {
            const d = ci.debit >= 0 ? Math.abs(parseAmount(r[ci.debit])) || 0 : 0;
            const c = ci.credit >= 0 ? Math.abs(parseAmount(r[ci.credit])) || 0 : 0;
            amount = c - d;
          }
          if (!date || isNaN(amount)) { bad++; continue; }
          if (f.flip) amount = -amount;
          amount = round2(amount);
          const desc = (r[ci.desc] || 'Transaction').trim();
          const key = `${date}|${amount}|${desc}`;
          if (existingKeys.has(key)) { skipped++; continue; }
          existingKeys.add(key);
          const t = { id: 'csv:' + uid(), accountId: a.id, source: 'csv', date, amount, desc, pending: false, note: '', reviewed: date < isoDate(new Date(Date.now() - 14 * 86400000)) };
          t.category = autoCategory(t, a);
          state.transactions.push(t);
          added++;
        }
        sortTxns(); takeSnapshot(); save(); render();
        toast(`Imported ${added}${skipped ? ` · ${skipped} duplicates skipped` : ''}${bad ? ` · ${bad} unreadable rows` : ''}`);
      },
      (form) => {
        form.target.addEventListener('change', () => { $('#new-acct-fields', form).hidden = form.target.value !== 'new'; });
      });
  };
  reader.readAsText(file);
}

/* =========================================================================
   Household sync — every device keeps a full copy; changes merge through your worker.
   Data is encrypted here with the household code before it leaves the device.
   ========================================================================= */
const SHARED_KEYS = ['accounts', 'transactions', 'categories', 'budgetOverrides', 'rules', 'goals', 'snapshots', 'recurringIgnored', 'recurringManual', 'categoriesV2', 'reviewMigrated'];
const SHARED_SETTINGS = ['sfAccess', 'proxy', 'autoSyncHours', 'lastSync', 'includeRetirement', 'includeHome', 'pay', 'widget', 'push', 'plaidOn', 'plaidMap', 'notDup'];
const DEVICE_ONLY_WIDGET = ['lastPush', 'lastError'];
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Tiny IndexedDB key/value store — keeps the last-synced copy without using up localStorage.
const idb = (() => {
  let dbp;
  const open = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('tally', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => { const t = db.transaction('kv', mode); const q = fn(t.objectStore('kv')); t.oncomplete = () => res(q.result); t.onerror = () => rej(t.error); });
  };
  return { get: k => run('readonly', s => s.get(k)), set: (k, v) => run('readwrite', s => s.put(v, k)), del: k => run('readwrite', s => s.delete(k)) };
})();

/* ---------- code & crypto ---------- */
function newHouseholdCode() {
  const b = crypto.getRandomValues(new Uint8Array(25));
  const s = Array.from(b, x => B32[x & 31]).join('');
  return s.match(/.{5}/g).join('-');
}
function normCode(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').split('').filter(ch => B32.includes(ch)).join(''); }
const enc = new TextEncoder(), dec = new TextDecoder();
function toB64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); }
function fromB64(b64) { const s = atob(b64); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }
let keyCache = {};
async function cloudKeys(code) {
  const n = normCode(code);
  if (keyCache[n]) return keyCache[n];
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('tally-space|' + n)));
  const space = Array.from(digest, x => x.toString(16).padStart(2, '0')).join('').slice(0, 40);
  const material = await crypto.subtle.importKey('raw', enc.encode(n), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: enc.encode('tally-sync-v1'), iterations: 60000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return (keyCache[n] = { space, key });
}
async function gzip(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
}
async function gunzip(bytes) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}
async function encryptDoc(doc, key) {
  let bytes = enc.encode(JSON.stringify(doc)), gz = false;
  const z = await gzip(bytes); if (z) { bytes = z; gz = true; }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  return { v: 1, gz, iv: toB64(iv), ct: toB64(ct) };
}
async function decryptEnv(env, key) {
  let bytes;
  try { bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, key, fromB64(env.ct))); }
  catch { throw new Error('Couldn’t unlock the household data — check the code'); }
  if (env.gz) bytes = await gunzip(bytes);
  return JSON.parse(dec.decode(bytes));
}

/* ---------- three-way merge ---------- */
function stable(v) {
  if (v === undefined) return '~';
  return JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)) ? Object.keys(x).sort().reduce((o, kk) => (o[kk] = x[kk], o), {}) : x);
}
const same = (a, b) => a === b || stable(a) === stable(b);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function arrayKey(...arrs) {
  for (const a of arrs) if (Array.isArray(a)) { const s = a.find(x => isObj(x)); if (s) return 'id' in s ? 'id' : 'd' in s ? 'd' : null; }
  return null;
}
// base = what both sides last agreed on; local = this device; remote = the cloud copy.
// Whatever changed on only one side wins; if both changed the same field, `pref` decides.
const TXN_USER_FIELDS = new Set(['category', 'note', 'excluded', 'goalId']);
function merge3(b, l, r, pref = 'local', field = '') {
  if (same(l, r)) return l;
  if (same(b, l)) return r;
  if (same(b, r)) return l;
  if (l === undefined || r === undefined) return l === undefined ? r : l; // deleted on one side, edited on the other → keep the edit
  // "Reviewed" only ever goes from no to yes, so a yes on any device wins.
  if (field === 'reviewed' && typeof l === 'boolean' && typeof r === 'boolean') return l || r;
  if (isObj(l) && isObj(r)) {
    const out = {}, bb = isObj(b) ? b : {};
    // Two devices changed the same transaction (or both got it from Plaid on their own):
    // your edits — category, note, exclude, goal — come from whichever device you edited it on last.
    let p = pref;
    if (field === 'transactions' && (l.edited || r.edited) && l.edited !== r.edited) p = (l.edited || 0) > (r.edited || 0) ? 'local' : 'remote';
    for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
      const v = merge3(bb[k], l[k], r[k], TXN_USER_FIELDS.has(k) ? p : pref, k);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (Array.isArray(l) && Array.isArray(r)) {
    const k = arrayKey(l, r, b);
    if (k) {
      const toMap = a => new Map((Array.isArray(a) ? a : []).filter(x => isObj(x) && x[k] != null).map(x => [x[k], x]));
      const B = toMap(b), L = toMap(l), R = toMap(r);
      const ids = [...L.keys(), ...[...R.keys()].filter(x => !L.has(x))];
      const out = [];
      for (const id of ids) { const v = merge3(B.get(id), L.get(id), R.get(id), pref, field); if (v !== undefined) out.push(v); }
      return out;
    }
  }
  if (typeof l === 'number' && typeof r === 'number' && /^(lastSync|balanceDate|promptedThrough|edited)$/.test(field)) return Math.max(l, r);
  return pref === 'remote' ? r : l;
}
function dedupeAccounts(doc) {
  const seen = {}, remap = {};
  doc.accounts = (doc.accounts || []).filter(a => {
    if (!isBankSource(a.source) || !a.extId) return true;
    const k = a.source + ':' + a.extId;
    if (seen[k]) { remap[a.id] = seen[k]; return false; }
    seen[k] = a.id; return true;
  });
  if (Object.keys(remap).length) for (const t of doc.transactions || []) if (remap[t.accountId]) t.accountId = remap[t.accountId];
}

/* ---------- shared document ---------- */
function sharedDoc() {
  const doc = {};
  for (const k of SHARED_KEYS) doc[k] = state[k];
  doc.settings = {};
  for (const k of SHARED_SETTINGS) doc.settings[k] = state.settings[k];
  if (doc.settings.widget) { doc.settings.widget = { ...doc.settings.widget }; for (const k of DEVICE_ONLY_WIDGET) delete doc.settings.widget[k]; }
  return JSON.parse(JSON.stringify(doc));
}
function defaultSharedDoc() {
  const f = freshState(), doc = {};
  for (const k of SHARED_KEYS) doc[k] = f[k];
  doc.settings = {};
  for (const k of SHARED_SETTINGS) doc.settings[k] = f.settings[k];
  if (doc.settings.widget) for (const k of DEVICE_ONLY_WIDGET) delete doc.settings.widget[k];
  return JSON.parse(JSON.stringify(doc));
}
function applySharedDoc(doc) {
  const base = freshState();
  for (const k of SHARED_KEYS) state[k] = doc[k] ?? base[k];
  for (const k of SHARED_SETTINGS) {
    if (k === 'widget') state.settings.widget = { ...base.settings.widget, ...(doc.settings?.widget || {}), lastPush: state.settings.widget?.lastPush ?? null, lastError: state.settings.widget?.lastError ?? null };
    else if (doc.settings && k in doc.settings) state.settings[k] = doc.settings[k];
  }
  sortTxns();
  persist();
}
function persist() { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { toast('Could not save — device storage is full'); } }

/* ---------- syncing ---------- */
let cloudBusy = false, cloudTimer = null;
function cloudReady() { const c = state?.settings?.cloud; return !!(c && c.url && c.code && !state.demo); }
function queueCloudSync(delay = 4000) {
  if (!cloudReady() || ui.applyingRemote) return;
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(() => cloudSync(), delay);
}
async function cloudSync({ join = false, manual = false } = {}) {
  if (!cloudReady()) return false;
  if (cloudBusy) { queueCloudSync(); return false; }
  if ($('#modal').open && !join) { queueCloudSync(5000); return false; } // don't swap data under an open editor
  cloudBusy = true; ui.cloudSyncing = true; renderSyncStatus();
  const c = state.settings.cloud;
  let changed = false;
  try {
    const { space, key } = await cloudKeys(c.code);
    const endpoint = c.url.replace(/\/$/, '') + '/sync/' + space;
    for (let attempt = 0; attempt < 4; attempt++) {
      let res;
      try { res = await fetch(endpoint, { cache: 'no-store' }); }
      catch { throw new Error('Couldn’t reach your worker — check the URL and your connection'); }
      let remote = null, rrev = 0;
      if (res.status === 200) { const env = await res.json(); rrev = env.rev || 0; remote = await decryptEnv(env, key); }
      else if (res.status === 404) { if (join) throw new Error('No household found for that code — check it and try again'); }
      else throw new Error((await res.json().catch(() => ({}))).error || `Worker returned ${res.status}`);

      // A joining device compares against Tally's starting setup, so a default category (or setting) the
      // household removed or changed isn't mistaken for something this device just added.
      const baseStr = join ? null : await idb.get('cloud-base:' + space);
      const base = baseStr ? JSON.parse(baseStr) : (join || !remote ? defaultSharedDoc() : undefined);
      const local = sharedDoc();
      const merged = remote ? merge3(base, local, remote, join ? 'remote' : 'local') : local;
      dedupeAccounts(merged);
      if (!same(merged, local)) { ui.applyingRemote = true; applySharedDoc(merged); ui.applyingRemote = false; changed = true; }

      let rev = rrev;
      if (!remote || !same(merged, remote)) {
        const env = await encryptDoc(merged, key);
        const put = await fetch(endpoint, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Base-Rev': String(rrev) }, body: JSON.stringify(env) });
        if (put.status === 409) continue; // another device saved first — merge again on top of theirs
        if (!put.ok) throw new Error((await put.json().catch(() => ({}))).error || `Worker returned ${put.status}`);
        rev = (await put.json()).rev;
      }
      await idb.set('cloud-base:' + space, JSON.stringify(merged));
      c.rev = rev; c.last = Date.now(); c.error = null;
      persist();
      if (manual) toast(changed ? 'Synced — changes from your other devices are in' : 'Everything’s in sync');
      if (changed) queueWidgetPush();
      return true;
    }
    throw new Error('Another device kept saving at the same time — try again in a moment');
  } catch (e) {
    ui.applyingRemote = false;
    c.error = e.message; persist();
    if (manual) toast(e.message);
    console.warn('Household sync', e);
    return false;
  } finally {
    cloudBusy = false; ui.cloudSyncing = false;
    if (changed || ui.settingsOpen) safeRender(); else renderSyncStatus();
  }
}
// Re-render unless someone is typing in the page — then wait until they leave the field.
function safeRender() {
  const a = document.activeElement;
  if (a && a.closest && a.closest('#view') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) { ui.renderPending = true; renderSyncStatus(); return; }
  render();
}
document.addEventListener('focusout', () => { if (ui.renderPending) { ui.renderPending = false; setTimeout(() => { if (!document.activeElement?.closest?.('#view input, #view textarea, #view select')) render(); else ui.renderPending = true; }, 50); } });

// Accepts "Https://Financeapp.x.workers.dev/summary ", "financeapp.x.workers.dev", etc. → "https://financeapp.x.workers.dev"
function normalizeWorkerUrl(raw) {
  let u = String(raw || '').trim().replace(/\s+/g, '');
  if (!u) return '';
  if (!/^[a-z]+:\/\//i.test(u)) u = 'https://' + u;
  try {
    const p = new URL(u);
    if (p.hostname === 'localhost') return p.origin;
    return 'https://' + p.host.toLowerCase();
  } catch { return ''; }
}
function householdCard() {
  const c = state.settings.cloud || {};
  const on = !!c.code;
  const url = c.url || state.settings.widget?.url || state.settings.proxy || '';
  return `<section class="card" id="household-card">
    <div class="card-head"><h2>🔄 Sync between devices</h2><span class="pill">${on ? (c.error ? '⚠︎ Problem' : c.last ? 'Synced ' + timeAgo(c.last) : 'On') : 'Off'}</span></div>
    ${on ? `
      <p class="faint">Transactions, categories, budgets, goals and your bank connection stay the same on every device that uses this household code.</p>
      ${c.error ? `<div class="note warn">${esc(c.error)}</div>` : ''}
      <label class="field"><span>Household code — enter it on your other devices</span>
        <div class="row"><input class="input code-input" id="hh-code-show" value="${ui.showCode ? esc(c.code) : '•••••-•••••-•••••-•••••-•••••'}" readonly>
        <button class="btn small" style="flex:0 0 auto" data-act="hh-show">${ui.showCode ? 'Hide' : 'Show'}</button><button class="btn small" style="flex:0 0 auto" data-act="hh-copy">Copy</button></div>
      </label>
      <div class="btn-row"><button class="btn primary" data-act="hh-sync">Sync now</button><button class="btn danger" data-act="hh-stop">Stop syncing on this device</button></div>
      <p class="faint" style="margin-top:10px">Keep the code private — anyone with it and your worker address can see your Tally data. It’s encrypted with this code before it leaves your device, so the worker can’t read it.</p>`
    : `
      <p class="faint">Keep your phone, your desktop and your wife’s phone showing the same transactions, categories, budgets and goals. Uses the same Cloudflare Worker as the widget (with its <code>TALLY_KV</code> storage).</p>
      <label class="field"><span>Worker URL</span><input class="input" id="hh-url" type="url" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://financeapp.yourname.workers.dev" value="${esc(url)}"></label>
      <div class="hh-choice">
        <div><b>First device</b><p class="faint">Start a household from the data on this device.</p><button class="btn primary" data-act="hh-start">Start syncing</button></div>
        <div><b>Another device</b><p class="faint">Enter the code from your first device.</p>
          <input class="input code-input" id="hh-join-code" placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX" autocomplete="off" autocapitalize="characters" spellcheck="false">
          <button class="btn" style="margin-top:8px" data-act="hh-join">Join household</button></div>
      </div>`}
  </section>`;
}
async function householdAction(act) {
  const c = (state.settings.cloud ||= { url: '', code: '', rev: 0, last: null, error: null });
  if (act === 'hh-start' || act === 'hh-join') {
    const url = normalizeWorkerUrl($('#hh-url')?.value);
    if (!url || !/\./.test(new URL(url).hostname) && !/localhost/.test(url)) return toast('Paste your worker URL first, e.g. https://financeapp.yourname.workers.dev');
    if ($('#hh-url')) $('#hh-url').value = url;
    let code;
    if (act === 'hh-join') {
      const n = normCode($('#hh-join-code').value);
      if (n.length !== 25) return toast('That code should be 25 letters and numbers');
      code = n.match(/.{5}/g).join('-');
      if (state.accounts.length && !state.demo && !confirmInline('Join this household? Anything already on this device will be merged into it.')) return;
      if (state.demo) clearDemo();
    } else code = newHouseholdCode();
    Object.assign(c, { url, code, rev: 0, last: null, error: null });
    persist(); render();
    const ok = await cloudSync({ join: act === 'hh-join', manual: true });
    if (!ok) { Object.assign(c, { code: '' }); persist(); render(); return; }
    if (act === 'hh-start') { ui.showCode = true; render(); toast('Household started — copy the code to your other devices'); }
    else { ui.settingsOpen = false; ui.tab = 'overview'; render(); maybeAutoSync(); }
  }
  if (act === 'hh-sync') cloudSync({ manual: true });
  if (act === 'hh-show') { ui.showCode = !ui.showCode; render(); }
  if (act === 'hh-copy') { try { await navigator.clipboard.writeText(c.code); toast('Household code copied'); } catch { ui.showCode = true; render(); toast('Select the code and copy it'); } }
  if (act === 'hh-stop') {
    if (!confirmInline('Stop syncing on this device? Your data stays here, it just won’t receive or send changes anymore.')) return;
    try { const { space } = await cloudKeys(c.code); await idb.del('cloud-base:' + space); } catch {}
    Object.assign(c, { code: '', rev: 0, last: null, error: null }); persist(); render();
  }
}

/* =========================================================================
   Copilot import & comparison
   ========================================================================= */
// Copilot's export columns: date, name, amount, status, category, parent category, excluded, type, account, account mask, note, recurring
function copilotCols(headers) {
  const h = headers.map(x => x.toLowerCase().trim());
  const f = (...names) => {
    for (const n of names) { const i = h.indexOf(n); if (i >= 0) return i; }
    for (const n of names) { const i = h.findIndex(x => x.includes(n)); if (i >= 0) return i; }
    return -1;
  };
  return {
    date: f('date'), name: f('name', 'merchant', 'description'), amount: f('amount'), status: f('status'),
    category: f('category'), parent: f('parent category', 'parent'), excluded: f('excluded'), type: f('type'),
    account: f('account'), mask: f('account mask', 'mask'), note: f('note', 'notes'),
  };
}
function isCopilotCSV(headers) {
  const h = headers.map(x => x.toLowerCase().trim());
  return h.includes('category') && h.includes('account') && (h.includes('parent category') || h.includes('excluded'));
}
const normName = s => String(s || '').toLowerCase().replace(/\(.*?\)|[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
function guessTallyAccount(name, mask) {
  const pool = state.accounts;
  if (mask) {
    const m = pool.find(a => new RegExp(`\\b${mask}\\b`).test(`${a.name} ${a.nickname || ''}`));
    if (m) return m.id;
  }
  const n = normName(name);
  const exact = pool.find(a => normName(a.name) === n || normName(a.nickname) === n);
  if (exact) return exact.id;
  const loose = pool.find(a => n && (normName(a.name).includes(n) || n.includes(normName(a.name))) && normName(a.name).length > 3);
  return loose ? loose.id : 'new';
}
function copilotCategoryId(row, created) {
  const type = (row.type || '').toLowerCase(), name = (row.category || '').trim();
  if (/transfer/.test(type) || /^(transfer|internal transfer|credit card payment)s?$/i.test(name)) return 'transfer';
  if (/income/.test(type) || /^(income|paychecks?)$/i.test(name) || /^income$/i.test(row.parent || '')) return 'income';
  let id = 'uncategorized';
  if (name) {
    let c = state.categories.find(x => x.name.toLowerCase() === name.toLowerCase());
    if (!c) {
      const parent = (row.parent || '').trim();
      c = { id: 'c-' + uid(), name, emoji: '🏷️', group: row.excluded ? 'Excluded' : (parent && parent.toLowerCase() !== name.toLowerCase() ? parent : ''), budget: 0, excluded: !!row.excluded };
      state.categories.push(c); created.push(c.name);
    }
    id = c.id;
  }
  return id;
}

function openCopilotImport(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const rows = parseCSV(reader.result);
    if (rows.length < 2) return toast('That file has no rows');
    const col = copilotCols(rows[0]);
    if (col.date < 0 || col.amount < 0) return toast('This doesn’t look like a Copilot export (no date/amount columns)');
    const get = (r, k) => (col[k] >= 0 ? (r[col[k]] || '').trim() : '');
    const recs = rows.slice(1).map(r => ({
      date: parseAnyDate(get(r, 'date')), name: get(r, 'name') || 'Transaction', raw: parseAmount(get(r, 'amount')),
      pending: /pending/i.test(get(r, 'status')), category: get(r, 'category'), parent: get(r, 'parent'),
      excluded: /^(true|yes|1)$/i.test(get(r, 'excluded')), type: get(r, 'type'), account: get(r, 'account') || 'Copilot account',
      mask: get(r, 'mask').replace(/\D/g, ''), note: get(r, 'note'),
    })).filter(r => r.date && !isNaN(r.raw));
    if (!recs.length) return toast('No readable transactions in that file');

    // Copilot may write expenses as positive numbers — pick whichever sign matches Tally's transactions better.
    const score = sign => recs.slice(0, 400).reduce((n, r) => n + (state.transactions.some(t => Math.abs(t.amount - sign * r.raw) < 0.005 && Math.abs(daysBetween(t.date, r.date)) <= 4) ? 1 : 0), 0);
    let sign = -1;
    const sPos = score(1), sNeg = score(-1);
    if (sPos > sNeg) sign = 1;
    else if (sPos === sNeg) {
      const inc = recs.filter(r => /income/i.test(r.type) || /^income$/i.test(r.category));
      if (inc.length && inc.filter(r => r.raw > 0).length > inc.length / 2) sign = 1;
    }

    const accts = {};
    for (const r of recs) { const k = `${r.account}|${r.mask}`; (accts[k] ||= { name: r.account, mask: r.mask, n: 0 }).n++; }
    const accList = Object.entries(accts).sort((a, b) => b[1].n - a[1].n);
    const minD = recs.reduce((m, r) => r.date < m ? r.date : m, recs[0].date), maxD = recs.reduce((m, r) => r.date > m ? r.date : m, recs[0].date);
    const opts = state.accounts.map(a => `<option value="${a.id}">${esc(acctName(a))}</option>`).join('');

    openModal(`
      <h2>Import from Copilot</h2>
      <p class="faint">${recs.length.toLocaleString()} transactions · ${dayLabel(minD)} – ${dayLabel(maxD)} · spending is written as ${sign === -1 ? 'positive' : 'negative'} numbers in this file</p>
      <div class="field"><span>Match Copilot accounts to Tally</span>
        <div class="cp-accts">${accList.map(([k, a], i) => {
          const guess = guessTallyAccount(a.name, a.mask);
          return `<div class="cp-acct"><div><b>${esc(a.name)}</b>${a.mask ? ` <span class="faint">••${esc(a.mask)}</span>` : ''}<div class="faint">${a.n} transactions</div></div>
            <select class="input" name="acct-${i}" data-key="${esc(k)}">${opts.replace(`value="${guess}"`, `value="${guess}" selected`)}<option value="new" ${guess === 'new' ? 'selected' : ''}>＋ New account</option><option value="skip">Skip</option></select></div>`;
        }).join('')}</div>
      </div>
      <label class="check"><input type="checkbox" name="useCats" checked> Use Copilot’s categories on matching transactions</label>
      <label class="check"><input type="checkbox" name="addMissing" checked> Add transactions Tally doesn’t have (e.g. history older than 60 days)</label>
      <label class="check"><input type="checkbox" name="markReviewed" checked> Mark matched transactions as reviewed</label>
      <div class="modal-actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Import & compare</button></div>`,
      form => {
        const map = {};
        $$('select[data-key]', form).forEach(s => map[s.dataset.key] = s.value);
        const f = Object.fromEntries(new FormData(form));
        if (state.demo) { toast('Load your real accounts before importing from Copilot'); return; }
        const report = runCopilotImport(recs, sign, map, { useCats: !!f.useCats, addMissing: !!f.addMissing, markReviewed: !!f.markReviewed });
        sortTxns(); takeSnapshot(); save(); render();
        setTimeout(() => showCopilotReport(report), 50);
      });
  };
  reader.readAsText(file);
}

function runCopilotImport(recs, sign, map, opt) {
  const created = [], newAccts = {};
  const res = { matched: 0, recategorized: 0, added: 0, skipped: 0, created, rows: [], accountIds: new Set() };
  const used = new Set();
  const byAcct = {};
  for (const t of state.transactions) (byAcct[t.accountId] ||= []).push(t);
  for (const r of [...recs].sort((a, b) => a.date.localeCompare(b.date))) {
    const key = `${r.account}|${r.mask}`;
    let target = map[key];
    if (!target || target === 'skip') { res.skipped++; continue; }
    if (target === 'new') {
      if (!newAccts[key]) {
        const a = { id: uid(), source: 'csv', name: r.mask ? `${r.account} (${r.mask})` : r.account, org: '', type: guessType(r.account, '', 0), balance: 0, hidden: false, balanceDate: Date.now() };
        state.accounts.push(a); newAccts[key] = a.id;
      }
      target = newAccts[key]; map[key] = target;
    }
    res.accountIds.add(target);
    const amount = round2(sign * r.raw);
    const catId = copilotCategoryId(r, created);
    const exTxn = r.excluded && !isExcluded(catId); // excluded on its own in Copilot
    res.rows.push({ accountId: target, date: r.date, amount, category: catId, excluded: exTxn });
    const pool = (byAcct[target] ||= []);
    let best = null, bestD = 99;
    for (const t of pool) {
      if (used.has(t.id) || Math.abs(t.amount - amount) >= 0.005) continue;
      const d = Math.abs(daysBetween(t.date, r.date));
      if (d <= 4 && d < bestD) { best = t; bestD = d; }
    }
    if (best) {
      used.add(best.id); res.matched++;
      if (opt.useCats && (best.category !== catId || !!best.excluded !== exTxn)) { best.category = catId; if (exTxn) best.excluded = true; else delete best.excluded; res.recategorized++; }
      if (opt.markReviewed) best.reviewed = true;
      touch(best);
      if (r.note && !best.note) best.note = r.note;
    } else if (opt.addMissing) {
      const t = { id: 'cp:' + uid(), accountId: target, source: 'copilot', date: r.date, amount, desc: r.name, pending: r.pending, note: r.note, category: catId, reviewed: true };
      if (exTxn) t.excluded = true;
      state.transactions.push(t); pool.push(t); used.add(t.id); res.added++;
    }
  }
  // Tally transactions in the same accounts and dates that Copilot doesn't have.
  const dates = res.rows.map(x => x.date).sort();
  res.from = dates[0]; res.to = dates[dates.length - 1];
  res.tallyOnly = state.transactions.filter(t => res.accountIds.has(t.accountId) && !used.has(t.id) && !t.pending && t.date >= res.from && t.date <= res.to);
  return res;
}

function showCopilotReport(res) {
  // Compare budget spending month by month, using Copilot's rows (as mapped) vs Tally's own totals.
  const isSpend = (accountId, category) => { const a = acct(accountId); return a && !a.hidden && SPENDING_TYPES.has(a.type) && !['income', 'transfer'].includes(category) && !isExcluded(category); };
  const months = [...new Set(res.rows.map(r => r.date.slice(0, 7)))].sort().reverse().slice(0, 6);
  const cp = {}, cpCat = {};
  for (const r of res.rows) {
    if (r.amount >= 0 || r.excluded || !isSpend(r.accountId, r.category)) continue;
    const m = r.date.slice(0, 7);
    cp[m] = (cp[m] || 0) - r.amount;
    ((cpCat[m] ||= {})[r.category] = (cpCat[m][r.category] || 0) - r.amount);
  }
  const tallyMonth = m => {
    const byCat = {};
    for (const t of state.transactions) {
      if (!t.date.startsWith(m) || !res.accountIds.has(t.accountId) || !isSpend(t.accountId, t.category) || t.goalId || t.excluded || t.amount >= 0) continue;
      byCat[t.category] = (byCat[t.category] || 0) - t.amount;
    }
    return byCat;
  };
  const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
  const latest = months[0];
  const tLatest = latest ? tallyMonth(latest) : {};
  const catDiffs = latest ? [...new Set([...Object.keys(cpCat[latest] || {}), ...Object.keys(tLatest)])]
    .map(id => ({ id, c: (cpCat[latest] || {})[id] || 0, t: tLatest[id] || 0 })).filter(x => Math.abs(x.c - x.t) >= 1).sort((a, b) => Math.abs(b.c - b.t) - Math.abs(a.c - a.t)) : [];
  const diffCell = d => Math.abs(d) < 1 ? '<span class="pos">✓</span>' : `<span class="${d > 0 ? 'neg' : 'pos'}">${d > 0 ? '+' : '−'}${money(Math.abs(d), { cents: false }).replace('−', '')}</span>`;
  openModal(`
    <h2>Copilot vs Tally</h2>
    <div class="budget-summary" style="margin-bottom:14px">
      <div><div class="k">Matched</div><div class="v num">${res.matched.toLocaleString()}</div></div>
      <div><div class="k">Added to Tally</div><div class="v num">${res.added.toLocaleString()}</div></div>
      <div><div class="k">Recategorized</div><div class="v num">${res.recategorized.toLocaleString()}</div></div>
    </div>
    ${res.created.length ? `<p class="faint">New categories from Copilot: ${res.created.map(esc).join(', ')} — set their budgets on the Budget page.</p>` : ''}
    ${res.skipped ? `<p class="faint">${res.skipped} transactions skipped (accounts you chose to skip).</p>` : ''}
    <div class="field"><span>Budget spending by month</span>
      <table class="cmp"><thead><tr><th>Month</th><th>Copilot</th><th>Tally</th><th>Diff</th></tr></thead><tbody>
      ${months.map(m => { const c = cp[m] || 0, t = sum(tallyMonth(m)); return `<tr><td>${monthLabel(m)}</td><td class="num">${money(c, { cents: false })}</td><td class="num">${money(t, { cents: false })}</td><td class="num">${diffCell(t - c)}</td></tr>`; }).join('')}
      </tbody></table>
    </div>
    ${latest ? `<div class="field"><span>${monthLabel(latest)} by category ${catDiffs.length ? '' : '— everything lines up ✓'}</span>
      ${catDiffs.length ? `<table class="cmp"><thead><tr><th>Category</th><th>Copilot</th><th>Tally</th><th>Diff</th></tr></thead><tbody>
        ${catDiffs.slice(0, 12).map(x => `<tr><td>${cat(x.id).emoji} ${esc(cat(x.id).name)}</td><td class="num">${money(x.c, { cents: false })}</td><td class="num">${money(x.t, { cents: false })}</td><td class="num">${diffCell(x.t - x.c)}</td></tr>`).join('')}
      </tbody></table>` : ''}</div>` : ''}
    ${res.tallyOnly.length ? `<div class="field"><span>In Tally but not in Copilot (${res.tallyOnly.length}) — usually duplicates or charges Copilot hid</span>
      <div class="txn-list">${res.tallyOnly.slice(0, 15).map(txnRow).join('')}</div></div>` : '<p class="faint">Every Tally transaction in that period was found in Copilot.</p>'}
    <div class="modal-actions"><button class="btn primary" value="cancel">Done</button></div>`,
    null,
    form => form.addEventListener('click', e => { const r = e.target.closest('.txn'); if (r) { e.preventDefault(); $('#modal').close(); editTxn(r.dataset.id); } }));
}

/* =========================================================================
   Demo data
   ========================================================================= */
function loadDemo() {
  state = freshState();
  state.demo = true;
  const A = (name, org, type, balance) => ({ id: uid(), source: 'demo', name, org, type, balance, hidden: false, balanceDate: Date.now() });
  const chk = A('Checking', 'LOC Credit Union', 'checking', 6284.17);
  const sav = A('Savings', 'LOC Credit Union', 'savings', 14820.55);
  const amex = A('Blue Cash Preferred', 'American Express', 'credit', -1186.42);
  const apple = A('Apple Card', 'Apple', 'credit', -642.08);
  const costco = A('Costco Anywhere Visa', 'Citi', 'credit', -418.9);
  const k401 = A('401(k)', 'Retirement plan', 'retirement', 148312.4);
  const roth = A('Roth IRA', 'Retirement plan', 'retirement', 41987.15);
  state.accounts = [chk, sav, amex, apple, costco, k401, roth];

  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = arr => arr[Math.floor(rnd() * arr.length)];
  const T = (daysAgo, a, desc, amount, pending = false) => {
    const d = new Date(); d.setDate(d.getDate() - daysAgo);
    const t = { id: 'demo:' + uid(), accountId: a.id, source: 'demo', date: isoDate(d), amount: round2(amount), desc, pending, note: '' };
    t.category = autoCategory(t, a);
    t.reviewed = daysAgo > 4;
    state.transactions.push(t);
  };
  const eat = ['Starbucks', 'Chipotle', 'Panera Bread', 'Culver’s', 'Jet’s Pizza', 'Tim Hortons', 'Sushi Bistro', 'DoorDash'];
  const groc = ['Meijer', 'Kroger', 'Aldi', 'Trader Joe’s', 'Costco Whse #0389'];
  const shop = ['Amazon.com', 'Target', 'Etsy', 'Best Buy', 'Old Navy'];
  for (let d = 0; d < 75; d++) {
    if (rnd() < .55) T(d, pick([amex, apple, chk]), pick(eat), -(8 + rnd() * 42), d < 2 && rnd() < .5);
    if (d % 4 === 1) T(d, pick([costco, amex]), pick(groc), -(45 + rnd() * 150), d < 2);
    if (d % 6 === 3) T(d, costco, pick(['Costco Gas #0389', 'Speedway', 'Shell Oil']), -(35 + rnd() * 25));
    if (rnd() < .18) T(d, pick([apple, amex]), pick(shop), -(12 + rnd() * 110));
    if (rnd() < .05) T(d, apple, pick(['AMC Theatres', 'Steam Games', 'Ticketmaster']), -(15 + rnd() * 60));
    if (rnd() < .04) T(d, chk, pick(['CVS Pharmacy', 'Walgreens']), -(9 + rnd() * 30));
  }
  const today = new Date();
  for (let m = 0; m < 3; m++) {
    const first = new Date(today.getFullYear(), today.getMonth() - m, 1);
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const ago = dd => Math.round((midnight - new Date(first.getFullYear(), first.getMonth(), dd)) / 86400000);
    const ifPast = (dd, fn) => { const a = ago(dd); if (a >= 0) fn(a); };
    ifPast(1, a => T(a, chk, 'Mr. Cooper Mortgage', -1842.33));
    ifPast(15, a => T(a, chk, 'Payroll Direct Dep ACME CORP', 3412.88));
    ifPast(28, a => T(a, chk, 'Payroll Direct Dep ACME CORP', 3412.88));
    ifPast(9, a => T(a, chk, 'DTE Energy', -(140 + rnd() * 60)));
    ifPast(11, a => T(a, chk, 'Consumers Energy', -(60 + rnd() * 40)));
    ifPast(12, a => T(a, chk, 'Xfinity Internet', -79.99));
    ifPast(14, a => T(a, chk, 'Verizon Wireless', -62.5));
    ifPast(5, a => T(a, chk, 'Progressive Insurance', -164.2));
    ifPast(3, a => T(a, apple, 'Netflix.com', -15.49));
    ifPast(7, a => T(a, apple, 'Spotify USA', -11.99));
    ifPast(18, a => { T(a, chk, 'AMEX EPAYMENT ACH PMT', -1250); T(a, amex, 'Payment Received - Thank You', 1250); });
    ifPast(20, a => { T(a, chk, 'APPLECARD GSBANK PAYMENT', -700); T(a, apple, 'ACH Deposit Internet Transfer', 700); });
    ifPast(22, a => { T(a, chk, 'CITI CARD ONLINE PAYMENT', -520); T(a, costco, 'Online Payment, Thank You', 520); });
    ifPast(16, a => { T(a, chk, 'Transfer to Share 01', -500); T(a, sav, 'Transfer from Share 00', 500); });
  }
  sortTxns();

  // A year of net-worth history with a gentle market wobble.
  for (let i = 365; i >= 1; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const p = 1 - i / 365;
    const wob = Math.sin(i / 23) * 2400 + Math.sin(i / 7) * 600;
    const retire = 162000 + p * 28300 + wob;
    const cash = 17500 + p * 3600 + Math.sin(i / 15) * 900;
    const debt = 1900 + Math.sin(i / 11) * 500;
    state.snapshots.push({ d: isoDate(d), nw: round2(cash + retire - debt), cash: round2(cash), retire: round2(retire), invest: 0, other: 0, debt: round2(debt) });
  }
  takeSnapshot();

  const g = (emoji, name, target, saved, months, contribs) => ({
    id: uid(), emoji, name, target, start: saved,
    due: (() => { const d = new Date(); d.setMonth(d.getMonth() + months); return isoDate(d); })(),
    contributions: contribs.map(([daysAgo, amt]) => { const d = new Date(); d.setDate(d.getDate() - daysAgo); return { id: uid(), date: isoDate(d), amount: amt }; }),
  });
  state.goals = [
    g('🛟', 'Emergency fund', 20000, 12000, 10, [[40, 500], [10, 500]]),
    g('🏝️', 'Philippines trip', 6000, 1500, 14, [[35, 300], [5, 300]]),
    g('🚗', 'Next car down payment', 8000, 2200, 24, [[20, 250]]),
  ];
  save(); render();
  toast('Sample data loaded');
}
function clearDemo(keepAccount) {
  if (!state.demo) return;
  const settings = state.settings;
  const keep = keepAccount ? [keepAccount] : [];
  state = { ...freshState(), settings, accounts: keep };
  state.demo = false;
}

/* =========================================================================
   Rendering
   ========================================================================= */
const TITLES = { overview: 'Overview', transactions: 'Transactions', budget: 'Budget', goals: 'Goals' };

function render() {
  if (!state) { renderWelcome(); return; }
  document.body.classList.toggle('privacy', !!state.settings.privacy);
  $$('.tabbar button').forEach(b => b.classList.toggle('active', !ui.settingsOpen && b.dataset.tab === ui.tab));
  $('#page-title').textContent = ui.settingsOpen ? 'Accounts & settings' : TITLES[ui.tab];
  document.body.classList.toggle('wide', !ui.settingsOpen && ui.tab === 'overview');
  const view = $('#view');
  const demoBanner = state.demo ? `<div class="note warn">You’re looking at sample data. <button class="link-btn" data-act="open-settings">Connect your accounts</button> to replace it.</div>` : '';
  if (ui.settingsOpen) view.innerHTML = renderSettings();
  else if (MINI) { view.innerHTML = demoBanner + renderMini(); $('#page-title').textContent = 'Tally'; }
  else view.innerHTML = demoBanner + ({ overview: renderOverview, transactions: renderTransactions, budget: renderBudget, goals: renderGoals }[ui.tab])();
  renderSyncStatus();
}
/* ---------- Mini (tray flyout) view ---------- */
function renderMini() {
  if (!state.accounts.length) return emptyAccounts();
  const goals = state.goals.map(g => {
    const saved = goalSaved(g), pct = g.target ? Math.max(0, Math.min(1, saved / g.target)) : 0;
    return `<div class="mg-row" data-act="goto" data-tab="goals">
      <span>${esc(g.emoji || '🎯')} ${esc(g.name)}</span>
      <span class="num faint">${money(saved, { cents: false })} / ${money(g.target, { cents: false })}</span>
      <span class="tr-bar mg-bar"><i style="width:${pct * 100}%;background:var(--accent)"></i></span>
    </div>`;
  }).join('');
  return `<div class="mini-stack">
    ${spendingCard()}
    ${reviewCard()}
    ${netWorthCard()}
    ${recurringCard()}
    ${state.goals.length ? `<section class="card ov-card"><div class="ov-head"><h2>Goals</h2><button class="card-link" data-act="goto" data-tab="goals">Open ›</button></div>${goals}</section>` : ''}
  </div>`;
}
// From the flyout, links to other sections open the full app in its own window.
function openFull(tab = 'overview') {
  if (HOST) { hostSend('full:' + (tab || 'overview')); return; }
  const url = location.pathname + (tab ? '#' + tab : '');
  window.open(url, 'tally-full', 'width=1280,height=900');
}

function renderMiniStatus() {
  const el = $('#mini-status'); if (!el) return;
  $('#mini-sync')?.classList.toggle('spinning', !!(ui.syncing || ui.cloudSyncing));
  if (!state) { el.innerHTML = '<i class="dot off"></i>Not set up yet'; return; }
  const c = state.settings.cloud || {};
  const last = Math.max(c.last || 0, bankSyncedAt());
  const err = c.error || bankError();
  const review = state.accounts.length ? reviewQueue().length : 0;
  el.innerHTML = ui.syncing || ui.cloudSyncing ? '<i class="dot busy"></i>Syncing…'
    : `<i class="dot ${err ? 'warn' : last ? '' : 'off'}"></i>${err ? 'Sync problem' : last ? 'Synced ' + timeAgo(last) : 'Not synced yet'}${review ? ` · ${review} to review` : ''}`;
}
function renderSyncStatus() {
  renderMiniStatus();
  const el = $('#sync-status'), btn = $('#btn-sync');
  btn.classList.toggle('spinning', ui.syncing);
  if (state && ui.cloudSyncing) { el.textContent = 'Syncing…'; return; }
  if (!state || (!state.settings.sfAccess && !plaidReady())) { el.textContent = ''; return; }
  el.textContent = ui.syncing ? 'Syncing…' : (bankError() ? '⚠︎ ' : '') + (bankSyncedAt() ? timeAgo(bankSyncedAt()) : '');
}

function renderWelcome() {
  $('#page-title').textContent = 'Tally';
  $('#view').innerHTML = `
    <div class="welcome">
      <span class="brand-mark"></span>
      <h2>Your money, in one place</h2>
      <p>Connect LOC Credit Union, your cards and retirement accounts through SimpleFIN Bridge, or import CSV statements. Everything stays on this device.</p>
      <div class="btn-row">
        <button class="btn primary" data-act="start-connect">Connect accounts</button>
        <button class="btn" data-act="start-demo">Explore with sample data</button>
      </div>
      <p style="margin-top:18px"><button class="link-btn" data-act="start-join">Already using Tally on another device? Join your household</button></p>
    </div>`;
}

/* ---------- Overview ---------- */
function daysInMonth(d = new Date()) { return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); }
function addDaysISO(iso, n) { const d = parseISO(iso); d.setDate(d.getDate() + n); return isoDate(d); }
function daysBetween(a, b) { return Math.round((parseISO(b) - parseISO(a)) / 86400000); }
function median(arr) { const s = [...arr].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function catHue(id) {
  const fixed = { mortgage: 28, utilities: 45, phone: 190, insurance: 210, groceries: 95, 'eating-out': 18, gas: 0, household: 160,
    shopping: 330, subscriptions: 285, entertainment: 260, health: 350, travel: 200, gifts: 350, misc: 220, income: 140, transfer: 215, uncategorized: 220,
    pets: 30, transportation: 190, work: 25, eop: 150 };
  if (fixed[id] != null) return fixed[id];
  let h = 0; for (const ch of String(id)) h = (h * 37 + ch.charCodeAt(0)) % 360; return h;
}
function catPill(id) {
  const c = cat(id), h = catHue(id);
  return `<span class="cat-pill" style="--h:${h}">${c.emoji} ${esc(c.name)}</span>`;
}

// Cumulative budgeted spending by day for a month.
function spendingByDay(month) {
  const days = daysInMonth(parseISO(month + '-01'));
  const daily = new Array(days + 1).fill(0);
  for (const t of monthTxns(month)) {
    if (t.amount >= 0 || t.excluded || t.category === 'transfer' || t.category === 'income' || isExcluded(t.category) || (t.goalId && goalById(t.goalId))) continue;
    daily[+t.date.slice(8, 10)] -= t.amount;
  }
  const cum = [0]; for (let d = 1; d <= days; d++) cum[d] = cum[d - 1] + daily[d];
  return { days, cum };
}

// This month's recurring bills that count toward the budget: already paid (actual day/amount) and still expected.
function ordinal(n) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
function billPlan(month) {
  const start = month + '-01', days = daysInMonth(parseISO(start)), end = `${month}-${pad(days)}`;
  const todayISO = isoDate(new Date());
  const isBudget = id => !['transfer', 'income'].includes(id) && !isExcluded(id);
  const paid = [], upcoming = [];
  const txns = monthTxns(month).filter(t => t.amount < 0 && !t.excluded && isBudget(t.category) && !(t.goalId && goalById(t.goalId)));
  const todayDay = new Date().getDate();
  // 1) Categories you've given a due day (e.g. Mortgage on the 1st): expect the budgeted amount that day.
  const dueCats = budgetCategories().filter(c => c.dueDay > 0);
  for (const c of dueCats) {
    const budget = budgetFor(c.id, month), day = Math.min(c.dueDay, days);
    const paidAmt = txns.filter(t => t.category === c.id).reduce((s, t) => s - t.amount, 0);
    if (paidAmt > 0) paid.push({ day, amount: paidAmt, name: c.name, emoji: c.emoji });
    if (paidAmt < budget * 0.5 && budget - paidAmt > 0) upcoming.push({ day, amount: budget - paidAmt, name: c.name, emoji: c.emoji, overdue: day < todayDay });
  }
  const dueSet = new Set(dueCats.map(c => c.id));
  // 2) Bills Tally spotted repeating, in other categories.
  for (const r of detectRecurring()) {
    if (!isBudget(r.category) || dueSet.has(r.category)) continue;
    for (const t of txns) if (merchantKey(t.desc) === r.key) paid.push({ day: +t.date.slice(8, 10), amount: -t.amount, name: r.name, emoji: cat(r.category).emoji });
    // Expected dates this month after the last payment seen.
    let d = r.next, guard = 0;
    const stepOnce = iso => {
      if (typeof r.step === 'number') return addDaysISO(iso, r.step);
      const x = parseISO(iso); x.setMonth(x.getMonth() + (r.step === 'm' ? 1 : r.step === 'q' ? 3 : 12)); return isoDate(x);
    };
    if (d < start) d = todayISO; // missed earlier — still expected this month
    while (d <= end && guard++ < 10) {
      if (d >= start) upcoming.push({ day: +d.slice(8, 10), amount: r.amount, name: r.name, emoji: cat(r.category).emoji, overdue: d < todayISO });
      d = stepOnce(d);
    }
  }
  return { paid, upcoming, days };
}

function spendingCard() {
  const month = monthKey(new Date()), today = new Date().getDate();
  const budgeted = state.categories.reduce((s, c) => s + budgetFor(c.id, month), 0);
  const { days, cum } = spendingByDay(month);
  const spent = cum[today];
  const left = budgeted - spent;
  const { paid, upcoming } = billPlan(month);
  const bills = [...paid, ...upcoming];
  const billsTotal = bills.reduce((s, b) => s + b.amount, 0);
  const billsPaid = paid.reduce((s, b) => s + b.amount, 0);
  const billsDue = upcoming.reduce((s, b) => s + b.amount, 0);
  const billsOn = d => bills.filter(b => b.day === d).reduce((s, b) => s + b.amount, 0);

  // Budget pace: each bill lands on its due day; the rest of the budget is spread evenly over the month.
  const flexBudget = Math.max(0, budgeted - billsTotal);
  const pace = [0]; for (let d = 1; d <= days; d++) pace[d] = pace[d - 1] + flexBudget / days + billsOn(d);
  // What's left for everyday spending, per day, after setting aside the bills still to come.
  const daysLeft = days - today + 1;
  const perDay = (left - billsDue) / daysLeft;
  // Bills that are due but haven't posted yet don't count as being "under".
  const lateDue = upcoming.filter(b => b.overdue || b.day <= today).reduce((s, b) => s + b.amount, 0);
  const vsPace = pace[today] - lateDue - spent;

  const maxY = Math.max(budgeted, spent, 1) * 1.08;
  const W = 600, H = 190, X = d => d / days * W, Y = v => H - 6 - v / maxY * (H - 16);
  let pacePath = `M0,${Y(0).toFixed(1)}`;
  for (let d = 1; d <= days; d++) {
    // Draw bills as a jump at the start of their day, then the even slope through the day.
    const before = pace[d - 1], jump = billsOn(d);
    if (jump) pacePath += `L${X(d - 1).toFixed(1)},${Y(before + jump).toFixed(1)}`;
    pacePath += `L${X(d).toFixed(1)},${Y(pace[d]).toFixed(1)}`;
  }
  let segs = '';
  for (let d = 1; d <= today; d++) {
    const notIn = upcoming.filter(b => b.day <= d && b.day <= today).reduce((x, b) => x + b.amount, 0); // late bills don't count as savings
    const r = cum[d] / Math.max(1, pace[d] - notIn);
    const col = r <= 1 ? 'var(--good)' : r <= 1.12 ? 'var(--warn)' : 'var(--bad)';
    segs += `<line x1="${X(d - 1)}" y1="${Y(cum[d - 1])}" x2="${X(d)}" y2="${Y(cum[d])}" stroke="${col}" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linecap="round"/>`;
  }
  const dotX = X(today) / W * 100, dotY = Y(spent) / H * 100;
  const billMarks = bills.map(b => {
    const isPaid = paid.includes(b);
    return `<span class="bill-mark ${isPaid ? 'paid' : ''}" style="left:${X(b.day - 0.5) / W * 100}%" title="${esc(b.name)} · ${money(b.amount, { cents: false })} · ${isPaid ? 'paid' : b.overdue ? 'expected the ' + ordinal(b.day) + ' — not in yet' : 'due the ' + ordinal(b.day)}">${b.emoji}</span>`;
  }).join('');
  const monthName = new Date().toLocaleDateString('en-US', { month: 'long' });
  const late = upcoming.filter(b => b.overdue);
  return `<section class="card ov-card" style="order:1">
    <div class="ov-head"><h2>Monthly spending</h2><button class="card-link" data-act="goto" data-tab="transactions">Transactions ›</button></div>
    <div class="ov-center">
      <div class="ov-big num ${left < 0 ? 'neg' : ''}">${money(Math.abs(left), { cents: false })} ${left < 0 ? 'over' : 'left'}</div>
      <div class="per-day num ${perDay < 0 ? 'neg' : 'pos'}">${perDay < 0 ? `${money(-perDay * daysLeft, { cents: false })} short for the bills still due` : `${money(perDay, { cents: false })}/day for the rest of ${monthName}`}</div>
      <div class="ov-sub num">${money(spent, { cents: false })} spent of ${money(budgeted, { cents: false })}${billsDue ? ` · ${money(billsDue, { cents: false })} in bills still to come` : ''}</div>
    </div>
    <div class="chart" style="height:${H}px">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <path d="${pacePath}" fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-dasharray="6 5" vector-effect="non-scaling-stroke"/>
        ${segs}
      </svg>
      <span class="chart-dot" style="left:${dotX}%;top:${dotY}%;--c:${vsPace >= 0 ? 'var(--good)' : 'var(--bad)'}"></span>
      <span class="chart-tag num ${dotX > 55 ? 'flip' : ''} ${dotY > 65 ? 'up' : ''}" style="left:${dotX}%;top:${dotY}%;background:${vsPace >= 0 ? 'var(--good)' : 'var(--bad)'}">${money(Math.abs(vsPace), { cents: false })} ${vsPace >= 0 ? 'under' : 'over'}</span>
      <div class="bill-row">${billMarks}</div>
    </div>
    <div class="chart-legend">
      <span><i class="lg-solid"></i>Spent</span>
      <span><i class="lg-dash"></i>Budget pace (bills on their due days)</span>
    </div>
    <div class="faint pace-note">
      ${bills.length ? `Bills this month: <b class="num">${money(billsPaid, { cents: false })}</b> paid${billsDue ? ` · <b class="num">${money(billsDue, { cents: false })}</b> to come` : ''}.` : ''}
      ${late.length ? `<br>⚠︎ Not in yet: ${late.map(b => `${b.emoji} ${esc(b.name)} (due the ${ordinal(b.day)})`).join(', ')} — if it was paid as a transfer, set its category.` : ''}
      <br><button class="link-btn" data-act="goto" data-tab="budget">Set due days for fixed bills</button> on the Budget page (tap a category).
    </div>
  </section>`;
}

const NW_RANGES = { '1W': 7, '1M': 30, '3M': 91, YTD: null, '1Y': 365, ALL: 1e5 };
function nwPoint(s) {
  const inc = state.settings;
  const assets = (s.cash || 0) + (s.invest || 0) + (s.other || 0) + (inc.includeRetirement ? (s.retire || 0) : 0) + (inc.includeHome ? (s.home || 0) : 0);
  const debt = (s.debt || 0) + (inc.includeHome ? (s.homeDebt || 0) : 0);
  return { assets, debt, nw: assets - debt };
}
function pctChange(from, to) {
  if (!from) return null;
  const p = (to - from) / Math.abs(from) * 100;
  return Math.max(-999, Math.min(999, p));
}
function changeBadge(p, goodWhenUp) {
  if (p == null || !isFinite(p)) return '';
  const up = p >= 0, good = up === goodWhenUp;
  return `<span class="chg ${good ? 'good' : 'bad'}">${up ? '↗' : '↘'} ${Math.abs(p).toFixed(p >= 100 || p <= -100 ? 0 : 1)}%</span>`;
}
function netWorthCard() {
  const t = totals();
  const nowPt = nwPoint({ cash: t.cash, invest: t.invest, other: t.other, retire: t.retire, debt: t.debt, home: t.home, homeDebt: t.homeDebt });
  let days = NW_RANGES[ui.range] ?? 91;
  if (ui.range === 'YTD') days = Math.ceil((Date.now() - new Date(new Date().getFullYear(), 0, 1)) / 86400000);
  const cutoff = isoDate(new Date(Date.now() - days * 86400000)), todayISO = isoDate(new Date());
  const pts = state.snapshots.filter(s => s.d >= cutoff && s.d < todayISO).map(nwPoint).concat([nowPt]);
  const first = pts[0];
  const W = 600, H = 150;
  let chart = '<div class="faint" style="text-align:center;padding:50px 0">History builds up as Tally syncs each day</div>';
  if (pts.length > 1) {
    const vals = pts.map(p => p.nw), lo = Math.min(...vals), hi = Math.max(...vals);
    const pad = Math.max((hi - lo) * 0.15, Math.abs(hi) * 0.03, 1), min = lo - pad, span = hi + pad - min;
    const xy = vals.map((v, i) => [i / (vals.length - 1) * W, H - 8 - (v - min) / span * (H - 20)]);
    const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const last = xy[xy.length - 1];
    chart = `<div class="chart" style="height:${H}px"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <defs><linearGradient id="nwg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--good)" stop-opacity=".28"/><stop offset="1" stop-color="var(--good)" stop-opacity="0"/></linearGradient></defs>
      <path d="${d}L${W},${H}L0,${H}Z" fill="url(#nwg)" stroke="none"/>
      <path d="${d}" fill="none" stroke="var(--good)" stroke-width="2.5" vector-effect="non-scaling-stroke"/></svg>
      <span class="chart-dot" style="left:${last[0] / W * 100}%;top:${last[1] / H * 100}%;--c:var(--good)"></span></div>`;
  }
  return `<section class="card ov-card" style="order:2">
    <div class="ov-head"><h2>Net worth</h2><button class="card-link" data-act="scroll-accounts">Accounts ›</button></div>
    <div class="ov-center"><div class="ov-big num">${money(t.nw, { cents: false })}</div>
      <div class="ov-sub">${changeBadge(pctChange(first?.nw, t.nw), true)} <span class="faint">${ui.range === 'ALL' ? 'all time' : ui.range === 'YTD' ? 'this year' : 'past ' + ui.range}</span></div></div>
    <div class="nw-split">
      <div><div class="k">Assets</div><div class="v num">${money(nowPt.assets, { cents: false })}</div>${changeBadge(pctChange(first?.assets, nowPt.assets), true)}</div>
      <div><div class="k">Debts</div><div class="v num">${money(nowPt.debt, { cents: false })}</div>${changeBadge(pctChange(first?.debt, nowPt.debt), false)}</div>
    </div>
    ${chart}
    <div class="range-tabs center">${Object.keys(NW_RANGES).map(r => `<button data-range="${r}" class="${ui.range === r ? 'active' : ''}">${r}</button>`).join('')}</div>
    ${t.retire > 0 ? `<div class="retire-toggle"><span class="faint">${state.settings.includeRetirement ? 'Includes' : 'Not including'} retirement <b class="num">${money(t.retire, { cents: false })}</b></span><button class="btn small" data-act="toggle-retire">${state.settings.includeRetirement ? 'Leave out' : 'Include'}</button></div>` : ''}
    ${t.home > 0 || t.homeDebt > 0 ? `<div class="retire-toggle"><span class="faint">${state.settings.includeHome ? 'Includes' : 'Not including'} home ${t.homeDebt ? 'equity' : 'value'} <b class="num">${money(t.equity, { cents: false })}</b></span><button class="btn small" data-act="toggle-home">${state.settings.includeHome ? 'Leave out' : 'Include'}</button></div>` : ''}
  </section>`;
}

const REVIEW_PAGE = 5;
function reviewQueue() {
  return state.transactions.filter(t => !t.reviewed && acct(t.accountId) && !acct(t.accountId).hidden);
}
function reviewCard() {
  const q = reviewQueue();
  const pages = Math.max(1, Math.ceil(q.length / REVIEW_PAGE));
  ui.reviewPage = Math.min(ui.reviewPage || 0, pages - 1);
  const page = q.slice(ui.reviewPage * REVIEW_PAGE, ui.reviewPage * REVIEW_PAGE + REVIEW_PAGE);
  let body = '', day = null;
  for (const t of page) {
    if (t.date !== day) { day = t.date; body += `<div class="rv-day">${parseISO(t.date).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}</div>`; }
    body += `<div class="rv-row">
      <button class="rv-check" data-act="review-one" data-id="${esc(t.id)}" aria-label="Mark reviewed"></button>
      <div class="rv-main" data-act="edit-txn" data-id="${esc(t.id)}">
        <span class="rv-name">${esc(prettyDesc(t.desc))}</span><span class="rv-acct">${esc(acctName(acct(t.accountId)))}${t.pending ? ' · pending' : ''}</span>
      </div>
      <span class="rv-pill" data-act="edit-txn" data-id="${esc(t.id)}">${catPill(t.category)}</span>
      <span class="rv-amt num ${t.amount > 0 ? 'pos' : ''}">${money(t.amount)}</span><span class="new-dot"></span>
    </div>`;
  }
  return `<section class="card ov-card" style="order:3">
    <div class="ov-head"><h2>Transactions to review</h2><button class="card-link" data-act="review-all-list">View all ›</button></div>
    ${q.length ? body : '<div class="empty" style="padding:28px 0">✨ All caught up. New transactions show up here after each sync.</div>'}
    ${q.length ? `<div class="rv-foot">
      <div class="faint">${ui.reviewPage * REVIEW_PAGE + 1}–${ui.reviewPage * REVIEW_PAGE + page.length} of ${q.length}
        <button class="icon-btn sm" data-act="review-page" data-d="-1" ${ui.reviewPage === 0 ? 'disabled' : ''}>‹</button><button class="icon-btn sm" data-act="review-page" data-d="1" ${ui.reviewPage >= pages - 1 ? 'disabled' : ''}>›</button></div>
      <div class="btn-row">${q.length > page.length ? `<button class="btn small" data-act="review-everything">Mark all ${q.length}</button>` : ''}<button class="btn small outline" data-act="review-page-done">✓ Mark ${page.length} as reviewed</button></div>
    </div>` : ''}
  </section>`;
}

function topCategoriesCard() {
  const month = monthKey(new Date());
  const { byCat } = monthSpending(month);
  const nodes = categoryTree(byCat, month).filter(n => n.s > 0).slice(0, 7);
  if (byCat.uncategorized > 0) nodes.push({ type: 'single', c: cat('uncategorized'), s: byCat.uncategorized, b: 0 });
  const pace = new Date().getDate() / daysInMonth();
  return `<section class="card ov-card" style="order:4">
    <div class="ov-head"><h2>Top categories</h2><button class="card-link" data-act="goto" data-tab="budget">View all ›</button></div>
    ${nodes.length ? nodes.map(n => {
      const label = n.type === 'parent' ? `<span class="tr-count">${n.kids.length}</span> ${esc(n.name)}` : `${n.c.emoji} ${esc(n.c.name)}`;
      const r = n.b ? n.s / n.b : 1.5;
      const col = r > 1 ? 'var(--bad)' : r > pace + .15 ? 'var(--warn)' : 'var(--good)';
      return `<div class="tc-row" data-act="goto" data-tab="budget">
        <span class="tc-name">${label}</span>
        <span class="num tc-spent">${money(n.s, { cents: false })}</span>
        <span class="tc-bar"><i style="width:${Math.min(100, r * 100)}%;background:${col}"></i></span>
        <span class="num tc-budget ${n.b ? (n.s > n.b ? 'neg' : 'pos') : 'neg'}">${n.b ? money(n.b, { cents: false }) : '—'}</span>
      </div>`;
    }).join('') : '<div class="empty" style="padding:20px 0">No spending yet this month.</div>'}
  </section>`;
}

// Find charges that repeat on a steady schedule with a steady amount.
const RECUR_FREQ = {
  monthly:   { label: 'Monthly',       step: 'm' },
  biweekly:  { label: 'Every 2 weeks', step: 14 },
  weekly:    { label: 'Weekly',        step: 7 },
  quarterly: { label: 'Quarterly',     step: 'q' },
  yearly:    { label: 'Yearly',        step: 'y' },
};
function detectRecurring() {
  const groups = {};
  for (const t of state.transactions) {
    if (t.amount >= 0 || t.pending || t.excluded || t.category === 'transfer' || t.category === 'income') continue;
    const a = acct(t.accountId); if (!a || a.hidden) continue;
    const k = merchantKey(t.desc); if (!k) continue;
    (groups[k] ||= []).push(t);
  }
  const out = [];
  const ignored = state.recurringIgnored || {}, manual = state.recurringManual || {};
  // Bills you marked as recurring: trust them from the very first charge.
  for (const [k, m] of Object.entries(manual)) {
    const list = state.transactions.filter(t => t.amount < 0 && !t.pending && !t.excluded && merchantKey(t.desc) === k && acct(t.accountId) && !acct(t.accountId).hidden)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (!list.length) continue;
    const f = RECUR_FREQ[m.freq] || RECUR_FREQ.monthly;
    const last = list[list.length - 1];
    let next;
    if (typeof f.step === 'number') next = addDaysISO(last.date, f.step);
    else { const d = parseISO(last.date); d.setMonth(d.getMonth() + (f.step === 'm' ? 1 : f.step === 'q' ? 3 : 12)); next = isoDate(d); }
    out.push({ key: k, name: prettyDesc(last.desc), freq: f.label, step: f.step, amount: -last.amount, next, category: last.category, last: last.date, manual: true });
  }
  for (const [k, list] of Object.entries(groups)) {
    if (ignored[k] || manual[k]) continue;
    list.sort((a, b) => a.date.localeCompare(b.date));
    const dates = [...new Set(list.map(t => t.date))];
    if (dates.length < 2) continue;
    const gaps = dates.slice(1).map((d, i) => daysBetween(dates[i], d));
    const med = median(gaps);
    let freq = null, step = null;
    if (med >= 6 && med <= 8 && dates.length >= 3) { freq = 'Weekly'; step = 7; }
    else if (med >= 13 && med <= 16 && dates.length >= 3) { freq = 'Every 2 weeks'; step = 14; }
    else if (med >= 26 && med <= 35) { freq = 'Monthly'; step = 'm'; }
    else if (med >= 85 && med <= 95) { freq = 'Quarterly'; step = 'q'; }
    else if (med >= 350 && med <= 380) { freq = 'Yearly'; step = 'y'; }
    if (!freq || gaps.some(g => Math.abs(g - med) > med * 0.35)) continue;
    const amts = list.map(t => -t.amount), mA = median(amts);
    if (amts.some(x => Math.abs(x - mA) > Math.max(5, mA * 0.4))) continue;
    // Seen only twice: trust it only for bill-type categories or an identical amount.
    const billCats = ['mortgage', 'utilities', 'phone', 'insurance', 'subscriptions'];
    const lastCat = list[list.length - 1].category;
    if (dates.length < 3 && !billCats.includes(lastCat) && amts.some(x => Math.abs(x - mA) > mA * 0.03)) continue;
    // Everyday spending (groceries, gas, eating out…) repeats by habit, not by bill — require a near-identical amount.
    if (['groceries', 'eating-out', 'gas', 'household', 'shopping', 'health'].includes(lastCat) && amts.some(x => Math.abs(x - mA) > mA * 0.05)) continue;
    const last = list[list.length - 1];
    let next;
    if (typeof step === 'number') next = addDaysISO(last.date, step);
    else { const d = parseISO(last.date); d.setMonth(d.getMonth() + (step === 'm' ? 1 : step === 'q' ? 3 : 12)); next = isoDate(d); }
    out.push({ key: k, name: prettyDesc(last.desc), freq, step, amount: -last.amount, next, category: last.category, last: last.date });
  }
  return out.sort((a, b) => a.next.localeCompare(b.next));
}
function whenLabel(iso) {
  const today = isoDate(new Date());
  if (iso < today) return 'Overdue';
  if (iso === today) return 'Today';
  if (iso === addDaysISO(today, 1)) return 'Tomorrow';
  return parseISO(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
function recurringCard() {
  const today = isoDate(new Date()), horizon = addDaysISO(today, 14), overdueFrom = addDaysISO(today, -10);
  const all = detectRecurring();
  const soon = all.filter(r => r.next >= overdueFrom && r.next <= horizon);
  const total = soon.reduce((s, r) => s + r.amount, 0);
  return `<section class="card ov-card" style="order:5">
    <div class="ov-head"><h2>Next two weeks</h2><button class="card-link" data-act="recurring-list">Recurrings ›</button></div>
    ${soon.length ? soon.map(r => `<div class="rc-row">
        <span class="rc-when ${r.next < today ? 'neg' : ''}">${whenLabel(r.next)}</span>
        <span class="rc-name">${esc(r.name)} <span class="faint">${r.freq}</span></span>
        <span class="rc-pill">${catPill(r.category)}</span>
        <span class="num rc-amt">${money(r.amount)}</span>
      </div>`).join('') + `<div class="rc-total faint">≈ <b class="num">${money(total, { cents: false })}</b> due in the next two weeks</div>`
      : `<div class="empty" style="padding:20px 0">${all.length ? 'Nothing due in the next two weeks.' : 'Tally spots repeating bills after it has seen them at least twice.'}</div>`}
  </section>`;
}
function openRecurringList() {
  const all = detectRecurring();
  const ignored = Object.keys(state.recurringIgnored || {});
  openModal(`
    <h2>Recurring payments</h2>
    <p class="faint">Spotted from charges that repeat on a steady schedule. Tap ✕ if something isn’t really recurring.</p>
    <div class="txn-list">${all.length ? all.map(r => `<div class="txn" style="cursor:default">
      <div class="txn-ico">${cat(r.category).emoji}</div>
      <div style="min-width:0"><div class="txn-desc">${esc(r.name)}</div><div class="txn-meta">${r.freq} · next ${whenLabel(r.next).toLowerCase()}${r.manual ? ' · <span class="pill goal-pill">marked by you</span>' : ''}</div></div>
      <div class="txn-amt num">${money(r.amount)} <button class="link-btn" value="ignore:${esc(r.key)}" formnovalidate title="Not recurring">✕</button></div>
    </div>`).join('') : '<div class="empty">None found yet.</div>'}</div>
    ${ignored.length ? `<p class="faint" style="margin-top:10px">${ignored.length} hidden · <button class="link-btn" value="unhide" formnovalidate>Show them again</button></p>` : ''}
    <div class="modal-actions"><button class="btn primary" value="cancel">Done</button></div>`,
    null, null,
    v => {
      if (v.startsWith('ignore:')) { const k = v.slice(7); delete (state.recurringManual ||= {})[k]; (state.recurringIgnored ||= {})[k] = true; save(); render(); setTimeout(openRecurringList, 0); }
      else if (v === 'unhide') { state.recurringIgnored = {}; save(); render(); setTimeout(openRecurringList, 0); }
    });
}

function accountsCard() {
  const t = totals();
  return `<section class="card ov-card ov-wide" id="accounts-card" style="order:6">
    <div class="ov-head"><h2>Accounts</h2><button class="card-link" data-act="open-settings">Manage ›</button></div>
    ${t.cash > 0 && t.retire > 0 ? `<div class="split-bar"><div style="width:${t.cash / (t.cash + t.retire) * 100}%;background:var(--c-cash)"></div><div style="flex:1;background:var(--c-retire)"></div></div>
      <div class="pay-legend" style="margin-bottom:10px"><span><i style="background:var(--c-cash)"></i>Checking & savings <b class="num">${money(t.cash, { cents: false })}</b></span><span><i style="background:var(--c-retire)"></i>Retirement <b class="num">${money(t.retire, { cents: false })}</b>${state.settings.includeRetirement ? '' : ' · not in net worth'}</span></div>` : ''}
    <div class="acct-cols">
    ${['cash', 'debt', 'retire', 'invest', 'home', 'other'].map(g => {
      const list = visibleAccounts().filter(a => ACCOUNT_TYPES[a.type].group === g);
      if (!list.length) return '';
      const sum = list.reduce((s, a) => s + a.balance, 0);
      const note = g === 'home' && !state.settings.includeHome ? ' <span class="faint" style="font-weight:400">· not in net worth</span>' : g === 'retire' && !state.settings.includeRetirement ? ' <span class="faint" style="font-weight:400">· not in net worth</span>' : '';
      return `<div class="acct-group"><div class="card-head"><h3>${GROUPS[g].label}${note}</h3><span class="num faint">${money(sum, { cents: false })}</span></div>${list.map(acctRow).join('')}</div>`;
    }).join('')}
    </div>
    ${visibleAccounts().some(a => a.type === 'property') ? '' : '<button class="link-btn" style="margin-top:8px" data-act="add-home">🏠 Add your home’s value</button>'}
  </section>`;
}

function renderOverview() {
  if (!state.accounts.length) return emptyAccounts();
  return `${duplicatesBanner()}<div class="ov-grid">
    <div class="ov-col">${spendingCard()}${reviewCard()}</div>
    <div class="ov-col">${netWorthCard()}${topCategoriesCard()}${recurringCard()}</div>
    ${accountsCard()}
  </div>`;
}
function acctRow(a) {
  if (a.type === 'property') {
    const e = a.estimate;
    const sub = [a.address && a.address !== a.name ? a.address : '', e ? `${e.source} estimate ${compact(e.low)}–${compact(e.high)} · ${timeAgo(e.at)}` : 'Value entered by you', a.autoValue ? 'updates monthly' : ''].filter(Boolean).join(' · ');
    return `<div class="acct" data-act="edit-account" data-id="${a.id}" style="cursor:pointer">
      <div class="acct-logo" style="background:var(--c-home)">🏠</div>
      <div style="min-width:0"><div class="acct-name">${esc(acctName(a))}</div><div class="acct-sub">${esc(sub)}</div></div>
      <div class="acct-bal num">${money(a.balance, { cents: false })}</div>
    </div>`;
  }
  const sub = [a.org, ACCOUNT_TYPES[a.type].label, a.source === 'csv' ? 'CSV import' : a.source === 'manual' ? 'Manual' : a.balanceDate ? 'updated ' + timeAgo(a.balanceDate) : ''].filter(Boolean).join(' · ');
  return `<div class="acct" data-act="edit-account" data-id="${a.id}" style="cursor:pointer">
    <div class="acct-logo" style="background:${orgColor(a.org || a.name)}">${esc(initials(a.org || a.name))}</div>
    <div style="min-width:0"><div class="acct-name">${esc(acctName(a))}</div><div class="acct-sub">${esc(sub)}</div></div>
    <div class="acct-bal num ${a.balance < 0 ? 'neg' : ''}">${money(a.balance)}</div>
  </div>`;
}
function emptyAccounts() {
  return `<div class="empty card">
    <div style="font-size:34px">🏦</div>
    <h3>No accounts yet</h3>
    <p>Connect your bank through SimpleFIN, import a CSV, or add an account by hand.</p>
    <div class="btn-row" style="justify-content:center"><button class="btn primary" data-act="open-settings">Add accounts</button><button class="btn" data-act="start-demo">Try sample data</button></div>
  </div>`;
}

/* ---------- Transactions ---------- */
function filteredTxns() {
  const q = ui.txnSearch.trim().toLowerCase();
  return state.transactions.filter(t => {
    const a = acct(t.accountId);
    if (!a || a.hidden) return false;
    if (ui.txnAccount !== 'all' && t.accountId !== ui.txnAccount) return false;
    if (ui.txnFilter === 'pending' && !t.pending) return false;
    if (ui.txnFilter === 'review' && t.reviewed) return false;
    if (ui.txnFilter === 'excluded' && !t.excluded && !isExcluded(t.category)) return false;
    if (ui.txnFilter === 'uncategorized' && t.category !== 'uncategorized') return false;
    if (ui.txnFilter === 'income' && t.category !== 'income') return false;
    if (ui.txnFilter === 'spending' && (t.amount >= 0 || t.excluded || ['transfer', 'income'].includes(t.category))) return false;
    if (q) {
      const hay = `${t.desc} ${t.note} ${cat(t.category).name} ${acctName(a)} ${Math.abs(t.amount).toFixed(2)}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
function renderTransactions() {
  if (!state.accounts.length) return emptyAccounts();
  const list = filteredTxns();
  const shown = list.slice(0, ui.txnLimit);
  const uncategorized = state.transactions.filter(t => t.category === 'uncategorized').length;
  let html = `
    <div class="toolbar">
      <input class="input" type="search" placeholder="Search merchant, amount, note…" value="${esc(ui.txnSearch)}" data-input="txn-search">
      <select class="input" data-input="txn-account">
        <option value="all">All accounts</option>
        ${visibleAccounts().filter(a => SPENDING_TYPES.has(a.type) || state.transactions.some(t => t.accountId === a.id)).map(a => `<option value="${a.id}" ${ui.txnAccount === a.id ? 'selected' : ''}>${esc(acctName(a))}</option>`).join('')}
      </select>
    </div>
    <div class="chips">
      ${[['all', 'All'], ['review', `To review${reviewQueue().length ? ` (${reviewQueue().length})` : ''}`], ['spending', 'Spending'], ['income', 'Income'], ['pending', 'Pending'], ['excluded', 'Excluded'], ['uncategorized', `Needs category${uncategorized ? ` (${uncategorized})` : ''}`]].map(([k, l]) => `<button class="chip ${ui.txnFilter === k ? 'active' : ''}" data-act="txn-filter" data-f="${k}">${l}</button>`).join('')}
      <button class="chip" data-act="add-txn">+ Add</button>
    </div>`;
  if (!shown.length) return html + `<div class="empty">No transactions match.</div>`;
  let day = null, open = false;
  for (const t of shown) {
    if (t.date !== day) {
      if (open) html += '</div>';
      const dayTotal = list.filter(x => x.date === t.date && !['transfer'].includes(x.category)).reduce((s, x) => s + x.amount, 0);
      html += `<div class="day-head"><span>${dayLabel(t.date)}</span><span class="num">${money(dayTotal, { sign: true })}</span></div><div class="txn-list">`;
      day = t.date; open = true;
    }
    html += txnRow(t);
  }
  if (open) html += '</div>';
  if (list.length > shown.length) html += `<div style="text-align:center;margin-top:14px"><button class="btn" data-act="more-txns">Show more (${list.length - shown.length})</button></div>`;
  return html;
}
function txnRow(t) {
  const c = cat(t.category), a = acct(t.accountId);
  return `<div class="txn ${t.excluded ? 'is-excluded' : ''}" data-act="edit-txn" data-id="${esc(t.id)}">
    <div class="txn-ico">${c.emoji}</div>
    <div style="min-width:0">
      <div class="txn-desc">${esc(prettyDesc(t.desc))}</div>
      <div class="txn-meta">${t.pending ? '<span class="pill pending">Pending</span>' : ''}${t.excluded ? '<span class="pill ex-pill">Excluded</span>' : ''}<span>${esc(c.name)}</span><span>·</span><span>${esc(acctName(a))}</span>${t.goalId && goalById(t.goalId) ? `<span class="pill goal-pill">🎯 ${esc(goalById(t.goalId).name)}</span>` : ''}${t.note ? `<span>· ${esc(t.note)}</span>` : ''}</div>
    </div>
    <div class="txn-amt num ${t.amount > 0 ? 'pos' : ''}">${money(t.amount, { sign: true })}${t.reviewed ? '' : ' <span class="new-dot"></span>'}</div>
  </div>`;
}

// A row in the category window: date + account, amount, and the running total so far.
function catTxnRow(t, running) {
  const a = acct(t.accountId);
  const why = running != null ? '' : t.excluded ? 'Excluded' : t.goalId && goalById(t.goalId) ? `🎯 ${esc(goalById(t.goalId).name)}` : t.amount >= 0 ? 'Refund / credit' : '';
  return `<div class="txn ${running == null ? 'is-excluded' : ''}" data-act="edit-txn" data-id="${esc(t.id)}">
    <div class="txn-ico cat-day"><b>${parseISO(t.date).getDate()}</b><span>${parseISO(t.date).toLocaleDateString('en-US', { weekday: 'short' })}</span></div>
    <div style="min-width:0">
      <div class="txn-desc">${esc(prettyDesc(t.desc))}</div>
      <div class="txn-meta">${t.pending ? '<span class="pill pending">Pending</span>' : ''}${why ? `<span>${why}</span><span>·</span>` : ''}<span>${esc(acctName(a))}</span>${t.note ? `<span>· ${esc(t.note)}</span>` : ''}</div>
    </div>
    <div class="txn-amt num ${t.amount > 0 ? 'pos' : ''}">${money(t.amount, { sign: true })}${running != null ? `<div class="run-total">${money(running)}</div>` : ''}</div>
  </div>`;
}

/* ---------- Budget ---------- */
function renderBudget() {
  const m = ui.budgetMonth;
  const { byCat, income, fromGoals } = monthSpending(m);
  const isCurrent = m === monthKey(new Date());
  const monthPct = isCurrent ? new Date().getDate() / new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate() : (m < monthKey(new Date()) ? 1 : 0);
  const budgeted = state.categories.reduce((s, c) => s + budgetFor(c.id, m), 0);
  const spent = Object.values(byCat).reduce((s, v) => s + v, 0);
  const left = budgeted - spent;
  const excludedCats = state.categories.filter(c => c.excluded);
  const { excluded: exSpent, excludedTxns } = monthSpending(m);

  const unc = byCat.uncategorized || 0;
  return `
    <div class="month-nav">
      <button class="icon-btn" data-act="month" data-d="-1" aria-label="Previous month"><svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg></button>
      <h2>${monthLabel(m)}</h2>
      <button class="icon-btn" data-act="month" data-d="1" aria-label="Next month"><svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></button>
    </div>
    <section class="card">
      <div class="budget-summary">
        <div><div class="k">Budgeted</div><div class="v num">${money(budgeted, { cents: false })}</div></div>
        <div><div class="k">Spent</div><div class="v num">${money(spent, { cents: false })}</div></div>
        <div><div class="k">${left >= 0 ? 'Left' : 'Over'}</div><div class="v num ${left < 0 ? 'neg' : 'pos'}">${money(Math.abs(left), { cents: false })}</div></div>
      </div>
      <div class="bar ${spent > budgeted ? 'over' : ''}" style="margin:14px 0 8px"><i style="width:${Math.min(100, budgeted ? spent / budgeted * 100 : 0)}%"></i>${isCurrent ? `<span class="tick" style="left:${monthPct * 100}%"></span>` : ''}</div>
      ${fromGoals > 0 ? `<div class="faint" style="margin-bottom:4px">🎯 Paid from savings goals this month: <b class="num">${money(fromGoals, { cents: false })}</b> (not counted above)</div>` : ''}
      <div class="faint">Income this month: <b class="num pos">${money(income, { cents: false })}</b>${income ? ` · ${income - spent >= 0 ? 'kept' : 'short'} <b class="num">${money(Math.abs(income - spent), { cents: false })}</b>` : ''}</div>
    </section>
    ${renderPayCard(budgeted)}
    ${unc > 0 ? `<div class="note warn">${money(unc, { cents: false })} of spending isn’t categorized yet. <button class="link-btn" data-act="show-uncat">Sort it</button></div>` : ''}
    ${categoryTreeCard(m, byCat, monthPct, isCurrent)}
    <section class="card">
      <div class="card-head"><div class="bgroup-title">Excluded</div><span class="faint num">${money(Object.values(exSpent).reduce((a, b) => a + b, 0) + (excludedTxns || 0), { cents: false })}</span></div>
      <p class="faint" style="margin:0 0 6px">Tracked, but not counted toward your budget or monthly spending.</p>
      ${excludedCats.map(c => `<div class="ex-row" data-act="edit-budget" data-id="${c.id}">
        <span class="ex-dot" style="background:hsl(${catHue(c.id)} 75% 60%)"></span>
        <span>${c.emoji} ${esc(c.name)}</span>
        <span class="num"><b>${money(exSpent[c.id] || 0, { cents: false })}</b></span>
      </div>`).join('') || '<p class="faint">No excluded categories yet.</p>'}
      ${excludedTxns ? `<div class="ex-row" data-act="show-excluded"><span class="ex-dot" style="background:var(--ink-3)"></span><span>🚫 Excluded transactions</span><span class="num"><b>${money(excludedTxns, { cents: false })}</b></span></div>` : ''}
    </section>
    <div class="btn-row">
      <button class="btn" style="flex:1" data-act="add-category">+ Add category</button>
      <button class="btn" style="flex:1" data-act="add-excluded">+ Add excluded category</button>
    </div>`;
}

/* ---------- Pay vs budget ---------- */
const PAY_FREQ = {
  weekly:      { label: 'Weekly',                 perYear: 52 },
  biweekly:    { label: 'Every two weeks',        perYear: 26 },
  semimonthly: { label: 'Twice a month (1st & 15th)', perYear: 24 },
  monthly:     { label: 'Monthly',                perYear: 12 },
};
function payTotals() {
  const p = state.settings.pay;
  if (!p || !p.amount) return null;
  const year = p.amount * PAY_FREQ[p.freq || 'biweekly'].perYear;
  return { perCheck: p.amount, freq: p.freq || 'biweekly', year, month: year / 12 };
}
// A goal "with a plan" has a monthly contribution; "just a target" goals only get money when you add it yourself.
function hasPlan(g) { return g.monthly > 0; }
function goalsRemaining() { return state.goals.filter(hasPlan).reduce((s, g) => s + Math.max(0, g.target - goalSaved(g)), 0); }
function plannedGoalMonthly() { return state.goals.filter(g => hasPlan(g) && g.target - goalSaved(g) > 0).reduce((s, g) => s + g.monthly, 0); }
function fundedBy(remaining, perMonth) {
  if (remaining <= 0) return 'all goals already reached';
  if (perMonth <= 0) return 'never at this rate';
  const n = Math.ceil(remaining / perMonth);
  const d = new Date(); d.setMonth(d.getMonth() + n);
  return `all goals funded by <b>${d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}</b> (${n} month${n === 1 ? '' : 's'})`;
}
function renderPayCard(budgeted) {
  const pay = payTotals();
  if (!pay) return `<section class="card">
      <div class="card-head"><h2>💵 Take-home pay</h2></div>
      <p class="faint">Add your net pay to see how much of it your budget uses and what’s left for goals.</p>
      <button class="btn primary" data-act="edit-pay">Add my pay</button>
    </section>`;
  const left = pay.month - budgeted;
  const planned = plannedGoalMonthly();
  const remaining = goalsRemaining();
  const usedPct = Math.min(100, budgeted / pay.month * 100);
  // Scenario 1: every leftover dollar goes to goals. Scenario 2: only the planned monthly contributions do.
  const s1Goals = Math.max(0, left), s1Free = Math.min(0, left);
  const s2Goals = Math.max(0, Math.min(planned, left)), s2Free = left - s2Goals;
  const goalBar = Math.max(0, Math.min(100 - usedPct, planned / pay.month * 100));
  const short = left >= 0 ? Math.max(0, planned - left) : 0; // goal plans that the leftover can't cover
  return `<section class="card">
      <div class="card-head"><h2>💵 Take-home pay</h2><button class="btn small" data-act="edit-pay">Edit</button></div>
      <div class="budget-summary">
        <div><div class="k">Per paycheck</div><div class="v num">${money(pay.perCheck, { cents: false })}</div></div>
        <div><div class="k">Per month</div><div class="v num">${money(pay.month, { cents: false })}</div></div>
        <div><div class="k">Per year</div><div class="v num">${money(pay.year, { cents: false })}</div></div>
      </div>
      <div class="split-bar" style="height:12px;margin-top:16px">
        <div style="width:${usedPct}%;background:var(--warn)"></div>
        <div style="width:${goalBar}%;background:var(--accent)"></div>
        <div style="flex:1;background:var(--surface-2)"></div>
      </div>
      <div class="pay-legend">
        <span><i style="background:var(--warn)"></i>Budget <b class="num">${money(budgeted, { cents: false })}</b> · ${Math.round(budgeted / pay.month * 100)}%</span>
        <span><i style="background:var(--accent)"></i>Planned goals <b class="num">${money(planned, { cents: false })}</b>${short ? ` <span class="neg">· ${money(short, { cents: false })} more than is left</span>` : ''}</span>
        <span><i style="background:var(--surface-2)"></i>${left >= 0 ? 'Left after budget' : 'Budget exceeds pay by'} <b class="num ${left < 0 ? 'neg' : ''}">${money(Math.abs(left), { cents: false })}</b>/mo</span>
      </div>
      ${left < 0 ? `<div class="note warn" style="margin-top:12px">Your budget is ${money(-left, { cents: false })} a month more than your take-home pay.</div>` : `
      ${short ? `<div class="note warn" style="margin-top:12px">Your goals’ monthly plans add up to <b class="num">${money(planned, { cents: false })}</b>, but only <b class="num">${money(left, { cents: false })}</b> is left after your budget — <b class="num">${money(short, { cents: false })}/mo short</b>. Goals can only get ${money(left, { cents: false })} a month (below), so they’ll finish later than their cards say. Lower a goal’s monthly amount, trim the budget, or make a goal “just a target”.</div>` : ''}
      <div class="scenarios">
        <div class="scenario">
          <div class="eyebrow">1 · All leftover into goals with a plan</div>
          <div class="row2"><span>To goals</span><b class="num pos">${money(s1Goals, { cents: false })}/mo</b></div>
          <div class="row2"><span>Free cash</span><b class="num">${money(s1Free, { cents: false })}/mo</b></div>
          <div class="row2 faint"><span>Over a year</span><span class="num">${money(s1Goals * 12, { cents: false })} to goals</span></div>
          <div class="faint" style="margin-top:6px">${state.goals.some(hasPlan) ? fundedBy(remaining, s1Goals) : state.goals.length ? 'None of your goals has a monthly plan yet' : 'Add a goal to see when it’s funded'}</div>
        </div>
        <div class="scenario">
          <div class="eyebrow">2 · Keep the leftover</div>
          <div class="row2"><span>To goals</span><b class="num">${money(s2Goals, { cents: false })}/mo</b></div>
          ${short ? `<div class="row2 faint"><span>Your plan</span><span class="num neg">${money(planned, { cents: false })}/mo · ${money(short, { cents: false })} short</span></div>` : ''}
          <div class="row2"><span>Free cash</span><b class="num pos">${money(s2Free, { cents: false })}/mo</b></div>
          <div class="row2 faint"><span>Over a year</span><span class="num">${money(s2Free * 12, { cents: false })} kept</span></div>
          <div class="faint" style="margin-top:6px">${state.goals.length ? (planned ? fundedBy(remaining, s2Goals) : 'Only your planned monthly contributions go to goals — none are set yet') : 'Goals get nothing extra'}</div>
        </div>
      </div>
      ${state.goals.some(g => !hasPlan(g)) ? `<p class="faint" style="margin:10px 0 0">Goals that are just a target (${state.goals.filter(g => !hasPlan(g)).map(g => esc(g.name)).join(', ')}) aren’t included — they only get what you add yourself.</p>` : ''}`}
    </section>`;
}
function editPay() {
  const p = state.settings.pay || { amount: '', freq: 'biweekly' };
  openModal(`
    <h2>Take-home pay</h2>
    <p class="faint">Use what actually lands in your account after taxes, 401(k) and insurance.</p>
    <div class="row">
      <label class="field"><span>Net pay per paycheck</span><input class="input" name="amount" type="number" step="0.01" min="0" inputmode="decimal" value="${p.amount}" required placeholder="e.g. 2450"></label>
      <label class="field"><span>How often</span><select class="input" name="freq">${Object.entries(PAY_FREQ).map(([k, v]) => `<option value="${k}" ${p.freq === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
    </div>
    <div class="note" id="pay-preview"></div>
    <div class="modal-actions">
      ${state.settings.pay ? '<button class="btn danger" value="delete" formnovalidate>Remove</button><span class="spacer"></span>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Save</button>
    </div>`,
    form => {
      state.settings.pay = { amount: round2(+form.amount.value), freq: form.freq.value };
      save(); render();
    },
    form => {
      const upd = () => {
        const a = +form.amount.value || 0, n = PAY_FREQ[form.freq.value].perYear;
        $('#pay-preview', form).innerHTML = a ? `<b class="num">${money(a * n / 12)}</b> a month · <b class="num">${money(a * n)}</b> a year${form.freq.value === 'biweekly' ? ' <span class="faint">(26 paychecks — two months a year have three)</span>' : ''}` : 'Enter an amount to see your monthly and yearly totals.';
      };
      form.addEventListener('input', upd); upd();
    },
    v => { if (v === 'delete') { state.settings.pay = null; save(); render(); } });
}

/* ---------- Category tree (Copilot-style) ---------- */
function categoryTree(byCat, month) {
  const nodes = [], seen = {};
  for (const c of budgetCategories()) {
    const s = byCat[c.id] || 0, b = budgetFor(c.id, month);
    if (c.group) {
      let n = seen[c.group];
      if (!n) { n = seen[c.group] = { type: 'parent', name: c.group, kids: [], s: 0, b: 0 }; nodes.push(n); }
      n.kids.push({ c, s, b }); n.s += s; n.b += b;
    } else nodes.push({ type: 'single', c, s, b });
  }
  nodes.sort((x, y) => y.s - x.s || y.b - x.b);
  for (const n of nodes) if (n.kids) n.kids.sort((x, y) => y.s - x.s || y.b - x.b);
  return nodes;
}
function treeBar(s, b, pace) {
  const r = b ? s / b : (s > 0 ? 1.5 : 0);
  const col = r > 1 ? 'var(--bad)' : (r > pace + .1 && r > .5) ? 'var(--warn)' : 'var(--good)';
  return `<span class="tr-bar"><i style="width:${Math.min(100, r * 100)}%;background:${col}"></i></span>`;
}
function categoryTreeCard(m, byCat, pace) {
  const nodes = categoryTree(byCat, m);
  ui.collapsed ||= {};
  const row = (cls, attrs, lead, label, s, b) => `<div class="tr-row ${cls}" ${attrs}>
      <span class="tr-lead">${lead}</span><span class="tr-name">${label}</span>
      <span class="num tr-spent">${money(s, { cents: false })}</span>${treeBar(s, b, pace)}<span class="num tr-budget ${b ? (s > b ? 'neg' : 'pos') : (s > 0 ? 'neg' : '')}" title="${b ? (s > b ? money(s - b, { cents: false }) + ' over' : money(b - s, { cents: false }) + ' left') : ''}">${b ? money(b, { cents: false }) : '—'}</span>
    </div>`;
  let html = '';
  for (const n of nodes) {
    if (n.type === 'single') {
      html += row('', `data-act="edit-budget" data-id="${n.c.id}"`, `<i class="tr-dot" style="background:hsl(${catHue(n.c.id)} 75% 60%)"></i>`, `${n.c.emoji} ${esc(n.c.name)}${n.c.dueDay ? ` <span class="due-tag">due ${ordinal(n.c.dueDay)}</span>` : ''}`, n.s, n.b);
    } else {
      const open = !ui.collapsed[n.name];
      html += row('tr-parent', `data-act="toggle-parent" data-name="${esc(n.name)}"`, `<span class="tr-caret">${open ? '▾' : '▸'}</span><span class="tr-count">${n.kids.length}</span>`, esc(n.name), n.s, n.b);
      if (open) html += `<div class="tr-kids">${n.kids.map(k => row('tr-kid', `data-act="edit-budget" data-id="${k.c.id}"`, '', `${k.c.emoji} ${esc(k.c.name)}${k.c.dueDay ? ` <span class="due-tag">due ${ordinal(k.c.dueDay)}</span>` : ''}`, k.s, k.b)).join('')}</div>`;
    }
  }
  return `<section class="card">
    <div class="tr-row tr-head"><span></span><span class="bgroup-title">Regular categories</span><span>Spent</span><span></span><span>Budget</span></div>
    ${html}
  </section>`;
}

/* ---------- Goals ---------- */
function goalById(id) { return state.goals.find(g => g.id === id); }
function goalExpenses(g) { return state.transactions.filter(t => t.goalId === g.id); }
function goalSpent(g) { return goalExpenses(g).reduce((s, t) => s - t.amount, 0); } // expenses are negative amounts
function goalSaved(g) { return (g.start || 0) + g.contributions.reduce((s, c) => s + c.amount, 0) - goalSpent(g); }
function renderGoals() {
  const total = state.goals.reduce((s, g) => s + goalSaved(g), 0);
  const target = state.goals.reduce((s, g) => s + g.target, 0);
  const thisMonth = monthKey(new Date());
  const contributedThisMonth = state.goals.reduce((s, g) => s + g.contributions.filter(c => c.date.startsWith(thisMonth)).reduce((x, c) => x + c.amount, 0), 0);
  const plan = plannedGoalMonthly(), planCount = state.goals.filter(g => hasPlan(g) && g.target - goalSaved(g) > 0).length;
  return `
    ${state.goals.length ? `<section class="card">
      <div class="budget-summary four">
        <div><div class="k">Saved</div><div class="v num">${money(total, { cents: false })}</div></div>
        <div><div class="k">Of targets</div><div class="v num">${money(target, { cents: false })}</div></div>
        <div><div class="k">Monthly plan</div><div class="v num">${money(plan, { cents: false })}<span class="per">/mo</span></div><div class="sub">${planCount ? `${planCount} goal${planCount === 1 ? '' : 's'} · ${money(plan * 12, { cents: false })}/yr` : 'No monthly plans yet'}</div>${(() => {
          const pay = payTotals(); if (!pay || !plan) return '';
          const left = pay.month - state.categories.reduce((x, c) => x + budgetFor(c.id, monthKey(new Date())), 0);
          return plan > left ? `<div class="sub neg">${left > 0 ? `Only ${money(left, { cents: false })}/mo left after your budget` : 'Nothing left after your budget'}</div>` : `<div class="sub pos">Fits — ${money(left - plan, { cents: false })}/mo to spare</div>`;
        })()}</div>
        <div><div class="k">This month</div><div class="v num pos">${money(contributedThisMonth, { cents: false })}</div><div class="sub">${plan ? `of ${money(plan, { cents: false })} planned` : 'added so far'}</div></div>
      </div>
    </section>` : `<div class="empty card"><div style="font-size:34px">🎯</div><h3>No goals yet</h3><p>Set a target, pick a date, and log what you put toward it.</p></div>`}
    <div class="goal-grid">${state.goals.map(goalCard).join('')}</div>
    <button class="btn block primary" style="margin-top:14px" data-act="add-goal">+ New goal</button>`;
}
function goalCard(g) {
  const saved = goalSaved(g), pct = Math.min(1, g.target ? saved / g.target : 0);
  const r = 26, C = 2 * Math.PI * r;
  const months = g.due ? Math.max(0, (parseISO(g.due).getFullYear() - new Date().getFullYear()) * 12 + parseISO(g.due).getMonth() - new Date().getMonth()) : null;
  const remaining = Math.max(0, g.target - saved);
  let hint = '';
  if (remaining <= 0) hint = '🎉 Goal reached!';
  else if (months != null && months > 0) hint = `Put in <b class="num">${money(remaining / months, { cents: false })}</b>/month to hit it by ${parseISO(g.due).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}`;
  else if (months === 0) hint = `Due this month — <b class="num">${money(remaining, { cents: false })}</b> to go`;
  if (remaining > 0 && !hasPlan(g)) hint = `<span class="tag-flex">Just a target</span> Add money whenever you like${months != null && months > 0 ? ` — about <b class="num">${money(remaining / months, { cents: false })}</b>/month would hit it by ${parseISO(g.due).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}` : ''}.`;
  if (remaining > 0 && g.monthly > 0) {
    const n = Math.ceil(remaining / g.monthly);
    const d = new Date(); d.setMonth(d.getMonth() + n);
    const label = d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
    const late = g.due && d > parseISO(g.due) ;
    hint = `<b class="num">${money(g.monthly, { cents: false })}</b>/month → done by <b>${label}</b>${late ? ` <span class="neg">· ${money(remaining / Math.max(1, months), { cents: false })}/mo needed for your date</span>` : ''}`;
  }
  return `<section class="card goal">
    <div class="goal-top" data-act="edit-goal" data-id="${g.id}" style="cursor:pointer">
      <div class="ring"><svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="${r}" fill="none" stroke="var(--surface-2)" stroke-width="7"/><circle cx="32" cy="32" r="${r}" fill="none" stroke="var(--accent)" stroke-width="7" stroke-linecap="round" stroke-dasharray="${pct * C} ${C}"/></svg><span>${Math.round(pct * 100)}%</span></div>
      <div style="min-width:0"><div class="goal-emoji">${esc(g.emoji || '🎯')}</div><h3>${esc(g.name)}</h3></div>
    </div>
    <div class="goal-stats"><span class="num"><b style="color:${saved < 0 ? 'var(--bad)' : 'var(--ink)'}">${money(saved, { cents: false })}</b> ${goalSpent(g) ? 'available' : 'saved'}</span><span class="num">of ${money(g.target, { cents: false })}</span></div>
    ${goalSpent(g) ? `<div class="goal-stats goal-spent" data-act="edit-goal" data-id="${g.id}"><span>🧾 Spent from goal · ${goalExpenses(g).length}</span><span class="num neg">−${money(goalSpent(g), { cents: false })}</span></div>` : ''}
    ${g.yearly > 0 ? (() => {
      const yr = String(new Date().getFullYear());
      const ytd = g.contributions.filter(c => c.date.startsWith(yr)).reduce((x, c) => x + c.amount, 0);
      const r = Math.max(0, Math.min(1, ytd / g.yearly));
      return `<div>
        <div class="goal-stats" style="margin-bottom:5px"><span>${yr} target</span><span class="num"><b style="color:var(--ink)">${money(ytd, { cents: false })}</b> of ${money(g.yearly, { cents: false })}</span></div>
        <div class="bar ${ytd >= g.yearly ? '' : ''}"><i style="width:${r * 100}%"></i></div>
      </div>`;
    })() : ''}
    ${hint ? `<div class="goal-hint">${hint}</div>` : ''}
    <button class="btn primary small" data-act="contribute" data-id="${g.id}">+ Contribute</button>
  </section>`;
}

/* ---------- Settings ---------- */
function renderSettings() {
  const s = state.settings;
  const connected = !!s.sfAccess;
  return `
    <div style="margin-bottom:10px"><button class="btn small" data-act="close-settings">← Back</button></div>

    ${duplicatesBanner()}
    ${plaidCard()}

    <section class="card">
      <div class="card-head"><h2>SimpleFIN</h2><span class="pill">${connected ? 'Connected' : 'Not connected'}</span></div>
      ${connected ? `
        <p class="faint">Last sync: ${s.lastSync ? new Date(s.lastSync).toLocaleString() : 'never'}. Tally checks for new transactions when you open it and every ${s.autoSyncHours} hours while it’s open.</p>
        ${s.lastSyncError ? `<div class="note warn">${esc(s.lastSyncError)}</div>` : ''}
        <div class="btn-row">
          <button class="btn primary" data-act="sync">Sync now</button>
          <button class="btn" data-act="sf-add-more">Add another bank</button>
          <button class="btn danger" data-act="sf-disconnect">Disconnect</button>
        </div>` : `
        <p class="muted">Tally reads your accounts through <b>SimpleFIN Bridge</b> — a read-only service ($15/year) that links to LOC Credit Union, American Express, Citi (Costco Visa) and most retirement providers. Tally never sees your bank passwords.</p>
        <ol class="steps">
          <li>Open <a href="https://bridge.simplefin.org" target="_blank" rel="noopener">bridge.simplefin.org</a>, create an account and add each institution.</li>
          <li>Under <b>Apps</b>, choose <b>New connection</b> and copy the setup token.</li>
          <li>Paste it below. The token works once.</li>
        </ol>
        <label class="field"><span>SimpleFIN setup token</span><textarea class="input" id="sf-token" placeholder="aHR0cHM6Ly9…"></textarea></label>
        <button class="btn primary" data-act="sf-connect">Connect</button>`}
      <div class="note" style="margin-top:14px">🍎 <b>Apple Card</b> doesn’t share data with web apps — Apple only allows native iPhone apps. Export it instead: Wallet → Apple Card → Card Balance → pick a statement → <i>Export Transactions</i> (CSV), then import it below.</div>
      <details>
        <summary class="faint" style="cursor:pointer">Sync proxy & schedule</summary>
        <div style="margin-top:10px">
          <label class="field"><span>Proxy URL (only if syncing is blocked by your browser)</span><input class="input" id="sf-proxy" type="url" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://tally-proxy.yourname.workers.dev" value="${esc(s.proxy)}"></label>
          <label class="field"><span>Check for new transactions every</span>
            <select class="input" id="sf-interval">${[1, 2, 4, 6, 12, 24].map(h => `<option value="${h}" ${s.autoSyncHours === h ? 'selected' : ''}>${h} hour${h > 1 ? 's' : ''}</option>`).join('')}<option value="0" ${!s.autoSyncHours ? 'selected' : ''}>Only when I tap sync</option></select>
          </label>
          <button class="btn small" data-act="save-sync-settings">Save</button>
          <p class="faint">SimpleFIN refreshes from banks about once a day and limits apps to roughly 24 requests a day, so syncing more often than hourly won’t bring in anything new.</p>
        </div>
      </details>
    </section>

    ${householdCard()}

    <section class="card">
      <div class="card-head"><h2>Accounts</h2><div class="btn-row"><button class="btn small" data-act="add-home">🏠 Home</button><button class="btn small" data-act="add-manual">+ Manual account</button></div></div>
      ${state.accounts.length ? state.accounts.map(a => `
        <div class="settings-acct">
          <div><div class="acct-name">${esc(acctName(a))} ${a.hidden ? '<span class="pill">hidden</span>' : ''}</div><div class="acct-sub">${esc([a.org, a.source === 'plaid' ? 'Plaid' : a.source === 'simplefin' ? 'SimpleFIN' : a.source === 'csv' ? 'CSV' : a.source === 'demo' ? 'Sample' : 'Manual'].filter(Boolean).join(' · '))} · <span class="num">${money(a.balance)}</span></div></div>
          <button class="btn small" data-act="edit-account" data-id="${a.id}">Edit</button>
        </div>`).join('') : '<p class="faint">No accounts yet.</p>'}
    </section>

    ${widgetSettingsCard()}

    ${notificationsCard()}

    <section class="card">
      <div class="card-head"><h2>🧭 Import from Copilot</h2></div>
      <p class="faint">Brings in your Copilot categories and older history, then shows month by month whether Copilot and Tally agree.</p>
      <ol class="steps">
        <li><b>iPhone:</b> Copilot → Settings → Account → <i>Export your transactions</i> → save the CSV to Files.<br><b>Mac:</b> Transactions → select all → Export.</li>
        <li>Choose the file below, check the account matches, and import.</li>
      </ol>
      <label class="btn primary"><input type="file" accept=".csv,text/csv" id="copilot-file" hidden>Choose Copilot export…</label>
    </section>

    <section class="card">
      <div class="card-head"><h2>Import a CSV statement</h2></div>
      <p class="faint">Works with Apple Card exports and any bank’s CSV download. Duplicates are skipped.</p>
      <label class="btn"><input type="file" accept=".csv,text/csv" id="csv-file" hidden>Choose CSV file…</label>
    </section>

    <section class="card">
      <div class="card-head"><h2>Your data</h2></div>
      <p class="faint">Everything is stored only in this browser on this device. Back it up now and then — clearing browser data would erase it.</p>
      <div class="btn-row">
        <button class="btn" data-act="export">Download backup</button>
        <label class="btn"><input type="file" accept=".json,application/json" id="restore-file" hidden>Restore backup…</label>
        <button class="btn" data-act="start-demo">Load sample data</button>
        <button class="btn danger" data-act="wipe">Erase everything</button>
      </div>
      <p class="faint" style="margin-top:12px">Tally ${APP_VERSION}</p>
    </section>`;
}

/* =========================================================================
   Modals
   ========================================================================= */
let modalHandlers = null;
function openModal(html, onOk, onOpen, onAlt) {
  const dlg = $('#modal'), form = $('#modal-form');
  form.innerHTML = html;
  modalHandlers = { onOk, onAlt };
  dlg.returnValue = '';
  dlg.showModal();
  if (onOpen) onOpen(form);
  const first = form.querySelector('input:not([type=checkbox]):not([type=hidden]), select, textarea');
  if (first && window.matchMedia('(pointer:fine)').matches) first.focus();
}
$('#modal-form').addEventListener('change', e => {
  if (e.target.name === 'excluded' && e.target.closest('.exclude-check')) { const g = $('#goal-field', e.currentTarget); if (g) g.hidden = e.target.checked; }
  if (e.target.name === 'recurring') { const sel = e.currentTarget.querySelector('select[name=recurFreq]'); if (sel) sel.hidden = !e.target.checked; }
});
$('#modal-form').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.closest('.newcat')) { e.preventDefault(); addCatFromPicker(e.currentTarget); }
});
$('#modal-form').addEventListener('submit', e => {
  const btn = e.submitter;
  const v = btn ? btn.value : 'ok';
  const form = e.target;
  if (v === 'ok' && modalHandlers?.onOk) {
    if (!form.reportValidity()) { e.preventDefault(); return; }
    const r = modalHandlers.onOk(form);
    if (r === false) { e.preventDefault(); return; }
  } else if (v && v !== 'cancel' && modalHandlers?.onAlt) {
    const r = modalHandlers.onAlt(v, form);
    if (r === false) { e.preventDefault(); return; }
  }
});
$('#modal-form').addEventListener('click', e => {
  const form = e.currentTarget;
  // Inline "new category" inside the category picker
  if (e.target.closest('[data-newcat]')) { e.preventDefault(); showNewCat(form, true); return; }
  if (e.target.closest('[data-nc-cancel]')) { e.preventDefault(); showNewCat(form, false); return; }
  if (e.target.closest('[data-nc-add]')) { e.preventDefault(); addCatFromPicker(form); return; }
  const b = e.target.closest('.cat-opt:not([data-newcat])');
  if (b) {
    e.preventDefault();
    $$('.cat-opt', e.currentTarget).forEach(x => x.classList.toggle('active', x === b));
    e.currentTarget.querySelector('input[name=category]').value = b.dataset.cat;
    // Work-type expenses are usually one-offs — don't apply them to every charge from that store.
    const rem = e.currentTarget.querySelector('input[name=remember]');
    if (rem) rem.checked = !isExcluded(b.dataset.cat);
  }
});

function catPicker(current, { includeSystem = true } = {}) {
  const cats = includeSystem ? allCategories() : state.categories;
  return `<input type="hidden" name="category" value="${esc(current)}">
    <div class="cat-grid">${cats.map(c => `<button type="button" class="cat-opt ${c.id === current ? 'active' : ''}" data-cat="${c.id}">${c.emoji} ${esc(c.name)}</button>`).join('')}
</div>
    <button type="button" class="link-btn new-cat" data-newcat>＋ New category</button>
    <div class="newcat" hidden>
      <div class="row">
        <label class="field" style="flex:0 0 64px"><span>Emoji</span><input class="input" data-nc="emoji" value="🏷️" maxlength="4"></label>
        <label class="field"><span>Name</span><input class="input" data-nc="name" placeholder="e.g. Pets"></label>
      </div>
      <div class="row">
        <label class="field"><span>Parent category</span><select class="input" data-nc="group">
          <option value="">None</option>
          ${parentNames().map(g => `<option value="${esc(g)}">${esc(g)}</option>`).join('')}
          <option value="__excluded">Excluded (not in budget)</option>
        </select></label>
        <label class="field"><span>Monthly budget</span><input class="input" data-nc="budget" type="number" min="0" step="1" placeholder="0"></label>
      </div>
      <div class="btn-row" style="justify-content:flex-end"><button type="button" class="btn small" data-nc-cancel>Cancel</button><button type="button" class="btn small primary" data-nc-add>Add category</button></div>
    </div>`;
}
function showNewCat(form, show) {
  const box = $('.newcat', form);
  box.hidden = !show;
  $('[data-newcat]', form).hidden = show;
  if (show) { $('[data-nc="name"]', box).focus(); box.scrollIntoView({ block: 'nearest' }); }
  else { const g = $('.cat-grid', form); g.scrollTop = g.scrollHeight; }
}
function addCatFromPicker(form) {
  const box = $('.newcat', form);
  const v = k => $(`[data-nc="${k}"]`, box).value.trim();
  const name = v('name');
  if (!name) { $('[data-nc="name"]', box).focus(); toast('Give the category a name'); return; }
  const existing = state.categories.find(c => c.name.toLowerCase() === name.toLowerCase());
  let c = existing;
  if (!c) {
    const excluded = v('group') === '__excluded';
    c = excluded
      ? { id: 'c-' + uid(), name, emoji: v('emoji') || '🏷️', group: 'Excluded', budget: 0, excluded: true }
      : { id: 'c-' + uid(), name, emoji: v('emoji') || '🏷️', group: v('group'), budget: Math.max(0, +v('budget') || 0) };
    state.categories.push(c);
    save();
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'cat-opt'; btn.dataset.cat = c.id; btn.textContent = `${c.emoji} ${c.name}`;
    $('.cat-grid', form).appendChild(btn);
    toast(`Added “${c.name}”`);
  }
  showNewCat(form, false);
  box.querySelectorAll('[data-nc="name"], [data-nc="budget"]').forEach(i => i.value = '');
  $(`.cat-opt[data-cat="${c.id}"]`, form).click();
}


/* ---------- Transaction details (location, merchant, dates) ---------- */
function humanCode(code) { return String(code || '').replace(/^(FOOD_AND_DRINK|GENERAL_MERCHANDISE|GENERAL_SERVICES|TRANSPORTATION|RENT_AND_UTILITIES|LOAN_PAYMENTS|ENTERTAINMENT|PERSONAL_CARE|HOME_IMPROVEMENT|MEDICAL|TRAVEL|TRANSFER_IN|TRANSFER_OUT|BANK_FEES|INCOME|GOVERNMENT_AND_NON_PROFIT)_(?=.)/, '').replace(/_/g, ' ').toLowerCase().replace(/^\w/, c => c.toUpperCase()); }
function txnDetails(t, a) {
  const rows = [];
  const row = (k, v) => v && rows.push(`<div class="dt-row"><span>${k}</span><span>${v}</span></div>`);
  const L = t.loc || {};
  const where = [L.ad, [L.ci, [L.rg, L.pc].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean);
  const hasPoint = Number.isFinite(L.lat) && Number.isFinite(L.lon);
  const channel = t.channel === 'in store' ? '🏬 In store' : t.channel === 'online' ? '🌐 Online' : '';
  row('Status', t.pending ? '<span class="pill warn-pill">Pending</span>' : 'Posted');
  row(t.posted ? 'Purchased' : 'Date', longDate(t.date));
  if (t.posted) row('Posted', longDate(t.posted));
  row('Account', esc(acctName(a)) + (a?.org && !acctName(a).includes(a.org) ? ` <span class="faint">· ${esc(a.org)}</span>` : ''));
  row('How', [channel, t.via ? `via ${esc(t.via)}` : ''].filter(Boolean).join(' · '));
  if (where.length || L.sn) row('Where', `${where.map(esc).join('<br>')}${L.sn ? `<div class="faint">Store #${esc(L.sn)}</div>` : ''}`);
  if (t.bankDesc || (t.raw && t.raw !== t.desc)) row('On statement', `<span class="mono">${esc(t.bankDesc || t.raw)}</span>`);
  if (t.pfc) row('Plaid category', esc(humanCode(t.pfc)));
  row('From', esc({ plaid: 'Plaid', simplefin: 'SimpleFIN', csv: 'CSV import', copilot: 'Copilot import', manual: 'Added by you', demo: 'Sample data' }[t.source] || t.source || '') + (t.plaidId && t.source !== 'plaid' ? ' · now updated by Plaid' : ''));
  const q = encodeURIComponent([prettyDesc(t.desc), ...where].join(', '));
  const mapsUrl = hasPoint ? `https://maps.apple.com/?q=${encodeURIComponent(prettyDesc(t.desc))}&ll=${L.lat},${L.lon}` : where.length ? `https://maps.apple.com/?q=${q}` : '';
  const d = 0.004, bbox = hasPoint ? [L.lon - d * 1.6, L.lat - d, L.lon + d * 1.6, L.lat + d].map(n => n.toFixed(5)).join(',') : '';
  return `<div class="txn-details">
    ${t.logo || t.web ? `<div class="dt-merchant">${t.logo ? `<img src="${esc(t.logo)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<div><b>${esc(prettyDesc(t.desc))}</b>${t.web ? `<a href="https://${esc(t.web.replace(/^https?:\/\//, ''))}" target="_blank" rel="noopener">${esc(t.web.replace(/^https?:\/\/(www\.)?/, ''))}</a>` : ''}</div></div>` : ''}
    ${rows.join('')}
    ${hasPoint ? `<div class="dt-map"><iframe loading="lazy" title="Map" referrerpolicy="no-referrer" src="https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${L.lat},${L.lon}"></iframe></div>` : ''}
    ${mapsUrl ? `<a class="btn small" href="${mapsUrl}" target="_blank" rel="noopener">📍 Open in Maps</a>` : ''}
    ${!where.length && !channel && isBankSource(t.source) && t.source === 'simplefin' ? '<p class="faint" style="margin:6px 0 0">SimpleFIN doesn’t send store locations — banks connected through Plaid do.</p>' : ''}
  </div>`;
}
// Remember whether you like the Details section open or closed.
document.addEventListener('toggle', e => { if (e.target.classList?.contains('dt-wrap')) ui.detailsOpen = e.target.open; }, true);
function longDate(iso) { return parseISO(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); }

function editTxn(id) {
  const t = state.transactions.find(x => x.id === id);
  if (!t) return;
  const a = acct(t.accountId);
  const editable = !isBankSource(t.source) && !t.plaidId;
  openModal(`
    <h2>${esc(prettyDesc(t.desc))}</h2>
    <p class="faint num">${money(t.amount, { sign: true })} · ${dayLabel(t.date)} · ${esc(acctName(a))}${t.pending ? ' · pending' : ''}</p>
    ${!editable ? `<details class="dt-wrap" ${ui.detailsOpen !== false ? 'open' : ''}><summary>Details</summary>${txnDetails(t, a)}</details>` : ''}
    ${editable ? `<div class="row">
      <label class="field"><span>Description</span><input class="input" name="desc" value="${esc(t.desc)}" required></label>
      <label class="field"><span>Amount</span><input class="input" name="amount" type="number" step="0.01" value="${t.amount}" required></label>
    </div>
    <label class="field"><span>Date</span><input class="input" name="date" type="date" value="${t.date}" required></label>` : ''}
    <div class="field"><span>Category</span>${catPicker(t.category)}</div>
    <label class="check"><input type="checkbox" name="remember" checked> Always use this category for “${esc(merchantKey(t.desc) || t.desc)}”</label>
    ${t.amount < 0 ? (() => {
      const key = merchantKey(t.desc), r = detectRecurring().find(x => x.key === key), m = (state.recurringManual || {})[key];
      const freq = m?.freq || Object.keys(RECUR_FREQ).find(k => RECUR_FREQ[k].label === r?.freq) || 'monthly';
      return `<div class="recur-box">
        <label class="check" style="margin:0"><input type="checkbox" name="recurring" ${r ? 'checked' : ''}><span>🔁 Recurring bill ${r && !r.manual ? '<span class="faint">— spotted automatically</span>' : '<span class="faint">— shows in Next two weeks and the budget pace</span>'}</span></label>
        <select class="input" name="recurFreq" ${r ? '' : 'hidden'}>${Object.entries(RECUR_FREQ).map(([k, v]) => `<option value="${k}" ${k === freq ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
        <input type="hidden" name="recurWas" value="${r ? (r.manual ? 'manual' : 'auto') : ''}">
      </div>`;
    })() : ''}
    <label class="check exclude-check"><input type="checkbox" name="excluded" ${t.excluded ? 'checked' : ''}><span>🚫 Exclude this transaction <span class="faint">— leave it out of budgets and spending</span></span></label>
    ${state.goals.length && t.amount < 0 ? `<label class="field" id="goal-field" ${t.excluded ? 'hidden' : ''}><span>🎯 Pay from a savings goal</span>
      <select class="input" name="goalId"><option value="">No — count it in my budget</option>${state.goals.map(g => `<option value="${g.id}" ${t.goalId === g.id ? 'selected' : ''}>${esc(g.emoji)} ${esc(g.name)} · ${money(goalSaved(g) + (t.goalId === g.id ? -t.amount : 0), { cents: false })} available</option>`).join('')}</select>
      <span class="faint" style="font-weight:400">Takes the cost out of the goal’s savings instead of this month’s budget.</span></label>` : ''}
    <label class="field"><span>Note</span><input class="input" name="note" value="${esc(t.note || '')}" placeholder="Optional"></label>
    <div class="modal-actions">
      ${editable ? '<button class="btn danger" value="delete" formnovalidate>Delete</button><span class="spacer"></span>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="ok">Save</button>
    </div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      const changed = f.category !== t.category;
      t.category = f.category; t.note = f.note.trim(); t.reviewed = true; touch(t);
      if (f.excluded) { t.excluded = true; delete f.goalId; delete t.goalId; } else delete t.excluded;
      if ('recurWas' in f) {
        const key = merchantKey(t.desc);
        state.recurringManual ||= {}; state.recurringIgnored ||= {};
        if (f.recurring) {
          const autoFreq = f.recurWas === 'auto' && f.recurFreq === (Object.keys(RECUR_FREQ).find(k => RECUR_FREQ[k].label === detectRecurring().find(x => x.key === key)?.freq));
          if (f.recurWas !== 'auto' || !autoFreq) { state.recurringManual[key] = { freq: f.recurFreq }; delete state.recurringIgnored[key]; }
        } else if (f.recurWas) { delete state.recurringManual[key]; state.recurringIgnored[key] = true; }
      }
      if ('goalId' in f) {
        const before = t.goalId || '';
        if (f.goalId) t.goalId = f.goalId; else delete t.goalId;
        if (f.goalId && f.goalId !== before) { const g = goalById(f.goalId); setTimeout(() => toast(`${money(-t.amount)} taken from ${g.name} · ${money(goalSaved(g), { cents: false })} left in it`), 50); }
      }
      if (editable) { t.desc = f.desc.trim(); t.amount = round2(+f.amount); t.date = f.date; }
      if (f.remember && changed) {
        const key = merchantKey(t.desc);
        if (key) {
          state.rules[key] = f.category;
          let n = 0;
          for (const o of state.transactions) if (o !== t && merchantKey(o.desc) === key && o.category !== f.category) { o.category = f.category; touch(o); n++; }
          if (n) toast(`Also updated ${n} other ${prettyDesc(key)} transaction${n === 1 ? '' : 's'}`);
        }
      }
      sortTxns(); save(); render();
    }, null,
    (v) => {
      if (v === 'delete') {
        state.transactions = state.transactions.filter(x => x.id !== id);
        save(); render(); toast('Transaction deleted');
      }
    });
}

function addTxn() {
  const accts = visibleAccounts();
  if (!accts.length) return toast('Add an account first');
  openModal(`
    <h2>Add transaction</h2>
    <label class="field"><span>Description</span><input class="input" name="desc" required placeholder="e.g. Farmers market"></label>
    <div class="row">
      <label class="field"><span>Amount</span><input class="input" name="amount" type="number" step="0.01" min="0" required></label>
      <label class="field"><span>Type</span><select class="input" name="dir"><option value="out">Money out</option><option value="in">Money in</option></select></label>
    </div>
    <div class="row">
      <label class="field"><span>Date</span><input class="input" name="date" type="date" value="${isoDate(new Date())}" required></label>
      <label class="field"><span>Account</span><select class="input" name="account">${accts.map(a => `<option value="${a.id}">${esc(acctName(a))}</option>`).join('')}</select></label>
    </div>
    <div class="field"><span>Category</span>${catPicker('misc')}</div>
    <div class="modal-actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Add</button></div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      const amt = Math.abs(+f.amount) * (f.dir === 'out' ? -1 : 1);
      state.transactions.push({ id: 'man:' + uid(), accountId: f.account, source: 'manual', date: f.date, amount: round2(amt), desc: f.desc.trim(), pending: false, note: '', category: f.category, reviewed: true });
      sortTxns(); save(); render();
    });
}

function editAccount(id) {
  const a = acct(id);
  if (!a) return;
  if (a.type === 'property') return editHome(a);
  const balanceEditable = !isBankSource(a.source);
  const isDebt = !ACCOUNT_TYPES[a.type].asset;
  openModal(`
    <h2>${esc(acctName(a))}</h2>
    <p class="faint">${esc([a.org, a.source === 'plaid' ? 'Synced via Plaid' : a.source === 'simplefin' ? 'Synced via SimpleFIN' : a.source === 'csv' ? 'Imported from CSV' : a.source === 'demo' ? 'Sample account' : 'Manual account'].filter(Boolean).join(' · '))}</p>
    <label class="field"><span>Display name</span><input class="input" name="nickname" value="${esc(a.nickname || a.name)}"></label>
    <label class="field"><span>Account type</span><select class="input" name="type">${Object.entries(ACCOUNT_TYPES).map(([k, v]) => `<option value="${k}" ${a.type === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
    ${balanceEditable ? `<label class="field"><span>${isDebt ? 'Amount owed right now' : 'Current balance'}</span><input class="input" name="balance" type="number" step="0.01" value="${isDebt ? Math.abs(a.balance) : a.balance}"></label>` : ''}
    <label class="check"><input type="checkbox" name="hidden" ${a.hidden ? 'checked' : ''}> Hide this account (leave it out of totals and budget)</label>
    <div class="modal-actions">
      ${!isBankSource(a.source) ? '<button class="btn danger" value="delete" formnovalidate>Delete</button><span class="spacer"></span>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="ok">Save</button>
    </div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      a.nickname = f.nickname.trim() && f.nickname.trim() !== a.name ? f.nickname.trim() : '';
      if (f.type !== a.type) a.typeLocked = true;
      a.type = f.type;
      a.hidden = !!f.hidden;
      if (balanceEditable && f.balance !== '') {
        const v = +f.balance;
        a.balance = round2(ACCOUNT_TYPES[a.type].asset ? v : -Math.abs(v));
        a.balanceDate = Date.now();
      }
      takeSnapshot(); save(); render();
    }, null,
    v => {
      if (v === 'delete') {
        if (!confirmInline('Delete this account and its transactions?')) return false;
        state.accounts = state.accounts.filter(x => x.id !== id);
        state.transactions = state.transactions.filter(t => t.accountId !== id);
        takeSnapshot(); save(); render(); toast('Account deleted');
      }
    });
}
function confirmInline(msg) { return window.confirm(msg); }

/* ---------- Push notifications ---------- */
function pushReady() { const w = state?.settings?.widget; return !!(workerUrl() && w?.key && !state.demo); }
async function pushApi(method, path, body) {
  const res = await fetch(workerUrl() + path, { method, headers: { 'Content-Type': 'application/json', 'X-Tally-Key': state.settings.widget.key }, body: body ? JSON.stringify(body) : undefined });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || (res.status === 404 || res.status === 400 ? 'Your worker needs the new code for notifications' : `Worker returned ${res.status}`));
  return d;
}
// What the worker needs to check budgets the same way Tally does — budgets, your category rules and
// this month's corrections. Includes your SimpleFIN link so it can look for new charges while Tally is closed.
function pushConfig() {
  const month = monthKey(new Date()), p = state.settings.push;
  const known = {};
  for (const t of state.transactions) {
    if (!(t.source === 'simplefin' || t.plaidId) || !t.date.startsWith(month)) continue;
    known[t.plaidId ? 'pl:' + t.plaidId : t.id] = { c: t.category, ...(t.excluded || isExcluded(t.category) ? { x: 1 } : {}), ...(t.goalId && goalById(t.goalId) ? { g: 1 } : {}) };
  }
  return {
    enabled: !!p.enabled, goalCheckin: !!p.goalCheckin, budgetAlerts: !!p.budgetAlerts, threshold: p.threshold || 90, newTxns: p.newTxns !== false,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York', month,
    appUrl: location.href.split('#')[0].split('?')[0],
    sfAccess: p.budgetAlerts ? state.settings.sfAccess : null,
    spendAccounts: state.accounts.filter(a => a.source === 'simplefin' && !a.hidden && SPENDING_TYPES.has(a.type)).map(a => a.extId),
    plaidSpend: state.accounts.filter(a => a.source === 'plaid' && !a.hidden && SPENDING_TYPES.has(a.type)).map(a => a.extId),
    pfcMap: plaidCategoryMap(),
    budgets: budgetCategories().map(c => ({ id: c.id, name: c.name, emoji: c.emoji, budget: budgetFor(c.id, month) })).filter(c => c.budget > 0),
    excludedCats: state.categories.filter(c => c.excluded).map(c => c.id),
    rules: state.rules, keywordRules: KEYWORD_RULES.map(([re, id]) => [re.source, re.flags, id]), known,
    goals: state.goals.filter(g => g.monthly > 0 && g.target - goalSaved(g) > 0).map(g => ({ emoji: g.emoji, name: g.name, monthly: g.monthly })),
  };
}
let pushTimer = null, lastPushCfg = '';
function queuePushConfig() {
  if (!state?.settings?.push?.enabled || !pushReady()) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(uploadPushConfig, 5000);
}
async function uploadPushConfig(force = false) {
  const cfg = JSON.stringify(pushConfig());
  if (!force && cfg === lastPushCfg) return;
  try { await pushApi('PUT', '/push/config', JSON.parse(cfg)); lastPushCfg = cfg; } catch (e) { console.warn('push config', e); }
}
function deviceLabel() { const u = navigator.userAgent; return /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android phone' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows PC' : 'Device'; }
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
async function enablePushHere() {
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return toast(ios && !isStandalone() ? 'On iPhone, open Tally from its Home Screen icon, then turn notifications on there' : 'This browser can’t receive notifications');
  }
  if (!pushReady()) return toast('Set up the widget key and worker first (Widget section) — notifications use the same ones');
  const perm = await Notification.requestPermission(); // must be the first await, straight from the tap
  if (perm !== 'granted') return toast('Notifications weren’t allowed — turn them on in iPhone Settings → Notifications → Tally');
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await pushApi('GET', '/push/key');
    const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((publicKey.length + 3) % 4)), c => c.charCodeAt(0));
    let sub = await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe().catch(() => {});
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await pushApi('POST', '/push/subscribe', { subscription: sub.toJSON(), label: deviceLabel() });
    state.settings.pushDevice = { endpoint: sub.endpoint };
    state.settings.push.enabled = true;
    save(); await uploadPushConfig(true);
    toast('Notifications are on for this device'); ui.pushStatus = null; render();
  } catch (e) { toast(e.message); }
}
async function disablePushHere() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) { await pushApi('POST', '/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
  } catch {}
  state.settings.pushDevice = { endpoint: null }; persist(); ui.pushStatus = null; render(); toast('Notifications off for this device');
}
async function loadPushStatus() {
  if (ui.pushStatus || !pushReady()) return;
  ui.pushStatus = 'loading';
  try { ui.pushStatus = await pushApi('GET', '/push/status'); } catch (e) { ui.pushStatus = { error: e.message }; }
  if (ui.settingsOpen) safeRender();
}
function notificationsCard() {
  const p = state.settings.push, on = !!state.settings.pushDevice?.endpoint;
  const st = ui.pushStatus && ui.pushStatus !== 'loading' ? ui.pushStatus : null;
  if (ui.settingsOpen && !ui.pushStatus && pushReady()) setTimeout(loadPushStatus, 0);
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  return `<section class="card">
    <div class="card-head"><h2>🔔 Notifications</h2><span class="pill">${on ? 'On for this device' : 'Off here'}</span></div>
    <p class="faint">Alerts on your phone even when Tally is closed, sent by your Cloudflare Worker. Every phone that turns them on gets the same alerts.</p>
    ${!pushReady() ? '<div class="note warn">Set up the worker URL and widget key first (Home-screen widget section) — notifications use the same ones.</div>' : ''}
    ${ios && !isStandalone() ? '<div class="note warn">On iPhone, notifications only work when Tally is opened from its Home Screen icon (Share → Add to Home Screen), not from a Safari tab.</div>' : ''}
    ${st?.error ? `<div class="note warn">${esc(st.error)}</div>` : ''}
    <label class="check"><input type="checkbox" id="pn-goal" ${p.goalCheckin ? 'checked' : ''}><span>🎯 Month-end goal check-in <span class="faint">— evening of the last day of the month</span></span></label>
    <label class="check"><input type="checkbox" id="pn-budget" ${p.budgetAlerts ? 'checked' : ''}><span>📊 Budget warnings when a category reaches
      <select class="input" id="pn-threshold" style="width:auto;padding:2px 6px;display:inline-block;margin:0 2px">${[75, 80, 90].map(v => `<option value="${v}" ${p.threshold === v ? 'selected' : ''}>${v}%</option>`).join('')}</select> and when it goes over</span></label>
    ${p.budgetAlerts ? '<p class="faint" style="margin:-4px 0 10px 26px">Between 7 am and 10 pm. Plaid banks are checked the moment a charge arrives; SimpleFIN banks every 3 hours (for those your worker keeps your SimpleFIN link so it can read your transactions).</p>' : ''}
    <label class="check"><input type="checkbox" id="pn-newtxn" ${p.newTxns !== false ? 'checked' : ''}><span>💳 New transactions as they arrive <span class="faint">— Plaid banks only, like “−$42.18 Meijer”</span></span></label>
    <div class="btn-row">
      ${on ? '<button class="btn" data-act="pn-off">Turn off for this device</button>' : '<button class="btn primary" data-act="pn-on">Turn on for this device</button>'}
      <button class="btn" data-act="pn-save">Save</button>
      ${on ? '<button class="btn" data-act="pn-test">Send a test</button>' : ''}
    </div>
    ${st && !st.error ? `<p class="faint" style="margin-top:10px">Devices getting alerts: ${st.devices?.length ? st.devices.map(esc).join(', ') : 'none yet'}${st.cron ? ` · last check ${timeAgo(st.cron.at)}${st.cron.checked?.length ? ' (' + esc(st.cron.checked.join(', ')) + ')' : ''}` : ' · the hourly check hasn’t run yet (add the Cron Trigger)'}</p>` : ''}
  </section>`;
}

/* ---------- Home value ---------- */
function workerUrl() { return normalizeWorkerUrl(state.settings.cloud?.url) || normalizeWorkerUrl(state.settings.widget?.url) || normalizeWorkerUrl(state.settings.proxy) || ''; }
function editHome(a) {
  const e = a?.estimate;
  openModal(`
    <h2>🏠 ${a ? esc(acctName(a)) : 'Add your home'}</h2>
    <p class="faint">Your home is tracked on its own and left out of net worth unless you choose to include it (Overview → Net worth).</p>
    <label class="field"><span>Address</span><input class="input" name="address" value="${esc(a?.address || '')}" placeholder="123 Main St, Westland, MI 48185" required autocomplete="street-address"></label>
    <label class="field"><span>Name (optional)</span><input class="input" name="name" value="${esc(a ? (a.nickname || a.name) : '')}" placeholder="Home"></label>
    <label class="field"><span>Current value</span><input class="input" name="value" type="number" step="1" min="0" value="${a ? Math.round(a.balance) : ''}" placeholder="Leave blank to look it up"></label>
    ${e ? `<div class="note">${e.source} estimate <b class="num">${money(e.price, { cents: false })}</b> (likely ${money(e.low, { cents: false })}–${money(e.high, { cents: false })}) · checked ${timeAgo(e.at)}</div>` : ''}
    <label class="check"><input type="checkbox" name="autoValue" ${!a || a.autoValue ? 'checked' : ''}> Update the estimate automatically each month <span class="faint">(RentCast, through your worker)</span></label>
    <div class="modal-actions">
      ${a ? '<button class="btn danger" value="delete" formnovalidate>Remove</button><button class="btn" value="refresh" formnovalidate>Check value now</button><span class="spacer"></span>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="ok">${a ? 'Save' : 'Add home'}</button>
    </div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      const address = f.address.trim();
      let h = a;
      if (!h) {
        if (state.demo) clearDemo();
        h = { id: uid(), source: 'manual', type: 'property', org: '', balance: 0, hidden: false, balanceDate: Date.now() };
        state.accounts.push(h);
      }
      const changedAddress = h.address !== address;
      h.address = address;
      h.name = f.name.trim() || address.split(',')[0] || 'Home';
      h.nickname = '';
      h.autoValue = !!f.autoValue;
      if (f.value !== '' && +f.value !== Math.round(h.balance)) { h.balance = round2(+f.value); h.balanceDate = Date.now(); }
      if (changedAddress) delete h.estimate;
      takeSnapshot(); save(); render();
      if ((f.value === '' || changedAddress) && h.autoValue) refreshHomeValue(h, { manual: true });
    }, null,
    v => {
      if (v === 'refresh') { refreshHomeValue(a, { manual: true }); return; }
      if (v === 'delete') {
        if (!confirmInline('Remove your home from Tally?')) return false;
        state.accounts = state.accounts.filter(x => x.id !== a.id); takeSnapshot(); save(); render();
      }
    });
}
async function refreshHomeValue(a, { manual = false } = {}) {
  if (!a || !a.address) return;
  const base = workerUrl();
  if (!base) { if (manual) toast('Home estimates need your worker — set it up under Sync or Widget first'); return; }
  try {
    const res = await fetch(`${base}/home-value?address=${encodeURIComponent(a.address)}`);
    const text = await res.text();
    let d = null; try { d = JSON.parse(text); } catch {}
    // Older worker code doesn't know this address and answers in plain text.
    if (!d) throw new Error(/target/i.test(text) || res.status === 400 || res.status === 404 ? 'Your worker needs the new code for home values — paste proxy/simplefin-proxy.js into Cloudflare and Deploy' : `Worker returned ${res.status}`);
    if (!res.ok || !d.price) throw new Error(d.error || `No estimate found for that address (${res.status})`);
    a.estimate = { price: d.price, low: d.low, high: d.high, at: d.at || Date.now(), source: d.source || 'RentCast' };
    a.balance = round2(d.price); a.balanceDate = Date.now();
    takeSnapshot(); save(); render();
    if (manual) toast(`Estimated value: ${money(d.price, { cents: false })}`);
  } catch (e) {
    if (manual) toast(e.message === 'Failed to fetch' ? 'Couldn’t reach your worker' : e.message);
  }
}
function maybeRefreshHomes() {
  if (!state || state.demo) return;
  for (const a of state.accounts) if (a.type === 'property' && a.autoValue && a.address && (!a.estimate || Date.now() - a.estimate.at > 30 * 86400000)) refreshHomeValue(a);
}

function addManualAccount() {
  openModal(`
    <h2>Add an account by hand</h2>
    <p class="faint">Use this for anything SimpleFIN can’t reach — update the balance whenever you check it.</p>
    <label class="field"><span>Name</span><input class="input" name="name" required placeholder="e.g. Pension, HSA, Car"></label>
    <div class="row">
      <label class="field"><span>Type</span><select class="input" name="type">${Object.entries(ACCOUNT_TYPES).map(([k, v]) => `<option value="${k}" ${k === 'retirement' ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
      <label class="field"><span>Balance (or amount owed)</span><input class="input" name="balance" type="number" step="0.01" required></label>
    </div>
    <label class="field"><span>Institution (optional)</span><input class="input" name="org"></label>
    <div class="modal-actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Add</button></div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      if (state.demo) clearDemo();
      const asset = ACCOUNT_TYPES[f.type].asset;
      state.accounts.push({ id: uid(), source: 'manual', name: f.name.trim(), org: f.org.trim(), type: f.type, balance: round2(asset ? +f.balance : -Math.abs(+f.balance)), hidden: false, balanceDate: Date.now() });
      takeSnapshot(); save(); render();
    });
}

function editBudget(catId) {
  const c = cat(catId), m = ui.budgetMonth;
  // Exactly the charges the Budget page counts for this category (same rules as monthSpending), oldest first,
  // so the running total on the last row equals the category's total.
  const inCat = monthTxns(m).filter(t => t.category === catId).sort((x, y) => x.date.localeCompare(y.date));
  const counted = inCat.filter(t => t.amount < 0 && !t.excluded && !(t.goalId && goalById(t.goalId)));
  const notCounted = inCat.filter(t => !counted.includes(t));
  let run = 0;
  const countedRows = counted.map(t => { run -= t.amount; return catTxnRow(t, run); }).join('');
  const total = run;
  openModal(`
    <h2>${c.emoji} ${esc(c.name)}</h2>
    <label class="check"><input type="checkbox" name="excluded" ${c.excluded ? 'checked' : ''}> Exclude from budget (e.g. work expenses you get reimbursed for)</label>
    <div class="row" id="budget-fields" ${c.excluded ? 'hidden' : ''}>
      <label class="field"><span>Monthly budget</span><input class="input" name="amount" type="number" step="1" min="0" value="${c.excluded ? (c.budget || 0) : budgetFor(catId, m)}"></label>
      <label class="field"><span>Applies to</span><select class="input" name="scope"><option value="all">Every month</option><option value="month">${monthLabel(m)} only</option></select></label>
    </div>
    <label class="field" id="due-field" ${c.excluded ? 'hidden' : ''}><span>Bill due day <span class="faint" style="font-weight:400">— optional, for fixed bills like a mortgage</span></span>
      <select class="input" name="dueDay"><option value="">Not a fixed bill</option>${Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}" ${c.dueDay === i + 1 ? 'selected' : ''}>The ${ordinal(i + 1)} of every month</option>`).join('')}</select>
    </label>
    <div class="row">
      <label class="field"><span>Name</span><input class="input" name="name" value="${esc(c.name)}" required></label>
      <label class="field" style="flex:0 0 80px"><span>Emoji</span><input class="input" name="emoji" value="${esc(c.emoji)}" maxlength="4"></label>
    </div>
    <label class="field"><span>Parent category</span><input class="input" name="group" value="${esc(c.excluded ? '' : c.group || '')}" list="group-list" placeholder="None — stands on its own"><datalist id="group-list">${parentNames().map(g => `<option value="${esc(g)}">`).join('')}</datalist></label>
    ${inCat.length ? `<div class="field"><span>${monthLabel(m)} <span class="faint" style="font-weight:400">· oldest first, with a running total</span></span>
      <div class="txn-list cat-txns">${countedRows || '<p class="faint" style="padding:12px 14px;margin:0">No spending counted this month.</p>'}
        ${notCounted.length ? `<div class="cat-sub">Not counted (${notCounted.length}) — refunds, credits, excluded or paid from a goal</div>${notCounted.map(t => catTxnRow(t, null)).join('')}` : ''}
      </div></div>` : `<p class="faint">No transactions in ${monthLabel(m)}.</p>`}
    <div class="modal-actions">
      <div class="cat-total"><span>${counted.length} charge${counted.length === 1 ? '' : 's'} in ${monthLabel(m).split(' ')[0]}</span><b class="num">${money(total)}</b></div>
      <span class="spacer"></span>
      <button class="btn danger" value="delete" formnovalidate>Delete</button>
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="ok">Save</button>
    </div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      c.excluded = !!f.excluded;
      if (+f.dueDay > 0 && !c.excluded) c.dueDay = +f.dueDay; else delete c.dueDay;
      const amt = Math.max(0, +f.amount || 0);
      if (c.excluded) { c.name = f.name.trim(); c.emoji = f.emoji.trim() || c.emoji; c.group = 'Excluded'; save(); render(); return; }
      if (f.scope === 'month') { (state.budgetOverrides[m] ||= {})[catId] = amt; }
      else { c.budget = amt; for (const k in state.budgetOverrides) delete state.budgetOverrides[k][catId]; }
      c.name = f.name.trim(); c.emoji = f.emoji.trim() || c.emoji;
      c.group = f.group.trim() === 'Excluded' ? '' : f.group.trim();
      save(); render();
    }, form => {
      const sync = () => { const ex = form.excluded.checked; $('#budget-fields', form).hidden = ex; $('#due-field', form).hidden = ex; form.group.closest('.field').hidden = ex; };
      form.excluded.addEventListener('change', sync); sync();
      form.addEventListener('click', e => { const r = e.target.closest('.txn'); if (r) { e.preventDefault(); $('#modal').close(); editTxn(r.dataset.id); } });
    },
    v => {
      if (v === 'delete') {
        if (!confirmInline(`Delete “${c.name}”? Its transactions move to Uncategorized.`)) return false;
        state.categories = state.categories.filter(x => x.id !== catId);
        for (const t of state.transactions) if (t.category === catId) { t.category = 'uncategorized'; touch(t); }
        for (const k in state.rules) if (state.rules[k] === catId) delete state.rules[k];
        save(); render();
      }
    });
}
function addCategory(excluded = false) {
  openModal(`
    <h2>${excluded ? 'New excluded category' : 'New budget category'}</h2>
    ${excluded ? '<p class="faint">Spending here is tracked but never counts toward your budget.</p>' : ''}
    <div class="row">
      <label class="field"><span>Name</span><input class="input" name="name" required placeholder="e.g. Pets"></label>
      <label class="field" style="flex:0 0 80px"><span>Emoji</span><input class="input" name="emoji" value="🏷️" maxlength="4"></label>
    </div>
    <div class="row">
      ${excluded ? '' : `<label class="field"><span>Monthly budget</span><input class="input" name="amount" type="number" min="0" step="1" required></label>
      <label class="field"><span>Parent category</span><input class="input" name="group" value="" list="group-list2" placeholder="None">`}${excluded ? '' : `<datalist id="group-list2">${parentNames().map(g => `<option value="${esc(g)}">`).join('')}</datalist></label>`}
    </div>
    <div class="modal-actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Add</button></div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      state.categories.push(excluded
        ? { id: 'c-' + uid(), name: f.name.trim(), emoji: f.emoji.trim() || '🏷️', group: 'Excluded', budget: 0, excluded: true }
        : { id: 'c-' + uid(), name: f.name.trim(), emoji: f.emoji.trim() || '🏷️', group: (f.group || '').trim(), budget: Math.max(0, +f.amount) });
      save(); render();
    });
}

function editGoal(id) {
  const g = id ? state.goals.find(x => x.id === id) : null;
  openModal(`
    <h2>${g ? 'Edit goal' : 'New goal'}</h2>
    <div class="row">
      <label class="field" style="flex:0 0 80px"><span>Emoji</span><input class="input" name="emoji" value="${esc(g?.emoji || '🎯')}" maxlength="4"></label>
      <label class="field"><span>Name</span><input class="input" name="name" value="${esc(g?.name || '')}" required placeholder="e.g. Emergency fund"></label>
    </div>
    <div class="row">
      <label class="field"><span>Target amount</span><input class="input" name="target" type="number" step="1" min="1" value="${g?.target ?? ''}" required></label>
      <label class="field"><span>Target date (optional)</span><input class="input" name="due" type="date" value="${g?.due || ''}"></label>
    </div>
    <div class="field"><span>How will you save for it?</span>
      <div class="chips" id="goal-mode">
        <button type="button" class="chip ${!g || hasPlan(g) || g.yearly > 0 ? 'active' : ''}" data-mode="plan">Monthly plan</button>
        <button type="button" class="chip ${g && !hasPlan(g) && !(g.yearly > 0) ? 'active' : ''}" data-mode="target">Just a target</button>
      </div>
    </div>
    <div id="goal-plan">
      <div class="row">
        <label class="field"><span>Monthly contribution</span><input class="input" name="monthly" type="number" step="1" min="0" value="${g?.monthly || ''}" placeholder="e.g. 250"></label>
        <label class="field"><span>Target yearly amount</span><input class="input" name="yearly" type="number" step="1" min="0" value="${g?.yearly || ''}" placeholder="e.g. 3000"></label>
      </div>
      <p class="faint" style="margin-top:-4px">Fill in either one and Tally works out the other. At the end of each month it asks whether to add your monthly contribution, and it counts toward your monthly plan.</p>
    </div>
    <p class="faint" id="goal-target-hint" style="margin-top:-4px">No monthly amount: Tally won’t ask at the end of the month and won’t put leftover money into it. Add to it yourself with <b>+ Contribute</b> whenever you want.</p>
    ${g && goalExpenses(g).length ? `<div class="field"><span>Paid from this goal (${money(goalSpent(g))})</span><div class="txn-list">${goalExpenses(g).map(txnRow).join('')}</div></div>` : ''}
    ${g && g.contributions.length ? `<div class="field"><span>Contributions</span><div class="txn-list">${[...g.contributions].reverse().map(c => `<div class="txn" style="cursor:default"><div class="txn-ico">${c.amount >= 0 ? '➕' : '➖'}</div><div><div class="txn-desc">${dayLabel(c.date)}</div>${c.note ? `<div class="txn-meta">${esc(c.note)}</div>` : ''}</div><div class="txn-amt num ${c.amount >= 0 ? 'pos' : 'neg'}">${money(c.amount, { sign: true })} <button class="link-btn" value="rm:${c.id}" formnovalidate title="Remove">✕</button></div></div>`).join('')}</div></div>` : ''}
    <div class="modal-actions">
      ${g ? '<button class="btn danger" value="delete" formnovalidate>Delete goal</button><span class="spacer"></span>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="ok">${g ? 'Save' : 'Create'}</button>
    </div>`,
    form => {
      const f = Object.fromEntries(new FormData(form));
      const targetOnly = $('#goal-mode .chip.active', form)?.dataset.mode === 'target';
      let monthly = targetOnly ? 0 : Math.max(0, +f.monthly || 0), yearly = targetOnly ? 0 : Math.max(0, +f.yearly || 0);
      if (!monthly && yearly) monthly = Math.round(yearly / 12); // a yearly amount alone still means a monthly plan
      const data = { emoji: f.emoji.trim() || '🎯', name: f.name.trim(), target: +f.target, due: f.due || null, monthly, yearly };
      if (g) Object.assign(g, data); else state.goals.push({ id: uid(), contributions: [], promptedThrough: addMonths(monthKey(new Date()), -1), ...data });
      save(); render();
    },
    form => {
      // Typing in one box fills the other until you edit it yourself.
      let mAuto = !g?.monthly, yAuto = !g?.yearly;
      const setMode = mode => {
        for (const c of $$('#goal-mode .chip', form)) c.classList.toggle('active', c.dataset.mode === mode);
        $('#goal-plan', form).hidden = mode === 'target';
        $('#goal-target-hint', form).hidden = mode !== 'target';
      };
      setMode($('#goal-mode .chip.active', form).dataset.mode);
      $('#goal-mode', form).addEventListener('click', e => { const c = e.target.closest('.chip'); if (c) setMode(c.dataset.mode); });
      form.monthly.addEventListener('input', () => { mAuto = false; if (yAuto) form.yearly.value = form.monthly.value ? Math.round(+form.monthly.value * 12) : ''; });
      form.yearly.addEventListener('input', () => { yAuto = false; if (mAuto) form.monthly.value = form.yearly.value ? Math.round(+form.yearly.value / 12) : ''; });
      form.addEventListener('click', e => { const r = e.target.closest('.txn[data-id]'); if (r && !e.target.closest('button')) { e.preventDefault(); $('#modal').close(); editTxn(r.dataset.id); } });
    },
    v => {
      if (v === 'delete') {
        const linked = goalExpenses(g).length;
        if (!confirmInline(`Delete “${g.name}”?${linked ? ` Its ${linked} expense${linked === 1 ? '' : 's'} will count toward your budget again.` : ''}`)) return false;
        for (const t of goalExpenses(g)) { delete t.goalId; touch(t); }
        state.goals = state.goals.filter(x => x.id !== id); save(); render();
      } else if (v.startsWith('rm:')) {
        g.contributions = g.contributions.filter(c => c.id !== v.slice(3)); save(); render();
        setTimeout(() => editGoal(id), 0);
      }
    });
}
function contribute(id) {
  const g = state.goals.find(x => x.id === id);
  const remaining = Math.max(0, g.target - goalSaved(g));
  openModal(`
    <h2>${esc(g.emoji)} ${esc(g.name)}</h2>
    <p class="faint num">${money(goalSaved(g), { cents: false })} saved · ${money(remaining, { cents: false })} to go</p>
    <div class="row">
      <label class="field"><span>Amount</span><input class="input" name="amount" type="number" step="0.01" min="0.01" required inputmode="decimal"></label>
      <label class="field"><span>Date</span><input class="input" name="date" type="date" value="${isoDate(new Date())}" required></label>
    </div>
    <div class="btn-row" style="margin-bottom:12px">${[25, 50, 100, 250, 500].map(v => `<button type="button" class="btn small" data-quick="${v}">$${v}</button>`).join('')}</div>
    <label class="field"><span>Note</span><input class="input" name="note" placeholder="Optional — e.g. moved from LOC savings"></label>
    <div class="modal-actions">
      <button class="btn" value="withdraw">Withdraw</button><span class="spacer"></span>
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="ok">Add</button>
    </div>`,
    form => add(form, 1),
    form => form.addEventListener('click', e => { const q = e.target.closest('[data-quick]'); if (q) form.amount.value = q.dataset.quick; }),
    (v, form) => { if (v === 'withdraw') { if (!form.reportValidity()) return false; add(form, -1); } });
  function add(form, sign) {
    const f = Object.fromEntries(new FormData(form));
    const before = goalSaved(g);
    g.contributions.push({ id: uid(), date: f.date, amount: round2(sign * Math.abs(+f.amount)), note: f.note.trim() });
    save(); render();
    if (before < g.target && goalSaved(g) >= g.target) toast(`🎉 ${g.name} reached!`);
    else toast(sign > 0 ? `Added ${money(+f.amount)} to ${g.name}` : `Withdrew ${money(+f.amount)}`);
  }
}

/* ---------- End-of-month goal check-in ---------- */
function lastDayOfMonth(d = new Date()) { return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate(); }
// Months that have ended (or end today) and haven't been asked about yet.
function dueCheckin() {
  const now = new Date(), cur = monthKey(now);
  const latest = now.getDate() === lastDayOfMonth(now) ? cur : addMonths(cur, -1);
  let month = null; const goals = [];
  for (const g of state.goals) {
    if (!(g.monthly > 0)) continue;
    if (!g.promptedThrough) { g.promptedThrough = addMonths(cur, -1); continue; }
    if (g.promptedThrough >= latest) continue;
    const next = addMonths(g.promptedThrough, 1);
    if (!month || next < month) month = next;
  }
  if (!month) return null;
  for (const g of state.goals) if (g.monthly > 0 && g.promptedThrough && addMonths(g.promptedThrough, 1) === month) goals.push(g);
  return { month, goals };
}
function maybeCheckin() {
  if (!state || state.demo || $('#modal').open) return;
  const due = dueCheckin();
  save();
  if (!due) return;
  const { month, goals } = due;
  const lastDate = `${month}-${pad(lastDayOfMonth(parseISO(month + '-01')))}`;
  const name = parseISO(month + '-01').toLocaleDateString('en-US', { month: 'long' });
  openModal(`
    <h2>${name} goal check-in</h2>
    <p class="faint">${name} ${month < monthKey(new Date()) ? 'has ended' : 'ends today'}. Do you want to put this month’s contributions into your goals?</p>
    ${goals.map(g => {
      const left = Math.max(0, g.target - goalSaved(g));
      return `<div class="checkin-row">
        <label class="check" style="margin:0"><input type="checkbox" name="on-${g.id}" ${left > 0 ? 'checked' : ''}> <span>${esc(g.emoji)} <b>${esc(g.name)}</b><br><span class="faint">${left > 0 ? money(left, { cents: false }) + ' to go' : 'already reached'}</span></span></label>
        <input class="input num" name="amt-${g.id}" type="number" step="0.01" min="0" value="${Math.min(g.monthly, left || g.monthly)}">
      </div>`;
    }).join('')}
    <div class="modal-actions">
      <button class="btn" value="skip" formnovalidate>Skip ${name}</button><span class="spacer"></span>
      <button class="btn" value="cancel" formnovalidate>Ask me later</button>
      <button class="btn primary" value="ok">Add contributions</button>
    </div>`,
    form => {
      let total = 0;
      for (const g of goals) {
        const amt = round2(+form[`amt-${g.id}`].value || 0);
        if (form[`on-${g.id}`].checked && amt > 0) {
          g.contributions.push({ id: uid(), date: lastDate, amount: amt, note: `${name} monthly contribution` });
          total += amt;
        }
        g.promptedThrough = month;
      }
      save(); render();
      toast(total ? `Added ${money(total)} to your goals` : 'Nothing added');
      setTimeout(maybeCheckin, 400);
    }, null,
    v => {
      if (v === 'skip') {
        for (const g of goals) g.promptedThrough = month;
        save(); render(); setTimeout(maybeCheckin, 400);
      }
    });
}

/* =========================================================================
   Events
   ========================================================================= */
document.addEventListener('click', async e => {
  const tabBtn = e.target.closest('.tabbar button');
  if (tabBtn) {
    if (!state) return;
    ui.tab = tabBtn.dataset.tab; ui.settingsOpen = false; render(); window.scrollTo(0, 0); return;
  }
  const r = e.target.closest('[data-range]');
  if (r) { ui.range = r.dataset.range; render(); return; }
  const el = e.target.closest('[data-act]');
  if (!el || el.closest('dialog')) return;
  const act = el.dataset.act, id = el.dataset.id;
  switch (act) {
    case 'start-demo':
      if (state && !state.demo && state.accounts.length && !confirmInline('Replace your data with sample data? Download a backup first if you want to keep it.')) return;
      ui.settingsOpen = false; ui.tab = 'overview'; loadDemo(); break;
    case 'start-join': state = freshState(); persist(); ui.settingsOpen = true; render(); setTimeout(() => $('#household-card')?.scrollIntoView({ block: 'start' }), 50); break;
    case 'start-connect':
      state = freshState(); save(); ui.settingsOpen = true; render(); break;
    case 'open-settings': ui.settingsOpen = true; render(); window.scrollTo(0, 0); break;
    case 'close-settings': ui.settingsOpen = false; render(); break;
    case 'goto': if (MINI) { openFull(el.dataset.tab); break; } ui.tab = el.dataset.tab; render(); window.scrollTo(0, 0); break;
    case 'sync': syncNow(); break;
    case 'plaid-connect': plaidConnect(); break;
    case 'dup-merge': dupMerge(el.dataset.keep, el.dataset.drop); break;
    case 'dup-ignore': (state.settings.notDup ||= {})[[el.dataset.keep, el.dataset.drop].sort().join('|')] = true; save(); render(); break;
    case 'plaid-reconnect': plaidConnect(id); break;
    case 'plaid-remove': plaidRemove(id); break;
    case 'plaid-refresh': plaidRefreshNow(el); break;
    case 'pn-on': enablePushHere(); break;
    case 'pn-off': disablePushHere(); break;
    case 'pn-save': {
      const p = state.settings.push;
      p.goalCheckin = $('#pn-goal').checked; p.budgetAlerts = $('#pn-budget').checked; p.threshold = +$('#pn-threshold').value; p.newTxns = $('#pn-newtxn').checked;
      save(); if (p.enabled && pushReady()) uploadPushConfig(true).then(() => toast('Notification settings saved')); else toast('Saved'); render(); break;
    }
    case 'pn-test': pushApi('POST', '/push/test').then(r => toast(r.sent ? `Sent to ${r.sent} device${r.sent === 1 ? '' : 's'}` : 'No devices received it — try turning notifications off and on')).catch(e => toast(e.message)); break;
    case 'toggle-home':
      state.settings.includeHome = !state.settings.includeHome; save(); render();
      toast(state.settings.includeHome ? 'Home included in net worth' : 'Home left out of net worth'); break;
    case 'add-home': editHome(null); break;
    case 'refresh-home': refreshHomeValue(acct(id), { manual: true }); break;
    case 'toggle-retire':
      state.settings.includeRetirement = !state.settings.includeRetirement; save(); render();
      toast(state.settings.includeRetirement ? 'Retirement included in net worth' : 'Retirement left out of net worth'); break;
    case 'sf-connect': {
      const token = $('#sf-token').value.trim();
      if (!token) return toast('Paste your setup token first');
      el.disabled = true; el.textContent = 'Connecting…';
      try {
        const proxyEl = $('#sf-proxy'); if (proxyEl) state.settings.proxy = proxyEl.value.trim();
        state.settings.sfAccess = await sfClaim(token);
        state.settings.lastSync = null;
        save();
        await syncNow();
        ui.settingsOpen = false; ui.tab = 'overview'; render();
      } catch (err) {
        toast(err.message); el.disabled = false; el.textContent = 'Connect';
        state.settings.lastSyncError = err.message; save();
      }
      break;
    }
    case 'sf-add-more':
      toast('Add the bank in SimpleFIN Bridge — it shows up here on the next sync');
      window.open('https://bridge.simplefin.org', '_blank', 'noopener'); break;
    case 'sf-disconnect':
      if (!confirmInline('Disconnect SimpleFIN? Your existing accounts and transactions stay here. You can also revoke Tally’s access in SimpleFIN Bridge.')) return;
      state.settings.sfAccess = null; state.settings.lastSync = null; state.settings.lastSyncError = null; save(); render(); break;
    case 'hh-start': case 'hh-join': case 'hh-sync': case 'hh-show': case 'hh-copy': case 'hh-stop': householdAction(act); break;
    case 'wg-genkey': {
      if ($('#wg-key').value && !confirmInline('Make a new key? You’ll need to update it on the worker and re-copy the widget script.')) return;
      $('#wg-key').value = newWidgetKey(); break;
    }
    case 'wg-copykey': {
      const k = $('#wg-key').value.trim(); if (!k) return toast('Generate a key first');
      try { await navigator.clipboard.writeText(k); toast('Key copied — paste it as WIDGET_KEY on the worker'); } catch { $('#wg-key').select(); toast('Select and copy the key'); }
      break;
    }
    case 'wg-cat': {
      const w = state.settings.widget; w.selected ||= [];
      const i = w.selected.indexOf(id); i >= 0 ? w.selected.splice(i, 1) : w.selected.push(id);
      readWidgetForm(); ui.widgetOpen = true; save(); render(); break;
    }
    case 'wg-save': readWidgetForm(); ui.widgetOpen = true; save(); if (state.settings.widget.enabled) pushWidget({ manual: true }); else render(); break;
    case 'wg-copyscript': readWidgetForm(); save(); copyWidgetScript(); break;
    case 'save-sync-settings':
      state.settings.proxy = $('#sf-proxy').value.trim();
      state.settings.autoSyncHours = +$('#sf-interval').value;
      save(); toast('Saved'); render(); break;
    case 'edit-account': editAccount(id); break;
    case 'add-manual': addManualAccount(); break;
    case 'edit-txn': editTxn(id); break;
    case 'add-txn': addTxn(); break;
    case 'txn-filter': ui.txnFilter = el.dataset.f; ui.txnLimit = 150; render(); break;
    case 'more-txns': ui.txnLimit += 300; render(); break;
    case 'month': ui.budgetMonth = addMonths(ui.budgetMonth, +el.dataset.d); render(); break;
    case 'edit-budget': editBudget(id); break;
    case 'toggle-parent': ui.collapsed ||= {}; ui.collapsed[el.dataset.name] = !ui.collapsed[el.dataset.name]; render(); break;
    case 'add-category': addCategory(); break;
    case 'add-excluded': addCategory(true); break;
    case 'show-excluded': ui.tab = 'transactions'; ui.txnFilter = 'excluded'; render(); window.scrollTo(0, 0); break;
    case 'show-uncat': ui.tab = 'transactions'; ui.txnFilter = 'uncategorized'; render(); window.scrollTo(0, 0); break;
    case 'add-goal': editGoal(null); break;
    case 'edit-pay': editPay(); break;
    case 'review-one': { const t = state.transactions.find(x => x.id === id); if (t) { t.reviewed = true; touch(t); save(); render(); } break; }
    case 'review-page': ui.reviewPage = Math.max(0, (ui.reviewPage || 0) + +el.dataset.d); render(); break;
    case 'review-page-done': {
      const q = reviewQueue().slice(ui.reviewPage * REVIEW_PAGE, ui.reviewPage * REVIEW_PAGE + REVIEW_PAGE);
      q.forEach(t => { t.reviewed = true; touch(t); }); save(); render(); toast(`Marked ${q.length} as reviewed`); break;
    }
    case 'review-everything': {
      const q = reviewQueue();
      if (!confirmInline(`Mark all ${q.length} transactions as reviewed?`)) break;
      q.forEach(t => { t.reviewed = true; touch(t); }); ui.reviewPage = 0; save(); render(); toast(`Marked ${q.length} as reviewed`); break;
    }
    case 'review-all-list': if (MINI) { openFull('transactions'); break; } ui.tab = 'transactions'; ui.txnFilter = 'review'; render(); window.scrollTo(0, 0); break;
    case 'scroll-accounts': if (MINI) { openFull('overview'); break; } $('#accounts-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); break;
    case 'recurring-list': openRecurringList(); break;
    case 'edit-goal': editGoal(id); break;
    case 'contribute': contribute(id); break;
    case 'export': exportBackup(); break;
    case 'wipe':
      if (!confirmInline('Erase all accounts, transactions, budgets and goals from this device? This can’t be undone.')) return;
      localStorage.removeItem(STORE_KEY); state = null; ui.settingsOpen = false; render(); break;
  }
});
document.addEventListener('input', e => {
  const k = e.target.dataset.input;
  if (k === 'txn-search') {
    ui.txnSearch = e.target.value; ui.txnLimit = 150;
    const pos = e.target.selectionStart;
    render();
    const inp = $('[data-input="txn-search"]'); inp.focus(); inp.setSelectionRange(pos, pos);
  }
});
document.addEventListener('toggle', e => { if (e.target.id === 'widget-details') ui.widgetOpen = e.target.open; }, true);
document.addEventListener('change', e => {
  if (e.target.dataset.input === 'txn-account') { ui.txnAccount = e.target.value; ui.txnLimit = 150; render(); }
  if (e.target.id === 'csv-file' && e.target.files[0]) { openCSVImport(e.target.files[0]); e.target.value = ''; }
  if (e.target.id === 'copilot-file' && e.target.files[0]) { openCopilotImport(e.target.files[0]); e.target.value = ''; }
  if (e.target.id === 'restore-file' && e.target.files[0]) { restoreBackup(e.target.files[0]); e.target.value = ''; }
});
$('#btn-sync').addEventListener('click', () => { if (state) syncNow(); });
$('#btn-settings').addEventListener('click', () => { if (!state) state = freshState(), save(); ui.settingsOpen = !ui.settingsOpen; render(); window.scrollTo(0, 0); });
$('#btn-privacy').addEventListener('click', () => {
  if (!state) return;
  state.settings.privacy = !state.settings.privacy; save(); render();
  toast(state.settings.privacy ? 'Amounts hidden' : 'Amounts shown');
});

function readWidgetForm() {
  const w = state.settings.widget;
  if (!$('#wg-url')) return;
  w.enabled = $('#wg-enabled').checked;
  w.url = normalizeWorkerUrl($('#wg-url').value);
  w.key = $('#wg-key').value.trim();
  w.showSynced = $('#wg-synced').checked;
}
function exportBackup() {
  const copy = JSON.parse(JSON.stringify(state));
  const keep = confirmInline('Include your SimpleFIN connection in the backup?\n\nOK = include (anyone with the file could read your transactions)\nCancel = leave it out (you’d reconnect after restoring)');
  if (!keep) copy.settings.sfAccess = null;
  const blob = new Blob([JSON.stringify(copy, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tally-backup-${isoDate(new Date())}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function restoreBackup(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!data.accounts || !data.transactions) throw new Error();
      if (!confirmInline('Replace everything on this device with this backup?')) return;
      const base = freshState();
      state = { ...base, ...data, settings: { ...base.settings, ...(data.settings || {}) } };
      save(); ui.settingsOpen = false; render(); toast('Backup restored');
    } catch { toast('That isn’t a Tally backup file'); }
  };
  reader.readAsText(file);
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), Math.max(2600, msg.length * 55));
}

/* =========================================================================
   Boot
   ========================================================================= */
if (MINI) {
  document.body.classList.add('mini');
  if (HOST) document.body.classList.add('in-host');
  document.title = 'Tally';
  const head = document.createElement('header');
  head.className = 'mini-head';
  head.innerHTML = `
    <span class="brand-mark mini-logo" aria-hidden="true"></span>
    <div class="mini-titles"><div class="mini-title">Tally</div><div class="mini-status" id="mini-status"></div></div>
    <div class="mini-btns">
      <button class="icon-btn" id="mini-sync" title="Sync now" aria-label="Sync now"><svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.7M20 4v4.7h-4.7M20 12a8 8 0 0 1-13.7 5.6L4 15.3M4 20v-4.7h4.7"/></svg></button>
      <button class="icon-btn" id="mini-privacy" title="Hide amounts" aria-label="Hide amounts"><svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg></button>
      <button class="icon-btn" id="mini-settings" title="Settings" aria-label="Settings"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg></button>
      ${HOST ? '<button class="icon-btn" id="mini-hide" title="Hide" aria-label="Hide"><svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg></button>' : ''}
    </div>`;
  document.body.insertBefore(head, $('main'));
  const foot = document.createElement('footer');
  foot.className = 'mini-foot';
  foot.innerHTML = `
    <div class="mini-actions">
      <button class="mini-act primary" id="mini-add"><span>＋</span> Transaction</button>
      <button class="mini-act" id="mini-budget"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/></svg> Budget</button>
      <button class="mini-act" id="mini-goals"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></svg> Goals</button>
    </div>
    <div class="mini-links">
      <button class="link-btn" id="mini-full"><svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-8 8M10 6H5a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5"/></svg> Open full Tally</button>
      ${HOST ? '<button class="link-btn quiet" id="mini-quit">Quit</button>' : ''}
    </div>`;
  document.body.insertBefore(foot, $('main').nextSibling);
  const on = (id, fn) => $('#' + id)?.addEventListener('click', fn);
  on('mini-sync', () => { if (state) { cloudReady() && cloudSync({ manual: true }); syncNow(); } });
  on('mini-privacy', () => $('#btn-privacy').click());
  on('mini-settings', () => { if (!state) state = freshState(), persist(); ui.settingsOpen = !ui.settingsOpen; render(); $('main').scrollTop = 0; });
  on('mini-hide', () => hostSend('hide'));
  on('mini-quit', () => hostSend('quit'));
  on('mini-add', () => state && addTxn());
  on('mini-budget', () => openFull('budget'));
  on('mini-goals', () => openFull('goals'));
  on('mini-full', () => openFull('overview'));
  // The tray window calls this each time it pops up.
  window.tallyShown = () => { if (!state) return; (cloudReady() ? cloudSync() : Promise.resolve()).finally(() => { pollPlaid(); maybeAutoSync(); safeRender(); }); };
  setInterval(renderMiniStatus, 30000);
} else if (TITLES[location.hash.slice(1)]) ui.tab = location.hash.slice(1);
if (state) { takeSnapshot(); save(); }
render();
// v1.20.4: Plaid history imported earlier landed as "to review" — mark charges older than 14 days reviewed, once per device.
if (state && !state.settings.plaidHistoryReviewed) {
  const cut = addDaysISO(isoDate(new Date()), -14);
  let n = 0;
  for (const t of state.transactions) if (t.source === 'plaid' && !t.reviewed && t.date < cut) { t.reviewed = true; touch(t); n++; }
  state.settings.plaidHistoryReviewed = true; save();
  if (n) setTimeout(() => toast(`Marked ${n} older Plaid transactions as reviewed`), 1500);
}
(cloudReady() ? cloudSync() : Promise.resolve()).finally(() => { pollPlaid(); maybeAutoSync(); maybeRefreshHomes(); setTimeout(maybeCheckin, 600); resumePlaidOAuth(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state) { (cloudReady() ? cloudSync() : Promise.resolve()).finally(() => { pollPlaid(); maybeAutoSync(); safeRender(); maybeCheckin(); }); } });
// Plaid news: the worker hears from Plaid instantly; ask it every minute while Tally is on screen (a tiny request when nothing changed).
function pollPlaid() { if (state && plaidReady() && navigator.onLine) plaidPull({ quiet: false }).catch(e => { ui.plaidError = e.message; renderSyncStatus(); }); }
setInterval(() => { if (document.visibilityState === 'visible') pollPlaid(); }, 60000);
setInterval(() => state && maybeAutoSync(), 5 * 60000);
setInterval(() => { if (state && document.visibilityState === 'visible') cloudSync(); }, 90000);
window.addEventListener('online', () => state && maybeAutoSync());

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').then(reg => {
    const showUpdate = w => {
      $('#update-banner').hidden = false;
      $('#btn-update').onclick = () => w.postMessage('skip-waiting');
    };
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdate(w); });
    });
    setInterval(() => reg.update(), 60 * 60000);
    // Look for a new version whenever Tally comes back on screen, not just once an hour.
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  });
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
}
