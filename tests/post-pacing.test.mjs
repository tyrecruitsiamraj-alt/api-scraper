import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { dailyCapCeiling, baseDailyCapFor, postGapRangeSec, clampGapSec } = require('../autopost/server/post-pacing.js');

// เจ้าของ 14 ธ.ค. 2569 "ปล่อยเลยไม่ต้องมี limit": เพดานเหลือค่าที่ตั้งบนหน้าเว็บ ตั้งได้ถึง 50 (เดิมระบบตัดที่ 8)
test('เพดานต่อวัน = ค่าที่ตั้งรายบัญชี ตั้งได้ถึง 50', () => {
  assert.equal(dailyCapCeiling({}), 50);
  assert.equal(baseDailyCapFor(15, {}), 15);
  assert.equal(baseDailyCapFor(20, {}), 20);
  assert.equal(baseDailyCapFor(4, {}), 4);
  assert.equal(baseDailyCapFor(80, {}), 50, 'เกินค่าสูงสุดใช้ 50');
  assert.equal(baseDailyCapFor(null, {}), 50);
  assert.equal(baseDailyCapFor(null, { POST_DAILY_CAP: '15' }), 15);
  assert.equal(baseDailyCapFor(15, { POST_DAILY_CAP_MAX: '12' }), 12, 'ลดค่าสูงสุดได้ด้วย env');
});

test('เว้นระหว่างโพสต์ไม่ต่ำกว่า 10 นาที · ค่าที่ตั้งยาวกว่านั้นใช้ตามตั้ง', () => {
  assert.deepEqual(postGapRangeSec({}), { min: 600, max: 720 });
  for (let i = 0; i < 50; i += 1) {
    const s = clampGapSec(90, {});
    assert.ok(s >= 600 && s <= 720, String(s));
  }
  assert.equal(clampGapSec(800, {}), 800);
});

const { warmupCapFor, recoveryCapAfterLimit, dailyCapForDay, effectiveDailyCapFor } = require('../autopost/server/post-pacing.js');
const PREFIX = 'Facebook จำกัดการโพสต์ของบัญชีนี้';
const DAY = 86_400_000;
const NO_RANDOM = { POST_DAILY_CAP_RANDOM: '0' };

// เจ้าของ 9 พ.ย. 2569: บัญชีชุด 28 ต.ค. วันแรกโพสต์ 13–22 กลุ่ม ห่างกัน 4 นาที แล้วโดนทั้งชุด
test('วอร์มบัญชีใหม่: ไม่เคยโพสต์/2 สัปดาห์แรก 2 · สัปดาห์ที่ 3 = 4 · ครบ 3 สัปดาห์เต็ม', () => {
  assert.equal(warmupCapFor(8, null, {}), 2);
  assert.equal(warmupCapFor(8, 3, {}), 2);
  assert.equal(warmupCapFor(8, 13.9, {}), 2);
  assert.equal(warmupCapFor(8, 14, {}), 4);
  assert.equal(warmupCapFor(8, 30, {}), 8);
  assert.equal(warmupCapFor(8, 3, { POST_WARMUP_DISABLED: '1' }), 8);
});

const { postGapRangeSecFor } = require('../autopost/server/post-pacing.js');
test('บัญชีใหม่เว้น 20–30 นาที · บัญชีเกิน 14 วันเว้นตามปกติ', () => {
  assert.deepEqual(postGapRangeSecFor(null, {}), { min: 1200, max: 1800 });
  assert.deepEqual(postGapRangeSecFor(5, {}), { min: 1200, max: 1800 });
  assert.deepEqual(postGapRangeSecFor(20, {}), { min: 600, max: 720 });
  for (let i = 0; i < 50; i += 1) {
    const s = clampGapSec(90, {}, 3);
    assert.ok(s >= 1200 && s <= 1800, String(s));
  }
  assert.equal(clampGapSec(700, {}, 30), 700);
});

// เจ้าของ 9 พ.ย. 2569: พ้นพักแล้วกลับมาทีละน้อย ไม่ใช่กลับมาเต็มทันที
test('หลังพ้นพักจากโดนจำกัด: วันแรก 1 กลุ่ม (หยั่ง) · วันที่ 2–3 2 กลุ่ม · วันที่ 4–6 4 · แล้วปกติ', () => {
  const now = Date.parse('2026-11-12T03:00:00Z');
  const limited = (daysAgo) => ({ pauseReason: `${PREFIX} (ครั้งที่ 1 ใน 30 วัน) — พัก 7 วัน`, pausedUntil: new Date(now - daysAgo * DAY).toISOString() });
  assert.equal(recoveryCapAfterLimit(8, limited(0.5), now), 1);
  assert.equal(recoveryCapAfterLimit(8, limited(1.1), now), 2);
  assert.equal(recoveryCapAfterLimit(8, limited(2.9), now), 2);
  assert.equal(recoveryCapAfterLimit(8, limited(3.1), now), 4);
  assert.equal(recoveryCapAfterLimit(8, limited(5.9), now), 4);
  assert.equal(recoveryCapAfterLimit(8, limited(6.1), now), 8);
  assert.equal(recoveryCapAfterLimit(8, limited(-1), now), 8, 'ยังพักอยู่ ตัวกันพักจัดการเอง');
  assert.equal(recoveryCapAfterLimit(8, { pauseReason: 'แอดมินพักเอง', pausedUntil: new Date(now - DAY).toISOString() }, now), 8, 'พักด้วยเหตุอื่นไม่ต้องค่อย ๆ กลับ');
  assert.equal(recoveryCapAfterLimit(8, {}, now), 8);
});

test('สุ่มเพดานรายวัน 3..เพดาน: ค่าเดิมทั้งวัน วันถัดไปอาจต่าง ปิดได้ด้วย env', () => {
  const a = dailyCapForDay(8, 'fb_abc', '2026-11-09', {});
  assert.equal(dailyCapForDay(8, 'fb_abc', '2026-11-09', {}), a, 'บัญชีเดิมวันเดิม = ค่าเดิม');
  assert.ok(a >= 3 && a <= 8, String(a));
  const seen = new Set();
  for (let d = 1; d <= 30; d += 1) seen.add(dailyCapForDay(8, 'fb_abc', `2026-11-${String(d).padStart(2, '0')}`, {}));
  assert.ok(seen.size >= 4, `30 วันควรได้หลายค่า ได้ ${[...seen].join(',')}`);
  assert.ok([...seen].every((v) => v >= 3 && v <= 8));
  assert.equal(dailyCapForDay(2, 'fb_abc', '2026-11-09', {}), 2, 'เพดาน ≤ 3 ไม่สุ่ม');
  assert.equal(dailyCapForDay(8, 'fb_abc', '2026-11-09', NO_RANDOM), 8);
});

test('เพดานวันนี้ของบัญชี: ปกติ = ค่าที่ตั้ง ไม่ลดเอง · POST_SAFETY_RAMP=1 กลับไปใช้ 3 ชั้นเดิม', () => {
  const now = Date.parse('2026-11-12T03:00:00Z');
  const limitedYesterday = { pause_reason: `${PREFIX} x`, paused_until: new Date(now - 0.2 * DAY).toISOString() };
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: 15 }, 2, { now }), 15, 'บัญชีใหม่ไม่ลดเหลือ 2');
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: 15, ...limitedYesterday }, 40, { now }), 15, 'พ้นพักแล้วไม่ไต่ทีละน้อย');
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: 15, skip_warmup: true }, 40, { now }), 15, 'ไม่สุ่มลด');
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: null }, 40, { now }), 50);

  const old = { env: { POST_SAFETY_RAMP: '1', POST_DAILY_CAP_MAX: '8', ...NO_RANDOM }, now };
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: 15, skip_warmup: true }, 40, old), 8);
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: 15 }, 2, old), 2);
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: 15, skip_warmup: true, pause_reason: `${PREFIX} x`, paused_until: new Date(now - 1.5 * DAY).toISOString() }, 40, old), 2);
  assert.equal(effectiveDailyCapFor({ id: 'u', daily_cap: 15, skip_warmup: true, ...limitedYesterday }, 40, old), 1);
  const random = effectiveDailyCapFor({ id: 'u', daily_cap: 15, skip_warmup: true }, 40, { env: { POST_SAFETY_RAMP: '1', POST_DAILY_CAP_MAX: '8' }, now });
  assert.ok(random >= 3 && random <= 8, String(random));
});

const { dailyStartOffsetMin } = require('../autopost/server/post-pacing.js');
// เจ้าของ 9 พ.ย. 2569: รอบเช้าเดิมทุกบัญชีเริ่มพร้อมกัน 08:00 จากเครื่องเดียว
test('รอบเช้า: แต่ละบัญชีเริ่มช้ากว่า 08:00 ไม่เท่ากัน 0–119 นาที ค่าเดิมทั้งวัน ปิดได้', () => {
  const a = dailyStartOffsetMin('fb_abc', '2026-11-10', {});
  assert.equal(dailyStartOffsetMin('fb_abc', '2026-11-10', {}), a);
  const offsets = new Set(Array.from({ length: 30 }, (_, i) => dailyStartOffsetMin(`fb_${i}`, '2026-11-10', {})));
  assert.ok(offsets.size >= 15, `30 บัญชีควรกระจาย ได้ ${offsets.size} ค่า`);
  assert.ok([...offsets].every((m) => m >= 0 && m < 120));
  assert.equal(dailyStartOffsetMin('fb_abc', '2026-11-10', { AUTO_POST_SPREAD_MINUTES: '0' }), 0);
});

const { needsWarmup, warmupStartOffsetMin, warmupSessionPlan } = require('../autopost/server/post-pacing.js');
// เจ้าของ 9 พ.ย. 2569: อุ่นเครื่องบัญชีใหม่ วันละรอบ ไม่โพสต์
test('เลี้ยงบัญชีทุกบัญชี รวมบัญชีเก่าและบัญชีที่ติ๊กใช้งานมานาน (เจ้าของ 14 ธ.ค. 2569) · ปิดได้ด้วย WARMUP_DISABLED', () => {
  assert.equal(needsWarmup({ id: 'u' }, null, {}), true);
  assert.equal(needsWarmup({ id: 'u' }, 5, {}), true);
  assert.equal(needsWarmup({ id: 'u' }, 14, {}), true);
  assert.equal(needsWarmup({ id: 'u', skip_warmup: true }, 200, {}), true);
  assert.equal(needsWarmup({ id: 'u' }, 2, { WARMUP_DISABLED: '1' }), false);
});

test('อุ่นเครื่องเริ่มระหว่าง 09:00–17:00 (60–539 นาทีหลัง 08:00) ค่าเดิมทั้งวัน', () => {
  const a = warmupStartOffsetMin('fb_abc', '2026-11-10');
  assert.equal(warmupStartOffsetMin('fb_abc', '2026-11-10'), a);
  for (let i = 0; i < 40; i += 1) {
    const m = warmupStartOffsetMin(`fb_${i}`, '2026-11-10');
    assert.ok(m >= 60 && m < 540, String(m));
  }
});

test('แผนรอบเลี้ยงบัญชี: ฟีด 3–5 นาที · 2–3 กลุ่ม · ถูกใจ 1–3 · แชร์งาน 1 · แชร์ฟีด 0–1 · ปิดถูกใจ/แชร์ได้', () => {
  assert.deepEqual(warmupSessionPlan({}, () => 0), { feed_sec: 180, groups: 2, group_sec: 60, likes: 1, job_shares: 1, feed_shares: 0 });
  assert.deepEqual(warmupSessionPlan({}, () => 0.999), { feed_sec: 300, groups: 3, group_sec: 120, likes: 3, job_shares: 1, feed_shares: 1 });
  assert.equal(warmupSessionPlan({ WARMUP_LIKES_MAX: '0' }, () => 0.999).likes, 0);
  assert.equal(warmupSessionPlan({ WARMUP_SHARES: '0' }, () => 0.999).feed_shares, 0);
});

// เจ้าของ 14 ธ.ค. 2569: บัญชีที่พี่ ๆ สมัครมาแต่ยังไม่เคยใช้ "เอามาเลี้ยงก่อนแล้วค่อยโพสต์"
test('บัญชีเพิ่มใหม่ เลี้ยงก่อนโพสต์ 7 วัน · ระหว่างนั้นยังเลี้ยงและเข้ากลุ่ม · ติ๊กใช้งานมานานแล้ว = เลิกเลี้ยง', async () => {
  const { nurtureDays, nurtureReason, isNurtureReason } = require('../autopost/server/post-pacing.js');
  assert.equal(nurtureDays({}), 7);
  assert.equal(nurtureDays({ POST_NURTURE_DAYS: '0' }), 0);
  assert.equal(nurtureReason(7), 'เลี้ยงบัญชีก่อนโพสต์ 7 วัน');
  assert.ok(isNurtureReason(nurtureReason(7)));
  assert.ok(!isNurtureReason('Facebook จำกัดการโพสต์ของบัญชีนี้ (ครั้งที่ 1 ใน 30 วัน)'));
  assert.ok(!isNurtureReason(null));

  const fs = await import('node:fs');
  const db = fs.readFileSync(new URL('../autopost/server/db.js', import.meta.url), 'utf8');
  const warm = db.slice(db.indexOf('async function enqueueDailyWarmupJobs'), db.indexOf('async function pickGroupsToJoin'));
  assert.match(warm, /OR u\.pause_reason LIKE \$3\)/);
  assert.match(warm, /`\$\{NURTURE_REASON_PREFIX\}%`\]/);
  const check = db.slice(db.indexOf('async function enqueueDailyGroupCheckJobs'));
  assert.match(check, /u\.paused_until <= NOW\(\) OR u\.pause_reason LIKE \$1\)/);

  const repo = fs.readFileSync(new URL('../web/lib/repo.ts', import.meta.url), 'utf8');
  assert.match(repo, /const nurture = c\.skipWarmup \? 0 : nurtureDays\(\);/);
  assert.match(repo, /WHERE id=\$1 AND pause_reason LIKE \$2`,\n\s+\[id, `\$\{NURTURE_REASON_PREFIX\}%`\]/);
});
