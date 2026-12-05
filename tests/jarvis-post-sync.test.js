import test from 'node:test';
import assert from 'node:assert/strict';
import { closedRowFix, postRoundFailureReason, syncJarvisPostOrders } from '../src/core/jarvis-post-sync.js';

test('เหตุตีกลับ: รอบหมดเวลาก่อนถึงกลุ่มแรก เขียนเป็นภาษาคน', () => {
  const reason = postRoundFailureReason({ status: 'failed', error: 'WORKER_POST_JOB_MAX_MS exceeded (9780000ms) — killed' }, []);
  assert.equal(reason, 'รอบโพสต์หยุดก่อนจบ (ใช้เวลานานเกินกำหนด เครื่องหยุดงานนี้)');
});

test('เหตุตีกลับ: ไล่กลุ่มที่ไม่สำเร็จ ผลล่าสุดต่อกลุ่ม ไม่เกิน 3 กลุ่ม', () => {
  const attempts = [
    { group_id: '1', group_name: 'กลุ่ม A', level: 'warn', message: 'ยังไม่ได้เป็นสมาชิก ส่งคำขอเข้ากลุ่มแล้ว รอแอดมินอนุมัติ' },
    { group_id: '1', group_name: 'กลุ่ม A', level: 'warn', message: 'ข้อความเก่า' },
    { group_id: '2', group_name: null, level: 'warn', message: 'Facebook ไม่รับโพสต์' },
    { group_id: '3', group_name: 'กลุ่ม C', level: 'warn', message: 'x' },
    { group_id: '4', group_name: 'กลุ่ม D', level: 'warn', message: 'y' },
  ];
  const reason = postRoundFailureReason({ status: 'completed', error: null }, attempts);
  assert.match(reason, /^ไม่สำเร็จ 4 กลุ่ม · กลุ่ม A: ยังไม่ได้เป็นสมาชิก/);
  assert.match(reason, /2: Facebook ไม่รับโพสต์/);
  assert.match(reason, /และอีก 1 กลุ่ม$/);
  assert.doesNotMatch(reason, /ข้อความเก่า/);
});

/** ฐานจำลอง: ตอบตามคำสั่ง SQL ที่ขึ้นต้นต่างกัน และจดว่าเปลี่ยนสถานะแถวไหน */
function fakeDb({ runs, evidence, attempts = [] }) {
  const updates = [];
  const rowsOf = async (sql, params = []) => {
    if (sql.startsWith('SET LOCAL')) return [];
    if (sql.includes('FROM "jarvis_rm".job_posting_requests r')) {
      if (!sql.includes("x.status = 'in_progress'")) return [];
      return [{ id: 'row-2', request_no: 'OPL6904054', created_at: '2026-10-29T06:58:00Z', next_at: null }];
    }
    if (sql.includes('FROM "so_autopost_apiscraper".post_run_queue')) return runs;
    if (sql.includes('AS n')) return [{ n: evidence }];
    if (sql.includes('FROM "so_autopost_apiscraper".run_logs l')) return attempts;
    if (sql.startsWith('UPDATE')) {
      updates.push({ id: params[0], status: params[1], note: params[2], from: params[3] });
      return [{ id: params[0] }];
    }
    throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
  };
  return { rowsOf, updates };
}

test('มีหลักฐานโพสต์สำเร็จในรอบของแถวนี้ → posted เฉพาะแถวนี้', async () => {
  const db = fakeDb({ runs: [{ run_id: 'run_b', status: 'running', error: null }], evidence: 1 });
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r, { posted: ['OPL6904054'], rejected: [] });
  assert.deepEqual(db.updates, [{ id: 'row-2', status: 'posted', note: null, from: 'in_progress' }]);
});

test('ยังมีรอบรอคิว/กำลังทำ และยังไม่สำเร็จ → ไม่แตะ', async () => {
  const db = fakeDb({ runs: [{ run_id: null, status: 'queued', error: null }], evidence: 0 });
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r, { posted: [], rejected: [] });
  assert.equal(db.updates.length, 0);
});

test('ทุกรอบจบแล้วไม่สำเร็จสักกลุ่ม → ตีกลับพร้อมเหตุ', async () => {
  const db = fakeDb({
    runs: [{ run_id: 'run_b', status: 'completed', error: null }],
    evidence: 0,
    attempts: [{ group_id: '9', group_name: 'กลุ่ม Z', level: 'warn', message: 'Facebook ไม่รับโพสต์: คุณไม่สามารถโพสต์ได้ในขณะนี้' }],
  });
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r.rejected, ['OPL6904054']);
  assert.equal(db.updates[0].status, 'rejected');
  assert.equal(db.updates[0].note, 'ตีกลับ: ไม่สำเร็จ 1 กลุ่ม · กลุ่ม Z: Facebook ไม่รับโพสต์: คุณไม่สามารถโพสต์ได้ในขณะนี้');
});

/** เจ้าของ 9 พ.ย. 2569: สำเร็จ = มีลิงก์ · กดโพสต์แล้วหาลิงก์ไม่เจอ ไม่ใช่สำเร็จ */
function fakeDbClicked({ finishedAt, clicked = 1 }) {
  const updates = [];
  const rowsOf = async (sql, params = []) => {
    if (sql.startsWith('SET LOCAL')) return [];
    if (sql.includes('FROM "jarvis_rm".job_posting_requests r')) {
      if (!sql.includes("x.status = 'in_progress'")) return [];
      return [{ id: 'row-3', request_no: 'OPL6905033', created_at: '2026-11-09T01:59:00Z', next_at: null }];
    }
    if (sql.includes('FROM "so_autopost_apiscraper".post_run_queue')) {
      return [{ run_id: 'run_mw8mww7rw2jnjc', status: 'completed', error: null, finished_at: finishedAt }];
    }
    if (sql.includes('AS n')) return [{ n: 0, clicked }];
    if (sql.includes('FROM "so_autopost_apiscraper".run_logs l')) {
      return [{ group_id: '433203029287064', group_name: 'หางานขับรถ', level: 'success', message: 'โพสต์สำเร็จ' }];
    }
    if (sql.startsWith('UPDATE')) {
      updates.push({ id: params[0], status: params[1], note: params[2], from: params[3] });
      return [{ id: params[0] }];
    }
    throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
  };
  return { rowsOf, updates };
}

test('กดโพสต์แล้วแต่ยังไม่มีลิงก์ ภายใน 24 ชม. → ยังไม่เปลี่ยน (ไม่นับสำเร็จ ไม่ตีกลับ)', async () => {
  const db = fakeDbClicked({ finishedAt: new Date(Date.now() - 3_600_000).toISOString() });
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r, { posted: [], rejected: [] });
  assert.equal(db.updates.length, 0);
});

test('กดโพสต์แล้วหาลิงก์ไม่เจอเกิน 24 ชม. → ตีกลับ บอกว่ากดโพสต์แล้วกี่กลุ่ม', async () => {
  const db = fakeDbClicked({ finishedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() });
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r.rejected, ['OPL6905033']);
  assert.equal(db.updates[0].note, 'ตีกลับ: กดโพสต์แล้ว 1 กลุ่ม แต่หาโพสต์ในกลุ่มไม่เจอภายใน 24 ชม. (แอดมินอาจยังไม่อนุมัติหรือลบไปแล้ว)');
});

/**
 * ใบที่ปิดแล้ว (เจ้าของ 4 ธ.ค. 2569 "ต่อไปห้ามให้ Status ไม่ตรงกันอีก")
 * ข้อมูลหน้าตาแบบของจริง: 4 ธ.ค. มี 18 ใบ posted ที่ลิงก์ถูกล้างทีหลัง และ 4 ใบตีกลับแล้วแอดมินอนุมัติทีหลัง
 */
function fakeDbClosed(closed) {
  const updates = [];
  const seen = { sql: '', params: [] };
  const rowsOf = async (sql, params = []) => {
    if (sql.startsWith('SET LOCAL')) return [];
    if (sql.startsWith('UPDATE')) {
      updates.push({ id: params[0], status: params[1], note: params[2], from: params[3] });
      return [{ id: params[0] }];
    }
    if (sql.includes('FROM "jarvis_rm".job_posting_requests r')) {
      if (sql.includes("x.status = 'in_progress'")) return [];
      seen.sql = sql;
      seen.params = params;
      return closed;
    }
    throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
  };
  return { rowsOf, updates, seen };
}

const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
const posted = (over = {}) => ({
  id: '6f1c2a0e-1111-4c5e-9d1a-2b7f0c9e1a01', request_no: 'SQ6909013', status: 'posted',
  runs: 1, active: 0, last_finished: hoursAgo(30), links: 0, clicked: 5, ...over,
});
const rejected = (over = {}) => ({
  id: '6f1c2a0e-2222-4c5e-9d1a-2b7f0c9e1a02', request_no: 'OPL6911018', status: 'rejected',
  runs: 1, active: 0, last_finished: hoursAgo(80), links: 1, clicked: 1, ...over,
});

test('ใบปิดแล้ว: คำสั่งเดียว เฉพาะใบ posted กับใบที่ระบบนี้ตีกลับ ไม่เอาใบ Phone Box · รอบนับถึงก่อนแถวถัดไป', async () => {
  const db = fakeDbClosed([]);
  await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.match(db.seen.sql, /NOT x\.phone_box/);
  assert.match(db.seen.sql, /x\.status = 'posted' OR \(x\.status = 'rejected' AND x\.notes LIKE \$1\)/);
  assert.match(db.seen.sql, /o\.next_at IS NULL OR q\.created_at < o\.next_at/);
  assert.match(db.seen.sql, /p\.run_id IN/);
  assert.deepEqual(db.seen.params, ['ตีกลับ:%']);
});

test('ใบ posted ที่ตอนนี้ไม่มีลิงก์ของรอบตัวเอง รอบจบเกิน 24 ชม. → ตีกลับ บอกเหตุ', async () => {
  const db = fakeDbClosed([posted()]);
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r, { posted: [], rejected: ['SQ6909013'] });
  assert.equal(db.updates[0].from, 'posted');
  assert.equal(db.updates[0].status, 'rejected');
  assert.match(db.updates[0].note, /^ตีกลับ: ตรวจซ้ำแล้วไม่มีลิงก์โพสต์ของใบนี้สักกลุ่ม · กดโพสต์แล้ว 5 กลุ่ม/);
});

test('ใบ posted ไม่มีลิงก์ แต่รอบเพิ่งจบไม่ถึง 24 ชม. / ยังมีรอบค้าง / ยังมีลิงก์ / ไม่มีรอบของระบบนี้ → ไม่แตะ', () => {
  assert.equal(closedRowFix(posted({ last_finished: hoursAgo(3) })), null);
  assert.equal(closedRowFix(posted({ active: 1, last_finished: null })), null);
  assert.equal(closedRowFix(posted({ links: 3 })), null);
  assert.equal(closedRowFix(posted({ runs: 0 })), null);
});

test('ใบ posted ไม่เคยกดโพสต์สำเร็จสักกลุ่ม → ตีกลับว่าไม่มีกลุ่มที่โพสต์ได้', () => {
  assert.match(closedRowFix(posted({ clicked: 0 })).note, /ไม่มีกลุ่มที่โพสต์ได้ในรอบนี้$/);
});

test('ใบที่ระบบนี้ตีกลับ แล้วเจอลิงก์ทีหลัง → posted เปลี่ยนหมายเหตุ', async () => {
  const db = fakeDbClosed([rejected()]);
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r, { posted: ['OPL6911018'], rejected: [] });
  assert.deepEqual(db.updates[0], {
    id: '6f1c2a0e-2222-4c5e-9d1a-2b7f0c9e1a02', status: 'posted',
    note: 'ตรวจซ้ำหลังตีกลับ: เจอโพสต์ในกลุ่มภายหลัง 1 กลุ่ม', from: 'rejected',
  });
});

test('ใบที่ระบบนี้ตีกลับ ยังไม่เจอลิงก์ → คงตีกลับ', () => {
  assert.equal(closedRowFix(rejected({ links: 0 })), null);
});

test('ตั้งเวลารอล็อกก่อนอ่าน และเขียนแถว Jarvis หลังอ่านครบทุกอย่าง', async () => {
  const order = [];
  const rowsOf = async (sql, params = []) => {
    if (sql.startsWith('SET LOCAL')) { order.push(sql); return []; }
    if (sql.startsWith('UPDATE')) { order.push('UPDATE'); return [{ id: params[0] }]; }
    if (sql.includes('FROM "jarvis_rm".job_posting_requests r')) {
      if (sql.includes("x.status = 'in_progress'")) {
        order.push('read-open');
        return [{ id: 'row-9', request_no: 'OPL6912001', created_at: '2026-12-01T01:00:00Z', next_at: null }];
      }
      order.push('read-closed');
      return [posted()];
    }
    if (sql.includes('FROM "so_autopost_apiscraper".post_run_queue')) {
      order.push('read-runs');
      return [{ run_id: 'run_x', status: 'completed', error: null, finished_at: hoursAgo(2) }];
    }
    if (sql.includes('AS n')) { order.push('read-evidence'); return [{ n: 2, clicked: 2 }]; }
    throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
  };
  const r = await syncJarvisPostOrders(rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r, { posted: ['OPL6912001'], rejected: ['SQ6909013'] });
  assert.deepEqual(order, [
    "SET LOCAL lock_timeout = '3s'", "SET LOCAL statement_timeout = '60s'",
    'read-open', 'read-runs', 'read-evidence', 'read-closed', 'UPDATE', 'UPDATE',
  ]);
});
