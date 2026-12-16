// ลองค้นคำค้นก่อนเปิดโปรไฟล์ — เจ้าของ 16 ธ.ค. 2569:
// "เอาคำไปค้นหาก่อนอีกทีแล้วค่อยแปลงออกมาว่าเป็นตำแหน่งไหน เช่น ได้ ผู้จัดการฝ่ายปฏิบัติการ ก็เอาไปค้นหาว่าคนค้นหาคำนี้เยอะไหม"
// ขั้นนี้ดูแค่รายการผลค้น (ไม่เปิดโปรไฟล์ ไม่เสียโควต้า) แล้วเรียงคำที่มีคนเยอะไว้ก่อน ตัดคำที่เว็บไม่เจอใครทิ้ง
import { envInt } from '../config.js';

/** นับผลได้สูงสุดเท่านี้ต่อคำ (พอรู้ว่า "เยอะ" ไม่ต้องไล่ทุกหน้า) */
export const PROBE_CAP = envInt('TERM_PROBE_CAP', 30);
/** ลองค้นได้ไม่เกินกี่คำต่องาน (คำละราว 1 นาทีบน JobBKK) */
export const PROBE_MAX_TERMS = envInt('TERM_PROBE_MAX_TERMS', 8);
/** ใช้ผลลองค้นเดิมได้กี่วัน */
export const PROBE_FRESH_DAYS = envInt('TERM_PROBE_FRESH_DAYS', 14);

/**
 * เรียงคำค้นจากผลลองค้น: คำที่เจอ 0 คนตัดทิ้ง · คำแรกของ AI (ตรงงานสุด) ค้นก่อนเสมอถ้าเจอคน
 * ที่เหลือคนเยอะก่อน · เท่ากันคงลำดับเดิม
 * เหตุที่ตรึงคำแรก: คำกว้างอย่าง "หัวหน้างาน" มีคนเยอะสุดเสมอ ถ้าเรียงด้วยจำนวนอย่างเดียว
 * งานผู้จัดการฝ่ายปฏิบัติการจะไปค้นหัวหน้างานทั่วไปก่อน (16 ธ.ค. 2569)
 * คำที่ยังไม่รู้ผล (ลองค้นไม่สำเร็จ) ไว้ท้ายตามลำดับเดิม — ไม่ทิ้ง เพราะไม่ใช่หลักฐานว่าไม่มีคน
 * @param {string[]} terms
 * @param {Map<string, {count:number|null}>} counts
 * @returns {{ ranked: string[], dropped: string[] }}
 */
export function rankProbedTerms(terms, counts) {
  const known = [];
  const unknown = [];
  const dropped = [];
  terms.forEach((term, index) => {
    const c = counts.get(term)?.count;
    if (c == null) unknown.push(term);
    else if (c <= 0) dropped.push(term);
    else known.push({ term, c, index });
  });
  known.sort((a, b) => (a.index === 0 ? -1 : b.index === 0 ? 1 : b.c - a.c || a.index - b.index));
  return { ranked: [...known.map((k) => k.term), ...unknown], dropped };
}

/** ข้อความสั้นบนจอ: "30+ คน" เมื่อเต็มเพดาน */
export function probeLabel(entry) {
  if (!entry || entry.count == null) return 'ยังไม่รู้';
  return `${entry.count}${entry.capped ? '+' : ''} คน`;
}
