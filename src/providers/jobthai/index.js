import { getJobthaiSession } from './session.js';
import { revealContact } from './client.js';
import { parseResumeHtml as parseJobthaiResumeHtml } from './parser.js';
import {
  creditStopReason,
  enrichContacts as enrichContactsApi,
  externalId,
  fetchCreditStatus,
  fetchResumeHtml,
  isApiPayload,
  parseResumeJson,
  resumeDetailUrl,
  searchResumeIds,
} from './api.js';
import { finalizeCandidateRecord } from '../jobbkk/parser.js';
import { isResumeBodyComplete } from '../../core/resume-completeness.js';
import { collectAssetsForDb } from './assets.js';
import { isRealEmail } from '../../core/candidate-email.js';

const isReal = (v) => v && !/x{3,}|click|กรุณา|ดูข้อมูล/i.test(v);

/**
 * ข้อมูลติดต่อยังถูกปิดอยู่: JobThai ตอบข้อความ "เพื่อความปลอดภัย... กรุณาติดต่อเจ้าหน้าที่ โทร 02-…"
 * พร้อมเบอร์ call center และอีเมลตัวอย่าง (@example.com) แทนข้อมูลจริง — ห้ามเก็บเป็นของผู้สมัคร
 * (เคยติดไปกับผู้สมัคร 268 คน ตรวจพบ 28 ต.ค. 2569)
 */
export function isHiddenContactBlob(blob) {
  const s = String(blob || '');
  // 20 พ.ย. 2569: JobThai ตอบ "Error" พร้อมเบอร์ call center 02-480-9999 (ไม่มีประโยคเดิม) — เบอร์นี้ถูกเก็บเป็นเบอร์ผู้สมัคร
  // แล้วโปรไฟล์ JobThai 824 ใบถูกรวมเป็นคนเดียวตั้งแต่ 30 ต.ค. · คำตอบที่มีท่อน Error = ยังไม่เปิดข้อมูลติดต่อ
  if (s.split('####').some((seg) => /^error$/i.test(seg.trim()))) return true;
  return /เพื่อความปลอดภัย|ติดต่อเจ้าหน้าที่|@example\.(com|org|net)\b/i.test(s);
}

/** เบอร์มือถือไทย (06/08/09 + 8 หลัก หรือขึ้นต้น 66) — เบอร์บ้าน/เบอร์สำนักงานจากคำตอบของเว็บไม่ใช่เบอร์ผู้สมัคร */
export const isThaiMobile = (digits) => /^(?:0|66)[689]\d{8}$/.test(String(digits || ''));

/**
 * เบอร์ของผู้สมัคร JobThai มาจากปุ่มเปิดเบอร์เท่านั้น — ข้อความหน้าเรซูเม่ตอนเบอร์ยังปิดมีเบอร์ call center ของเว็บ
 * (ตัวอ่านข้อความหยิบเบอร์แรกที่เจอ) จึงเก็บจากหน้าได้เฉพาะเบอร์มือถือ (24 พ.ย. 2569)
 */
export function jobthaiPhoneFromRevealOnly(record) {
  if (!record) return record;
  if (!isThaiMobile(String(record.phone || '').replace(/\D/g, ''))) record.phone = '';
  return record;
}

export const jobthaiProvider = {
  id: 'jobthai',
  label: 'JobThai',

  getSession: getJobthaiSession,
  // 21 ธ.ค. 2569: ค้น/อ่านประวัติผ่านหน้าค้นใหม่ (api.js) — หน้าเก่า www3 ตอบ Code 401 ตั้งแต่ 18 ธ.ค.
  searchResumeIds,
  fetchResumeHtml,
  resumeDetailUrl,
  /** ยอดเครดิตดูเบอร์ + วันหมดสมาชิก (ตัวรันเก็บไว้โชว์บนหน้าบัญชี) */
  accountStatus: (sess, runtime) => fetchCreditStatus(sess?.request ?? sess, runtime),
  /** เครดิตถึงยอดกันไว้/บัญชีใช้เครดิตไม่ได้ = ไม่เริ่มค้น (ค้นไปก็เปิดเบอร์ไม่ได้) */
  accountStopReason: (status) => creditStopReason(status),
  parseResumeHtml(html, opts) {
    const record = isApiPayload(html) ? parseResumeJson(html, opts) : parseJobthaiResumeHtml(html, opts);
    return jobthaiPhoneFromRevealOnly(finalizeCandidateRecord(record));
  },
  // ตัวรันเรียกซ้ำหลังเปิดเบอร์ — ตัวเติมช่องที่ขาดจากข้อความหน้าจะหยิบเบอร์ call center กลับมา ต้องกรองทุกครั้ง
  finalizeCandidateRecord: (record) => jobthaiPhoneFromRevealOnly(finalizeCandidateRecord(record)),
  isResumeBodyComplete,
  collectAssetsForDb,
  externalId,

  /**
   * Reveal masked contacts via ajaxCheckViewStatusV2.php (costs view quota).
   * ONE call (type=mobile) returns all contacts as a "####"-delimited blob:
   *   ####<phone>####<email>####<line>####<code>####<code>
   * so we make a single request (not three) and split it.
   */
  async enrichContacts(request, id, record, runtime) {
    if (record?.source === 'jobthai_api') return enrichContactsApi(request, id, record, runtime);
    // เรซูเม่ที่บัญชีนี้ปลดล็อกแล้ว เบอร์อยู่ในหน้าแล้ว (parser อ่านมา) — ไม่กดเปิดซ้ำ: JobThai ตอบ Error และเสียรอบเปล่า
    if (isThaiMobile(String(record.phone || '').replace(/\D/g, ''))) {
      if (record.name) record.parse_status = 'success';
      return record;
    }
    const blob = await revealContact(request, id, 'mobile');
    if (!blob) return record;
    // contact_hidden = เว็บไม่ยอมเปิดข้อมูลติดต่อ (ให้ตัวรันนับ แล้วหยุดถ้าโดนติดกัน ไม่เปิดโปรไฟล์ต่อให้เปลืองโควต้า)
    if (isHiddenContactBlob(blob)) {
      record.contact_hidden = true;
      if (!isThaiMobile(String(record.phone || '').replace(/\D/g, ''))) record.phone = '';
      return record;
    }
    const segs = blob.split('####').map((s) => s.trim()).filter(isReal);
    const phone = segs.find((s) => /^\+?\d[\d\s-]{7,}$/.test(s) && isThaiMobile(s.replace(/\D/g, '')));
    const email = segs.find((s) => isRealEmail(s));
    // line id: a non-numeric token that isn't phone/email (exclude internal codes like "20.225", "1618")
    const line = segs.find((s) => s !== phone && s !== email && !/^\d+(\.\d+)?$/.test(s) && !/^\+?\d[\d\s-]{7,}$/.test(s));
    if (phone) record.phone = phone.replace(/\D/g, '');
    if (email) record.email = email;
    if (line) record.line_id = line;
    if (!phone && !email) record.contact_hidden = true;
    if (record.name && (record.phone || record.email)) record.parse_status = 'success';
    return record;
  },
};
