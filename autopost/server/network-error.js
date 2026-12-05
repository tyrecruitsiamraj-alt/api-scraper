/**
 * เครื่องเข้าเว็บไม่ได้ (เน็ตหลุด · ใบรับรองถูกดักกลางทาง · หาชื่อเว็บไม่เจอ) — ปัญหาที่ตัวเครื่อง/เน็ต ไม่ใช่บัญชีหรือโพสต์
 * รูปแบบเดียวกับ src/core/scrape-task-result.js (NETWORK_ERROR_RE) ฝั่งค้นหาคน — แก้ที่หนึ่งต้องแก้อีกที่
 * (autopost deploy แยกโฟลเดอร์ require ไฟล์นอก autopost/ ไม่ได้)
 *
 * ตรวจระบบ 5 ธ.ค. 2569: RM009 เปิด facebook.com แล้วขึ้น ERR_CERT_AUTHORITY_INVALID เป็นช่วง ๆ
 * รอบเก็บคอมเมนต์ล้ม 258 ครั้งใน 3 วัน ทุกบัญชีพร้อมกัน — ระบบสั่งรอบใหม่ทุกครั้งที่ถึงเวลา ไม่มีใครรู้
 *
 * ไฟล์ CJS ไม่มี dependency — เทสต์ได้ด้วย node --test
 */
const NETWORK_ERROR_RE = /net::ERR_(?:CERT_[A-Z_]+|SSL_[A-Z_]+|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_ACCESS_DENIED|CONNECTION_[A-Z_]+|TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_[A-Z_]+|TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE)\b/;
/**
 * รูปแบบเดียวกันสำหรับ Postgres (error ~ $1) — Postgres ใช้ \y เป็นขอบคำ ส่วน \b แปลว่า backspace
 * ใช้ .source ของ JS ตรง ๆ จับได้ 0 แถว (ลองกับฐานจริง 5 ธ.ค.: 0 vs 258)
 */
const NETWORK_ERROR_PG = NETWORK_ERROR_RE.source.replace(/\\b/g, '\\y');
/** หลังล้มเพราะเน็ต เว้นไม่สั่งรอบเก็บคอมเมนต์อัตโนมัติให้บัญชีนั้นกี่นาที */
const NETWORK_BACKOFF_MINUTES = 60;

function isNetworkError(message) {
  return NETWORK_ERROR_RE.test(String(message ?? ''));
}

/** แจ้งเตือนเรื่องเครื่องเข้าเว็บไม่ได้ไม่เกิน 1 ครั้งต่อ 2 ชม. ต่อ process — เหตุเดียวกันล้มทุกบัญชีพร้อมกัน ไม่ต้องแจ้งทุกรอบ */
const NETWORK_ALERT_EVERY_MS = 2 * 3_600_000;
let lastNetworkAlertAt = 0;
function takeNetworkAlertSlot(now = Date.now()) {
  if (now - lastNetworkAlertAt < NETWORK_ALERT_EVERY_MS) return false;
  lastNetworkAlertAt = now;
  return true;
}

/** ข้อความแจ้งเตือนที่คนดูแลเครื่องอ่านแล้วรู้ว่าต้องทำอะไร */
function networkAlertText(machine, what, error) {
  const first = String(error ?? '').split('\n')[0].slice(0, 160);
  return `⚠️ เครื่อง ${machine || '-'} เข้าเว็บไม่ได้ ${what} ล้ม\n` +
    `สาเหตุ: ${first}\n` +
    'ให้คนที่เครื่องเช็ก: เน็ต/Wi-Fi ที่ต่ออยู่ · โปรแกรมกันไวรัสหรือ proxy ที่ดักเว็บ https · วันเวลาของเครื่อง\n' +
    'ระบบเว้นไว้แล้วจะลองใหม่เอง (แจ้งซ้ำไม่เกินทุก 2 ชม.)';
}

module.exports = { NETWORK_ERROR_RE, NETWORK_ERROR_PG, NETWORK_BACKOFF_MINUTES, isNetworkError, takeNetworkAlertSlot, networkAlertText };
