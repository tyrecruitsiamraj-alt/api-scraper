import test from 'node:test';
import assert from 'node:assert/strict';
import { orderGroupResults, countGroupStatuses, linkedCount, shortFailReason } from '../src/core/order-groups.js';

const at = (m) => `2026-11-09T02:${String(m).padStart(2, '0')}:00Z`;

test('ใบ 5 กลุ่ม: เผยแพร่แล้ว · รอดำเนินการ · กดแล้วไม่ขึ้นระหว่างรอบยังวิ่ง = รอยืนยัน · ไม่สำเร็จ · รอคิว — นับรวมเท่าจำนวนกลุ่ม', () => {
  const groups = orderGroupResults({
    planned: ['1481054599057270', '433203029287064', '448099235530340', '1398230516956714', '884533619479424'],
    attempts: [
      { group_id: '1481054599057270', level: 'success', message: null, at: at(1), account: 'Thom Blake' },
      { group_id: '433203029287064', level: 'success', message: null, at: at(2) },
      { group_id: '448099235530340', level: 'success', message: null, at: at(3) },
      { group_id: '1398230516956714', level: 'warn', message: 'Facebook ไม่รับโพสต์', at: at(4) },
    ],
    postLogs: [
      { group_id: '1481054599057270', post_link: 'https://facebook.com/groups/1481054599057270/posts/1', post_status: 'อนุมัติเเล้ว', at: at(1) },
      { group_id: '433203029287064', post_link: 'https://facebook.com/groups/433203029287064/posts/2', post_status: 'รออนุมัติ', at: at(2) },
      { group_id: '448099235530340', post_link: null, post_status: 'ไม่พบลิงก์หลังโพสต์', at: at(3) },
    ],
    active: true,
  });
  assert.deepEqual(groups.map((g) => g.status), ['posted', 'pending_approval', 'unconfirmed', 'failed', 'waiting']);
  assert.equal(groups[2].error, 'กดโพสต์แล้ว ยังหาโพสต์ในกลุ่มไม่เจอ ระบบกำลังหาต่อ');
  assert.equal(groups[3].error, 'Facebook ไม่รับโพสต์');
  assert.equal(groups[0].account, 'Thom Blake');
  assert.deepEqual(countGroupStatuses(groups), { total: 5, posted: 1, pending_approval: 1, unconfirmed: 1, declined: 0, removed: 0, failed: 1, not_tried_machine: 0, not_tried_account: 0, not_tried_unknown: 0, waiting: 1 });
  assert.equal(linkedCount(groups), 2, 'สำเร็จนับเฉพาะที่มีลิงก์');
});

test('ลองโพสต์ไม่ได้ก่อน แล้วบัญชีที่สลับมาโพสต์ได้ทีหลัง = ใช้ผลล่าสุด', () => {
  const [g] = orderGroupResults({
    planned: ['1481054599057270'],
    attempts: [
      { group_id: '1481054599057270', level: 'error', message: 'Facebook จำกัดการโพสต์ของบัญชีนี้', at: at(1), account: 'Camy Rizk' },
      { group_id: '1481054599057270', level: 'success', message: null, at: at(5), account: 'Clarissa Glady' },
    ],
    postLogs: [{ group_id: '1481054599057270', post_link: 'https://facebook.com/groups/1481054599057270/posts/9', post_status: 'อนุมัติเเล้ว', at: at(5), account: 'Clarissa Glady' }],
  });
  assert.equal(g.status, 'posted');
  assert.equal(g.account, 'Clarissa Glady');
  assert.equal(g.error, null);
});

test('รอบจบแล้วแต่ไม่ถึงกลุ่มนี้ และไม่มีเหตุ = ไม่ทราบสาเหตุ ไม่นับเป็นไม่สำเร็จ และไม่ค้างเป็นรอคิว', () => {
  const [g] = orderGroupResults({ planned: ['884533619479424'], active: false });
  assert.equal(g.status, 'not_tried_unknown');
  assert.equal(g.error, null);
  assert.deepEqual(countGroupStatuses([g]), { total: 1, posted: 0, pending_approval: 0, unconfirmed: 0, declined: 0, removed: 0, failed: 0, not_tried_machine: 0, not_tried_account: 0, not_tried_unknown: 1, waiting: 0 });
});

test('กลุ่มที่ไม่ได้โพสต์ แยกกองตามรหัสเหตุที่รอบหยุด และบอกเหตุ', () => {
  const one = (stop) => orderGroupResults({ planned: ['884533619479424'], stop })[0];
  assert.deepEqual(
    [one({ code: 'account', reason: 'บัญชี Camy Rizk ถูกพัก — ย้ายงานให้บัญชีที่ว่างแล้ว' })].map((g) => [g.status, g.error]),
    [['not_tried_account', 'บัญชี Camy Rizk ถูกพัก — ย้ายงานให้บัญชีที่ว่างแล้ว']],
  );
  assert.equal(one({ code: 'machine', reason: 'เครื่องเริ่มใหม่ระหว่างทำงาน' }).status, 'not_tried_machine');
  const cap = one({ code: 'daily_cap', reason: 'ข้ามการโพสต์: ครบโควต้าวันนี้แล้ว (8/8 โพสต์)' });
  assert.deepEqual([cap.status, cap.error], ['not_tried_unknown', 'ข้ามการโพสต์: ครบโควต้าวันนี้แล้ว (8/8 โพสต์)'], 'เหตุที่ยังไม่มีกองของตัวเอง เข้าไม่ทราบสาเหตุแต่ยังบอกเหตุ');
  assert.deepEqual([one({ code: 'no_run', reason: null }).error], ['ระบบไม่ได้เริ่มรอบโพสต์ให้ใบนี้']);
});

test('เหตุไม่สำเร็จย่อเหลือบรรทัดเดียว — ข้อความจริงจาก run_logs', () => {
  const cases = [
    ['Facebook ไม่รับโพสต์: พนักงานขับรถ นาย · OPL6910055 → กลุ่ม 1398230516956714 — สร้างโพสต์Bennie Bobbeกลุ่มส่วนตัวเพิ่มลงในโพสต์ของคุณโพสต์เราได้จำกัดจำนวนการโพสต์ แสดงความเห็น หรือทำสิ่งอื่นๆ ของคุณเป็นระยะเวลานึงเพื่อป้องกันการสแปมในชุมชน', 'Facebook จำกัดการโพสต์ของบัญชีนี้ชั่วคราว'],
    ['Facebook ไม่รับโพสต์: พนักงานขับรถ · OPL6910016 → กลุ่ม 1398230516956714 — เกิดข้อผิดพลาดขึ้น ซึ่งอาจเกิดจากข้อผิดพลาดทางเทคนิคที่เรากำลังแก้ไขอยู่', 'Facebook ขัดข้องตอนกดโพสต์'],
    ['Facebook ไม่รับโพสต์: ทดแทนงาน · LBM6903002 → กลุ่ม 873884635154852 — หน้าต่างโพสต์ไม่ปิดหลังกดโพสต์ 31 วินาที หน้าจอเขียนว่า: สร้างโพสต์Rand Mizeกลุ่มสาธารณะโพสต์Network request encountered error HTTP HTTP_TRANSPORT_ERROR: แสดงความเห็น', 'เน็ตหลุดตอนกดโพสต์'],
    ['Facebook ไม่รับโพสต์: ทดแทนงาน · LBM6903002 → กลุ่ม 873884635154852 — หน้าต่างโพสต์ไม่ปิดหลังกดโพสต์ 30 วินาที หน้าจอเขียนว่า: สร้างโพสต์Clarissa Gladyกลุ่มสาธารณะ', 'กดโพสต์แล้วหน้าต่างไม่ปิด Facebook ไม่รับโพสต์'],
    ['ไม่เจอช่องเขียนโพสต์และปุ่มเข้าร่วมกลุ่ม หน้ากลุ่มเขียนว่า: ผู้ดูแลพักกลุ่มนี้ชั่วคราวเมื่อ 17 สิงหาคม 2026 (กลุ่ม 226719385068994)', 'แอดมินพักกลุ่มนี้ชั่วคราว'],
    ['ไม่เจอช่องเขียนโพสต์และปุ่มเข้าร่วมกลุ่ม หน้ากลุ่มเขียนว่า: โพสต์ของคุณอยู่ระหว่างรอการอนุมัติ (กลุ่ม 226719385068994)', 'มีโพสต์ของบัญชีนี้รออนุมัติในกลุ่มอยู่แล้ว'],
    ['ไม่เจอช่องเขียนโพสต์และปุ่มเข้าร่วมกลุ่ม หน้ากลุ่มเขียนว่า: เนื้อหานี้ไม่พร้อมใช้งานในขณะนี้ (กลุ่ม 226719385068994)', 'เปิดกลุ่มไม่ได้ กลุ่มอาจถูกลบหรือซ่อน'],
    ['ไม่เจอช่องเขียนโพสต์และปุ่มเข้าร่วมกลุ่ม หน้ากลุ่มเขียนว่า: English [UK] / ภาษาไทย (กลุ่ม 226719385068994)', 'ไม่เจอช่องเขียนโพสต์ในกลุ่ม'],
    ['ยังไม่ได้เป็นสมาชิก ส่งคำขอเข้ากลุ่มแล้ว รอแอดมินอนุมัติ (กลุ่ม 226719385068994)', 'ยังไม่เป็นสมาชิก ส่งคำขอเข้ากลุ่มแล้ว รอแอดมินอนุมัติ'],
    ['โพสต์ไม่สำเร็จ: ทดแทนงาน · LBM6903002 → กลุ่ม 873884635154852 (ถ้ามีจะบันทึก screenshot/HTML ไว้ที่โฟลเดอร์ artifacts/)', 'โพสต์ไม่สำเร็จ'],
    [null, 'โพสต์ไม่สำเร็จ'],
  ];
  for (const [input, want] of cases) assert.equal(shortFailReason(input), want);
  const [g] = orderGroupResults({
    planned: ['1398230516956714'],
    attempts: [{ group_id: '1398230516956714', level: 'warn', message: cases[0][0], at: at(1) }],
  });
  assert.equal(g.error, 'Facebook จำกัดการโพสต์ของบัญชีนี้ชั่วคราว');
});

test('แอดมินปฏิเสธ/ลบโพสต์ (เช็กจากแท็บเนื้อหาของคุณ) แยกสถานะ ไม่นับเป็นเผยแพร่ และไม่โชว์ลิงก์ที่เปิดไม่ได้', () => {
  const groups = orderGroupResults({
    planned: ['1481054599057270', '433203029287064'],
    attempts: [
      { group_id: '1481054599057270', level: 'success', message: null, at: at(1) },
      { group_id: '433203029287064', level: 'success', message: null, at: at(2) },
    ],
    postLogs: [
      { group_id: '1481054599057270', post_link: 'https://www.facebook.com/groups/1481054599057270/posts/1234567890123403/', post_status: 'ถูกปฏิเสธ', at: at(1) },
      { group_id: '433203029287064', post_link: 'https://www.facebook.com/groups/433203029287064/posts/1234567890123404/', post_status: 'ถูกลบ', at: at(2) },
    ],
  });
  assert.deepEqual(groups.map((g) => [g.status, g.post_link, g.error]), [
    ['declined', null, 'แอดมินกลุ่มปฏิเสธโพสต์'],
    ['removed', null, 'โพสต์ถูกลบออกจากกลุ่ม'],
  ]);
  assert.equal(linkedCount(groups), 0);
  const c = countGroupStatuses(groups);
  assert.equal(c.declined, 1);
  assert.equal(c.removed, 1);
});

/**
 * 11 ธ.ค. 2569: ใบ OPL6905114 โน้ตใน Jarvis บอก "รอยืนยันโพสต์ ระบบหาต่อถึง 12 ธ.ค. 08:52" แต่ตารางขึ้น "ไม่สำเร็จ"
 * กดโพสต์แล้วยังไม่เจอโพสต์: ภายใน 24 ชม. หลังรอบจบ = รอยืนยัน (เวลาเดียวกับโน้ต) · ครบแล้ว = ไม่สำเร็จ
 */
test('กดโพสต์แล้วยังหาโพสต์ไม่เจอ: ภายใน 24 ชม. หลังรอบจบ = รอยืนยัน บอกเวลาที่หาถึง · ครบ 24 ชม. = ไม่สำเร็จ', () => {
  const input = {
    planned: ['226719385068994'],
    attempts: [{ group_id: '226719385068994', level: 'success', message: null, at: '2026-12-11T01:52:10Z', account: 'Rand Mize' }],
    postLogs: [{ group_id: '226719385068994', post_link: null, post_status: 'ไม่พบลิงก์หลังโพสต์', at: '2026-12-11T01:52:10Z', account: 'Rand Mize' }],
    active: false,
    lastFinished: '2026-12-11T01:52:24Z',
  };
  const [waiting] = orderGroupResults({ ...input, now: Date.parse('2026-12-11T04:30:00Z') });
  assert.equal(waiting.status, 'unconfirmed');
  assert.equal(waiting.error, 'กดโพสต์แล้ว ยังหาโพสต์ในกลุ่มไม่เจอ ระบบหาต่อถึง 12 ธ.ค. 08:52');
  const [late] = orderGroupResults({ ...input, now: Date.parse('2026-12-12T01:53:00Z') });
  assert.equal(late.status, 'failed');
  assert.equal(late.error, 'กดโพสต์แล้ว แต่โพสต์ไม่ขึ้นในกลุ่ม');
});

/**
 * 11 ธ.ค. 2569: รอบของใบ OPL6905114 แถว 08:24 (Tyni Aiit) วิ่งถึง 09:01 กลุ่มที่โพสต์หลัง 08:50 ไปขึ้นในแถว 08:50 (Rand Mize 1 กลุ่ม)
 * ตารางรายกลุ่มต้องจับบันทึกเข้าแถวตามรอบของแถว (นิยามเดียวกับตัวซิงก์ใบ Jarvis) ไม่ใช่แค่เวลาตกในช่วง
 */
test('ตารางรายกลุ่ม: บันทึกที่มีเลขรอบ เป็นของแถวที่รอบนั้นสังกัด · ส่งเวลาจบรอบให้ตัวตัดสินรอยืนยัน', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../web/lib/order-log.ts', import.meta.url), 'utf8');
  assert.match(src, /if \(r\.run_id\) return ownRuns\.has\(r\.run_id\);/);
  assert.match(src, /SELECT l\.job_id, l\.run_id, l\.group_id/);
  assert.match(src, /SELECT pl\.job_id, pl\.run_id, pl\.group_id/);
  assert.match(src, /max\(ru\.finished_at\) AS last_finished/);
  assert.match(src, /lastFinished: o\.last_finished/);
});
