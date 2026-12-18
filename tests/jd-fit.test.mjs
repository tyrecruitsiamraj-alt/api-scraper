import test from 'node:test';
import assert from 'node:assert/strict';
import { fitProfile, buildFitRequest, parseFitAnswer } from '../src/core/jd-fit.js';
import { isAccessDeniedPage, JOBTHAI_ACCESS_DENIED } from '../src/providers/jobthai/client.js';

// ข้อมูลสมมติทั้งหมด
const candidate = {
  name: 'สมมติ ทดสอบ',
  phone: '0800000000',
  email: 'someone@example.test',
  address: '99 ถนนสมมติ',
  desired_positions: '1. Operation Manager',
  work_experience: [
    { position: 'Area Manager', period: 'ก.ค. 65 - เม.ย. 66', company: 'บริษัทสมมติ' },
    { position: 'Shift Supervisor', period: 'ต.ค. 59 - มี.ค. 65' },
    { position: '' },
  ],
};

test('ส่งให้ AI แค่ตำแหน่งที่อยากทำและที่เคยทำ ไม่มีชื่อ เบอร์ อีเมล ที่อยู่', () => {
  const p = fitProfile(candidate);
  assert.deepEqual(p, { desired: '1. Operation Manager', titles: ['Area Manager (ก.ค. 65 - เม.ย. 66)', 'Shift Supervisor (ต.ค. 59 - มี.ค. 65)'] });
  const { user } = buildFitRequest('ผู้จัดการฝ่ายปฏิบัติการ ดูแลหลายไซต์', [{ id: 'c1', ...p }]);
  assert.doesNotMatch(user, /สมมติ ทดสอบ|0800000000|example\.test|ถนนสมมติ|บริษัทสมมติ/);
});

test('อ่านคำตอบ AI: รับเฉพาะ id ที่ถาม และ fit ที่เป็น true/false', () => {
  const content = '```json\n{"results":[{"id":"c1","fit":true,"reason":"เคยเป็น Operation Manager"},{"id":"c2","fit":"yes"},{"id":"c9","fit":true}]}\n```';
  const m = parseFitAnswer(content, ['c1', 'c2']);
  assert.equal(m.size, 1);
  assert.equal(m.get('c1').fit, true);
  assert.equal(m.has('c2'), false, 'fit ไม่ใช่ true/false = ตัดสินไม่ได้ ไม่ใช่ผ่าน');
  assert.equal(parseFitAnswer('ไม่ใช่ JSON', ['c1']).size, 0);
});

// 18 ธ.ค. 2569: JobThai ตอบหน้านี้ (HTTP 200) ทุกคำค้น ระบบนับเป็น 0 คน 249 รอบ
test('หน้า "เกิดข้อผิดพลาด Code : 401" ของ JobThai = ไม่ให้ค้น ต้องหยุด ไม่ใช่ได้ 0 คน', () => {
  assert.equal(isAccessDeniedPage('<div>เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง<br>Code : 401</div><div>ลักษณะงานที่ต้องการ</div>'), true);
  // หน้าจริง: ยาว ~234,000 ตัว ข้อความอยู่ราวตัวที่ 85,000 หลังเมนูและสคริปต์
  const filler = '<script>var x = 1;</script>'.repeat(3500);
  const realShape = `${filler}<h1 class="errorTitle">เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง</h1> <span class="errorContent">Code : 401</span>${filler}`;
  assert.ok(realShape.indexOf('เกิดข้อผิดพลาด') > 85000);
  assert.equal(isAccessDeniedPage(realShape), true);
  assert.equal(isAccessDeniedPage('<div>พบ 25 ใบสมัคร</div><span>43 ปี</span>'), false);
  assert.equal(isAccessDeniedPage('<div>Code : 4011 รหัสสินค้า</div>'), false);
  assert.match(JOBTHAI_ACCESS_DENIED, /JobThai ไม่ให้ค้น/);
});
