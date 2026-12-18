// Web Push: VAPID keys are created once and kept in Redis, so no extra env vars are needed.
const webpush = require('web-push');
const store = require('./store');

async function vapid() {
  let v = await store.getJSON('vapid');
  if (!v) {
    const fresh = webpush.generateVAPIDKeys();
    await store.cmd('SET', 'vapid', JSON.stringify(fresh), 'NX'); // first writer wins
    v = await store.getJSON('vapid');
  }
  // Apple rejects pushes whose VAPID subject isn't a real https URL or mailto address
  const site = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  webpush.setVapidDetails(site ? `https://${site}` : 'mailto:jonathanzehavi@users.noreply.github.com', v.publicKey, v.privateKey);
  return v;
}

async function subs() { return (await store.getJSON('subs')) || []; }

async function addSub(sub) {
  const list = (await subs()).filter((s) => s.endpoint !== sub.endpoint);
  list.push(sub);
  await store.setJSON('subs', list);
}

async function removeSub(endpoint) {
  await store.setJSON('subs', (await subs()).filter((s) => s.endpoint !== endpoint));
}

// payload: { title, body, tag }
async function notifyAll(payload) {
  await vapid();
  const list = await subs();
  let sent = 0;
  const errors = [];
  for (const s of list) {
    try {
      await webpush.sendNotification(s, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
      sent++;
    } catch (e) {
      errors.push(`${e.statusCode || ''} ${(e.body || e.message || '').toString().slice(0, 160)}`.trim());
      if (e.statusCode === 404 || e.statusCode === 410) await removeSub(s.endpoint); // phone dropped it
    }
  }
  if (errors.length) await store.setJSON('pushErrors', { at: Date.now(), errors }).catch(() => {});
  return { sent, total: list.length, errors };
}

module.exports = { vapid, addSub, removeSub, notifyAll, subs };
