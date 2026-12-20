// Vercel serverless function: proxy to Tuya Cloud OpenAPI.
// Keeps the access secret on the server and checks a PIN so a stranger
// with the URL can't switch the boiler.
const crypto = require('crypto');
const store = require('../lib/store');

const {
  TUYA_ACCESS_ID,
  TUYA_ACCESS_SECRET,
  TUYA_DEVICE_ID,
  TUYA_ENDPOINT = 'https://openapi.tuyaeu.com', // Central Europe data center
  SWITCH_CODE = 'switch_1',
  COUNTDOWN_CODE = 'countdown_1',
  APP_PIN,
} = process.env;

let cachedToken = null; // { value, expiresAt }

function hmac(str) {
  return crypto.createHmac('sha256', TUYA_ACCESS_SECRET).update(str, 'utf8').digest('hex').toUpperCase();
}

async function tuyaRequest(method, path, body, token) {
  // Tuya signs the URL with its query keys in alphabetical order
  const [base, query] = path.split('?');
  if (query) path = base + '?' + query.split('&').sort((x, y) => (x.split('=')[0] < y.split('=')[0] ? -1 : 1)).join('&');
  const t = Date.now().toString();
  const nonce = '';
  const bodyStr = body ? JSON.stringify(body) : '';
  const contentHash = crypto.createHash('sha256').update(bodyStr, 'utf8').digest('hex');
  const stringToSign = [method, contentHash, '', path].join('\n');
  const sign = hmac(TUYA_ACCESS_ID + (token || '') + t + nonce + stringToSign);

  const headers = {
    client_id: TUYA_ACCESS_ID,
    sign,
    t,
    nonce,
    sign_method: 'HMAC-SHA256',
    'Content-Type': 'application/json',
  };
  if (token) headers.access_token = token;

  const res = await fetch(TUYA_ENDPOINT + path, { method, headers, body: bodyStr || undefined });
  const json = await res.json();
  if (!json.success) {
    const err = new Error(json.msg || 'Tuya request failed');
    err.code = json.code;
    throw err;
  }
  return json.result;
}

// The token lives ~2 hours. Each serverless instance starts empty, so keep it in
// Redis too: the free Tuya plan allows only ~26,000 API calls a month.
async function getToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  if (store.enabled) {
    const saved = await store.getJSON('tuyaToken').catch(() => null);
    if (saved && saved.expiresAt > Date.now() + 60_000) { cachedToken = saved; return saved.value; }
  }
  const result = await tuyaRequest('GET', '/v1.0/token?grant_type=1');
  cachedToken = { value: result.access_token, expiresAt: Date.now() + result.expire_time * 1000 };
  if (store.enabled) await store.setJSON('tuyaToken', cachedToken, Math.max(60, result.expire_time - 60)).catch(() => {});
  return cachedToken.value;
}

async function call(method, path, body) {
  const token = await getToken();
  try {
    return await tuyaRequest(method, path, body, token);
  } catch (e) {
    // token expired/invalid: refresh once
    if (e.code === 1010 || e.code === 1011) {
      cachedToken = null;
      if (store.enabled) await store.cmd('DEL', 'tuyaToken').catch(() => {});
      return tuyaRequest(method, path, body, await getToken());
    }
    throw e;
  }
}

async function readState() {
  // the device details already carry its status: 1 API call instead of 2
  const info = await call('GET', `/v1.0/devices/${TUYA_DEVICE_ID}`);
  const status = Array.isArray(info.status) ? info.status : await call('GET', `/v1.0/iot-03/devices/${TUYA_DEVICE_ID}/status`);
  const byCode = Object.fromEntries(status.map((s) => [s.code, s.value]));
  return {
    name: info.name,
    online: info.online,
    on: Boolean(byCode[SWITCH_CODE]),
    countdown: Number(byCode[COUNTDOWN_CODE] || 0), // seconds left
    hasSwitch: SWITCH_CODE in byCode,
    hasCountdown: COUNTDOWN_CODE in byCode,
    raw: status, // shown under "technical details" to help pick the right codes
  };
}

// ---- Schedules: Tuya cloud timers (v1.0, Smart Home Basic Service).
// Tuya runs them even when the site is closed. One schedule = one timer group in
// category "boiler" holding an "on" and an "off" instruction (a second group is
// used only for weekly schedules that cross midnight).
const TZ = 'Asia/Jerusalem';
const CAT = 'boiler';
const timersPath = () => `/v1.0/devices/${TUYA_DEVICE_ID}/timers`;

function tzOffset() {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'longOffset' })
    .formatToParts(new Date()).find((x) => x.type === 'timeZoneName').value; // "GMT+02:00"
  return part.replace('GMT', '') || '+00:00';
}

function flattenGroups(result) {
  const cats = Array.isArray(result) ? result : result ? [result] : [];
  const out = [];
  for (const c of cats) {
    const name = c.category && (typeof c.category === 'string' ? c.category : c.category.category);
    if (name !== CAT) continue;
    for (const g of c.groups || []) out.push(g);
  }
  return out;
}

async function listTuyaSchedules() {
  // documented list endpoint (all categories); errors are shown, not swallowed
  const result = await call('GET', timersPath());
  const byId = {};
  for (const g of flattenGroups(result)) {
    for (const t of g.timers || []) {
      if (t.status === 2) continue;
      const m = /^boiler\|([^|]+)/.exec(t.alias_name || '');
      const id = m ? m[1] : g.id;
      const s = (byId[id] ||= { id, groupIds: new Set(), enabled: true });
      s.groupIds.add(g.id);
      if (t.status === 0) s.enabled = false;
      const on = (t.functions || []).some((f) => f.code === SWITCH_CODE && f.value === true);
      if (on) { s.start = t.time; s.loops = t.loops; s.date = t.loops === '0000000' ? t.date : null; }
      else s.end = t.time;
    }
  }
  return Object.values(byId)
    .filter((s) => s.start)
    .map((s) => ({ ...s, groupIds: [...s.groupIds] }))
    .sort((a, b) => (a.start < b.start ? -1 : 1));
}

const shiftLoops = (loops) => loops.slice(-1) + loops.slice(0, -1); // each day -> next day
function nextDate(yyyymmdd) {
  const d = new Date(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8) + 1));
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

// ---- Schedules, run by our own background check (Tuya's cloud timers never fired).
// Kept in Redis in the same shape the page already uses: {id, start, end, loops, date, enabled}.
async function listSchedules() {
  if (!store.enabled) throw Object.assign(new Error('צריך מסד נתונים לתזמונים'), { status: 503 });
  let list = await store.getJSON('schedules');
  if (!list) { // first use: bring over what was saved as Tuya timers
    list = [];
    try { list = (await listTuyaSchedules()).map(({ id, start, end, loops, date, enabled }) => ({ id, start, end: end || start, loops, date, enabled })); } catch {}
    await store.setJSON('schedules', list);
  }
  return list.sort((a, b) => (a.start < b.start ? -1 : 1));
}
const saveSchedules = (list) => store.setJSON('schedules', list);

async function addGroup(id, loops, instruct) {
  return call('POST', timersPath(), {
    category: CAT, loops, time_zone: tzOffset(), timezone_id: TZ, alias_name: `boiler|${id}`, instruct,
  });
}

async function addSchedule({ start, end, days, date }) {
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hhmm.test(start) || !hhmm.test(end) || start === end) throw Object.assign(new Error('שעות לא תקינות'), { status: 400 });
  const s = { id: Date.now().toString(36), start, end, enabled: true, loops: '0000000', date: null };
  if (Array.isArray(days) && days.length) s.loops = [0, 1, 2, 3, 4, 5, 6].map((i) => (days.includes(i) ? '1' : '0')).join('');
  else if (/^\d{4}-\d{2}-\d{2}$/.test(date || '')) s.date = date.replace(/-/g, '');
  else throw Object.assign(new Error('צריך לבחור תאריך או ימים'), { status: 400 });
  const list = await listSchedules();
  list.push(s);
  await saveSchedules(list);
}

async function addTuyaSchedule({ start, end, days, date }) {
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hhmm.test(start) || !hhmm.test(end) || start === end) throw Object.assign(new Error('שעות לא תקינות'), { status: 400 });
  const on = [{ code: SWITCH_CODE, value: true }];
  const off = [{ code: SWITCH_CODE, value: false }];
  const crossesMidnight = end < start;
  const id = Date.now().toString(36);

  if (Array.isArray(days) && days.length) {
    const loops = [0, 1, 2, 3, 4, 5, 6].map((i) => (days.includes(i) ? '1' : '0')).join('');
    if (!crossesMidnight) {
      await addGroup(id, loops, [{ time: start, functions: on }, { time: end, functions: off }]);
    } else {
      await addGroup(id, loops, [{ time: start, functions: on }]);
      await addGroup(id, shiftLoops(loops), [{ time: end, functions: off }]);
    }
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    const d = date.replace(/-/g, '');
    await addGroup(id, '0000000', [
      { date: d, time: start, functions: on },
      { date: crossesMidnight ? nextDate(d) : d, time: end, functions: off },
    ]);
  } else throw Object.assign(new Error('צריך לבחור תאריך או ימים'), { status: 400 });
}

async function findSchedule(id) {
  const s = (await listTuyaSchedules()).find((x) => x.id === id);
  if (!s) throw Object.assign(new Error('התזמון לא נמצא'), { status: 404 });
  return s;
}

async function deleteSchedule(id) {
  const list = await listSchedules();
  if (!list.some((x) => x.id === id)) throw Object.assign(new Error('התזמון לא נמצא'), { status: 404 });
  await saveSchedules(list.filter((x) => x.id !== id));
}

async function toggleSchedule(id, enable) {
  const list = await listSchedules();
  const s = list.find((x) => x.id === id);
  if (!s) throw Object.assign(new Error('התזמון לא נמצא'), { status: 404 });
  s.enabled = Boolean(enable);
  await saveSchedules(list);
}

async function deleteTuyaSchedule(id) {
  for (const g of (await findSchedule(id)).groupIds) {
    await call('DELETE', `${timersPath()}/categories/${CAT}/groups/${g}`);
  }
}

async function toggleTuyaSchedule(id, enable) {
  for (const g of (await findSchedule(id)).groupIds) {
    await call('PUT', `${timersPath()}/categories/${CAT}/groups/${g}/status`, { value: enable ? '1' : '0' });
  }
}

function send(commands) {
  return call('POST', `/v1.0/iot-03/devices/${TUYA_DEVICE_ID}/commands`, { commands });
}

// what happened lately: our own log (free) and Tuya's device log for the last 2 days (1 API call)
async function history() {
  const events = store.enabled ? ((await store.getJSON('events')) || []) : [];
  const last = store.enabled ? await store.getJSON('last') : null;
  let tuyaLog = null, tuyaError = null;
  try {
    const end = Date.now(), start = end - 2 * 86400000;
    const r = await call('GET', `/v1.0/devices/${TUYA_DEVICE_ID}/logs?type=7&codes=${SWITCH_CODE}&start_time=${start}&end_time=${end}&size=50`);
    tuyaLog = (r.logs || []).map((l) => ({ at: Number(l.event_time), value: String(l.value) === 'true', from: l.event_from }));
  } catch (e) { tuyaError = `${e.code || ''} ${e.message}`.trim(); }
  return { events, lastCheck: last && last.at, tuyaLog, tuyaError };
}

// one switch action, shared by the site and the widget
async function perform(action, minutes, maxMinutes = 240) {
  if (action === 'on') await send([{ code: SWITCH_CODE, value: true }]);
  else if (action === 'off') await send([{ code: SWITCH_CODE, value: false }, { code: COUNTDOWN_CODE, value: 0 }]);
  else if (action === 'timer') {
    const m = Math.round(Number(minutes));
    if (!(m >= 1 && m <= maxMinutes)) throw Object.assign(new Error(`בין 1 ל־${maxMinutes} דקות`), { status: 400 });
    // Boiler switch: turn on, countdown flips it off when it reaches zero.
    await send([{ code: SWITCH_CODE, value: true }]);
    await send([{ code: COUNTDOWN_CODE, value: m * 60 }]);
  } else if (action === 'cancel') await send([{ code: COUNTDOWN_CODE, value: 0 }]);
  else throw Object.assign(new Error('פעולה לא מוכרת'), { status: 400 });
  // remember who did it, so the background check doesn't notify about it
  if (store.enabled) await store.setJSON('appAction', { action, at: Date.now() }).catch(() => {});
  // give the device a moment to report the new state
  await new Promise((r) => setTimeout(r, 800));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (!TUYA_ACCESS_ID || !TUYA_ACCESS_SECRET || !TUYA_DEVICE_ID || !APP_PIN) {
    return res.status(500).json({ error: 'config', message: 'חסרים משתני סביבה בשרת' });
  }
  if (req.headers['x-pin'] !== APP_PIN) {
    return res.status(401).json({ error: 'pin', message: 'קוד שגוי' });
  }

  try {
    const { action, minutes } = req.body || {};
    if (action && /schedules?$/i.test(action)) {
      const b = req.body;
      if (action === 'rawSchedules') return res.status(200).json({ ours: await listSchedules(), runs: await store.getJSON('schedRuns'), tuya: await call('GET', timersPath()).catch((e) => e.message), offset: tzOffset() });
      if (action === 'addSchedule') await addSchedule(b);
      else if (action === 'deleteSchedule') await deleteSchedule(b.id);
      else if (action === 'toggleSchedule') await toggleSchedule(b.id, b.enable);
      return res.status(200).json({ schedules: await listSchedules() });
    }
    if (req.method === 'POST') {
      if (action && action.startsWith('widget')) return res.status(200).json(await require('./widget').manage(action));
      if (action === 'history') return res.status(200).json(await history());
      await perform(action, minutes);
    }
    return res.status(200).json(await readState());
  } catch (e) {
    return res.status(e.status || 502).json({ error: 'tuya', code: e.code, message: e.message });
  }
};

module.exports.readState = readState;
module.exports.listSchedules = listSchedules;
module.exports.TZ = TZ;
module.exports.perform = perform;
