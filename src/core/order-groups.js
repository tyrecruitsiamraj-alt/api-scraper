/**
 * ผลรายกลุ่มของใบสั่งโพสต์หนึ่งใบ — นิยามเดียว ใช้ทั้งตารางหน้า "คำสั่งงาน" (ตัวเลข) และหน้ารายละเอียดของใบ (ทีละกลุ่ม)
 * เจ้าของ 9 พ.ย. 2569: ทุกใบต้องบอกว่าสั่งกี่กลุ่ม ขึ้นแล้วเท่าไร รออนุมัติเท่าไร ไม่สำเร็จเท่าไร และ "สำเร็จ" ต้องมีลิงก์ให้กดดูโพสต์ได้
 *
 * ใช้ run_logs / post_logs ของ job ใบนี้ (jv-<เลขใบ>) ในช่วงเวลาของใบ — รวมรอบที่สลับบัญชีมาโพสต์แทนด้วย
 * (รอบสลับบัญชีสร้าง assignment เลขใหม่ ไม่ขึ้นต้นด้วย jv- จึงต้องดูจาก job ไม่ใช่จาก assignment)
 */
import { postedOutcome } from './post-task-state.js';

// คำเดียวกับแท็บ "เนื้อหาของคุณ" ใน Facebook (เจ้าของ 12 พ.ย. 2569: งงคำว่า "กดโพสต์แล้ว หาโพสต์ไม่เจอ")
// กดโพสต์แล้วแต่ไม่ขึ้นทั้งเผยแพร่แล้วและรอดำเนินการ นับเป็นไม่สำเร็จ เหตุอยู่ในช่องเหตุ
// ตัวเก็บคอมเมนต์หาลิงก์เจอทีหลัง = มีลิงก์ = เปลี่ยนเป็นเผยแพร่แล้วเอง
export const GROUP_STATUSES = [
  { key: 'posted', label: 'เผยแพร่แล้ว' },
  { key: 'pending_approval', label: 'รอดำเนินการ' },
  // กดโพสต์แล้ว ยังหาโพสต์ในกลุ่มไม่เจอ แต่ยังอยู่ในเวลาที่ระบบหาต่อ (11 ธ.ค. 2569: โน้ตใบบอกรอยืนยัน ตารางต้องไม่ขึ้นไม่สำเร็จ)
  // ครบเวลาแล้วไม่เจอ = ไม่สำเร็จ "กดโพสต์แล้ว แต่โพสต์ไม่ขึ้นในกลุ่ม" ตรงกับที่ใบ Jarvis ถูกตีกลับ
  { key: 'unconfirmed', label: 'รอยืนยัน' },
  // ตัวเก็บคอมเมนต์เช็กแท็บ "เนื้อหาของคุณ" แล้วเจอโพสต์อยู่แท็บปฏิเสธแล้ว / ลบออกแล้ว (12 พ.ย. 2569)
  { key: 'declined', label: 'ปฏิเสธแล้ว' },
  { key: 'removed', label: 'ลบออกแล้ว' },
  { key: 'failed', label: 'ไม่สำเร็จ' },
  // รอบจบแล้วแต่บัญชีไม่ได้เข้าไปโพสต์กลุ่มนี้ — แยกจาก "ไม่สำเร็จ" (11 พ.ย. 2569) แล้วแยกตามเหตุที่รอบหยุด (12 พ.ย. 2569)
  // เหตุเป็นรหัสที่บันทึกตอนรอบหยุด (autopost/server/post-stop.js) · รหัสที่ยังไม่มีกองของตัวเองเข้า "ไม่ทราบสาเหตุ"
  { key: 'not_tried_machine', label: 'เครื่องมีปัญหา' },
  { key: 'not_tried_account', label: 'บัญชี Facebook มีปัญหา' },
  { key: 'not_tried_unknown', label: 'ไม่ทราบสาเหตุ' },
  { key: 'waiting', label: 'รอคิว' },
];

/**
 * รหัสงานโพสต์ของใบ (jv-<เลขใบขอ>) · ใบไม่มีเลขใบขอ (กล่องลอยใน Jarvis) ไม่มีงานโพสต์ในระบบนี้ = null
 * 26 ธ.ค. 2569: ใบกล่องลอย 5 ใบ (23–24 ธ.ค.) ทำให้ทั้งช่วงวันที่อ่านไม่ได้ (500) ผลรายกลุ่มใน Jarvis ขึ้น "อ่านผลไม่ได้" 256 งาน
 */
export function postJobId(requestNo) {
  const no = String(requestNo ?? '');
  // ไม่ตัดช่องว่างออกจากเลข: ต้องได้ค่าเดียวกับ 'jv-' || lower(request_no) ในคำสั่งอ่านฐาน
  return no.trim() ? `jv-${no.toLowerCase()}` : null;
}

/** รหัสงานโพสต์ของทุกใบในชุด ไม่ซ้ำ — ใบไม่มีเลขใบขอไม่มีรหัส จึงไม่อยู่ในรายการ */
export function postJobIds(orders) {
  return [...new Set(orders.map((o) => postJobId(o.request_no)).filter((id) => id !== null))];
}

/**
 * ตัวบอกว่าบันทึกรอบ/โพสต์แถวหนึ่งเป็นของใบนี้ไหม
 * เป็นของใบเมื่อมาจากรอบของใบนี้ (นิยามเดียวกับตัวซิงก์สถานะใบ Jarvis) ไม่ใช่แค่เวลาตกในช่วงของใบ
 * 11 ธ.ค. 2569: รอบของใบก่อน (08:24) วิ่งถึง 09:01 กลุ่มที่มันโพสต์หลัง 08:50 ไปขึ้นในใบ 08:50 ของอีกบัญชี
 * ใบไม่มีเลขใบขอ: ไม่มีงานโพสต์ในระบบนี้ จึงไม่มีบันทึกแถวไหนเป็นของมัน
 * @param {{ request_no: string|null, created_at: string, next_at: string|null, run_ids?: string[]|null }} order
 * @returns {(r: { job_id: string, run_id: string|null, at: string }) => boolean}
 */
export function ownedByOrder(order) {
  const jobId = postJobId(order.request_no);
  if (!jobId) return () => false;
  const start = new Date(order.created_at).getTime() - 60_000;
  const end = order.next_at ? new Date(order.next_at).getTime() : Infinity;
  const ownRuns = new Set(order.run_ids ?? []);
  return (r) => {
    if (r.job_id !== jobId) return false;
    if (r.run_id) return ownRuns.has(r.run_id);
    const t = new Date(r.at).getTime();
    return t >= start && t < end;
  };
}

/**
 * ใบนี้ยังมีรอบรอคิว/กำลังทำในระบบนี้ไหม (กลุ่มที่ยังไม่ได้ลองจึงขึ้น "รอคิว")
 * ใบไม่มีเลขใบขอ: ระบบนี้ไม่มีงานโพสต์ให้ จึงไม่มีรอบที่กำลังจะมา = ไม่รอคิว (ขึ้นว่าไม่ได้เริ่มรอบ ไม่เดาว่ากำลังจะโพสต์)
 * @param {{ request_no: string|null, active: boolean, jarvis_status: string, run_status: string|null }} order
 */
export function orderStillActive(order) {
  if (!postJobId(order.request_no)) return false;
  return Boolean(order.active) || order.jarvis_status === 'pending' || (order.jarvis_status === 'in_progress' && !order.run_status);
}

/** รหัสเหตุที่รอบหยุด → กองของกลุ่มที่ไม่ได้โพสต์ */
const NOT_TRIED_BY_STOP = { machine: 'not_tried_machine', account: 'not_tried_account' };
export function notTriedStatus(stopCode) {
  return NOT_TRIED_BY_STOP[stopCode] ?? 'not_tried_unknown';
}
const NO_RUN_REASON = 'ระบบไม่ได้เริ่มรอบโพสต์ให้ใบนี้';

const NOT_FOUND_AFTER_POST = 'กดโพสต์แล้ว แต่โพสต์ไม่ขึ้นในกลุ่ม';
/** เวลาที่ระบบหาโพสต์ต่อหลังรอบจบ ก่อนตัดสินว่าไม่ขึ้น — ค่าเดียวกับตัวตีกลับใบ Jarvis (jarvis-post-sync.js) */
export const UNCONFIRMED_GRACE_MS = 24 * 3_600_000;

export const thaiDateTime = (ms) =>
  new Date(ms).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** เหตุของกลุ่มที่รอยืนยัน · untilMs = เวลาที่ระบบเลิกหา (null = รอบยังไม่จบ) */
export function unconfirmedReason(untilMs) {
  return untilMs
    ? `กดโพสต์แล้ว ยังหาโพสต์ในกลุ่มไม่เจอ ระบบหาต่อถึง ${thaiDateTime(untilMs)}`
    : 'กดโพสต์แล้ว ยังหาโพสต์ในกลุ่มไม่เจอ ระบบกำลังหาต่อ';
}
/** post_logs.post_status ที่ตัวเก็บคอมเมนต์บันทึก (autopost/server/post-content-status.js) */
const ADMIN_OUTCOME = {
  'ถูกปฏิเสธ': { status: 'declined', error: 'แอดมินกลุ่มปฏิเสธโพสต์' },
  'ถูกลบ': { status: 'removed', error: 'โพสต์ถูกลบออกจากกลุ่ม' },
};

const ts = (v) => (v ? new Date(v).getTime() : 0);

/**
 * @param {{
 *   planned: string[],                 // เลขกลุ่ม Facebook ที่ใบนี้สั่ง (ตามลำดับใน Jarvis)
 *   attempts: { group_id: string|null, level: string, message: string|null, at: string, account?: string|null }[],
 *   postLogs: { group_id: string|null, post_link: string|null, post_status: string|null, at: string, account?: string|null }[],
 *   active: boolean,                   // ใบนี้ยังมีรอบรอคิว/กำลังทำ
 *   stop?: { code: string|null, reason: string|null }|null, // เหตุที่รอบหยุด (รหัสจาก post-stop.js) — ใช้แยกกลุ่มที่ไม่ได้โพสต์
 *   lastFinished?: string|null,        // เวลาจบของรอบล่าสุดของใบนี้ — กดโพสต์แล้วยังไม่เจอโพสต์ ภายใน 24 ชม. นับจากนี้ = รอยืนยัน
 *   now?: number,
 *   groupName?: (fb: string) => string,
 * }} input
 */
export function orderGroupResults({ planned = [], attempts = [], postLogs = [], active = false, stop = null, lastFinished = null, now = Date.now(), groupName = (id) => id }) {
  const confirmUntil = lastFinished ? ts(lastFinished) + UNCONFIRMED_GRACE_MS : null;
  const stillLooking = active || (confirmUntil != null && now < confirmUntil);
  const notTried = notTriedStatus(stop?.code);
  const stopped = stop?.code === 'no_run' ? NO_RUN_REASON : String(stop?.reason ?? '').trim();
  const order = [];
  const seen = new Set();
  const add = (id) => {
    const key = String(id ?? '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    order.push(key);
  };
  for (const id of planned) add(id);
  // กลุ่มที่ไม่ได้อยู่ในรายการสั่ง แต่มีรอบไปโพสต์ (เช่น สั่งซ้ำ) ก็แสดงด้วย
  for (const a of [...attempts].sort((x, y) => ts(x.at) - ts(y.at))) add(a.group_id);
  for (const p of postLogs) add(p.group_id);

  return order.map((fb) => {
    const latest = attempts
      .filter((a) => String(a.group_id ?? '') === fb)
      .sort((x, y) => ts(y.at) - ts(x.at))[0] ?? null;
    const log = postLogs
      .filter((p) => String(p.group_id ?? '') === fb)
      .sort((x, y) => ts(y.at) - ts(x.at))[0] ?? null;
    let status;
    let notFound = false;
    const admin = log ? ADMIN_OUTCOME[String(log.post_status ?? '').trim()] : null;
    if (admin) status = admin.status;
    else if (log && String(log.post_link ?? '').trim()) status = postedOutcome(log.post_status, log.post_link);
    else if (latest?.level === 'success' || log) status = postedOutcome(log?.post_status, null);
    else if (latest) status = 'failed';
    else status = active ? 'waiting' : notTried;
    if (status === 'unconfirmed' && !stillLooking) {
      status = 'failed';
      notFound = true;
    }
    return {
      fb_group_id: fb,
      name: groupName(fb),
      status,
      at: log?.at ?? latest?.at ?? null,
      account: log?.account ?? latest?.account ?? null,
      error: admin ? admin.error
        : notFound ? NOT_FOUND_AFTER_POST
        : status === 'unconfirmed' ? unconfirmedReason(active ? null : confirmUntil)
        : status === 'failed' ? shortFailReason(latest?.message)
        : status.startsWith('not_tried') ? stopped || null : null,
      // โพสต์ที่ถูกปฏิเสธ/ลบ เปิดลิงก์ไม่ได้แล้ว — โชว์เหตุแทน
      post_link: admin ? null : String(log?.post_link ?? '').trim() || null,
    };
  });
}

/**
 * เหตุที่โพสต์กลุ่มไม่สำเร็จ ย่อให้คนอ่านจบในบรรทัดเดียว (เจ้าของสั่ง 11 พ.ย. 2569)
 * ข้อความเต็มจาก worker มีชื่องาน เลขใบ เลขกลุ่ม และข้อความทั้งหน้า Facebook ติดมา — งาน/กลุ่มมีคอลัมน์ของตัวเองแล้ว
 * แบบที่เจอจริงตั้งแต่ 1 ต.ค. 2569 ไล่จาก run_logs ทุกแบบ
 */
export function shortFailReason(message) {
  const m = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!m) return 'โพสต์ไม่สำเร็จ';
  if (/เราได้จำกัดจำนวนการโพสต์|ป้องกันการสแปม|จำกัดการโพสต์ของบัญชี/.test(m)) return 'Facebook จำกัดการโพสต์ของบัญชีนี้ชั่วคราว';
  if (/ข้อผิดพลาดทางเทคนิค/.test(m)) return 'Facebook ขัดข้องตอนกดโพสต์';
  if (/HTTP_TRANSPORT_ERROR|Network request/i.test(m)) return 'เน็ตหลุดตอนกดโพสต์';
  if (/หน้าต่างโพสต์ไม่ปิดหลังกดโพสต์/.test(m)) return 'กดโพสต์แล้วหน้าต่างไม่ปิด Facebook ไม่รับโพสต์';
  if (/ผู้ดูแลพักกลุ่มนี้ชั่วคราว/.test(m)) return 'แอดมินพักกลุ่มนี้ชั่วคราว';
  if (/โพสต์ของคุณอยู่ระหว่างรอการอนุมัติ/.test(m)) return 'มีโพสต์ของบัญชีนี้รออนุมัติในกลุ่มอยู่แล้ว';
  if (/เนื้อหานี้ไม่พร้อมใช้งาน/.test(m)) return 'เปิดกลุ่มไม่ได้ กลุ่มอาจถูกลบหรือซ่อน';
  if (/ส่งคำขอเข้ากลุ่มแล้ว/.test(m)) return 'ยังไม่เป็นสมาชิก ส่งคำขอเข้ากลุ่มแล้ว รอแอดมินอนุมัติ';
  if (/ไม่เจอช่องเขียนโพสต์/.test(m)) return 'ไม่เจอช่องเขียนโพสต์ในกลุ่ม';
  if (/^Facebook ไม่รับโพสต์/.test(m)) return 'Facebook ไม่รับโพสต์';
  if (/^โพสต์ไม่สำเร็จ/.test(m)) return 'โพสต์ไม่สำเร็จ';
  // แบบอื่น: ตัด "(กลุ่ม …)" ท้ายข้อความ และไม่ยาวเกิน 1 บรรทัด
  const cut = m.replace(/\s*\((?:กลุ่ม|ถ้ามี)[^)]*\)\s*$/, '');
  return cut.length > 120 ? `${cut.slice(0, 119)}…` : cut;
}

/** นับตามสถานะ — ทุกกลุ่มลงถังเดียว ผลรวม = จำนวนกลุ่ม */
export function countGroupStatuses(groups) {
  const counts = Object.fromEntries(GROUP_STATUSES.map((s) => [s.key, 0]));
  for (const g of groups) counts[g.status] = (counts[g.status] ?? 0) + 1;
  return { total: groups.length, ...counts };
}

/** สำเร็จ = มีลิงก์ให้กดดูโพสต์ได้ (ขึ้นแล้ว หรือรออนุมัติที่ได้ลิงก์แล้ว) */
export function linkedCount(groups) {
  return groups.filter((g) => g.post_link).length;
}
