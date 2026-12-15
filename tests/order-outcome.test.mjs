import test from 'node:test';
import assert from 'node:assert/strict';
import { OUTCOMES, orderOutcome } from '../src/core/order-outcome.js';

const post = (jarvis_status, run_status = null, posted_groups = 0) => orderOutcome({ type: 'content', jarvis_status, run_status, posted_groups }).outcome;
const scrap = (jarvis_status, task_status = null, got = 0) => orderOutcome({ type: 'scraping', jarvis_status, task_status, got }).outcome;

test('ใบโพสต์: สถานะ Jarvis ที่จบแล้วตัดสินก่อน', () => {
  assert.equal(post('posted', 'running', 5), 'done');
  assert.equal(post('rejected', 'completed', 0), 'failed');
  assert.equal(post('pending'), 'waiting');
});

test('ใบโพสต์ที่กำลังดำเนินการ ดูจากรอบโพสต์', () => {
  assert.equal(post('in_progress', 'queued'), 'working');
  assert.equal(post('in_progress', 'running', 3), 'working');
  assert.equal(post('in_progress', 'completed', 4), 'done');
  assert.equal(post('in_progress', 'completed', 0), 'working');
  assert.equal(post('in_progress', null), 'working');
});

test('ใบ Scrap: ได้คนบางส่วนไม่นับว่าไม่สำเร็จ', () => {
  assert.equal(scrap('in_progress', 'partial', 3), 'partial');
  assert.equal(scrap('in_progress', 'partial', 0), 'failed');
  assert.equal(scrap('in_progress', 'error', 2), 'partial');
  assert.equal(scrap('in_progress', 'error', 0), 'failed');
  assert.equal(scrap('in_progress', 'done', 20), 'done');
  assert.equal(scrap('in_progress', 'running'), 'working');
  assert.equal(scrap('in_progress', 'idle'), 'waiting');
  assert.equal(scrap('in_progress', null), 'waiting');
  assert.equal(scrap('rejected', 'error'), 'failed');
});

test('ทุกผลมีคำไทยบอก ไม่ใช้สีอย่างเดียว', () => {
  assert.deepEqual(OUTCOMES.map((o) => o.key), ['waiting', 'working', 'done', 'partial', 'failed', 'cancelled']);
  assert.ok(OUTCOMES.every((o) => o.label));
  assert.ok(orderOutcome({ type: 'content', jarvis_status: 'pending' }).stage);
});

test('ใบที่ยกเลิกใน Jarvis นับแยก ไม่ปนกับไม่สำเร็จ', () => {
  assert.equal(post('cancelled'), 'cancelled');
  assert.equal(scrap('cancelled', 'error'), 'cancelled');
});

// เจ้าของ 15 ธ.ค. 2569: สั่ง 24 ใบพร้อมกัน ใบที่รอคิวขึ้น "ยังไม่สร้างงานค้นหา" ดูเหมือนค้าง — ต้องบอกลำดับคิว
test('ใบ Scrap ที่รอคิว บอกลำดับในคิว ไม่ใช่ "ยังไม่สร้างงานค้นหา"', () => {
  const scrapRound = (o) => orderOutcome({ type: 'scraping', jarvis_status: 'in_progress', ...o });
  // งานค้นหาเป็นของรอบก่อน (done) แต่รอบนี้รอคิวอยู่ → ดูคิวของรอบนี้
  assert.deepEqual(scrapRound({ task_status: 'done', queue_status: 'queued', queue_position: 3 }), { outcome: 'waiting', stage: 'รอคิว ลำดับที่ 3' });
  assert.equal(scrapRound({ queue_status: 'queued', wait_until: '2026-12-16T01:00:00Z' }).stage, 'รอคิว ค้นต่อเอง 16 ธ.ค. 08:00');
  assert.deepEqual(scrapRound({ task_status: 'done', queue_status: 'running' }), { outcome: 'working', stage: 'กำลังค้นหา' });
  assert.equal(scrapRound({ task_status: 'queued' }).stage, 'รอคิว');
  assert.doesNotMatch(scrapRound({ task_status: 'done', queue_status: 'queued', queue_position: 1 }).stage, /ยังไม่สร้าง/);
});

test('ใบ Scrap ที่ปิดแล้ว ใช้ผลในใบรอบนั้น ไม่ใช่สถานะงานค้นหาตอนนี้ (งานเดียวใช้ซ้ำทุกรอบ)', () => {
  const closed = (notes, task_status) => orderOutcome({ type: 'scraping', jarvis_status: 'completed', notes, task_status }).outcome;
  assert.equal(closed('ได้ครบ: ผ่านเกณฑ์ 13/13 คน', 'running'), 'done');
  assert.equal(closed('เจอบางส่วน: ผ่านเกณฑ์ 4/15 คน', 'done'), 'partial');
});

test('หน้าคำสั่งงานจับคิวค้นตามช่วงของใบ และนับคนกับเป้าตามรอบ', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../web/lib/order-log.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /st\.created_at >= req\.created_at/);
  assert.match(src, /w\.ref_id = t\.id::text\s+AND w\.created_at >= req\.created_at - interval '1 minute'/);
  assert.match(src, /o\.priority > wq\.priority OR \(o\.priority = wq\.priority AND o\.created_at < wq\.created_at\)/);
  assert.match(src, /c\.first_matched_at >= req\.created_at AND \(req\.next_at IS NULL OR c\.first_matched_at < req\.next_at\)/);
  assert.match(src, /ROUND_TARGET_SQL\('r\.job_snapshot'\)/);
});
