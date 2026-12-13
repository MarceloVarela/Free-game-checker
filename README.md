# Free Game Grabber

Your own Chrome extension that claims free games, in your own signed-in Chrome:

| Store | What it finds | What it does |
|---|---|---|
| **Epic Games** | The weekly free games, publisher sales at -100%, free DLC | Claims them |
| **Steam** | Games and DLC that are free to keep for a while (-100%) | Claims them ("Add to Account") |
| **GOG** | The giveaway on GOG's home page | Claims it |
| **IndieGala** | The freebies page (DRM-free games) | Adds them to your IndieGala library |
| **Humble** | Store games made free for a while | Tells you and opens the page: you click |
| **Xbox** | Microsoft Store games made free for a while | Tells you and opens the page: you click |

It's plain JavaScript with no dependencies and no build step, so this folder is the extension and every line of it is
here to read. It never updates itself: it changes only when you change these files.

## Install

1. Get the files: `git clone https://github.com/MarceloVarela/Free-game-checker.git`, or **Code → Download ZIP** on
   GitHub and unzip it. Keep the folder where it is: Chrome loads the extension from it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the folder that has `manifest.json` in it.
4. Pin its icon (puzzle piece → pin). Within a minute it checks every store and claims what's free.

After changing a file (or a `git pull`), click the reload arrow on its card in `chrome://extensions`.

## When it runs

- Every 6 hours (Settings: 3/6/12/24) and 2 minutes after Chrome starts.
- 3 minutes after each Epic drop, at the time read from Epic's feed (exact UTC). If a new Epic game has no store page yet
  right after a drop, it looks again every 15 minutes for 2 hours.
- **Check & claim now** runs it at any time.

## How it claims

- One background tab at a time, on the item's own page. It never clicks or sends anything in a tab it didn't open.
- Base games go first, then DLC. Each store you're signed out of gets one tab to check, and the rest waits for you.
- **Epic:** it clicks **Get**, then Epic's checkout buttons (**I accept**, **Add to library**, **Place order**), each at most
  once, and stops when Epic says the order is done. It waits a random 30–90 s between two checkouts.
- **Steam:** "Add to Account" is a link a content script can't run, so it sends the very form that link sends (Steam's free
  license form, never the cart's), from the game's page with your session, then checks Steam's own library list for the game.
- **GOG:** it calls GOG's own giveaway claim from a gog.com page, then checks GOG's giveaway status. GOG's giveaways
  usually sign you up for its newsletter; unsubscribe in your GOG account's settings if you don't want it.
- **IndieGala:** it calls the address the freebie page's own button uses, with that page's token.
- **Humble and Xbox:** nothing is clicked. Their free checkout hasn't been seen with a real giveaway yet, so you get a
  notification (once per game) that opens the page, and the popup has **Open** and **I claimed it** buttons.
- **Epic DLC:** after it claims an Epic game (or finds it already yours), it looks up that game's free add-ons (up to 10).
  **Steam DLC** comes from the -100% list. Settings: "Also claim free DLC".

## When you're signed out

- Every store page you open tells the extension whether you're signed in, and each claim tab checks again first.
- When you're signed out of a store that has something free:
  - the popup shows that store's chip in red, and a banner with **Log in to <store>**;
  - the icon shows a red **!**;
  - Windows shows a notification. Clicking it opens that store's login.
- It reminds you again when the waiting games change, every 12 hours, and once more when one has under 6 hours left.
- After you log in, the store's page reports it, and claiming starts again by itself 30 s later.
- It never stores a password and never touches a login form.

## When a game isn't free in your country (Epic)

- Epic's lists are asked for your country and for the US. A game in the US list that isn't in yours goes under **Free
  elsewhere, not in <country>** in the popup, and you're told once.
- The store page has the final word: a price or "unavailable in your region" counts as not free for you, never as a failure.
- It looks again once a day while the promotion lasts, and claims the game if the page ever shows **Get** for your account.
- It doesn't fake your country (VPN, proxy, or switching an account's country), because that puts the account at risk.

## Captchas and checks

- It never touches a captcha, an age check or a security check. When one shows up it selects the tab, flashes the Chrome
  window in the taskbar (it doesn't raise it over a game you're playing), and shows a notification. After you answer it,
  the claim carries on. It waits up to 10 minutes.
- Cloudflare's "Just a moment" check usually passes by itself, so you're only asked if it's still there after 20 s.
- Steam asks your date of birth once for some games; it remembers your answer.
- A claim that doesn't finish leaves its tab open, with a notification, so you can finish it by hand.

## The popup

- One chip per store: signed in ✓, **log in** (red, click it), or ? (no page of that store seen yet).
- **Free now**, grouped by store, with each item's state: Claimed ✓ · In your library ✓ · Waiting · Needs you ·
  Needs the base game · Couldn't claim (**Retry**).
- **Free elsewhere** (Epic) and **Coming next** (Epic's next free games).
- **Check & claim now**, and **Claim the game in this tab** on an Epic, Steam or IndieGala game page.
- Settings: which stores, auto-claim on/off, how often, your country, DLC, and which notifications.
- **Claimed so far** and the **Activity** log (what each store answered, each claim's steps).

The icon badge: "…" while checking · red "!" when it needs you · a green number for games claimed since you last opened
the popup.

## Permissions, and why

| Permission | Why |
|---|---|
| `storage` | What it claimed, your settings, the activity log. On this PC only. |
| `alarms` | The schedule. |
| `notifications` | Sign-in, captcha, claimed and "free on Humble/Xbox" notices. |
| `store.epicgames.com`, Epic's feed host | Epic's lists; runs on its pages. |
| `store.steampowered.com` | Steam's search; runs on its pages. |
| `www.gog.com` | GOG's home page; runs on its pages. |
| `freebies.indiegala.com`, `www.indiegala.com` | IndieGala's freebies; runs on its pages (`www` for the sign-in). |
| `www.humblebundle.com` | Humble's store search (from a Humble page when Cloudflare refuses it). |
| `www.xbox.com` | xbox.com's sale list. |

It has no `tabs`, `cookies`, `scripting`, `webRequest` or `<all_urls>`. The lists are fetched without cookies; only a
claim, made from the store's own page, carries your session.

## What it never does

- Talk to anything but these stores. Popup images come from the stores' own image servers.
- Send analytics, load remote code, or update itself.
- Read your cookies, account name or email; store or type a password.
- Touch a captcha or an age check.
- Click anything, or send anything, in a tab it didn't open.
- Buy anything. On Epic it only clicks a button labelled exactly **Get** ($0); on Steam it only sends the free-license
  form; a price is reported, never clicked.

## When a store changes its pages

- Epic: the three tables at the top of `content/page-logic.js` (`SEL`, `TEXT`, `LABELS`).
- Steam, GOG, IndieGala: `content/store-logic.js` (each reading says where it came from).
- The lists: `lib/steam.js`, `lib/gog.js`, `lib/indiegala.js`, `lib/humble.js`, `lib/xbox.js`, `lib/feed.js`, `lib/search.js`.

The popup's **Activity** log says what each store answered and what each claim tab saw. Fix the file, then reload the extension.

## Files

| File | What it is |
|---|---|
| `manifest.json` | Permissions and entry points. |
| `background.js` | The worker: schedule, checks, claim queue, sign-in, notifications, badge. Event-driven: every step is an alarm or a message, and all state is in `chrome.storage.local`, so Chrome stopping the worker loses nothing. |
| `lib/stores.js` | The stores: names, addresses, logins, which claim by themselves. |
| `lib/feed.js`, `lib/search.js` | Epic's feed and store search. |
| `lib/steam.js`, `lib/gog.js`, `lib/indiegala.js`, `lib/humble.js`, `lib/xbox.js` | Each store's list. |
| `lib/policy.js` | The rules: merging, what to claim and in what order, retries, notices, drop times, the badge. |
| `lib/pages.js`, `lib/state.js`, `lib/util.js` | Page keys, settings and the log, small helpers. |
| `content/common.js` | Shared by the store pages: sign-in hello, Cloudflare wait, same-site requests. |
| `content/page-logic.js`, `content/epic.js` | Reads Epic's pages; claims in Epic tabs. |
| `content/store-logic.js` | Reads Steam, GOG and IndieGala pages and answers. |
| `content/steam.js`, `content/gog.js`, `content/indiegala.js`, `content/humble.js` | Each store's page script. |
| `popup/` | The popup. |
| `tests/` | `npm test` (Node 22+, nothing to install). |
| `tools/make-icons.ps1` | Draws `icons/`. |

## Tests

`npm test` runs Node's built-in test runner (79 tests). It covers:

- each store's list on what the store answered on 2026-12-12/13 (Epic's feed for Brazil, the US and Russia; Steam's
  -100% list; IndieGala's freebies; GOG's home page; xbox.com's sale list), plus hand-made answers for what wasn't free
  that day (a GOG giveaway, a free Xbox game, Humble);
- the claim rules and the page readers;
- whole checks run against a fake `chrome` API: claiming in order with add-ons; signed out → log in → resume, per store;
  not free in your country; a tab sent to the sign-in page; a self-reloading Cloudflare check; Humble and Xbox told once;
  a store that doesn't answer; Epic's store search refused and asked again from an Epic page.

## Limits

- Epic's store search and Humble's sit behind Cloudflare. Both refused a headless test browser (HTTP 403), even from
  inside their own pages. A normal Chrome is expected to get through; if one still refuses, the Activity log says so and
  that list is skipped (Epic's weekly feed still works).
- Humble and Xbox are "tell you" only until a real giveaway shows how their free checkout looks.
- Xbox's sale list for some countries (Brazil on 2026-12-13) comes without the list filled in, so the US list is used and
  the link opens your own country's page, which shows your price.
- Unverified until a real page shows them: Epic's "needs the base game" wording, Steam DLC whose base game you don't own.
- Not covered: Prime Gaming (needs Prime), Ubisoft, EA, itch.io; Epic's mobile giveaways; IndieGala's paid "giveaways".

Facts about the stores' pages (selectors, labels, endpoints, answers) were learned from
[spin311/epic-free-games-claim](https://github.com/spin311/epic-free-games-claim) (GPL-3.0) and from the stores' own pages.
The code here is written from scratch.

## License

MIT: see [LICENSE](LICENSE).
