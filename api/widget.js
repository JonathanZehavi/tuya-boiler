// The home-screen widget. It can't hold the PIN, so it pairs instead:
// the widget makes up a random id on the phone, asks for a 4-digit code,
// and the person approves that code inside the app (which does have the PIN).
// Only a hash of each approved id is stored.
const crypto = require('crypto');
const store = require('../lib/store');

const PRESETS = [20, 30, 45, 60];
const hash = (id) => crypto.createHash('sha256').update(String(id)).digest('hex');
const paired = async () => (await store.getJSON('widgets')) || [];

// called by the app (PIN-protected) through /api/tuya
async function manage(action) {
  if (!store.enabled) throw Object.assign(new Error('צריך מסד נתונים כדי לחבר ווידג׳ט'), { status: 503 });
  if (action === 'widgetPending' || action === 'widgetApprove') {
    const p = await store.getJSON('widgetPending');
    if (action === 'widgetApprove' && p) {
      const list = (await paired()).filter((h) => h !== p.h);
      list.push(p.h);
      await store.setJSON('widgets', list.slice(-5));
      await store.cmd('DEL', 'widgetPending');
      return { pending: null, count: Math.min(list.length, 5) };
    }
    return { pending: p ? p.code : null, count: (await paired()).length };
  }
  if (action === 'widgetRevoke') { await store.setJSON('widgets', []); return { pending: null, count: 0 }; }
  throw Object.assign(new Error('פעולה לא מוכרת'), { status: 400 });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!store.enabled) return res.status(503).json({ message: 'no store' });
  const tuya = require('./tuya');
  const id = req.headers['x-widget-id'] || (req.body && req.body.id);
  if (!id || String(id).length < 16) return res.status(400).json({ message: 'missing id' });
  const ok = (await paired()).includes(hash(id));
  const body = req.body || {};

  try {
    if (!ok) {
      if (req.method === 'POST' && body.action === 'pair') {
        const code = String(1000 + crypto.randomInt(9000));
        await store.setJSON('widgetPending', { h: hash(id), code }, 900);
        return res.json({ paired: false, code });
      }
      const p = await store.getJSON('widgetPending');
      return res.status(200).json({ paired: false, code: p && p.h === hash(id) ? p.code : null });
    }
    if (req.method === 'POST' && body.action && body.action !== 'pair') await tuya.perform(body.action, body.minutes);
    // backup for the scheduler: a widget refresh also runs the background check (rate limited inside)
    else await require('./tick').runTick().catch(() => {});
    const s = await tuya.readState();
    return res.json({ paired: true, on: s.on, countdown: s.countdown, online: s.online, presets: PRESETS });
  } catch (e) {
    return res.status(e.status || 502).json({ message: e.message });
  }
};
module.exports.manage = manage;
