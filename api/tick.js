// Background check, called every few minutes by a scheduler (GitHub Actions).
// Notices on/off changes that the site didn't cause, sends a "no sun today"
// suggestion in the afternoon, and reminds about habitual boiler times.
// Safe to call by anyone: it only reads the device and is rate limited.
const store = require('../lib/store');
const tuya = require('./tuya');

const SUN_MIN_HOURS = Number(process.env.SUN_MIN_HOURS || 3); // less sun than this = suggest
const SUN_CHECK_HOUR = 16;
const APP_GRACE_MS = 6 * 60 * 1000; // a change within this long after a site action is "ours"

function nowIL() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tuya.TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { date: `${p.year}-${p.month}-${p.day}`, ymd: `${p.year}${p.month}${p.day}`, wd, hour: +p.hour, min: +p.hour * 60 + +p.minute };
}
const toMin = (hhmm) => { const [h, m] = (hhmm || '0:0').split(':').map(Number); return h * 60 + m; };
const hhmm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const near = (a, b, tol) => Math.min(Math.abs(a - b), 1440 - Math.abs(a - b)) <= tol;

// schedules that apply today (weekly on today's weekday, or one-time dated today)
function todays(schedules, now) {
  return schedules.filter((s) => s.enabled !== false && (s.date ? s.date === now.ymd : s.loops && s.loops[now.wd] === '1'));
}

async function logEvent(on, why) {
  const ev = (await store.getJSON('events')) || [];
  ev.push({ at: Date.now(), on, why });
  await store.setJSON('events', ev.slice(-60));
}

async function onOffChange(state, prev, getSchedules, now, notify) {
  if (!prev || prev.on === state.on) return;
  const schedules = await getSchedules();
  const app = await store.getJSON('appAction');
  const ours = app && Date.now() - app.at < APP_GRACE_MS;
  const today = todays(schedules, now);

  if (state.on) {
    // keep a log of when it gets turned on, for habit reminders
    const log = (await store.getJSON('onLog')) || [];
    log.push({ d: now.date, wd: now.wd, m: now.min });
    await store.setJSON('onLog', log.slice(-120));
    const s = today.find((x) => near(toMin(x.start), now.min, 12));
    await logEvent(true, ours && /^(on|timer)$/.test(app.action) ? 'מהאתר' : s ? `תזמון ${s.start}–${s.end}` : 'מחוץ לאתר');
    if (ours && /^(on|timer)$/.test(app.action)) return;
    await notify({
      title: 'הדוד נדלק',
      body: s ? `לפי התזמון ${s.start}–${s.end}` : 'הודלק מחוץ לאתר, באפליקציה של טויה או במפסק',
      tag: 'state',
    });
  } else {
    const s = today.find((x) => x.end && near(toMin(x.end), now.min, 12));
    let body = 'כובה מחוץ לאתר, באפליקציה של טויה או במפסק';
    if (s) body = `לפי התזמון ${s.start}–${s.end}`;
    else if (prev.countdown > 0) body = 'הטיימר הסתיים';
    await logEvent(false, ours && app.action === 'off' ? 'מהאתר' : s ? `תזמון ${s.start}–${s.end}` : prev.countdown > 0 ? 'טיימר' : 'מחוץ לאתר');
    if (ours && app.action === 'off') return;
    await notify({ title: 'הדוד כבה', body, tag: 'state' });
  }
}

// Runs the schedules: turns the boiler on with a countdown that ends at the schedule's end.
// Starts up to 5 minutes early (the check runs every ~5 minutes), or up to 20 late if a check was missed.
async function runSchedules(state, getSchedules, now, notify) {
  for (const s of todays(await getSchedules(), now)) {
    const startM = toMin(s.start), dur = ((toMin(s.end) - startM + 1440) % 1440) || 1440;
    if (now.min < startM - 5 || now.min > startM + 20) continue;
    const left = startM + dur - now.min; // minutes until the schedule's end
    if (left < 2) continue;
    if (!(await store.once(`run:${s.id}:${now.date}`, 86400))) continue; // once a day per schedule
    const runs = (await store.getJSON('schedRuns')) || [];
    try {
      if (!(state.on && state.countdown >= left * 60 - 120)) await tuya.perform('timer', left, 1440);
      state.on = true; state.countdown = left * 60;
      runs.push({ at: Date.now(), id: s.id, start: s.start, end: s.end, ok: true });
      await logEvent(true, `תזמון ${s.start}–${s.end}`);
      await notify({ title: 'הדוד נדלק', body: `לפי התזמון ${s.start}–${s.end}`, tag: 'state' });
    } catch (e) {
      await store.cmd('DEL', `run:${s.id}:${now.date}`).catch(() => {}); // let the next check try again
      runs.push({ at: Date.now(), id: s.id, ok: false, error: e.message });
      await notify({ title: 'התזמון לא הצליח להדליק את הדוד', body: `${s.start}–${s.end}: ${e.message}. אנסה שוב בבדיקה הבאה.`, tag: 'state' });
    }
    await store.setJSON('schedRuns', runs.slice(-30));
  }
}

async function noSunSuggestion(state, getSchedules, now, notify) {
  if (now.hour < SUN_CHECK_HOUR || now.hour >= SUN_CHECK_HOUR + 3) return;
  const loc = await store.getJSON('loc');
  if (!loc) return;
  if (!(await store.once(`sun:${now.date}`, 86400))) return; // once a day
  if (state.on || state.countdown > 0) return;
  // a schedule still ahead today will heat the water anyway
  if (todays(await getSchedules(), now).some((s) => toMin(s.start) > now.min)) return;

  const url = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
    `&daily=sunshine_duration&timezone=${encodeURIComponent(tuya.TZ)}&forecast_days=1`;
  const w = await (await fetch(url)).json();
  const sec = w && w.daily && w.daily.sunshine_duration && w.daily.sunshine_duration[0];
  if (typeof sec !== 'number') return;
  const hours = sec / 3600;
  if (hours >= SUN_MIN_HOURS) return;
  await notify({
    title: 'כמעט לא היה שמש היום',
    body: `רק ${hours.toFixed(1)} שעות שמש באזור שלך. כדאי להדליק את הדוד.`,
    tag: 'sun',
  });
}

async function habitReminder(state, getSchedules, now, notify) {
  if (state.on || state.countdown > 0) return;
  const log = (await store.getJSON('onLog')) || [];
  // the same weekday in each of the last 3 weeks
  const weeks = [7, 14, 21].map((back) => {
    const d = new Date(`${now.date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - back);
    return d.toISOString().slice(0, 10);
  });
  // usual start time coming up in the next 0-20 minutes, seen in at least 2 of those weeks
  const hits = weeks.map((d) => log.filter((e) => e.d === d && e.m >= now.min && e.m <= now.min + 20).map((e) => e.m)).filter((a) => a.length);
  if (hits.length < 2) return;
  const usual = Math.min(...hits.flat());
  if (todays(await getSchedules(), now).some((s) => near(toMin(s.start), usual, 30))) return;
  if (!(await store.once(`habit:${now.date}:${Math.floor(usual / 30)}`, 86400))) return;
  await notify({
    title: 'להדליק את הדוד?',
    body: `בדרך כלל אתה מדליק אותו בסביבות ${hhmm(usual)}, ואין טיימר או תזמון.`,
    tag: 'habit',
  });
}

// The whole check. Called by the scheduler, and also (as a backup) whenever the widget refreshes.
async function runTick() {
  if (!store.enabled) return { status: 503, message: 'store not configured' };
  // Tuya's free plan has ~26,000 API calls a month: at most 1 check per ~5 minutes
  if (!(await store.once('tick:lock', 280))) return { skipped: 'too soon' };

  const push = require('../lib/push');
  const sent = [];
  const notify = async (p) => { sent.push(p.title); await push.notifyAll(p); };
  const now = nowIL();
  const errors = [];

  let state;
  try { state = await tuya.readState(); } catch (e) { return { status: 502, message: e.message }; }
  // schedules are read only when a check needs them, once per run
  let cache = null;
  const getSchedules = async () => {
    if (cache) return cache;
    try { cache = await tuya.listSchedules(); } catch (e) { errors.push('schedules: ' + e.message); cache = []; }
    return cache;
  };
  const prev = await store.getJSON('last');

  for (const [name, fn] of [['change', onOffChange], ['schedules', runSchedules], ['sun', noSunSuggestion], ['habit', habitReminder]]) {
    try {
      if (name === 'change') await fn(state, prev, getSchedules, now, notify);
      else await fn(state, getSchedules, now, notify);
    } catch (e) { errors.push(`${name}: ${e.message}`); }
  }
  // saved after the checks, so a schedule that just started doesn't look like an outside change next time
  await store.setJSON('last', { on: state.on, countdown: state.countdown, at: Date.now() });
  return { ok: true, now, on: state.on, sent, errors };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const r = await runTick();
  return res.status(r.status || 200).json(r);
};
module.exports.runTick = runTick;
