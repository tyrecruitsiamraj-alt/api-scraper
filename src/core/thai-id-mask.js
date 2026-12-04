/**
 * ปิดเลขบัตรประชาชนในข้อความที่ส่งไปหน้าเว็บ (เจ้าของ 4 ธ.ค. 2569 "ปิดเลขบัตรเลย")
 * ข้อความ OCR ของไฟล์เรซูเม่มีเลขบัตรติดมา (31 คน) และส่งไปหน้าผู้สมัครทั้งก้อน เปิด Console ก็เห็น
 * ⇒ ปิดตอนส่งออกเท่านั้น ในฐานยังเก็บครบ · เหลือหลักสุดท้ายหลักเดียว: x-xxxx-xxxxx-xx-1
 *
 * ตัวเลข 13 หลัก (มีขีด/เว้นวรรคแบบ 1-2345-67890-12-3 ได้) ปิดเมื่อ
 * - ผ่านเลขตรวจสอบของบัตรประชาชน หรือ
 * - มีคำว่าบัตร/เลขประจำตัว/ID อยู่ข้างหน้าไม่เกิน 40 ตัวอักษร (OCR อ่านผิดหลักเดียว เลขตรวจสอบจะไม่ผ่าน)
 * เลข 13 หลักอื่น (เช่นเวลาแบบมิลลิวินาที) ไม่แตะ
 */
const ID_RE = /(?<!\d)\d[ -]?\d{4}[ -]?\d{5}[ -]?\d{2}[ -]?\d(?!\d)/g;
const NEAR_WORD = /(บัตร|ประจำตัว|ประชาชน|\bID\b|I\.D\.|Identification|Citizen)/i;
const MASKED_PREFIX = 'x-xxxx-xxxxx-xx-';

/** เลขบัตรประชาชนไทยที่เลขตรวจสอบถูก */
export function isThaiNationalId(digits) {
  const d = String(digits ?? '').replace(/\D/g, '');
  if (d.length !== 13 || !/^[1-8]/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(d[i]) * (13 - i);
  return (11 - (sum % 11)) % 10 === Number(d[12]);
}

/** ข้อความที่ปิดเลขบัตรแล้ว · null/undefined คืนตามเดิม */
export function maskThaiIds(text) {
  if (text === null || text === undefined) return text;
  const s = String(text);
  return s.replace(ID_RE, (match, offset) => {
    const digits = match.replace(/\D/g, '');
    const before = s.slice(Math.max(0, offset - 40), offset);
    if (!isThaiNationalId(digits) && !NEAR_WORD.test(before)) return match;
    return `${MASKED_PREFIX}${digits.slice(-1)}`;
  });
}
