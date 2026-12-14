const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const boost = require('../server/post-boost');
const pacing = require('../server/post-pacing');

// เจ้าของ 14 ธ.ค. 2569: เลี้ยงทุกบัญชี + แชร์ · เม้นดัน 📌 ทุกวัน เฉพาะใบที่ Jarvis ยังรับคน
const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');

test('เลขใบจาก job_id ของงาน Jarvis', () => {
  assert.equal(boost.requestNoOfJobId('jv-lao6911016'), 'LAO6911016');
  assert.equal(boost.requestNoOfJobId('JV-lam6911003'), 'LAM6911003');
  assert.equal(boost.requestNoOfJobId('job-123'), null);
  assert.equal(boost.requestNoOfJobId(null), null);
});

test('ดันเฉพาะใบที่ Jarvis ตอบ open และถามไม่เกิน 24 ชม.', () => {
  const sql = boost.jobOpenSql('pl');
  assert.match(sql, /pl\.job_id ILIKE 'jv-%'/);
  assert.match(sql, /s\.status = 'open'/);
  assert.match(sql, /INTERVAL '24 hours'/);
  assert.equal(boost.BUMP_TEXT, '📌');
});

function fakeDb(lastCheckedAt = null) {
  const writes = [];
  const rowsOf = async (sql, params) => {
    if (/max\(checked_at\)/.test(sql)) return [{ at: lastCheckedAt }];
    if (/SELECT DISTINCT/.test(sql)) return [{ request_no: 'LAO6911016' }, { request_no: 'LAM6911003' }, { request_no: 'LAM6911004' }];
    if (/INSERT INTO/.test(sql)) writes.push(params);
    return [];
  };
  return { rowsOf, writes };
}

test('ถามสถานะใบ: open/closed เก็บตามจริง · ค่าแปลก/ไม่ตอบ = unknown', async () => {
  const db = fakeDb();
  let sent = null;
  const fetchImpl = async (url, init) => {
    sent = { url, init };
    return { ok: true, status: 200, json: async () => ({ statuses: { LAO6911016: 'open', LAM6911003: 'closed', LAM6911004: 'pending' } }) };
  };
  const r = await boost.syncJarvisRequestStatus({ rowsOf: db.rowsOf, fetchImpl, baseUrl: 'https://jarvis.example', apiKey: 'k', schema: 'so_autopost_apiscraper' });
  assert.equal(r.error, null);
  assert.equal(r.saved, 3);
  assert.equal(sent.url, 'https://jarvis.example/api/integrations/so-scraping/request-status');
  assert.equal(sent.init.headers['x-api-key'], 'k');
  assert.deepEqual(JSON.parse(sent.init.body), { request_nos: ['LAO6911016', 'LAM6911003', 'LAM6911004'] });
  assert.deepEqual(db.writes, [['LAO6911016', 'open'], ['LAM6911003', 'closed'], ['LAM6911004', 'unknown']]);
});

test('Jarvis ยังไม่มีเส้น/ตอบผิด = ไม่เขียนอะไร บอกเหตุ', async () => {
  const db = fakeDb();
  const r = await boost.syncJarvisRequestStatus({ rowsOf: db.rowsOf, fetchImpl: async () => ({ ok: false, status: 404 }), baseUrl: 'https://j', apiKey: 'k' });
  assert.equal(r.error, 'Jarvis ยังไม่มีเส้นบอกสถานะใบ');
  assert.equal(db.writes.length, 0);
  const r2 = await boost.syncJarvisRequestStatus({ rowsOf: db.rowsOf, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }), baseUrl: 'https://j', apiKey: 'k' });
  assert.equal(r2.error, 'Jarvis ตอบรูปแบบที่อ่านไม่ออก');
  assert.equal(db.writes.length, 0);
});

test('ถามซ้ำไม่ถี่กว่า 30 นาที · ไม่มี key = ไม่ถาม', async () => {
  const db = fakeDb(new Date(Date.now() - 5 * 60_000).toISOString());
  let called = false;
  const fetchImpl = async () => { called = true; return { ok: true, json: async () => ({ statuses: {} }) }; };
  assert.equal((await boost.syncJarvisRequestStatus({ rowsOf: db.rowsOf, fetchImpl, baseUrl: 'https://j', apiKey: 'k' })).skipped, 'fresh');
  assert.equal((await boost.syncJarvisRequestStatus({ rowsOf: db.rowsOf, fetchImpl, baseUrl: 'https://j', apiKey: '' })).skipped, 'no_key');
  assert.equal(called, false);
});

test('เลี้ยงทุกบัญชี (บัญชีเก่าด้วย) · แผนมีแชร์', () => {
  assert.equal(pacing.needsWarmup({ skip_warmup: true }, 200, {}), true);
  assert.equal(pacing.needsWarmup({}, 3, {}), true);
  assert.equal(pacing.needsWarmup({}, 3, { WARMUP_DISABLED: '1' }), false);
  const plan = pacing.warmupSessionPlan({}, () => 0.99);
  assert.equal(plan.job_shares, 1);
  assert.equal(plan.feed_shares, 1);
  assert.equal(plan.likes, 3);
  assert.equal(pacing.warmupSessionPlan({ WARMUP_SHARES: '0' }, () => 0.99).job_shares, 0);
});

test('ต่อสายครบ: รอบเก็บคอมเมนต์เม้นดัน · คิวพ่วงโพสต์ที่ถึงรอบดัน · รอบเลี้ยงแชร์ · worker ถามสถานะใบ', () => {
  const collect = read('../tests/collectComments.spec.ts');
  assert.match(collect, /postBoost\.postDueBump\(leadsDb, item\.post_log_id\)/);
  assert.match(collect, /commentCaptionOnPost\(active, postBoost\.BUMP_TEXT/);
  assert.match(collect, /postBoost\.markBump\(/);
  assert.match(read('../server/db.js'), /postBoost\.takePostLogsDueBump\(\{ query \}, uid\)/);
  const warm = read('../tests/facebookWarmup.spec.ts');
  assert.match(warm, /postBoost\.pickShareTarget\(boostDb/);
  assert.match(warm, /postBoost\.recordShare\(/);
  assert.match(warm, /shareOneVisibleFeed\(activePage\)/);
  assert.match(read('../../workers/runner.js'), /postBoost\.syncJarvisRequestStatus\(/);
});
