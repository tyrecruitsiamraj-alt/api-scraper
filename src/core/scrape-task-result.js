/**
 * Convert a scrape-task result into a queue-safe terminal result.
 * The work queue may only report `done` after the inner scrape task actually ran
 * and reached a non-error terminal state.
 */
export function requireSuccessfulScrapeTaskResult(result) {
  // คิวซ้ำของงานที่อีกช่องรันอยู่แล้ว: ปิดคิวนี้เงียบ ๆ ไม่ลองใหม่ (ลองใหม่มีแต่แจ้งเตือนหลอก)
  if (result?.skipped && result.reason === 'task_already_running') return result;
  // งานค้างจากเครื่องที่เริ่มใหม่กลางงาน: คิวรอจนตัวคืนงานค้างปล่อยงาน แล้วค้นต่อเอง ไม่นับรอบลองใหม่ ไม่ตีกลับ
  if (result?.skipped && result.reason === 'task_orphaned') {
    const retryAt = new Date(Math.max(Date.now() + 60_000, new Date(result.retryAt).getTime() || 0));
    throw cooldownError(`รอคิว: เครื่องค้นเริ่มใหม่ระหว่างค้น จะค้นต่อเอง ${bangkokShortTime(retryAt)}`, retryAt, { waiting: true });
  }
  if (result?.skipped) {
    throw new Error(`scrape task was not executed: ${result.reason || 'already running'}`);
  }
  if (result?.runStatus === 'offline') {
    throw offlineError(result.error || 'เครื่องค้นหาเข้าเว็บหางานไม่ได้', result.cooldownUntil ? new Date(result.cooldownUntil) : networkRetryAt());
  }
  // โควต้าวันนี้เต็ม: รอคิวถึงเวลาโควต้านับใหม่ ไม่นับรอบลองใหม่ ไม่ตีกลับ (เจ้าของ 8 ธ.ค. 2569)
  // ใบใน Jarvis คง "กำลังทำ" พร้อมเหตุ "รอคิว … จะค้นต่อเอง <วันเวลา>" (WAIT_JARVIS_SCRAPE_SQL) ให้คนสั่งเห็นว่ารออยู่
  if (result?.runStatus === 'quota_wait') {
    const retryAt = result.cooldownUntil ? new Date(result.cooldownUntil) : nextQuotaReset();
    throw cooldownError(result.error || quotaWaitNote(retryAt), retryAt, { waiting: true });
  }
  if (result?.runStatus === 'cooldown' && result.cooldownUntil) {
    throw cooldownError(result.error || 'connector cooling down', result.cooldownUntil);
  }
  if (!result || result.status === 'error') {
    throw new Error(result?.error || 'scrape task failed without a terminal result');
  }
  return result;
}

/**
 * บัญชีถูกพัก: คิวต้องรอจนพ้นเวลาพัก (retryAt) ไม่ลองใหม่ใน 30 วินาที
 * waiting = รอโควต้าวันถัดไป ไม่ใช่งานล้ม — คิวไม่นับเป็นรอบลองใหม่ และไม่ตีกลับใบใน Jarvis
 */
export function cooldownError(message, cooldownUntil, { waiting = false } = {}) {
  const err = new Error(message);
  err.retryAt = new Date(cooldownUntil);
  err.waiting = waiting;
  return err;
}

/**
 * เครื่องเข้าเว็บไม่ได้ (เน็ตหลุด · ใบรับรองถูกดักกลางทาง · หาชื่อเว็บไม่เจอ) — ไม่ใช่ความผิดของใบขอ ห้ามตีกลับ
 * 24–25 พ.ย. 2569: เน็ตของเครื่อง RM009 ช่วงกลางคืน/วันหยุดขึ้น ERR_CERT_AUTHORITY_INVALID ทั้ง JobThai และ Facebook
 * งานลองครบ 3 รอบในราว 2 นาทีแล้วตีกลับ 29 ใบใน Jarvis คืนเดียว ไม่มีใครกดสั่งใหม่สักใบ
 * → รอคิวแล้วลองใหม่ทุก 30 นาที ไม่นับเป็นรอบลองใหม่ · เกิน 3 วันค่อยตีกลับ
 */
const NETWORK_ERROR_RE = /net::ERR_(?:CERT_[A-Z_]+|SSL_[A-Z_]+|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_ACCESS_DENIED|CONNECTION_[A-Z_]+|TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_[A-Z_]+|TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE)\b/;
export const NETWORK_RETRY_MINUTES = 30;
export const NETWORK_WAIT_MAX_HOURS = 72;

export function isNetworkError(message) {
  return NETWORK_ERROR_RE.test(String(message ?? ''));
}

export function networkRetryAt(now = Date.now()) {
  return new Date(now + NETWORK_RETRY_MINUTES * 60 * 1000);
}

/** รอเน็ตกลับมา: รอคิวแบบไม่นับรอบ (waiting) และติดป้าย offline ให้คิวตัดเมื่อรอเกิน NETWORK_WAIT_MAX_HOURS */
export function offlineError(message, retryAt = networkRetryAt()) {
  const err = cooldownError(message, retryAt, { waiting: true });
  err.offline = true;
  return err;
}

/** งานในคิวรอเน็ตมานานเกินไปหรือยัง (นับจากเวลาที่งานเข้าคิว) */
export function offlineWaitExpired(jobCreatedAt, now = Date.now()) {
  const created = new Date(jobCreatedAt ?? now).getTime();
  return Number.isFinite(created) && now - created > NETWORK_WAIT_MAX_HOURS * 60 * 60 * 1000;
}

/**
 * เวลาที่โควต้าค้นหาต่อวันนับใหม่: เที่ยงคืนถัดไปตามเวลาไทย + 5 นาที (ตัวนับ countScrapedToday ตัดวันตามเวลาไทย)
 * 20 พ.ย. 2569: โควต้า JobThai เต็มตั้งแต่ 08:55 คำสั่ง 229 รายการถูกตีกลับ คนสั่งต้องกดสั่งใหม่เองทุกใบ
 * เจ้าของเคาะ: โควต้าเต็ม = รอคิว ทำต่อวันถัดไปเอง
 */
export function nextQuotaReset(now = Date.now()) {
  const BKK_MS = 7 * 60 * 60 * 1000;
  const local = new Date(now + BKK_MS);
  const nextMidnightUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - BKK_MS;
  return new Date(nextMidnightUtc + 5 * 60 * 1000);
}

/** เวลาไทยแบบสั้น เช่น 9 ธ.ค. 00:05 */
export function bangkokShortTime(at) {
  return new Date(at).toLocaleString('th-TH', {
    timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

/**
 * เหตุที่ใบ Scrap รอคิวเพราะโควต้าวันนี้เต็ม — คำเดียวกันทั้งตอนรับใบจาก Jarvis และตอนเครื่องค้นเจอเพดานกลางทาง
 * ขึ้นต้น "รอคิว:" เสมอ (Jarvis ใช้คำนี้แยกใบที่รอคิวออกจากใบที่กำลังค้นจริง)
 */
export function quotaWaitNote(retryAt = nextQuotaReset()) {
  return `รอคิว: โควต้าค้นหาวันนี้เต็มแล้ว จะค้นต่อเอง ${bangkokShortTime(retryAt)}`;
}

/**
 * Definition of Done ฝั่งธุรกิจ:
 * - completed = ได้ Resume ผ่านเกณฑ์ครบจำนวน
 * - market_insufficient = connector ทำงานจบ แต่ค้นใน Job Family แล้วได้ไม่ครบ
 * - infrastructure_error = login/browser/connector/ฐานข้อมูลล้มเหลว
 */
export function classifyScrapeTaskResult(result) {
  if (result?.skipped && result.reason === 'task_already_running') return 'already_running';
  if (!result || result?.skipped || result.status === 'error') return 'infrastructure_error';
  if (result.status === 'stopped') return 'stopped';
  if (result.status === 'partial') return 'market_insufficient';
  return 'completed';
}

/**
 * วันนี้บัญชีนี้เปิดดูโปรไฟล์ได้อีกกี่คน — เพดานตัดสินที่ "ต่อบัญชี" อย่างเดียว (connectors.daily_cap)
 * แก้ได้ที่หน้าโควต้าการใช้งาน ซึ่งโชว์แยกรายบัญชีด้วยค่าเดียวกันนี้ จึงไม่มีเพดานซ่อน
 * 23 พ.ย. 2569: เพดานบัญชีซ่อนอยู่ใต้เพดานเว็บ ระบบหยุดที่ 200 ขณะที่ Jarvis บอกเหลือ 964
 * 1 ธ.ค. 2569: LBD ซื้อแพ็กเกจ JobBKK แยกจาก LBA เพดานรวมทั้งเว็บทำให้ใบ LBD กินโควต้าของ LBA จึงเลิกใช้เพดานรวม
 */
export function dailyRemaining({ connectorCap, connectorToday }) {
  const cap = Math.max(0, Number(connectorCap) || 0);
  const used = Math.max(0, Number(connectorToday) || 0);
  return { remaining: Math.max(0, cap - used), cap, used, by: 'connector' };
}
