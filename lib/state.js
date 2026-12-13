// Settings and storage helpers. Everything the extension knows lives in
// chrome.storage.local (on this PC only; nothing is synced or sent anywhere).

export const INTERVALS = [3, 6, 12, 24];

export const DEFAULT_SETTINGS = Object.freeze({
  auto: true,            // claim on the schedule; off = list only (manual claims still work)
  intervalHours: 6,
  country: '',           // your Epic account's country, e.g. "BR"; guessed on install
  claimDlc: true,
  notifyClaimed: true,
  notifyElsewhere: true, // tell me about free games my country doesn't get
});

const LOG_MAX = 200;

export function sanitizeSettings(input) {
  const s = input ?? {};
  return {
    auto: s.auto !== false,
    intervalHours: INTERVALS.includes(Number(s.intervalHours)) ? Number(s.intervalHours) : DEFAULT_SETTINGS.intervalHours,
    country: typeof s.country === 'string' && /^[A-Z]{2}$/.test(s.country) ? s.country : '',
    claimDlc: s.claimDlc !== false,
    notifyClaimed: s.notifyClaimed !== false,
    notifyElsewhere: s.notifyElsewhere !== false,
  };
}

export function load(keys) {
  return chrome.storage.local.get(keys);
}

// Undefined values are left out: storage.set has no use for them.
export function save(values) {
  const clean = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
  return chrome.storage.local.set(clean);
}

export async function getSettings() {
  const { settings } = await load('settings');
  return sanitizeSettings({ ...DEFAULT_SETTINGS, ...(settings ?? {}) });
}

// The activity log the popup shows: the last LOG_MAX lines, oldest first.
// Writes queue on their own chain so two lines never overwrite each other.
let logChain = Promise.resolve();

export function addLog(line) {
  const entry = `${new Date().toISOString()} ${line}`;
  console.log('[epic-claimer]', line);
  logChain = logChain
    .then(async () => {
      const { log = [] } = await load('log');
      log.push(entry);
      await save({ log: log.slice(-LOG_MAX) });
    })
    .catch((error) => console.warn('[epic-claimer] log write failed', error));
  return logChain;
}
