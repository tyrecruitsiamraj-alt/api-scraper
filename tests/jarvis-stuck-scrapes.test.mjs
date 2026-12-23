import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { STUCK_JARVIS_SCRAPES_SQL, STUCK_REQUEUE_NOTE, stuckScrapeAction } from '../src/core/jarvis-scrape-status.js';

// 26 พ.ย. 2569: LAO6909004 สั่งตอนไม่มีเครื่องเปิด ค้าง "กำลังทำ" 6 วัน · LAO6910025/OPL6910026 งานหลุดตอนเครื่องค้าง
const row = {
  request_no: 'LAO6909004',
  task_id: '1435a0c2-2ad4-4c64-b028-0a93ff18deae',
  connector_id: '8e1c7893-89a5-4adc-869a-2592776bf3ad',
  platform: 'jobthai',
  enabled: true,
  already_requeued: false,
  owner_user: 'jarvis:requester',
  criteria: { position: 'แม่บ้าน', preferred_worker: 'SONB-RM009' },
};

test('a stuck Jarvis scrape is queued again once, on the machine the order chose', () => {
  const plan = stuckScrapeAction(row);
  assert.equal(plan.action, 'requeue');
  assert.equal(plan.notes, STUCK_REQUEUE_NOTE);
  assert.match(plan.notes, /^รอคิว: /);
  const [key, taskId, payload, owner, worker] = plan.params;
  assert.equal(key, 'jobthai:8e1c7893-89a5-4adc-869a-2592776bf3ad');
  assert.equal(taskId, row.task_id);
  assert.equal(JSON.parse(payload).auto_requeue, true);
  assert.equal(JSON.parse(payload).position, 'แม่บ้าน');
  assert.equal(owner, row.owner_user);
  assert.equal(worker, 'SONB-RM009');
  assert.equal(stuckScrapeAction({ ...row, criteria: {} }).params[4], null);
});

test('stuck again after the automatic requeue, or switched off, is rejected with a reason to order again', () => {
  const again = stuckScrapeAction({ ...row, already_requeued: true });
  assert.equal(again.action, 'reject');
  assert.match(again.notes, /^ตีกลับ: .*กรุณาสั่งใหม่$/);
  const off = stuckScrapeAction({ ...row, enabled: false });
  assert.equal(off.action, 'reject');
  assert.match(off.notes, /^ตีกลับ: /);
});

test('only orders with no queued or running scrape job, not running or finished, idle for 15 minutes are picked', () => {
  assert.match(STUCK_JARVIS_SCRAPES_SQL, /l\.status = 'in_progress'/);
  assert.match(STUCK_JARVIS_SCRAPES_SQL, /l\.updated_at < now\(\) - interval '15 minutes'/);
  assert.match(STUCK_JARVIS_SCRAPES_SQL, /t\.status NOT IN \('running', 'done', 'partial'\)/);
  assert.match(STUCK_JARVIS_SCRAPES_SQL, /NOT EXISTS \(SELECT 1 FROM work_queue w WHERE w\.ref_id = t\.id::text AND w\.type = 'scrape' AND w\.status IN \('queued', 'running'\)\)/);
  assert.match(STUCK_JARVIS_SCRAPES_SQL, /w\.created_at >= l\.created_at AND w\.payload->>'auto_requeue' = 'true'/);
});

test('the runner checks for stuck orders on every Jarvis sync, under one lock', () => {
  const src = fs.readFileSync(new URL('../workers/runner.js', import.meta.url), 'utf8');
  assert.match(src, /await completeJarvisScrapes\(\);\s*await recoverStuckJarvisScrapes\(\);/);
  assert.match(src, /pg_try_advisory_xact_lock\(hashtext\('jarvis-stuck-scrapes'\)\)/);
  assert.match(src, /await client\.query\(WAIT_JARVIS_SCRAPE_SQL, \[row\.task_id, plan\.notes\]\);/);
  assert.match(src, /await client\.query\(REJECT_JARVIS_SCRAPE_SQL, \[row\.task_id, plan\.notes\]\);/);
});

// 26 พ.ย. 2569: ผลในใบ Jarvis เขียนครั้งเดียวตอนค้นจบ จำนวนจริงเปลี่ยนทีหลัง ใบค้าง "ได้ครบ 20/20" ทั้งที่เหลือ 5 คน
test('a closed Jarvis result is rewritten from the real counts when they change', async () => {
  const { refreshedJarvisResult } = await import('../src/core/jarvis-scrape-status.js');
  // OPL6908045: Jarvis บอกได้ครบ แต่ผ่านเกณฑ์จริงเหลือ 5 รอตรวจ 4
  assert.deepEqual(
    refreshedJarvisResult({ status: 'completed', notes: 'ได้ครบ: ผ่านเกณฑ์ 20/20 คน', target: 20, qualified: 5, waiting: 4 }),
    { status: 'completed', label: 'เจอบางส่วน', notes: 'เจอบางส่วน: ผ่านเกณฑ์ 5/20 คน · รอตรวจอีก 4 คน' },
  );
  // ผ่านเกณฑ์เหลือ 0 = ไม่สำเร็จ
  assert.equal(refreshedJarvisResult({ status: 'completed', notes: 'เจอบางส่วน: ผ่านเกณฑ์ 1/20 คน · รอตรวจอีก 1 คน', target: 20, qualified: 0, waiting: 0 }).status, 'rejected');
  // ตีกลับว่าไม่เจอ แล้วภายหลังมีคนผ่าน = เจอบางส่วน
  assert.equal(refreshedJarvisResult({ status: 'rejected', notes: 'ตีกลับ: ค้นครบทุกคำแล้ว ไม่เจอคนผ่านเกณฑ์', target: 20, qualified: 3, waiting: 0 }).status, 'completed');
  // ตรงอยู่แล้ว = ไม่เขียน
  assert.equal(refreshedJarvisResult({ status: 'completed', notes: 'ได้ครบ: ผ่านเกณฑ์ 20/20 คน', target: 20, qualified: 20, waiting: 3 }), null);
  // ตีกลับด้วยเหตุอื่น (บัญชีหมดอายุ · ยกเลิกคิว) ไม่แตะ
  assert.equal(refreshedJarvisResult({ status: 'rejected', notes: 'ตีกลับ: ยกเลิกคิว LBD แล้ว ไม่ค้นต่อ ถ้ายังต้องการให้สั่ง Scrap ใหม่', target: 20, qualified: 4, waiting: 0 }), null);
});

test('only closed orders with no scrape job waiting or running are rewritten, guarded by the old note', async () => {
  const { CLOSED_JARVIS_RESULTS_SQL, REFRESH_JARVIS_RESULT_SQL } = await import('../src/core/jarvis-scrape-status.js');
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /l\.status IN \('completed', 'rejected'\)/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /c\.first_matched_at >= l\.created_at/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /l\.status = 'rejected' AND l\.notes LIKE 'ตีกลับ:%'/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /t\.status NOT IN \('running', 'queued'\)/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /NOT EXISTS \(SELECT 1 FROM work_queue w WHERE w\.ref_id = t\.id::text AND w\.type = 'scrape' AND w\.status IN \('queued', 'running'\)\)/);
  assert.match(REFRESH_JARVIS_RESULT_SQL, /WHERE id::text = \$1 AND notes = \$4 AND status IN \('completed', 'rejected'\)/);
  const src = fs.readFileSync(new URL('../workers/runner.js', import.meta.url), 'utf8');
  assert.match(src, /await recoverStuckJarvisScrapes\(\);\s*await refreshJarvisResults\(\);/);
});

test('ใบที่ตีกลับเพราะเครื่องพัง แต่ใบนี้ได้คนผ่านเกณฑ์แล้ว → เปลี่ยนเป็นผลจริง · ยังไม่ได้ใคร/คนของใบเก่า → คงเดิม', async () => {
  const { refreshedJarvisResult } = await import('../src/core/jarvis-scrape-status.js');
  const failed = { status: 'rejected', notes: 'ตีกลับ: เครื่องค้นหาเข้าเว็บหางานไม่ได้ ลองใหม่ภายหลัง', target: 20 };
  assert.deepEqual(
    refreshedJarvisResult({ ...failed, qualified: 12, waiting: 2, qualified_since: 12, waiting_since: 2 }),
    { status: 'completed', label: 'เจอบางส่วน', notes: 'เจอบางส่วน: ผ่านเกณฑ์ 12/20 คน · รอตรวจอีก 2 คน' },
  );
  assert.equal(refreshedJarvisResult({ ...failed, qualified: 20, qualified_since: 20 }).notes, 'ได้ครบ: ผ่านเกณฑ์ 20/20 คน');
  assert.equal(refreshedJarvisResult({ ...failed, qualified: 5, waiting: 0, qualified_since: 0, waiting_since: 0 }), null);
  // ยกเลิกคิว (คนสั่งหยุด / บัญชีหมดอายุ) ไม่แตะ แม้ได้คนไปบางส่วน
  assert.equal(refreshedJarvisResult({ status: 'rejected', notes: 'ตีกลับ: ยกเลิกคิว LBD แล้ว ไม่ค้นต่อ ถ้ายังต้องการให้สั่ง Scrap ใหม่', target: 20, qualified_since: 2 }), null);
  assert.equal(refreshedJarvisResult({ status: 'rejected', notes: 'ตีกลับ: บัญชี JobThai ของ LBD หมดอายุ ยกเลิกคิวแล้ว สั่ง Scrap ใหม่ได้เมื่อมีบัญชีที่ใช้ได้', target: 20, qualified_since: 1 }), null);
  // คนในระบบตีกลับเอง (ไม่ขึ้นต้นด้วย ตีกลับ:) ไม่แตะ
  assert.equal(refreshedJarvisResult({ status: 'rejected', notes: 'ยกเลิกโดยผู้สั่ง', target: 20, qualified_since: 9 }), null);
});

test('สั่งใหม่: นับเฉพาะคนที่เจอหลังกดสั่งแถวนั้น ทั้งตอนปิดใบและตอนตรวจซ้ำ (LAM6911003 ขึ้น 20/20 แต่ไม่มีชื่อ 8 ธ.ค. 2569)', async () => {
  const { FINISHED_JARVIS_SCRAPES_SQL, CLOSED_JARVIS_RESULTS_SQL } = await import('../src/core/jarvis-scrape-status.js');
  assert.match(FINISHED_JARVIS_SCRAPES_SQL, /qualification_status = 'qualified' AND c\.first_matched_at >= r\.created_at/);
  assert.match(FINISHED_JARVIS_SCRAPES_SQL, /GROUP BY t\.id, r\.id/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /qualification_status = 'qualified' AND c\.first_matched_at >= l\.created_at AND \(l\.next_at IS NULL OR c\.first_matched_at < l\.next_at\)\)::int AS qualified,/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /AS searched_since/);
});

test('ตรวจทุกรอบที่สั่ง ไม่ใช่แค่ใบล่าสุด · คน/รอบค้นของรอบ = ตั้งแต่สั่งรอบนั้นถึงก่อนสั่งรอบถัดไป (LAM รอบ 30 พ.ย.–4 ธ.ค. ค้างได้ครบ 8 ธ.ค. 2569)', async () => {
  const { CLOSED_JARVIS_RESULTS_SQL } = await import('../src/core/jarvis-scrape-status.js');
  assert.doesNotMatch(CLOSED_JARVIS_RESULTS_SQL, /DISTINCT ON/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /lead\(r\.created_at\) OVER \(PARTITION BY r\.request_no ORDER BY r\.created_at\) AS next_at/);
  // ใบที่ยกเลิกไม่ใช่รอบ (Jarvis ไม่นับใบยกเลิกตอนจับคนเข้ารอบ)
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /r\.status <> 'cancelled'/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /sr\.started_at >= l\.created_at AND \(l\.next_at IS NULL OR sr\.started_at < l\.next_at\)/);
  // ตัดช่วง 60 วันหลังคำนวณรอบถัดไป ไม่งั้นรอบแรกในช่วงจะได้คนของรอบที่อยู่นอกช่วง
  assert.ok(CLOSED_JARVIS_RESULTS_SQL.indexOf('AS next_at') < CLOSED_JARVIS_RESULTS_SQL.indexOf("interval '60 days'"));
  // รอบเก่าปิดไปแล้ว ตรวจได้แม้งานกำลังค้นให้รอบล่าสุด · รอบล่าสุดรอให้งานจบก่อน
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /l\.next_at IS NOT NULL OR \(t\.status NOT IN/);
});

test('ใบที่ขึ้นได้ครบแต่รอบนั้นไม่ได้ค้นและไม่มีคนใหม่ → ตีกลับบอกตามจริงว่าไม่ได้ค้น · ค้นจริงแล้วไม่เจอ → ค้นครบทุกคำแล้ว', async () => {
  const { refreshedJarvisResult, NOT_SEARCHED_NOTE } = await import('../src/core/jarvis-scrape-status.js');
  const carried = { status: 'completed', notes: 'ได้ครบ: ผ่านเกณฑ์ 20/20 คน', target: 20, qualified: 0, waiting: 0, searched_since: false };
  assert.deepEqual(refreshedJarvisResult(carried), { status: 'rejected', label: 'ไม่สำเร็จ', notes: NOT_SEARCHED_NOTE });
  assert.equal(refreshedJarvisResult({ ...carried, searched_since: true }).notes, 'ตีกลับ: ค้นครบทุกคำแล้ว ไม่เจอคนผ่านเกณฑ์');
  // เขียนไปแล้ว รอบถัดไปต้องนิ่ง (ไม่สลับไปมา)
  assert.equal(refreshedJarvisResult({ status: 'rejected', notes: NOT_SEARCHED_NOTE, target: 20, qualified: 0, qualified_since: 0, searched_since: false }), null);
  // สั่งใหม่แล้วได้คนใหม่ 3 คน → เจอบางส่วน 3/20 ไม่ใช่ 23/20
  assert.equal(refreshedJarvisResult({ status: 'completed', notes: 'ได้ครบ: ผ่านเกณฑ์ 20/20 คน', target: 20, qualified: 3, waiting: 0, searched_since: true }).notes, 'เจอบางส่วน: ผ่านเกณฑ์ 3/20 คน');
});

// เจ้าของ 15 ธ.ค. 2569: LAO6909016 สั่ง 13 ได้ 13 ถูกเขียนทับเป็น "เจอบางส่วน 13/15" หลังรอบถัดไปสั่ง 15
// เป้าของแต่ละรอบต้องมาจากใบรอบนั้น ไม่ใช่เป้าล่าสุดของงานค้นหา
test('ตัวเทียบผลใช้เป้าของใบรอบนั้น (scrape_target ก่อน qty) ก่อนเป้าของงานค้นหา', async () => {
  const { CLOSED_JARVIS_RESULTS_SQL, FINISHED_JARVIS_SCRAPES_SQL, ROUND_TARGET_SQL } = await import('../src/core/jarvis-scrape-status.js');
  const round = ROUND_TARGET_SQL("to_jsonb(r)->'job_snapshot'");
  assert.ok(round.indexOf("'scrape_target'") < round.indexOf("'qty'"));
  assert.ok(CLOSED_JARVIS_RESULTS_SQL.includes(`${round} AS round_target`));
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /COALESCE\(l\.round_target, NULLIF\(t\.target_count, 0\), t\.progress_target, 0\)::int AS target/);
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /GROUP BY [^`]*l\.round_target/);
  assert.ok(FINISHED_JARVIS_SCRAPES_SQL.includes(`COALESCE(${round}, NULLIF(t.target_count, 0)`));
});

// เจ้าของ 23 ธ.ค. 2569: ตัวเทียบรอบใช้นิยามเดียวกับตัวปิดใบ ไม่งั้นเขียนทับกลับเป็น "เจอบางส่วน"
test('ตัวเทียบรอบ: ยอดรวมทุกรอบจนจบรอบนี้ถึงเป้า = ได้ครบ และนิ่งเมื่อเขียนแล้ว', async () => {
  const { refreshedJarvisResult, CLOSED_JARVIS_RESULTS_SQL } = await import('../src/core/jarvis-scrape-status.js');
  const row = { status: 'completed', notes: 'เจอบางส่วน: ผ่านเกณฑ์ 6/10 คน', target: 10, qualified: 6, waiting: 0, qualified_total: 26, searched_since: true };
  assert.deepEqual(refreshedJarvisResult(row), { status: 'completed', label: 'เสร็จ', notes: 'ได้ครบ: ผ่านเกณฑ์ 26/10 คน' });
  assert.equal(refreshedJarvisResult({ ...row, notes: 'ได้ครบ: ผ่านเกณฑ์ 26/10 คน' }), null);
  // รอบที่ไม่ได้ค้น: คงบอกตามจริงว่าไม่ได้ค้น
  assert.equal(refreshedJarvisResult({ ...row, qualified: 0, searched_since: false }).status, 'rejected');
  // ตีกลับเพราะเครื่องมีปัญหาและรอบนี้ไม่ได้คน: คงเหตุเดิมไว้แม้ยอดรวมถึงเป้า
  assert.equal(refreshedJarvisResult({ status: 'rejected', notes: 'ตีกลับ: เครื่องค้นหาเข้าเว็บหางานไม่ได้', target: 10, qualified_since: 0, qualified_total: 26, searched_since: true }), null);
  // ยอดรวมนับถึงสิ้นรอบนี้ ไม่เอาคนของรอบถัดไป
  assert.match(CLOSED_JARVIS_RESULTS_SQL, /c\.qualification_status = 'qualified' AND \(l\.next_at IS NULL OR c\.first_matched_at < l\.next_at\)\)::int AS qualified_total/);
});

// เจ้าของ 23 ธ.ค. 2569: หน้าคำสั่งงานโชว์ยอดรวมทุกรอบด้วยนิยามเดียวกับตัวเทียบรอบ (ไม่เขียนซ้ำ)
test('ยอดรวมทุกรอบมีนิยามเดียว ใช้ทั้งตัวเทียบรอบและหน้าคำสั่งงาน', async () => {
  const fs = await import('node:fs');
  const { QUALIFIED_THROUGH_ROUND_SQL, CLOSED_JARVIS_RESULTS_SQL } = await import('../src/core/jarvis-scrape-status.js');
  assert.ok(CLOSED_JARVIS_RESULTS_SQL.includes(`FILTER (WHERE ${QUALIFIED_THROUGH_ROUND_SQL('l.next_at')})::int AS qualified_total`));
  const log = fs.readFileSync(new URL('../web/lib/order-log.ts', import.meta.url), 'utf8');
  assert.ok(log.includes("${QUALIFIED_THROUGH_ROUND_SQL('req.next_at')}) AS got_total"));
  assert.doesNotMatch(log, /qualification_status = 'qualified' AND \(req\.next_at IS NULL/);
});
