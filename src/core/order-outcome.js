/**
 * ผลของคำสั่งหนึ่งใบจาก Jarvis (โพสต์ หรือ Scrap) — นิยามเดียว ใช้หน้า "คำสั่งงาน"
 * ทุกใบตกถังเดียวใน 6 ถัง: ยังไม่เริ่ม · กำลังทำ · สำเร็จ · ได้บางส่วน · ไม่สำเร็จ · ยกเลิก
 * ถังรวมกันต้องเท่ากับจำนวนใบทั้งหมดเสมอ
 */

export const OUTCOMES = [
  { key: 'waiting', label: 'ยังไม่เริ่ม' },
  { key: 'working', label: 'กำลังทำ' },
  { key: 'done', label: 'สำเร็จ' },
  { key: 'partial', label: 'ได้บางส่วน' },
  { key: 'failed', label: 'ไม่สำเร็จ' },
  { key: 'cancelled', label: 'ยกเลิก' },
];

/**
 * @param {{
 *   type: 'content' | 'scraping',
 *   jarvis_status: string,
 *   run_status?: string | null,     // โพสต์: รอบล่าสุดของใบนี้ (queued/running/completed/failed/cancelled)
 *   posted_groups?: number,         // โพสต์: กลุ่มที่ได้ลิงก์โพสต์
 *   task_status?: string | null,    // Scrap: สถานะงานค้นหา (idle/queued/running/done/partial/error)
 *   got?: number | null,            // Scrap: ได้คนกี่คน
 *   queue_status?: string | null,   // Scrap: คิวค้นของรอบนี้ (queued/running/done/partial/error/cancelled)
 *   queue_position?: number | null, // Scrap: ลำดับในคิวของบัญชีเดียวกัน (1 = คิวถัดไป)
 *   wait_until?: string | null,     // Scrap: คิวรอโควต้า/เน็ต จะค้นต่อเวลานี้ (ISO)
 *   notes?: string | null,          // Scrap: notes ในใบ Jarvis ("ได้ครบ:" / "เจอบางส่วน:")
 * }} o
 * @returns {{ outcome: 'waiting'|'working'|'done'|'partial'|'failed'|'cancelled', stage: string }}
 */
export function orderOutcome(o) {
  const js = String(o.jarvis_status || '');
  // คนสั่งยกเลิกใน Jarvis (ใบค้างแล้วสั่งใหม่) — ไม่นับเป็นไม่สำเร็จ
  if (js === 'cancelled') return { outcome: 'cancelled', stage: 'คนสั่งยกเลิกใน Jarvis' };
  if (o.type === 'scraping') {
    return scrapeOutcome(js, o.task_status ?? null, Number(o.got ?? 0), {
      queue: o.queue_status ?? null,
      position: Number(o.queue_position ?? 0),
      waitUntil: o.wait_until ?? null,
      notes: String(o.notes ?? ''),
    });
  }
  return postOutcome(js, o.run_status ?? null, Number(o.posted_groups ?? 0));
}

function postOutcome(js, run, posted) {
  if (js === 'posted') return { outcome: 'done', stage: run === 'running' ? 'โพสต์ได้แล้ว กำลังโพสต์กลุ่มที่เหลือ' : 'โพสต์เสร็จ' };
  if (js === 'rejected') return { outcome: 'failed', stage: run ? 'โพสต์ไม่ได้สักกลุ่ม ตีกลับให้แก้' : 'ตีกลับให้แก้' };
  if (js === 'pending') return { outcome: 'waiting', stage: 'ยังไม่เข้าคิว' };
  // in_progress: ดูรอบโพสต์
  if (!run) return { outcome: 'working', stage: 'รับคำสั่งแล้ว รอสร้างรอบโพสต์' };
  if (run === 'queued') return { outcome: 'working', stage: 'รอเครื่องรับงาน' };
  if (run === 'running') return { outcome: 'working', stage: posted ? 'กำลังโพสต์' : 'เริ่มโพสต์แล้ว' };
  if (posted > 0) return { outcome: 'done', stage: 'โพสต์เสร็จ' };
  return { outcome: 'working', stage: 'รอบโพสต์จบแล้ว กำลังสรุปผล' };
}

/** เวลาไทยสั้น ๆ เช่น "16 ธ.ค. 08:00" */
function thaiTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}

/**
 * คิวค้นของรอบนี้ (ไม่ใช่สถานะงานค้นหา) — งานค้นหามีงานเดียวต่อเลขใบขอ ใช้ซ้ำทุกรอบที่สั่งใหม่
 * เจ้าของ 15 ธ.ค. 2569: สั่ง 24 ใบพร้อมกัน ใบที่รอคิวขึ้น "รับคำสั่งแล้ว ยังไม่สร้างงานค้นหา" ดูเหมือนค้าง
 * บัญชีเว็บหางานค้นได้ทีละใบ จึงบอกลำดับในคิวของบัญชีนั้นแทน
 */
function queueStage({ queue, position, waitUntil }) {
  if (queue === 'queued') {
    if (waitUntil) {
      const at = thaiTime(waitUntil);
      return { outcome: 'waiting', stage: at ? `รอคิว ค้นต่อเอง ${at}` : 'รอคิว ค้นต่อเอง' };
    }
    return { outcome: 'waiting', stage: position > 0 ? `รอคิว ลำดับที่ ${position}` : 'รอคิว' };
  }
  if (queue === 'running') return { outcome: 'working', stage: 'กำลังค้นหา' };
  if (queue) return { outcome: 'working', stage: 'ค้นหาเสร็จ กำลังสรุปผล' };
  return null;
}

function scrapeOutcome(js, task, got, round = {}) {
  if (js === 'rejected') return { outcome: 'failed', stage: 'ตีกลับให้แก้' };
  // ใบที่ปิดแล้ว: ผลของรอบนี้อยู่ใน notes (ตัวเทียบผลคอยแก้ให้ตรงจำนวนจริง) ไม่ใช่สถานะงานค้นหาตอนนี้
  if (js === 'completed' && round.notes?.startsWith('ได้ครบ:')) return { outcome: 'done', stage: 'ค้นหาเสร็จ ได้ครบ' };
  if (js === 'completed' && round.notes?.startsWith('เจอบางส่วน:')) return { outcome: 'partial', stage: 'ค้นหาเสร็จ ได้ไม่ครบ' };
  if (js === 'in_progress') {
    const q = queueStage(round);
    if (q) return q;
  }
  if (!task) return js === 'pending'
    ? { outcome: 'waiting', stage: 'ยังไม่เริ่มค้นหา' }
    : { outcome: 'waiting', stage: 'รับคำสั่งแล้ว ยังไม่สร้างงานค้นหา' };
  if (task === 'queued') return { outcome: 'waiting', stage: 'รอคิว' };
  if (task === 'running') return { outcome: 'working', stage: 'กำลังค้นหา' };
  if (task === 'idle') return { outcome: 'waiting', stage: 'ยังไม่เริ่มค้นหา' };
  if (task === 'done' || task === 'completed') return { outcome: 'done', stage: 'ค้นหาเสร็จ ได้ครบ' };
  if (task === 'partial') return got > 0
    ? { outcome: 'partial', stage: 'ค้นหาเสร็จ ได้ไม่ครบ' }
    : { outcome: 'failed', stage: 'ค้นหาเสร็จ ไม่เจอคนเข้าเกณฑ์' };
  if (task === 'error') return got > 0
    ? { outcome: 'partial', stage: 'ค้นหาหยุดกลางทาง ได้บางส่วน' }
    : { outcome: 'failed', stage: 'ค้นหาไม่สำเร็จ' };
  return { outcome: 'working', stage: task };
}
