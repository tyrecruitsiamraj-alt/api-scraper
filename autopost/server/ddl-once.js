/**
 * คำสั่งเพิ่มตาราง/คอลัมน์/ดัชนีแบบ IF NOT EXISTS ที่ทำครั้งเดียวต่อ process ได้ (ใช้ใน db.js query)
 * ตรวจระบบ 5 ธ.ค. 2569: เครื่องโพสต์สั่ง ALTER TABLE users/post_run_queue ซ้ำทุก 5 วิตอนรับงาน
 * ALTER ต้องล็อกทั้งตารางแม้คอลัมน์มีแล้ว มีใครถือตารางค้าง = ALTER รอ แล้วทุกคำสั่งที่อ่านตารางนั้นต่อคิวตาม
 * (แบบเดียวกับ 24 พ.ย. 2569 ที่ทั้งบริษัทเข้า Jarvis ไม่ได้) → ทำครั้งเดียวแล้วจำ · รอล็อกไม่เกิน 3 วิ
 *
 * ไฟล์ CJS ไม่มี dependency — เทสต์ได้ด้วย node --test
 */
const DDL_LOCK_TIMEOUT = '3s';
const IDEMPOTENT_DDL_RE = /^\s*(?:ALTER\s+TABLE\s[\s\S]*\bADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\b|CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?IF\s+NOT\s+EXISTS\b|CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b)/i;

/** คำสั่งนี้ทำซ้ำไม่มีผลอะไร (ไม่มีพารามิเตอร์ และเป็น DDL แบบ IF NOT EXISTS) */
function isIdempotentDdl(sql, params) {
  return typeof sql === 'string' && (!params || params.length === 0) && IDEMPOTENT_DDL_RE.test(sql);
}

module.exports = { DDL_LOCK_TIMEOUT, isIdempotentDdl };
