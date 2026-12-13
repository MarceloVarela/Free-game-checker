# Epic Free Games Claimer (local)

Your own Chrome extension that claims the Epic Games Store's free games, and free DLC, in your own signed-in Chrome.
It's plain JavaScript with no dependencies and no build step, so this folder is the extension and every line of it is here to read.
It never updates itself: it changes only when you change these files.

## Install

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick this folder (`Desktop\epic-free-games-claimer`).
3. Pin its icon (puzzle piece → pin). Within a minute it checks Epic and claims what's free.

After changing a file, click the reload arrow on its card in `chrome://extensions`.

## What it does

- **When:** every 6 hours (Settings: 3/6/12/24), 2 minutes after Chrome starts, and 3 minutes after each drop time read from
  Epic's feed (exact UTC). If a new game has no store page yet right after a drop, it looks again every 15 minutes for 2 hours.
  **Check & claim now** runs it at any time.
- **Where it looks:** Epic's free-games feed, plus the store search for items a publisher made free (-100%): games and
  DLC. Both are asked for your country and for the US.
- **How it claims:** one background tab at a time, on the game's store page, loaded in English (`?lang=en-US`) so the
  labels can be read.
  - It clicks **Get**, then Epic's checkout buttons: **I accept**, **Add to library** or **Place order**, each at most once.
  - It stops when Epic says the order is done.
  - Between two checkouts it waits a random 30–90 s.
- **DLC:** base games are claimed first, then DLC. After it claims a game (or finds it already in your library), it looks
  up that game's free add-ons (up to 10) and claims those too. Settings: "Also claim free DLC".

## When you're not signed in to Epic

- Every store page you open tells the extension whether you're signed in. Each claim tab checks again before it clicks
  anything.
- When you're signed out:
  - it stops claiming;
  - the icon shows a red **!**;
  - the popup shows a "Not signed in" banner with **Log in to Epic**;
  - Windows shows a notification. Clicking it opens Epic's login.
- It reminds you again when the waiting games change, every 12 hours, and once more when a game has under 6 hours left.
- After you log in, Epic sends you to the store. That page reports you're signed in, and claiming starts again by itself 30 s later.
- It never stores your password and never touches Epic's login form.

## When a game isn't free in your country

- A game in the US list that isn't in your country's list goes under **Free elsewhere, not in <country>** in the popup.
  You're notified once (Settings: "Tell me about free games my country doesn't get").
- The store page has the final word. If the page shows a price or "unavailable in your region", the game counts as not
  free for you, and that's never treated as a failure.
- It looks again once a day while the promotion lasts, and claims the game if the page ever shows **Get** for your account.
- It doesn't fake your country (VPN, proxy, or switching the account's country), because that puts the Epic account at risk.

## Captchas and checks

- It never touches a captcha. When Epic shows one, or an age gate, the extension:
  - selects the tab and flashes the Chrome window in the taskbar (it doesn't raise the window over a game you're playing);
  - shows a notification.
- After you solve it, the order finishes by itself. It waits up to 10 minutes.
- Cloudflare's "Just a moment" check usually passes by itself, so you're only asked if it's still there after 20 s.
- A checkout that doesn't finish leaves its tab open, with a notification, so you can finish it by hand.

## The icon badge

"…" while checking · red "!" when it needs you · a green number for games claimed since you last opened the popup.

## Permissions, and why

| Permission | Why |
|---|---|
| `storage` | What it claimed, your settings, the activity log. On this PC only. |
| `alarms` | The schedule. |
| `notifications` | Sign-in, captcha and claimed notices. |
| `https://store.epicgames.com/*` | Runs on store pages (claim tabs; whether you're signed in) and asks the store search. |
| `https://store-site-backend-static-ipv4.ak.epicgames.com/*` | Epic's free-games feed. |

It has no `tabs`, `cookies`, `scripting`, `webRequest` or `<all_urls>`. The feed and search requests go out without
cookies.

## What it never does

- Talk to anything but Epic: the feed and the store. Popup images come from Epic's CDN.
- Send analytics, load remote code, or update itself.
- Read your cookies, account name or email; store or type a password.
- Touch a captcha.
- Click anything in a tab it didn't open.
- Buy anything. It only clicks a buy button labelled exactly **Get**, which is Epic's label for $0 items. A price
  ("Buy Now") is reported, never clicked.

## When Epic changes its pages

Every selector and button label is in the three tables at the top of `content/page-logic.js` (`SEL`, `TEXT`, `LABELS`).
The popup's **Activity** log says what a claim tab saw (`buy button says "..."`, `no buy button on ...`). Fix the
table, then reload the extension.

## Files

| File | What it is |
|---|---|
| `manifest.json` | Permissions and entry points. |
| `background.js` | The worker: schedule, checks, claim queue, sign-in, notifications, badge. Event-driven: every step is an alarm or a message, and all state is in `chrome.storage.local`, so Chrome stopping the worker loses nothing. |
| `lib/feed.js` | Epic's feed → items; product keys and URLs. |
| `lib/search.js` | Store search: -100% games and DLC; a game's free add-ons. |
| `lib/policy.js` | The rules: merging countries, what to claim, retry and notify throttles, drop times, the badge. |
| `lib/state.js` | Settings and the activity log. |
| `content/page-logic.js` | Reads Epic's pages. All selectors and labels are here. |
| `content/epic.js` | On store pages: reports sign-in; in claim tabs: claims. |
| `popup/` | The popup. |
| `tests/` | `npm test` (Node 22+, nothing to install). |
| `tools/make-icons.ps1` | Draws `icons/`. |

## Tests

`npm test` runs Node's built-in test runner. It covers:

- feed parsing on Epic's real feed of 2026-12-12 (Brazil, US and Russia, where Skull and Bones wasn't free);
- the store-search parsers;
- the claim rules and the page reader;
- whole checks run against a fake `chrome` API: claiming in order with add-ons; signed out → log in → resume; not free in
  your country; a tab sent to the sign-in page; a self-reloading Cloudflare check.

## Limits

- Epic's store search sits behind Cloudflare. It refused a headless test browser (HTTP 403). The reference project reports
  that it answers a normal Chrome. If it refuses, -100% sales and add-on lookups are skipped and the Activity log says
  so; the weekly feed still works.
- The "needs the base game" wording on DLC pages is a guess until a real page shows it.
- Not covered: Epic's mobile giveaways, Steam, GOG, Prime Gaming.

Facts about Epic's pages (selectors, labels, endpoints, the store-search query) were learned from
[spin311/epic-free-games-claim](https://github.com/spin311/epic-free-games-claim) (GPL-3.0). The code here is written from scratch.
