// Registers the every-3-minutes background check with Upstash QStash.
// Needs only the QStash integration in Vercel (QSTASH_TOKEN); the site's own
// address comes from Vercel, so nothing else has to be configured.
const store = require('./store');

const CRON = '*/3 * * * *'; // 480 calls a day, inside QStash's free daily quota

async function ensureSchedule() {
  const token = process.env.QSTASH_TOKEN;
  const site = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (!token || !site) return { ok: false, reason: !token ? 'no-qstash' : 'no-site' };
  // once a day per site address is plenty: the call is an upsert
  if (store.enabled && !(await store.once(`qstash:${site}`, 86400))) return { ok: true, cached: true };
  const base = (process.env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/$/, '');
  const res = await fetch(`${base}/v2/schedules/https://${site}/api/tick`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Upstash-Cron': CRON,
      'Upstash-Schedule-Id': 'boiler-tick',
      'Upstash-Retries': '0',
      'Content-Type': 'text/plain',
    },
    body: 'tick',
  });
  if (!res.ok) {
    if (store.enabled) await store.cmd('DEL', `qstash:${site}`).catch(() => {});
    return { ok: false, reason: `qstash ${res.status} ${(await res.text()).slice(0, 120)}` };
  }
  return { ok: true };
}

module.exports = { ensureSchedule };
