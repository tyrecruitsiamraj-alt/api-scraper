import test from 'node:test';
import assert from 'node:assert/strict';
import { closedRowFix, commentFailWhy, postRoundFailureReason, syncJarvisPostOrders, unconfirmedNote } from '../src/core/jarvis-post-sync.js';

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
  assert.deepEqual(r, { posted: ['OPL6904054'], rejected: [], pending: [] });
  assert.deepEqual(db.updates, [{ id: 'row-2', status: 'posted', note: null, from: 'in_progress' }]);
});

test('ยังมีรอบรอคิว/กำลังทำ และยังไม่สำเร็จ → ไม่แตะ', async () => {
  const db = fakeDb({ runs: [{ run_id: null, status: 'queued', error: null }], evidence: 0 });
  const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r, { posted: [], rejected: [], pending: [] });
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
function fakeDbClicked({ finishedAt, clicked = 1, notes = '', links = 0 }) {
  const updates = [];
  const rowsOf = async (sql, params = []) => {
    if (sql.startsWith('SET LOCAL')) return [];
    if (sql.includes('FROM "jarvis_rm".job_posting_requests r')) {
      if (!sql.includes("x.status = 'in_progress'")) return [];
      return [{ id: 'row-3', request_no: 'OPL6905033', notes, created_at: '2026-11-09T01:59:00Z', next_at: null }];
    }
    if (sql.includes('FROM "so_autopost_apiscraper".post_run_queue')) {
      return [{ run_id: 'run_mw8mww7rw2jnjc', status: 'completed', error: null, finished_at: finishedAt }];
    }
    if (sql.includes('AS n')) return [{ n: links, clicked }];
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

/**
 * 11 ธ.ค. 2569: OPL6908027 / OPL6905114 กดโพสต์แล้วหาโพสต์ไม่เจอ ใบค้าง "กำลังทำ" โน้ตว่าง 2 ชม. คนสั่งไม่รู้ว่ารออะไร
 * ภายใน 24 ชม. ยังไม่ตัดสิน (แอดมินอนุมัติทีหลังได้) แต่โน้ตต้องบอกตรง ๆ ว่ารออะไร ถึงเมื่อไร
 */
test('กดโพสต์แล้วแต่ยังไม่มีลิงก์ ภายใน 24 ชม. → สถานะคงเดิม (ไม่นับสำเร็จ ไม่ตีกลับ) แต่โน้ตบอกว่ารอยืนยันถึงเมื่อไร', async () => {
  const finished = Date.parse('2026-12-11T01:35:00Z');
  const realNow = Date.now;
  Date.now = () => finished + 2 * 3_600_000;
  try {
    const db = fakeDbClicked({ finishedAt: new Date(finished).toISOString() });
    const r = await syncJarvisPostOrders(db.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
    assert.deepEqual(r, { posted: [], rejected: [], pending: ['OPL6905033'] });
    assert.equal(db.updates.length, 1);
    assert.equal(db.updates[0].status, 'in_progress');
    assert.equal(db.updates[0].from, 'in_progress');
    assert.equal(db.updates[0].note, unconfirmedNote(1, finished + 24 * 3_600_000));
    assert.match(db.updates[0].note, /^รอยืนยันโพสต์: กดโพสต์แล้ว 1 กลุ่ม แต่ยังหาโพสต์ในกลุ่มไม่เจอ .*ระบบหาต่อถึง 12 ธ\.ค\. 08:35 ถ้ายังไม่เจอจะตีกลับ$/);
  } finally {
    Date.now = realNow;
  }
});

test('โน้ตรอยืนยันเขียนไว้แล้ว ค่าเดิม → ไม่เขียนซ้ำทุกรอบ · โน้ตที่คนพิมพ์เอง → ไม่ทับ', async () => {
  const finishedAt = new Date(Date.now() - 3_600_000).toISOString();
  const same = unconfirmedNote(1, Date.parse(finishedAt) + 24 * 3_600_000);
  const a = fakeDbClicked({ finishedAt, notes: same });
  await syncJarvisPostOrders(a.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.equal(a.updates.length, 0);
  const b = fakeDbClicked({ finishedAt, notes: 'ลูกค้าขอเลื่อนประกาศ' });
  await syncJarvisPostOrders(b.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.equal(b.updates.length, 0);
});

test('เจอโพสต์ทีหลัง → posted และล้างโน้ตรอยืนยันของระบบ (โน้ตที่คนพิมพ์เองคงไว้)', async () => {
  const finishedAt = new Date(Date.now() - 3_600_000).toISOString();
  const a = fakeDbClicked({ finishedAt, links: 1, notes: unconfirmedNote(1, Date.now()) });
  const r = await syncJarvisPostOrders(a.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.deepEqual(r.posted, ['OPL6905033']);
  assert.deepEqual(a.updates[0], { id: 'row-3', status: 'posted', note: '', from: 'in_progress' });
  const b = fakeDbClicked({ finishedAt, links: 1, notes: 'ลูกค้าขอเลื่อนประกาศ' });
  await syncJarvisPostOrders(b.rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.equal(b.updates[0].note, null);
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
  assert.deepEqual(r, { posted: [], rejected: ['SQ6909013'], pending: [] });
  assert.equal(db.updates[0].from, 'posted');
  assert.equal(db.updates[0].status, 'rejected');
  assert.match(db.updates[0].note, /^ตีกลับ: ตรวจซ้ำแล้วไม่มีลิงก์โพสต์ของใบนี้สักกลุ่ม · กดโพสต์แล้ว 5 กลุ่ม/);
});

test('ใบ posted ไม่มีลิงก์ แต่ยังมีรอบค้าง / ยังมีลิงก์ / ไม่มีรอบของระบบนี้ / ไม่เคยกดโพสต์และรอบเพิ่งจบ → ไม่แตะ', () => {
  assert.equal(closedRowFix(posted({ clicked: 0, last_finished: hoursAgo(3) })), null);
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
  assert.deepEqual(r, { posted: ['OPL6911018'], rejected: [], pending: [] });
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
  assert.deepEqual(r, { posted: ['OPL6912001'], rejected: ['SQ6909013'], pending: [] });
  assert.deepEqual(order, [
    "SET LOCAL lock_timeout = '3s'", "SET LOCAL statement_timeout = '60s'",
    'read-open', 'read-runs', 'read-evidence', 'read-closed', 'UPDATE', 'UPDATE',
  ]);
});

// พื้นหลังสี (11 ธ.ค. 2569 เจ้าของ "ให้เหตุผลขึ้นในโน้ตใบ Jarvis ด้วย") — คำเดียวกับ run_logs ไม่มีชื่อปุ่ม
const BG_MSG = 'ไม่ได้โพสต์ ใส่พื้นหลังสีไม่ได้: ระบบกดเลือกพื้นหลังสีใน Facebook ไม่สำเร็จ (พนักงานขับรถ · PEO0000000 → กลุ่ม 1000000000000001)';

test('ทุกกลุ่มไม่ได้โพสต์เพราะใส่พื้นหลังสีไม่ได้ → เหตุประโยคเดียว คำเดียวกับ run_logs', () => {
  const attempts = [
    { group_id: '1000000000000001', group_name: 'กลุ่มหางาน ก', level: 'warn', kind: 'post_bg_failed', message: BG_MSG },
    { group_id: '1000000000000002', group_name: 'กลุ่มหางาน ข', level: 'warn', kind: 'post_bg_failed', message: BG_MSG.replace('0001)', '0002)') },
  ];
  assert.equal(
    postRoundFailureReason({ status: 'done', error: null }, attempts),
    'ไม่ได้โพสต์ ใส่พื้นหลังสีไม่ได้: ระบบกดเลือกพื้นหลังสีใน Facebook ไม่สำเร็จ (ทั้ง 2 กลุ่ม)',
  );
  assert.equal(
    postRoundFailureReason({ status: 'done', error: null }, attempts.slice(0, 1)),
    'ไม่ได้โพสต์ ใส่พื้นหลังสีไม่ได้: ระบบกดเลือกพื้นหลังสีใน Facebook ไม่สำเร็จ',
  );
});

test('บางกลุ่มพื้นหลังสี บางกลุ่มเหตุอื่น → ไล่ทีละกลุ่มแบบเดิม ตัดท้ายชื่องาน/เลขกลุ่มออก', () => {
  const r = postRoundFailureReason({ status: 'done', error: null }, [
    { group_id: '1000000000000001', group_name: 'กลุ่มหางาน ก', level: 'warn', kind: 'post_bg_failed', message: BG_MSG },
    { group_id: '1000000000000002', group_name: 'กลุ่มหางาน ข', level: 'warn', kind: null, message: 'โพสต์ไม่สำเร็จ' },
  ]);
  assert.match(r, /^ไม่สำเร็จ 2 กลุ่ม · กลุ่มหางาน ก: ไม่ได้โพสต์ ใส่พื้นหลังสีไม่ได้: ระบบกดเลือกพื้นหลังสีใน Facebook ไม่สำเร็จ · กลุ่มหางาน ข: โพสต์ไม่สำเร็จ$/);
  assert.doesNotMatch(r, /→ กลุ่ม/);
});

test('ใบ posted ที่บางกลุ่มใส่พื้นหลังไม่ได้ → posted เหมือนเดิม โน้ตบอกจำนวนกลุ่ม + เหตุ', () => {
  const row = { status: 'posted', runs: 1, active: 0, last_finished: new Date().toISOString(), links: 2, clicked: 2, notes: null, bg_failed: 1, bg_message: BG_MSG };
  assert.deepEqual(closedRowFix(row), {
    status: 'posted',
    note: 'โพสต์ได้ 2 กลุ่ม · ไม่ได้โพสต์ 1 กลุ่ม ใส่พื้นหลังสีไม่ได้: ระบบกดเลือกพื้นหลังสีใน Facebook ไม่สำเร็จ',
  });
  // เขียนแล้วไม่เขียนซ้ำ · ยังมีรอบค้าง = รอให้ครบก่อน · ไม่ทับโน้ตของระบบอื่น · ไม่มีกลุ่มพื้นหลังล้ม = ไม่แตะ
  assert.equal(closedRowFix({ ...row, notes: closedRowFix(row).note }), null);
  assert.equal(closedRowFix({ ...row, active: 1 }), null);
  assert.equal(closedRowFix({ ...row, notes: 'ส่ง phone-box (ทดสอบ) 1/1 กลุ่ม' }), null);
  assert.equal(closedRowFix({ ...row, bg_failed: 0 }), null);
  assert.deepEqual(closedRowFix({ ...row, notes: 'โพสต์ได้ 1 กลุ่ม · ไม่ได้โพสต์ 2 กลุ่ม ใส่พื้นหลังสีไม่ได้: เดิม' }).status, 'posted');
});

// คอมเมนต์ข้อความเต็มใต้โพสต์ไม่ลง (11 ธ.ค. 2569 OPL6905114: คนเห็นแค่รูป ไม่มีลิงก์สมัคร)
test('ใบ posted ที่โพสต์ขึ้นแต่คอมเมนต์ไม่ลง → โน้ตบอกว่าไม่มีข้อความเต็มและลิงก์สมัคร · คอมเมนต์ลงทีหลังแล้วโน้ตกลับเป็นปกติ', () => {
  const row = {
    status: 'posted', runs: 1, active: 0, last_finished: new Date().toISOString(), links: 3, clicked: 3, notes: null,
    bg_failed: 0, comment_missing: 1, comment_error: 'ไม่เจอช่องคอมเมนต์ใต้โพสต์ (โพสต์อาจยังรออนุมัติ หรือกลุ่มปิดคอมเมนต์)',
  };
  const fix = closedRowFix(row);
  assert.equal(fix.status, 'posted');
  assert.equal(fix.note, 'โพสต์ได้ 3 กลุ่ม · โพสต์ขึ้นแล้ว 1 กลุ่ม แต่ยังไม่มีคอมเมนต์ข้อความเต็มและลิงก์สมัครใต้โพสต์: ระบบหาช่องคอมเมนต์ใต้โพสต์ไม่เจอ ระบบจะลองใหม่ในรอบเก็บคอมเมนต์');
  assert.deepEqual(closedRowFix({ ...row, notes: fix.note, comment_missing: 0 }), { status: 'posted', note: 'โพสต์ได้ 3 กลุ่ม' });
  assert.equal(closedRowFix({ ...row, notes: 'โพสต์ได้ 3 กลุ่ม', comment_missing: 0 }), null);
  assert.equal(closedRowFix({ ...row, comment_missing: 0 }), null);
});

test('เหตุคอมเมนต์ไม่ลงเป็นภาษาคน ไม่มีข้อความเทคนิค', () => {
  assert.equal(commentFailWhy('โพสต์ยังไม่ขึ้นกลุ่ม — คอมเมนต์แคปชันในรอบเก็บคอมเมนต์'), 'โพสต์รอแอดมินอนุมัติ ระบบจะคอมเมนต์ให้เมื่อโพสต์ขึ้น');
  assert.equal(commentFailWhy('คอมเมนต์แคปชันไม่สำเร็จ: locator.click: Timeout 5000ms exceeded'), 'ระบบคอมเมนต์ไม่สำเร็จ ระบบจะลองใหม่ในรอบเก็บคอมเมนต์');
});

/**
 * 11 ธ.ค. 2569 OPL6905114 แถว 08:50: ตัวเก็บคอมเมนต์จับลิงก์ได้ 11:43 → ใบขึ้น posted 11:44
 * → 11:45 ตรวจแล้วเป็นโพสต์ของงานอื่น ล้างลิงก์ → ใบค้าง posted ทั้งที่ไม่มีโพสต์ของตัวเอง
 */
test('ใบ posted ที่ลิงก์ถูกล้าง ภายใน 24 ชม. หลังรอบจบ → กลับเป็นรอยืนยัน โน้ตบอกเวลาที่หาถึง', () => {
  const last = '2026-12-11T01:52:24Z';
  const now = Date.parse('2026-12-11T04:50:00Z');
  const fix = closedRowFix(posted({ request_no: 'OPL6905114', clicked: 1, last_finished: last, notes: '' }), now);
  assert.deepEqual(fix, { status: 'in_progress', note: unconfirmedNote(1, Date.parse(last) + 24 * 3_600_000) });
  assert.match(fix.note, /ระบบหาต่อถึง 12 ธ\.ค\. 08:52/);
  // โน้ต "โพสต์ได้ …" ของระบบเอง เขียนทับได้ · โน้ตที่คนพิมพ์ไม่ทับ แต่สถานะยังต้องกลับตามจริง
  assert.equal(closedRowFix(posted({ clicked: 1, last_finished: last, notes: 'โพสต์ได้ 1 กลุ่ม' }), now).status, 'in_progress');
  assert.deepEqual(closedRowFix(posted({ clicked: 1, last_finished: last, notes: 'ลูกค้าขอเลื่อนประกาศ' }), now), { status: 'in_progress', note: null });
});

test('ตัวตรวจใบปิดแล้วอ่านโน้ตเดิมมาด้วย (ไม่งั้นโน้ตที่คนพิมพ์ถูกทับ) · เปลี่ยนกลับเป็นรอยืนยันนับใน pending', async () => {
  const sqls = [];
  const updates = [];
  const rowsOf = async (sql, params = []) => {
    sqls.push(sql);
    if (sql.startsWith('SET LOCAL')) return [];
    if (sql.includes("x.status = 'in_progress'") && !sql.includes('WITH o AS')) return [];
    if (sql.includes('WITH o AS')) {
      return [{ id: 'row-9', request_no: 'OPL6905114', status: 'posted', notes: '', runs: 1, active: 0,
        last_finished: new Date(Date.now() - 3_600_000).toISOString(), links: 0, clicked: 1 }];
    }
    if (sql.startsWith('UPDATE')) {
      updates.push({ status: params[1], from: params[3] });
      return [{ id: params[0] }];
    }
    throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
  };
  const r = await syncJarvisPostOrders(rowsOf, { autopostSchema: 'so_autopost_apiscraper' });
  assert.match(sqls.find((x) => x.includes('WITH o AS')), /SELECT o\.id, o\.request_no, o\.status, o\.notes,/);
  assert.deepEqual(r, { posted: [], rejected: [], pending: ['OPL6905114'] });
  assert.deepEqual(updates, [{ status: 'in_progress', from: 'posted' }]);
});

/**
 * 11 ธ.ค. 2569 SQ6911002: สั่ง 3 กลุ่ม ได้ลิงก์ 1 · กดแล้วยังหาไม่เจอ 1 · ไม่ได้ลอง 1 (เครื่องเริ่มใหม่ตอนอัปเดตโค้ด) แต่โน้ตว่าง
 * เจ้าของเลือก: โน้ตบอกทุกกลุ่มที่ไม่ได้ขึ้น พร้อมเหตุ
 */
test('ใบ posted ที่บางกลุ่มรอยืนยัน / ไม่สำเร็จ / ไม่ได้ลอง → โน้ตบอกครบทุกกอง นับ "โพสต์ได้" จากกลุ่มที่มีลิงก์', () => {
  const lastFinished = '2026-12-11T04:27:23Z';
  const row = {
    status: 'posted', runs: 1, active: 0, last_finished: lastFinished, links: 1, linked_groups: 1, clicked: 2, notes: '',
    planned: 3, attempted_groups: 2, unconfirmed_groups: 1, failed_groups: 0,
    stop_reason: 'เครื่องเริ่มใหม่ระหว่างทำงาน งานนี้ถูกหยุดกลางทาง สั่งใหม่ได้เลย',
  };
  const now = Date.parse('2026-12-11T05:00:00Z');
  assert.deepEqual(closedRowFix(row, now), {
    status: 'posted',
    note: 'โพสต์ได้ 1 กลุ่ม · รอยืนยัน 1 กลุ่ม: กดโพสต์แล้ว ยังหาโพสต์ในกลุ่มไม่เจอ ระบบหาต่อถึง 12 ธ.ค. 11:27 · ไม่ได้โพสต์ 1 กลุ่ม: เครื่องเริ่มใหม่ระหว่างทำงาน งานนี้ถูกหยุดกลางทาง สั่งใหม่ได้เลย',
  });
  // ครบ 24 ชม. แล้วยังไม่เจอ = ไม่ขึ้น · ลองแล้วไม่สำเร็จ บอกเหตุย่อ
  const late = closedRowFix({ ...row, notes: closedRowFix(row, now).note, attempted_groups: 3, failed_groups: 1, fail_message: 'Facebook ไม่รับโพสต์: คุณไม่สามารถโพสต์ได้ในขณะนี้' }, Date.parse('2026-12-12T05:00:00Z'));
  assert.equal(late.note, 'โพสต์ได้ 1 กลุ่ม · ไม่ขึ้น 1 กลุ่ม: กดโพสต์แล้ว แต่โพสต์ไม่ขึ้นในกลุ่ม · ไม่สำเร็จ 1 กลุ่ม: Facebook ไม่รับโพสต์');
  // ครบทุกกลุ่ม = ไม่แตะโน้ตว่าง · โน้ตที่คนพิมพ์ไม่ทับ
  assert.equal(closedRowFix({ ...row, planned: 2, unconfirmed_groups: 0 }, now), null);
  assert.equal(closedRowFix({ ...row, notes: 'ลูกค้าขอเลื่อนประกาศ' }, now), null);
});

// 11 ธ.ค. 2569: ใบ Jarvis ขึ้น "รอบโพสต์หยุดก่อนจบ (connect ETIMEDOUT <ip>:5432)" — error ดิบมีที่อยู่ภายใน คนสั่งอ่านไม่รู้เรื่อง
test('รอบหยุดเพราะต่อเครือข่ายไม่ได้ → โน้ตเป็นคำคน ไม่มี IP', () => {
  const reason = postRoundFailureReason({ status: 'failed', error: 'connect ETIMEDOUT 10.20.30.40:5432\nขั้นสุดท้ายก่อนหยุด:\n[profile] เปิดโปรไฟล์' }, []);
  assert.match(reason, /^รอบโพสต์หยุดก่อนจบ \(เครื่องโพสต์ต่อเครือข่ายไม่ได้ชั่วคราว สั่งใหม่ได้\)/);
  assert.doesNotMatch(reason, /\d+\.\d+\.\d+\.\d+|5432|ETIMEDOUT/);
});

test('error แบบอื่นที่มี IP ปน → ตัด IP ออก', () => {
  const reason = postRoundFailureReason({ status: 'failed', error: 'upstream 10.20.30.40:8080 ตอบผิดรูปแบบ' }, []);
  assert.doesNotMatch(reason, /10\.20\.30\.40/);
  assert.match(reason, /upstream ตอบผิดรูปแบบ/);
});
