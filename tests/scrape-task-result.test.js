import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classifyScrapeTaskResult, dailyRemaining, isNetworkError, networkRetryAt, nextQuotaReset, offlineWaitExpired, quotaWaitNote, requireSuccessfulScrapeTaskResult } from '../src/core/scrape-task-result.js';
import { scrapeFailNote } from '../src/core/jarvis-scrape-status.js';

test('queue accepts a completed or partial scrape task result', () => {
  const done = { status: 'done', matchedTotal: 15, target: 15 };
  const partial = { status: 'partial', matchedTotal: 7, target: 15 };
  assert.equal(requireSuccessfulScrapeTaskResult(done), done);
  assert.equal(requireSuccessfulScrapeTaskResult(partial), partial);
});

test('แยกตลาดมีคนไม่พอออกจากระบบขัดข้อง', () => {
  assert.equal(classifyScrapeTaskResult({ status: 'done', matchedTotal: 15, target: 15 }), 'completed');
  assert.equal(classifyScrapeTaskResult({ status: 'partial', matchedTotal: 7, target: 15 }), 'market_insufficient');
  assert.equal(classifyScrapeTaskResult({ status: 'error', error: 'login failed' }), 'infrastructure_error');
});

test('queue rejects a scrape task that failed internally', () => {
  assert.throws(
    () => requireSuccessfulScrapeTaskResult({ status: 'error', error: 'search timeout' }),
    /search timeout/,
  );
});

test('คิวซ้ำของงานที่อีกช่องรันอยู่แล้ว: ปิดเงียบ ไม่ลองใหม่', () => {
  const dup = { skipped: true, reason: 'task_already_running' };
  assert.equal(requireSuccessfulScrapeTaskResult(dup), dup);
  assert.equal(classifyScrapeTaskResult(dup), 'already_running');
});

test('งานค้างจากเครื่องที่เริ่มใหม่กลางงาน: คิวรอแล้วค้นต่อเอง ไม่ปิดว่ารันซ้ำ', () => {
  const at = new Date(Date.now() + 8 * 60_000);
  let err;
  try { requireSuccessfulScrapeTaskResult({ skipped: true, reason: 'task_orphaned', retryAt: at }); } catch (e) { err = e; }
  assert.ok(err, 'ต้องไม่ปิดคิวเงียบ ๆ');
  assert.equal(err.waiting, true);
  assert.equal(err.retryAt.getTime(), at.getTime());
  assert.match(err.message, /^รอคิว: เครื่องค้นเริ่มใหม่ระหว่างค้น จะค้นต่อเอง/);
  // เวลาปล่อยงานผ่านไปแล้ว (ตัวคืนงานยังไม่ทันวิ่ง) = รออีกอย่างน้อย 1 นาที ไม่วนรับงานถี่
  try { requireSuccessfulScrapeTaskResult({ skipped: true, reason: 'task_orphaned', retryAt: new Date(Date.now() - 60_000) }); } catch (e) { err = e; }
  assert.ok(err.retryAt.getTime() >= Date.now() + 55_000);
  // ตัวรับงานต้องถามก่อนว่าเป็นงานค้างไหม ก่อนจะสรุปว่าอีกช่องรันอยู่
  const src = fs.readFileSync(new URL('../src/tasks-worker.js', import.meta.url), 'utf8');
  assert.ok(src.indexOf('orphanedTaskRetryAt(t.id)') < src.indexOf("reason: 'task_already_running'"));
  const repo = fs.readFileSync(new URL('../src/db/repositories.js', import.meta.url), 'utf8');
  assert.match(repo, /w\.status='running'\) <= 1/);
});

test('งานที่ข้ามด้วยเหตุอื่นยังนับว่าล้ม', () => {
  assert.throws(() => requireSuccessfulScrapeTaskResult({ skipped: true, reason: 'something_else' }), /something_else/);
});

test('บัญชีถูกพัก: คิวรอจนพ้นเวลาพัก ไม่ลองใหม่ทันที', () => {
  const until = '2026-10-29T10:00:00.000Z';
  try {
    requireSuccessfulScrapeTaskResult({ status: 'error', runStatus: 'cooldown', cooldownUntil: until, error: 'บัญชีถูกพัก' });
    assert.fail('ต้อง throw');
  } catch (e) {
    assert.equal(e.retryAt.toISOString(), until);
  }
});

test('คนกดปิดงานระหว่างรัน = หยุด ไม่ใช่ระบบขัดข้อง', () => {
  const stopped = { status: 'stopped', matchedTotal: 3 };
  assert.equal(requireSuccessfulScrapeTaskResult(stopped), stopped);
  assert.equal(classifyScrapeTaskResult(stopped), 'stopped');
});

// 20 พ.ย. 2569: โควต้า JobThai เต็ม 08:55 แล้วคำสั่ง 229 รายการถูกตีกลับ ลองซ้ำ 3 รอบทุกใบ — เจ้าของเคาะ: รอคิว ทำต่อวันถัดไปเอง
test('โควต้านับใหม่หลังเที่ยงคืนเวลาไทย 5 นาที', () => {
  assert.equal(nextQuotaReset(Date.parse('2026-11-20T08:55:00+07:00')).toISOString(), new Date('2026-11-21T00:05:00+07:00').toISOString());
  assert.equal(nextQuotaReset(Date.parse('2026-11-20T23:59:30+07:00')).toISOString(), new Date('2026-11-21T00:05:00+07:00').toISOString());
  assert.equal(nextQuotaReset(Date.parse('2026-11-21T00:01:00+07:00')).toISOString(), new Date('2026-11-22T00:05:00+07:00').toISOString());
});

// 8 ธ.ค. 2569 เจ้าของ: โควต้าเต็ม = รอคิว ไม่ตีกลับ (26 พ.ย. เคยตีกลับเพราะ Jarvis ขึ้นแค่ "กำลังทำ" — ตอนนี้จดเหตุ "รอคิว …" ให้ Jarvis โชว์)
test('โควต้าเต็ม = รอคิวถึงเวลาโควต้านับใหม่ ไม่นับรอบลองใหม่ ไม่ตีกลับ · บัญชีถูกพัก = รอแบบเดิม', () => {
  const thrown = (result) => {
    try {
      requireSuccessfulScrapeTaskResult(result);
    } catch (e) {
      return e;
    }
    return null;
  };
  const until = '2026-12-09T00:05:00+07:00';
  const quota = thrown({ status: 'error', runStatus: 'quota_wait', cooldownUntil: until, error: quotaWaitNote(new Date(until)) });
  assert.equal(quota.waiting, true);
  assert.equal(quota.final, undefined);
  assert.equal(quota.retryAt.toISOString(), new Date(until).toISOString());
  assert.equal(quota.message, 'รอคิว: โควต้าค้นหาวันนี้เต็มแล้ว จะค้นต่อเอง 9 ธ.ค. 00:05');
  const paused = thrown({ status: 'error', runStatus: 'cooldown', cooldownUntil: '2026-11-21T00:05:00+07:00', error: 'x' });
  assert.equal(paused.waiting, false);
  assert.equal(paused.final, undefined);
  const runner = fs.readFileSync(new URL('../workers/runner.js', import.meta.url), 'utf8');
  assert.match(runner, /retryOrFail\(job, errMsg, retryAt, \{ waiting: !final && waiting, final \}\)/);
  assert.match(runner, /if \(waiting && retryAt\) \{[\s\S]*?WAIT_JARVIS_SCRAPE_SQL/, 'รอคิวแล้วจดเหตุลงใบ Jarvis');
  const pipeline = fs.readFileSync(new URL('../src/pipeline.js', import.meta.url), 'utf8');
  assert.match(pipeline, /waitReason = 'daily_cap';/);
  const worker = fs.readFileSync(new URL('../src/tasks-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /r\.waitReason === 'daily_cap'\) \{[\s\S]*?finishTask\(t\.id, \{ status: 'queued', phase: 'idle'[\s\S]*?runStatus: 'quota_wait'/);
  assert.doesNotMatch(worker, /runStatus: 'quota_full'/);
});

test('รับใบ Scrap จาก Jarvis ตอนโควต้าเต็ม: เข้าคิวรอ จดเหตุ "รอคิว" ลงใบ ไม่ตีกลับ', () => {
  const start = fs.readFileSync(new URL('../web/lib/jarvis-start.ts', import.meta.url), 'utf8');
  const repo = fs.readFileSync(new URL('../web/lib/repo.ts', import.meta.url), 'utf8');
  assert.match(start, /const quota = await connectorQuotaToday\(id\);\s+if \(quota && quota\.remaining <= 0\) \{\s+quotaFullId \?\?= id;/);
  assert.match(start, /if \(waitQuota\) connectorId = quotaFullId;/, 'ทุกบัญชีเต็ม = ใช้บัญชีที่เต็มแล้วรอคิว');
  assert.match(start, /if \(queued && waitQuota\) \{[\s\S]*?quotaWaitNote\(\)[\s\S]*?WAIT_JARVIS_SCRAPE_SQL/);
  assert.doesNotMatch(start, /SET status = 'rejected'/, 'ไม่ตีกลับใบเพราะโควต้า');
  assert.ok(start.indexOf('connectorQuotaToday(id)') < start.indexOf('createScrapeTaskFromSoRecruit(requestNo'), 'เช็กโควต้าก่อนสร้างงาน');
  assert.match(repo, /export async function connectorQuotaToday[\s\S]*?dailyRemaining\(/, 'นิยามโควต้าเดียวกับตัวค้น');
  assert.match(quotaWaitNote(new Date('2026-12-09T00:05:00+07:00')), /^รอคิว: /, 'Jarvis แยกใบรอคิวด้วยคำขึ้นต้นนี้');
  // ใบที่ถูกตีกลับไปก่อนหน้ายังอ่านเหตุเดิมออก
  assert.equal(scrapeFailNote('โควต้าค้นหาวันนี้เต็ม'), 'โควต้าค้นหาวันนี้เต็มแล้ว ยังไม่ได้ค้น ให้สั่ง Scrap ใหม่พรุ่งนี้');
});

// 1 ธ.ค. 2569: LBD ซื้อแพ็กเกจ JobBKK แยกจาก LBA — เพดานตัดสินต่อบัญชี บัญชีหนึ่งเต็มไม่กินโควต้าอีกบัญชี
test('daily limit is per account: one JobBKK account being full does not block the other', () => {
  const lba = dailyRemaining({ connectorCap: 200, connectorToday: 200 });
  const lbd = dailyRemaining({ connectorCap: 200, connectorToday: 0 });
  assert.deepEqual(lba, { remaining: 0, cap: 200, used: 200, by: 'connector' });
  assert.deepEqual(lbd, { remaining: 200, cap: 200, used: 0, by: 'connector' });
  assert.deepEqual(dailyRemaining({ connectorCap: 1000, connectorToday: 1079 }), { remaining: 0, cap: 1000, used: 1079, by: 'connector' });
  // ค่าจากฐานมาเป็น string/null ได้ — ไม่รู้เพดาน = ห้ามเปิด (ไม่ปล่อยไม่จำกัด)
  assert.deepEqual(dailyRemaining({ connectorCap: '150', connectorToday: '40' }), { remaining: 110, cap: 150, used: 40, by: 'connector' });
  assert.equal(dailyRemaining({ connectorCap: null, connectorToday: 0 }).remaining, 0);
});

test('worker, Jarvis intake, quota page and Jarvis options all count the same per-account limit', () => {
  const pipeline = fs.readFileSync(new URL('../src/pipeline.js', import.meta.url), 'utf8');
  const repo = fs.readFileSync(new URL('../web/lib/repo.ts', import.meta.url), 'utf8');
  const options = fs.readFileSync(new URL('../web/lib/jarvis-options.ts', import.meta.url), 'utf8');
  assert.match(pipeline, /dailyRemaining\(\{ connectorCap: connector\.daily_cap, connectorToday: today \}\)/);
  assert.doesNotMatch(pipeline, /getProviderCap|platformScrapedToday/);
  const quotaFn = repo.slice(repo.indexOf('export async function connectorQuotaToday'), repo.indexOf('export async function getConnectorOption'));
  assert.match(quotaFn, /r\.connector_id = c\.id/);
  assert.doesNotMatch(quotaFn, /provider_limits|r\.platform = c\.platform/);
  assert.match(repo, /export async function listAccountLimits[\s\S]*?r\.connector_id = c\.id/);
  assert.doesNotMatch(options, /provider_limits/);
});

// ข้อความจริงจากเครื่อง RM009 คืน 25 พ.ย. 2569
const CERT_ERROR = 'page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://auth.jobthai.com/companies/login?client_id=x&response_type=code\nCall log:\n  - navigating to "https://auth.jobthai.com/companies/login", waiting until "domcontentloaded"';

test('เครื่องเข้าเว็บไม่ได้ = ปัญหาเน็ต ไม่ใช่ใบขอผิด', () => {
  assert.equal(isNetworkError(CERT_ERROR), true);
  assert.equal(isNetworkError('page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://www.facebook.com/'), true);
  assert.equal(isNetworkError('page.goto: net::ERR_NAME_NOT_RESOLVED at https://www.jobthai.com/'), true);
  assert.equal(isNetworkError('page.goto: net::ERR_INTERNET_DISCONNECTED'), true);
  assert.equal(isNetworkError('locator.click: Timeout 15000ms exceeded'), false);
  assert.equal(isNetworkError('CONTACT_REVEAL_BLOCKED: JobThai-LBA ไม่เปิดเบอร์'), false);
  assert.equal(isNetworkError('รหัสผ่านไม่ถูกต้อง'), false);
});

test('งานที่เข้าเว็บไม่ได้ รอคิวลองใหม่ ไม่ตีกลับ', () => {
  const retryAt = networkRetryAt(Date.parse('2026-11-25T00:05:00+07:00'));
  assert.equal(retryAt.toISOString(), '2026-11-24T17:35:00.000Z');
  const result = { status: 'error', runStatus: 'offline', cooldownUntil: retryAt.toISOString(), error: 'รอคิว: เครื่องค้นหาเข้าเว็บหางานไม่ได้ จะลองใหม่เอง 25 พ.ย. 00:35' };
  assert.throws(() => requireSuccessfulScrapeTaskResult(result), (e) => {
    assert.equal(e.waiting, true);
    assert.equal(e.offline, true);
    assert.equal(e.retryAt.toISOString(), retryAt.toISOString());
    return true;
  });
});

test('รอเน็ตได้ไม่เกิน 3 วัน แล้วตีกลับพร้อมเหตุที่คนอ่านรู้เรื่อง', () => {
  const now = Date.parse('2026-11-25T08:00:00+07:00');
  assert.equal(offlineWaitExpired('2026-11-24T23:00:00+07:00', now), false);
  assert.equal(offlineWaitExpired('2026-11-21T23:00:00+07:00', now), true);
  assert.equal(offlineWaitExpired(null, now), false);
  const note = scrapeFailNote(CERT_ERROR);
  assert.match(note, /เครื่องค้นหาเข้าเว็บหางานไม่ได้/);
  assert.doesNotMatch(note, /ERR_|page\.goto/);
});

// ใบจากกล่องลอยของ Jarvis (เลข BOX-<BU>-<ประเภท>) ไม่มีแถว ERP — เป้าต้องมาจากใบสั่ง ไม่ตกไป 20 เสมอ (9 ธ.ค. 2569)
// 15 ธ.ค. 2569: จำนวนที่คนพิมพ์ใน Jarvis มาก่อน ERP — สั่งใหม่ต้องใช้จำนวนของรอบล่าสุด
test('เป้างาน Scrap: scrape_target/qty ของใบสั่งก่อน แล้วค่อย ERP ก่อนตกไป 20', () => {
  const repo = fs.readFileSync(new URL('../web/lib/repo.ts', import.meta.url), 'utf8');
  assert.match(repo, /overrides\?\.target \|\| snapshotTarget\(rawSnapshot\) \|\| req\[0\]\.erp_remaining \|\| req\[0\]\.erp_qty \|\| 20/);
  const src = repo.slice(repo.indexOf('export function snapshotTarget'), repo.indexOf('export async function createScrapeTaskFromSoRecruit'));
  const js = src.replace('export function snapshotTarget(snapshot: Record<string, unknown>): number | null', 'function snapshotTarget(snapshot)');
  const snapshotTarget = new Function(`${js}; return snapshotTarget;`)();
  assert.equal(snapshotTarget({ scrape_target: 35, qty: 3 }), 35);
  assert.equal(snapshotTarget({ scrape_target: '', qty: '4' }), 4);
  assert.equal(snapshotTarget({ scrape_target: 0, qty: null }), null);
  assert.equal(snapshotTarget({}), null);
});

test('ตัวค้นส่งสถานะเครื่องระหว่างค้นด้วย ไม่เงียบจนเว็บขึ้น Offline', () => {
  const src = fs.readFileSync(new URL('../workers/runner.js', import.meta.url), 'utf8');
  const lease = src.slice(src.indexOf('async function runWithLease'), src.indexOf('async function retryOrFail'));
  assert.match(lease, /setInterval\([\s\S]*renewLease\(job\.id\)[\s\S]*void heartbeat\(\)/);
});

// เจ้าของ 23 ธ.ค. 2569: สั่งซ้ำ ยังค้นหาคนใหม่ตามเป้าของรอบ แต่ตอนจบ ยอดรวมทุกรอบถึงเป้า = done
test('runTask: ค้นด้วยยอดของรอบ ตัดสินจบด้วยยอดรอบหรือยอดรวม', () => {
  const worker = fs.readFileSync(new URL('../src/tasks-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /let alreadyMatched = t\.mode === 'count' \? await countTaskCandidates\(t\.id, t\.roundSince\)/);
  assert.match(worker, /await countTaskCandidates\(t\.id, null\)/);
  assert.match(worker, /const complete = t\.mode !== 'count' \|\| matchedTotal >= target \|\| allMatched >= target;/);
});
