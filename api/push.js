// Notification setup for the phone: VAPID key, subscribe, location, test.
const store = require('../lib/store');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.headers['x-pin'] !== process.env.APP_PIN) return res.status(401).json({ error: 'pin', message: 'קוד שגוי' });
  if (!store.enabled) {
    return res.status(503).json({ error: 'store', message: 'צריך לחבר מסד נתונים לפרויקט בוורסל כדי להפעיל התראות' });
  }
  const push = require('../lib/push');
  try {
    const { action, subscription, lat, lon } = req.body || {};
    if (action === 'key') return res.json({ publicKey: (await push.vapid()).publicKey });
    if (action === 'subscribe') {
      if (!subscription || !subscription.endpoint) return res.status(400).json({ message: 'מנוי חסר' });
      await push.addSub(subscription);
      if (Number.isFinite(lat) && Number.isFinite(lon)) await store.setJSON('loc', { lat, lon });
      return res.json({ ok: true, hasLocation: Boolean(await store.getJSON('loc')) });
    }
    if (action === 'location') {
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ message: 'מיקום לא תקין' });
      await store.setJSON('loc', { lat, lon });
      return res.json({ ok: true, hasLocation: true });
    }
    if (action === 'status') {
      const scheduler = await require('../lib/scheduler').ensureSchedule().catch((e) => ({ ok: false, reason: e.message }));
      return res.json({ subs: (await push.subs()).length, hasLocation: Boolean(await store.getJSON('loc')), last: await store.getJSON('last'), scheduler });
    }
    if (action === 'unsubscribe') { await push.removeSub(subscription && subscription.endpoint); return res.json({ ok: true }); }
    if (action === 'test') {
      const r = await push.notifyAll({ title: 'הדוד', body: 'התראות פועלות. ככה ייראו ההתראות מהדוד.', tag: 'test' });
      return res.json(r);
    }
    return res.status(400).json({ message: 'פעולה לא מוכרת' });
  } catch (e) {
    return res.status(500).json({ message: e.message });
  }
};
