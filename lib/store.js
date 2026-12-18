// Tiny Upstash Redis client over its REST API (no package needed).
// Vercel's Upstash integration sets KV_REST_API_*; a direct Upstash setup sets UPSTASH_REDIS_REST_*.
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function cmd(...args) {
  const res = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args.map(String)),
  });
  const json = await res.json();
  if (json.error) throw new Error('Redis: ' + json.error);
  return json.result;
}

module.exports = {
  enabled: Boolean(URL_ && TOKEN),
  cmd,
  async getJSON(key) { const v = await cmd('GET', key); return v ? JSON.parse(v) : null; },
  async setJSON(key, value, ttlSec) {
    return ttlSec ? cmd('SET', key, JSON.stringify(value), 'EX', ttlSec) : cmd('SET', key, JSON.stringify(value));
  },
  // set only if missing; returns true when this call set it (a once-per-period flag)
  async once(key, ttlSec) { return (await cmd('SET', key, '1', 'NX', 'EX', ttlSec)) === 'OK'; },
};
