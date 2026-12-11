function normalized(value) {
  return String(value ?? '').trim().toLowerCase();
}

/**
 * SCRAPE_PREFERRED_WORKER may pin either one runner slot (scraper-1) or the
 * physical machine (SONB-RM009).  A pool exposes each slot as a separate
 * worker name, so machine pins must be resolved through heartbeat metadata.
 */
export function selectPreferredScrapeWorker(workers = [], configuredWorker = '') {
  const ready = Array.isArray(workers) ? workers : [];
  const configured = normalized(configuredWorker);
  if (!configured) return ready[0]?.name ?? null;

  const match = ready.find((worker) => (
    normalized(worker?.name) === configured
    || normalized(worker?.meta?.machine_name) === configured
  ));
  return match?.name ?? null;
}

/**
 * ค่าที่ใส่ preferred_worker ของงานค้นตอนเข้าคิว
 * - ไม่ได้เลือกเครื่อง = null (ตัวค้นไหนว่างก็รับได้ ตัวกันบัญชีซ้อนอยู่ที่ connector_key ในคิวอยู่แล้ว)
 * - เลือกชื่อ slot (scraper-2) = ผูก slot นั้น
 * - เลือกชื่อเครื่อง (SONB-RM009) = ผูกชื่อเครื่อง ทุก slot ของเครื่องนั้นรับได้ (runner เทียบกับ hostname)
 * เดิมผูก slot แรกของรายชื่อเสมอ ทุกใบไปกองที่ scraper-1 ใบ JobThai รอใบ JobBKK ทั้งที่คนละบัญชี
 * ขณะ scraper-2/3 ว่าง (เจ้าของ 11 ธ.ค. 2569 "ทำไมต้องรอ jobbkk จบ ในเมื่อคนละแพลตฟอร์ม")
 * @returns {{ ready: boolean, pin: string|null }} ready=false = ไม่มีเครื่องที่รับงานนี้ได้ตอนนี้
 */
export function scrapeQueuePin(workers = [], configuredWorker = '') {
  const ready = Array.isArray(workers) ? workers : [];
  if (!ready.length) return { ready: false, pin: null };
  const configured = normalized(configuredWorker);
  if (!configured) return { ready: true, pin: null };
  const slot = ready.find((worker) => normalized(worker?.name) === configured);
  if (slot) return { ready: true, pin: slot.name };
  const machine = ready.find((worker) => normalized(worker?.meta?.machine_name) === configured);
  if (machine) return { ready: true, pin: String(machine.meta.machine_name).trim() };
  return { ready: false, pin: null };
}

const PLAIN_SLOT = /^scraper-\d+$/i;

/** ชื่อเครื่องแบบสั้น ใช้นำหน้าชื่อ slot (ตัด .local ของ Mac ออก) */
export function shortMachineName(hostname) {
  return String(hostname ?? '').trim().replace(/\.local$/i, '') || 'worker';
}

/**
 * ทุกเครื่องเคยตั้งชื่อ slot ว่า scraper-1, scraper-2 เหมือนกัน เปิดเครื่องที่สองแล้ว
 * heartbeat ทับกัน และงานที่ pin scraper-1 ไปวิ่งเครื่องไหนก็ได้.
 * เครื่องที่เป็นเจ้าของชื่อเดิมอยู่แล้ว (หรือยังไม่มีใครใช้) ใช้ชื่อเดิมต่อ
 * เครื่องอื่นเติมชื่อเครื่องตัวเองนำหน้า. ตั้ง SCRAPER_SLOT_PREFIX เองได้ถ้าต้องการ
 * @param {{ hostname: string, slots?: Array<{name?: string, machine_name?: string|null}>, explicit?: string }} input
 */
export function scraperSlotPrefix({ hostname, slots = [], explicit = '' }) {
  const set = String(explicit ?? '').trim();
  if (set) return set;
  const me = normalized(hostname);
  const ownedElsewhere = (Array.isArray(slots) ? slots : []).some((slot) => {
    const owner = normalized(slot?.machine_name);
    return PLAIN_SLOT.test(String(slot?.name ?? '')) && owner && owner !== me;
  });
  return ownedElsewhere ? shortMachineName(hostname) : '';
}

export function scraperSlotName(prefix, slot) {
  return prefix ? `${prefix}-scraper-${slot}` : `scraper-${slot}`;
}

/** ชื่อไฟล์ lock ต้องตรงกับที่ runner.js สร้าง (ตัดอักขระพิเศษแบบเดียวกัน) */
export function scraperSlotLockName(name) {
  return String(name || 'standalone').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'standalone';
}
