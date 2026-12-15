# Tally — personal finance PWA

Net worth, live transactions, a category budget and savings goals. It's a static site with no build step and no server. Your data stays in the browser on the device you use it on.

## Sections
- **Overview**: shows net worth with history (1M / 3M / 1Y / All), how much sits in checking & savings vs. retirement, what you owe on cards, this month's spending, and every account.
- **Transactions**: search, filter by account, and see pending charges. Tap a transaction to recategorize it. With "Always use this category" checked, every past and future charge from that merchant follows.
- **Budget**: monthly categories (Mortgage, Groceries, Eating out, …) with a "today" marker so you can see whether you're ahead of pace. You can edit amounts for every month or for one month, and add or delete categories.
- **Goals**: set a target and an optional date, then log contributions or withdrawals. Each goal shows the monthly amount you need to reach it on time.
- **⚙ Settings**: bank connection, account types, CSV import, backup and restore.

## Hosting (GitHub Pages)
1. Create a repo (e.g. `PeekMeek/tally`), push this folder's contents to `main`.
2. Repo → Settings → Pages → Deploy from branch → `main` / root.
3. Open `https://peekmeek.github.io/tally/` on your phone → Share → **Add to Home Screen**.

When you change files, bump `CACHE` in `sw.js`. Open copies of the app will then show a "new version — Refresh" banner.

> **Privacy:** the repo only holds the app code. Your balances and transactions never go into it.

## Faster transactions with Plaid (recommended)

SimpleFIN only refreshes from your banks about once a day. Plaid tells your worker as soon as a bank has something new (pending charges included), and Tally picks it up within a minute while it's open. You can use both: banks Plaid can't reach stay on SimpleFIN or CSV.

**1. Plaid account (free Trial plan, up to 10 bank logins)**
- Sign up at <https://dashboard.plaid.com/signup>. A new US team gets the **Trial** plan, which works with real bank data. Answer the short questionnaire (personal / hobby use).
- Dashboard → **Developers → Keys**: copy your **client_id** and your **Production secret**.
- Dashboard → **Developers → API → Allowed redirect URIs**: add `https://peekmeek.github.io/Finance-App/` (needed for banks that use their own sign-in page, like Citi for the Costco Visa).

**2. Worker (dash.cloudflare.com → your worker)**
- **Edit code** → paste the new `proxy/simplefin-proxy.js` → **Deploy**.
- **Settings → Variables and Secrets**, add:
  - Secret `PLAID_CLIENT_ID` = your client_id
  - Secret `PLAID_SECRET` = your Production secret
  - Text variable `PLAID_ENV` = `production` (use `sandbox` with the Sandbox secret if you want to try it with fake banks first)
- The worker URL and widget key you already set up are used for Plaid too, and so is the hourly Cron Trigger (a safety net in case Plaid's alert is missed).

**3. Tally**
- Settings → **⚡ Plaid → + Connect a bank**. Do this in a normal browser tab (Safari, Chrome or Edge), not the Windows tray window.
- Sign in to each bank in Plaid's window: LOC Credit Union, American Express, Citi (Costco Visa), your retirement providers.
- If Tally already has that account from SimpleFIN or a Copilot/CSV import, it asks whether Plaid should **take over** that account. Say yes: Tally keeps the history, categories and notes, matches charges it already has instead of adding copies, and stops reading that account from SimpleFIN. Then remove the bank from SimpleFIN Bridge so you don't pay for it twice.
- Plaid collects about a year of history in the background; it shows up within a few minutes.
- You only connect once. Your wife's phone and the desktop pick up the same banks automatically.

**Good to know**
- **Check now** (or the sync button) asks the worker to fetch whatever Plaid already has. **Ask banks now** makes Plaid contact the banks immediately. Plaid bills that separately, so it may not work on the Trial plan; everything still arrives on its own.
- When a bank needs you to sign in again (password change, every few months for some banks), the header shows ⚠︎ and Settings → Plaid shows **Reconnect**.
- **Notifications → 💳 New transactions as they arrive** sends "−$42.18 Meijer" to your phones as charges appear, and budget warnings for Plaid banks fire right away instead of every 3 hours.
- Apple Card probably won't show up in Plaid for a web app. If it doesn't, keep importing its CSV.
- Your bank tokens are kept only on your worker. The worker checks that every Plaid alert is signed by Plaid, and Tally can only talk to it with your widget key.

## Connecting accounts (SimpleFIN Bridge)
Tally reads accounts through [SimpleFIN Bridge](https://bridge.simplefin.org). It's read-only and costs $15/year.
1. At bridge.simplefin.org, add LOC Credit Union, American Express, Citi (Costco Anywhere Visa) and your retirement provider(s).
2. Go to **Apps → New connection** and copy the setup token.
3. In Tally, open ⚙ → paste the token → **Connect**.

Tally syncs when you open it and every few hours while it's open (default is 4). SimpleFIN pulls from the banks roughly once a day and limits apps to about 24 requests a day. Expect same-day updates, not instant ones. Pending charges show up and get replaced by the posted versions automatically.

### If Connect says "Your browser blocked the request"
Some browsers won't let a web page call SimpleFIN directly (CORS). The fix is a free proxy:
1. Go to dash.cloudflare.com → Workers & Pages → Create → Hello World worker → **Edit code**.
2. Paste `proxy/simplefin-proxy.js` and set `ALLOWED_ORIGIN` to `https://peekmeek.github.io`. Then Deploy.
3. In Tally → ⚙ → *Sync proxy & schedule*, paste the worker URL → Save → Connect again.

The worker only forwards to simplefin.org, only answers your site, and stores nothing.

## Apple Card
Apple doesn't let web apps or aggregators read Apple Card. Only native iPhone apps can, through FinanceKit. Import its statements instead:
- iPhone: Wallet → Apple Card → **Card Balance** → choose a statement → **Export Transactions** → CSV.
- Tally → ⚙ → **Import a CSV statement**. The Apple format is detected automatically, and duplicates are skipped, so overlapping exports are fine.
- Tap the Apple Card account on Overview to set the current balance.

The same importer works for any bank's CSV download.

## Your data
- Everything is stored in this browser's `localStorage`. Each device keeps its own copy.
- Use **⚙ → Download backup** now and then. Clearing browser data would erase it.
- The SimpleFIN access URL works like a password for reading your transactions. It's stored only on the device. The backup asks before including it.
- The 👁 button blurs every amount, which is handy in public.

## Home-screen widget (iPhone, via Scriptable)
The widget shows what's left in this month's budget, with a ring for each category you pick. Tapping it opens Tally.

Tally sends a small summary (budget totals per category, plus when it last synced) to **your own** Cloudflare Worker. No transactions or account details are sent. The widget reads that summary, so it shows what Tally knew the last time you opened it.

**1. Worker (one time, ~10 minutes)**
1. dash.cloudflare.com → Workers & Pages → Create → *Hello World* worker. If you already made the sync proxy, reuse that worker.
2. **Edit code** → paste `proxy/simplefin-proxy.js` → check that `ALLOWED_ORIGIN` is `https://peekmeek.github.io` → **Deploy**.
3. **Storage & Databases → KV → Create namespace** called `tally`.
4. Back on the worker: **Settings → Bindings → Add → KV namespace**, variable name `TALLY_KV`, namespace `tally`.
5. In Tally: ⚙ → **Home-screen widget** → **Generate** a key → **Copy**.
6. Worker **Settings → Variables and Secrets → Add → Secret**, name `WIDGET_KEY`, value = the key → **Deploy**.

**2. Tally**
⚙ → Home-screen widget:
1. Tick **Send my budget to the widget**.
2. Paste the worker URL.
3. Tap the categories to show, in the order you want them. Medium shows the first 4, large the first 8.
4. Choose whether to show "last synced".
5. Tap **Save & update widget**.

**3. iPhone**
1. Install **Scriptable** from the App Store.
2. In Tally on your phone: ⚙ → Home-screen widget → **Copy widget script**.
3. Scriptable → **+** → paste → rename it "Tally" → Done.
4. Long-press the home screen → **Edit → Add Widget → Scriptable** → pick a size → Add.
5. Long-press the new widget → **Edit Widget** → Script: **Tally**, When Interacting: **Open URL**.

**Changing categories:** do it in Tally. Alternatively, run the Tally script inside Scriptable and choose **Choose categories**; that choice only affects the widget and overrides Tally's. You can also type names in the widget's **Parameter** field, e.g. `Groceries, Shopping, Mortgage, Gas`, which overrides both.

**Sizes:**
- Small: total left with a progress bar.
- Medium: total left plus 4 category rings.
- Large: total left, an overall bar and up to 8 rings.

Ring colors: green = on pace, orange = spending faster than the month, red = over budget.

## Sync between devices (phone, desktop, your wife's phone)
Every device keeps its own full copy of Tally and exchanges changes through your Cloudflare Worker. Synced data: transactions, categories, budgets, goals, rules, net-worth history, your take-home pay and the SimpleFIN connection. Hide-amounts mode and the household code itself stay on each device.

**Privacy:** each device encrypts the data with your household code (AES-256) before sending it. The Worker only stores the encrypted copy. Anyone who has the code and your Worker address can open it, so share the code only with devices in your household.

**Setup**
1. **Update the Worker** with the new `proxy/simplefin-proxy.js` and **Deploy**. It uses the same `TALLY_KV` storage as the widget, so there's nothing new to add.
2. **First device (your phone):** ⚙ → **Sync between devices** → paste the Worker URL → **Start syncing** → **Copy** the household code.
3. **Desktop and your wife's phone:** open Tally. On a brand-new device, tap *"Already using Tally on another device? Join your household"*; otherwise go to ⚙ → Sync between devices. Paste the Worker URL and the code → **Join household**.

**How it behaves**
- Tally syncs when it opens, when you switch back to it, about 4 seconds after any change, and every 90 seconds while it's open. There's also a **Sync now** button.
- Changes from different devices are combined. If two devices change the *same* thing (e.g. the same budget amount), the device that syncs last wins.
- New bank transactions come from SimpleFIN on whichever device opens first; the others get them through sync. The "last synced" time is shared, so the devices don't all ask SimpleFIN at once.
- Cloudflare can take up to a minute to show a change everywhere, so another device may need a moment (or **Sync now**) to catch up.
- **Stop syncing on this device** keeps the data on that device and just disconnects it from the household.

## Home value
Add your home under Overview → Accounts → **🏠 Add your home's value** (or ⚙ → Accounts → 🏠 Home). It shows under **Real estate** and is left out of net worth until you tap **Include** on the Net worth card, the same as retirement. If you add a **Mortgage loan** account, it's grouped with the home, so net worth uses your equity (value minus loan).

**Automatic monthly estimate (optional, free):**
1. Create a free account at app.rentcast.io/app/api, choose the free **Developer** plan (50 requests/month), and copy your API key.
2. Cloudflare → financeapp → Settings → Variables and Secrets → **Add → Secret**, name `RENTCAST_KEY`, paste the key → **Deploy**.
3. Update the worker code with the new `proxy/simplefin-proxy.js` (one more route) → **Deploy**.

Tally then checks the value once a month: about one lookup a month, and the worker caches results for a week. Your address goes only to RentCast, through your worker. You can always type a value yourself instead.

## Notifications (iPhone)
Sends a **month-end goal check-in** (evening of the last day of the month) and **budget warnings** (when a category reaches 90%, or your chosen level, and again when it goes over). Each alert goes out once per category per month. Every phone that turns notifications on gets the same alerts.

**Setup**
1. **Worker code:** paste the new `proxy/simplefin-proxy.js` into Cloudflare and **Deploy**. It uses the `TALLY_KV` storage and `WIDGET_KEY` you already have.
2. **Hourly schedule:** Cloudflare → financeapp → **Settings → Trigger events** (or *Triggers*) → **Add → Cron Trigger** → enter `0 * * * *` → Add/Save. This is what lets the worker check while Tally is closed.
3. **Each iPhone:** open Tally **from its Home Screen icon** (iOS 16.4+) → ⚙ → **🔔 Notifications** → **Turn on for this device** → tap **Allow** → **Send a test**.

**How budget warnings work:** every 3 hours between 7 am and 10 pm, the worker asks SimpleFIN for this month's transactions. It sorts them into categories with the same rules and corrections you've made in Tally, including excluded and goal-paid transactions, and compares the totals to your budgets. To do this the worker keeps your SimpleFIN link and can read your transactions; turn off budget warnings to remove it. It uses about 6 of SimpleFIN's ~24 daily requests.

## Windows tray app
Puts Tally next to the clock in a borderless, rounded flyout (WebView2; the installer downloads Microsoft's small WebView2 connector files, and falls back to an Edge window if it can't). **Left-click** pops up a compact Tally above the taskbar (spending left and per-day amount, transactions to review, net worth, upcoming bills, goals); click anywhere else and it hides. **Right-click** for Open full Tally · Refresh · Start with Windows · Quit. **Hover** shows "$X left of $Y" if you give it your worker URL and widget key.

**Install** (no admin needed):
1. Unzip, open the `tray` folder, double-click **Install-TallyTray.cmd**. If Windows SmartScreen warns, choose *More info → Run anyway*.
2. Press Enter to accept the Tally address, then optionally paste your worker URL and widget key for the hover summary, and choose whether it starts with Windows.
3. Windows 11 tucks new tray icons under the **^** arrow. Drag the Tally icon onto the taskbar, or turn it on in Settings → Personalization → Taskbar → Other system tray icons (it's listed as *Windows PowerShell*).
4. **First click:** the flyout keeps its own private copy of Tally, so it starts empty (also after upgrading from the Edge-window version). Tap ⚙ → Sync between devices → **Join household** with your code. From then on it stays in sync like your other devices.

You can also open the compact view in any browser at `…/Finance-App/?mini=1`.
**Uninstall:** double-click `tray\Uninstall-TallyTray.cmd`.
