import test from 'node:test';
import assert from 'node:assert/strict';
import { isThaiNationalId, maskThaiIds } from '../src/core/thai-id-mask.js';

// เลขบัตรสมมติที่เลขตรวจสอบถูก (สร้างจาก 12 หลักแรก ไม่ใช่ของคนจริง)
function withCheckDigit(first12) {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(first12[i]) * (13 - i);
  return `${first12}${(11 - (sum % 11)) % 10}`;
}
const ID = withCheckDigit('110370012345');
const last = ID.slice(-1);
const dashed = `${ID[0]}-${ID.slice(1, 5)}-${ID.slice(5, 10)}-${ID.slice(10, 12)}-${ID[12]}`;
const wrongCheck = `${ID.slice(0, 12)}${(Number(last) + 1) % 10}`;

test('เลขตรวจสอบของบัตรประชาชน', () => {
  assert.equal(isThaiNationalId(ID), true);
  assert.equal(isThaiNationalId(dashed), true);
  assert.equal(isThaiNationalId(wrongCheck), false);
  assert.equal(isThaiNationalId('0812345678'), false);
});

test('ปิดเลขบัตรในข้อความ OCR ทั้งแบบติดกันและแบบมีขีด เหลือหลักสุดท้าย', () => {
  const ocr = `ชื่อ นายทดสอบ ระบบ\nเลขที่ ${ID}\nโทร 081-234-5678\nสำเนา ${dashed}`;
  const out = maskThaiIds(ocr);
  assert.ok(!out.includes(ID));
  assert.ok(!out.includes(dashed));
  assert.equal(out.split(`x-xxxx-xxxxx-xx-${last}`).length - 1, 2);
  assert.ok(out.includes('081-234-5678'), 'เบอร์โทรต้องอยู่ครบ');
});

test('OCR อ่านผิดหลักเดียว แต่มีคำว่าบัตรอยู่ข้างหน้า ก็ปิด', () => {
  const out = maskThaiIds(`เลขประจำตัวประชาชน ${wrongCheck}`);
  assert.ok(!out.includes(wrongCheck));
  assert.match(out, /x-xxxx-xxxxx-xx-\d/);
});

test('เลข 13 หลักอื่นที่ไม่ใช่บัตร (เวลาแบบมิลลิวินาที) ไม่แตะ', () => {
  const text = `อัปเดต 1764835200000 รหัสเรซูเม่ ${wrongCheck}`;
  assert.equal(maskThaiIds(text), text);
});

test('ค่าว่างคืนตามเดิม', () => {
  assert.equal(maskThaiIds(null), null);
  assert.equal(maskThaiIds(undefined), undefined);
  assert.equal(maskThaiIds(''), '');
});
