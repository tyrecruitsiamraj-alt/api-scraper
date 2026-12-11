'use strict';

/**
 * พื้นหลังสีของโพสต์ข้อความสั้น — ส่วนที่ตัดสินโดยไม่ต้องเปิด Facebook (ใช้ใน src/helpers/postToGroup.ts)
 *
 * 11 ธ.ค. 2569: ใบ PEO6911004 เลือกพื้นแดง (post_bg 2) แต่โพสต์ขึ้นเป็นข้อความเปล่า
 * เดิมตัวโพสต์หาปุ่มสีจากชื่อที่เดาไว้ ("… พื้นหลัง 2") หาไม่เจอก็โพสต์ข้อความเปล่าแล้วจดแค่ใน log ของเครื่อง
 * ตอนนี้: ใส่ไม่ได้ / ใส่แล้วหน้าโพสต์ไม่เปลี่ยน = ไม่กดโพสต์ และส่งเหตุกลับ (ห้ามโพสต์ข้อความเปล่าเงียบ ๆ)
 */

/** Facebook ใส่พื้นหลังได้เฉพาะข้อความไม่เกิน 130 ตัว */
const POST_BG_TEXT_MAX = 130;

/** ปุ่มเปิด/ปิดแถบพื้นหลัง (ไม่ใช่ปุ่มสี) */
const BG_TOGGLE_RE = /แสดงตัวเลือกพื้นหลัง|ซ่อนตัวเลือกพื้นหลัง|ตัวเลือกพื้นหลัง|background options/i;
/** ปุ่มสี: ชื่อมีคำว่าพื้นหลัง / background */
const BG_SWATCH_RE = /พื้นหลัง|background/i;
/** ปุ่ม "ไม่มีพื้นหลัง" (สีขาว) ที่อยู่หัวแถว */
const BG_NONE_RE = /ไม่มีพื้นหลัง|no background|ขาว|white|plain|ค่าเริ่มต้น|default/i;

/**
 * ก่อนใส่พื้นหลัง: เงื่อนไขที่ Facebook ไม่รับ → เหตุ (string) · ใส่ได้ = null
 * @param {{ bg: number|null|undefined, imageAttached: boolean, text: string }} o
 */
function backgroundBlockReason({ bg, imageAttached, text }) {
  if (!bg) return null;
  const t = String(text || '').trim();
  if (imageAttached) return 'โพสต์นี้แนบรูป Facebook ใส่พื้นหลังสีกับรูปไม่ได้';
  if (!t) return 'ไม่มีข้อความในโพสต์ ใส่พื้นหลังสีไม่ได้';
  if (t.length > POST_BG_TEXT_MAX) return `ข้อความในโพสต์ยาว ${t.length} ตัว เกิน ${POST_BG_TEXT_MAX} ตัวที่ Facebook ใส่พื้นหลังสีได้`;
  return null;
}

/**
 * เลือกปุ่มสีลำดับที่ n (Jarvis: 1 ม่วง · 2 แดง · 3 ดำ · … ตามลำดับในหน้าสร้างโพสต์ · 0 = ไม่มีพื้นหลัง)
 * labels = ชื่อ (aria-label) ของปุ่มในหน้าสร้างโพสต์ เรียงตามที่อยู่บนจอ
 * - ปุ่มสีที่ชื่อลงท้ายด้วยเลข ("… พื้นหลัง 2" / "background 2") ใช้เลขนั้น
 * - ไม่มีเลข: นับตามลำดับ ข้ามปุ่ม "ไม่มีพื้นหลัง" หัวแถว
 * @returns {number} ตำแหน่งใน labels · -1 = หาไม่เจอ
 */
function pickBackgroundSwatch(labels, n) {
  const want = Number(n);
  if (!Number.isInteger(want) || want < 1) return -1;
  const list = Array.isArray(labels) ? labels.map((l) => String(l ?? '').trim()) : [];
  const swatches = [];
  list.forEach((label, i) => {
    if (label && BG_SWATCH_RE.test(label) && !BG_TOGGLE_RE.test(label)) swatches.push({ label, i });
  });
  const numbered = swatches.find((s) => {
    const m = s.label.match(/(?:พื้นหลัง|background)\D{0,12}?(\d+)\s*$/i);
    return m && Number(m[1]) === want;
  });
  if (numbered) return numbered.i;
  const colors = swatches.filter((s) => !BG_NONE_RE.test(s.label));
  return colors[want - 1]?.i ?? -1;
}

/** ขึ้นต้นเหตุใน run_logs และโน้ตใบ Jarvis (ตัวเขียนโน้ต src/core/jarvis-post-sync.js อ่านคำนี้ — ห้ามเปลี่ยนคำโดยไม่แก้ที่นั่น) */
const BG_FAIL_PREFIX = 'ไม่ได้โพสต์ ใส่พื้นหลังสีไม่ได้:';
/** เหตุที่กดเลือกสีในหน้า Facebook ไม่สำเร็จ ให้คนทีมสรรหาอ่าน (รายละเอียดชื่อปุ่มเก็บแยกใน run_logs.meta) */
const BG_PICK_FAILED = 'ระบบกดเลือกพื้นหลังสีใน Facebook ไม่สำเร็จ';

/** ชื่อปุ่มที่เห็นในหน้าสร้างโพสต์ ย่อไว้ส่งกลับพร้อมเหตุ (ใช้แก้ตัวเลือกปุ่มครั้งถัดไปจากของจริง) */
function describeLabels(labels, max = 12) {
  const seen = [];
  for (const raw of Array.isArray(labels) ? labels : []) {
    const l = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (l && !seen.includes(l)) seen.push(l);
    if (seen.length >= max) break;
  }
  return seen.length ? seen.join(' | ') : 'ไม่มี';
}

module.exports = { BG_FAIL_PREFIX, BG_PICK_FAILED, POST_BG_TEXT_MAX, BG_TOGGLE_RE, BG_SWATCH_RE, backgroundBlockReason, pickBackgroundSwatch, describeLabels };
