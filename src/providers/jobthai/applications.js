/**
 * กล่องใบสมัครของ JobThai (คนที่สมัครเข้ามาที่ประกาศของเรา) — สำรวจหน้าจริง 2 ธ.ค. 2569
 *
 * รายชื่อ: www3 /postjob/check_application.php มี iframe /postjob/applist.php?view=normal&code=<รหัสบริษัท>
 *   หน้าละ 20 ใบ ย้อนหลัง 90 วัน เรียงวันที่สมัครล่าสุดก่อน (sortby=ApplyDate)
 *   แต่ละใบมีช่อง id ลงท้ายด้วยเลขใบสมัคร: td11_<id> ประเภท (สมัครด่วน/ส่งไฟล์ประวัติ/ส่งอีเมล)
 *   td6_<id> ตำแหน่ง (ตัดท้าย ...) · td7_<id> ชื่อ (รหัสเรซูเม่) หรืออีเมล · แถวคั่นวันที่ span#listCheckApplication-text-date*
 * ใบสมัคร: www.jobthai.com/th/application/<id> ตัวเรซูเม่อยู่ใน iframe
 *   www3 /findresume/resume_detail_short.php?...&getfromappcode=<id>&resumecode=<รหัส>&viewapplication=true
 *   เป็นหน้าแบบเดียวกับเรซูเม่จากการค้น (ป้าย #tagMobile_ / #tagMail_ / #tagLineID_) → ใช้ตัวอ่านเดิมได้
 *   มีเบอร์ อีเมล ไลน์ในหน้าเลย ไม่ต้องกดเปิดเบอร์ · เปิดแล้วเครดิต Resume-View ไม่ลด (ทดสอบ 1 ใบ)
 * ใบแบบ "ส่งไฟล์ประวัติ"/"ส่งอีเมล" ไม่มีเรซูเม่ในเว็บ มีแค่อีเมลกับไฟล์แนบ — ตอนนี้ยังไม่ดึง (บันทึกว่าข้าม)
 */
import * as cheerio from 'cheerio';
import { detectSoftBan, fatal } from '../../core/anti-ban.js';
import { BASE } from './client.js';

export const CHECK_APPLICATION_URL = `${BASE}/postjob/check_application.php?l=th`;
export const JOBTHAI_APPLICATIONS_PER_PAGE = 20;

const clean = (v) => String(v ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

/** "1 ธ.ค. 69" → "2026-12-01" (ปี พ.ศ. 2 หลัก) · อ่านไม่ออก = '' */
export function parseThaiShortDate(text) {
  const m = clean(text).match(/^(\d{1,2})\s*([ก-๙.]+)\s*(\d{2}|\d{4})$/u);
  if (!m) return '';
  const month = THAI_MONTHS.indexOf(m[2].replace(/\s/g, ''));
  if (month < 0) return '';
  let year = Number(m[3]);
  if (year < 100) year += 2500;
  year -= 543;
  const day = Number(m[1]);
  if (!(day >= 1 && day <= 31)) return '';
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** รหัสบริษัทจาก iframe รายชื่อในหน้า check_application.php */
export function companyCodeFromCheckApplication(html) {
  const m = String(html ?? '').match(/applist\.php\?[^"'<>]*\bcode=(\d+)/);
  return m ? m[1] : '';
}

export function applistUrl(companyCode, page = 1) {
  const p = new URLSearchParams({ view: 'normal', l: 'th', code: String(companyCode), status: 'I', page: String(page), sortby: 'ApplyDate' });
  return `${BASE}/postjob/applist.php?${p}`;
}

/** หน้าใบสมัครบน www.jobthai.com (ลิงก์ที่คนเปิดดูได้) */
export function applicationPageUrl(applicationId) {
  return `https://www.jobthai.com/th/application/${applicationId}`;
}

/** ตัวเรซูเม่ของใบสมัคร — หน้าเดียวกับที่ iframe ในหน้าใบสมัครโหลด */
export function applicationResumeUrl(applicationId, resumeCode) {
  const p = new URLSearchParams({
    forcetemplateresume: '1', getcontentonly: 'true', getfromappcode: String(applicationId),
    l: 'th', print: '1', resumecode: String(resumeCode), viewapplication: 'true',
  });
  return `${BASE}/findresume/resume_detail_short.php?${p}`;
}

const TYPE_BY_LABEL = { สมัครด่วน: 'resume', ส่งไฟล์ประวัติ: 'file', ส่งอีเมล: 'email' };

/**
 * อ่านหน้ารายชื่อใบสมัคร (applist.php) → { total, rows: [{ applicationId, applyType, resumeCode, positionTitle, appliedOn }] }
 * เรียงตามที่เว็บแสดง (ล่าสุดก่อน)
 */
export function parseApplistHtml(html) {
  const $ = cheerio.load(String(html ?? ''));
  const totalText = clean($('#listCheckApplication-text-totalApplication-headerTable').first().text());
  const totalMatch = totalText.replace(/,/g, '').match(/(\d+)/);
  const byId = new Map();
  let currentDate = '';
  $('tr').each((_, tr) => {
    const $tr = $(tr);
    // แถวคั่นวันที่ (แถวนอกสุดเท่านั้น — tr ซ้อนใน tr ของใบสมัครไม่มีป้ายนี้)
    const dateSpan = $tr.children('td').find('[id^="listCheckApplication-text-date"]').first();
    if (dateSpan.length) {
      currentDate = parseThaiShortDate(dateSpan.text()) || currentDate;
      return;
    }
    $tr.children('td[id]').each((__, td) => {
      const m = String($(td).attr('id')).match(/^td(\d+)_(\d{5,})$/);
      if (!m) return;
      const [, col, appId] = m;
      if (!byId.has(appId)) byId.set(appId, { applicationId: appId, appliedOn: currentDate, cells: {} });
      byId.get(appId).cells[col] = clean($(td).text());
    });
  });
  const rows = [...byId.values()].map(({ applicationId, appliedOn, cells }) => {
    const typeLabel = cells['11'] || '';
    const nameCell = cells['7'] || '';
    const code = (nameCell.match(/\((\d{5,9})\)\s*$/) || [])[1] || '';
    return {
      applicationId,
      applyType: TYPE_BY_LABEL[typeLabel] || (code ? 'resume' : 'other'),
      resumeCode: code,
      positionTitle: (cells['6'] || '').replace(/\.{3}$/, '').trim(),
      appliedOn,
    };
  });
  return { total: totalMatch ? Number(totalMatch[1]) : rows.length, rows };
}

/** หัวหน้าเรซูเม่ของใบสมัคร: "สมัครตำแหน่ง :" (ชื่อเต็ม ไม่ตัด) และ "วันที่สมัคร :" */
export function applicationHeader(html) {
  const $ = cheerio.load(String(html ?? ''));
  $('br').replaceWith('\n');
  $('tr,p,div,li,table').each((_, el) => { $(el).append('\n'); });
  const text = $('body').text().replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n');
  const pos = (text.match(/สมัครตำแหน่ง\s*[:：]?\s*\n?\s*([^\n]+)/u) || [])[1] || '';
  const date = (text.match(/วันที่สมัคร\s*[:：]?\s*\n?\s*([^\n]+)/u) || [])[1] || '';
  return { positionTitle: clean(pos), appliedOn: parseThaiShortDate(date) };
}

function assertEmployerPage(url, body) {
  if (/auth\.jobthai\.com|jobthai\.com\/th\/jobpost/i.test(url) || /login-form-username|login_company|เข้าสู่ระบบสำหรับบริษัท/i.test(String(body).slice(0, 8000))) {
    const e = new Error('session_expired: JobThai ไม่อยู่ในระบบนายจ้าง');
    e.needsRelogin = true;
    throw e;
  }
}

async function getEmployerText(request, url) {
  const res = await request.get(url, { maxRedirects: 5, timeout: 60_000 });
  const body = await res.text();
  const ban = detectSoftBan({ status: res.status(), finalUrl: res.url(), body });
  if (ban.banned && ban.reason !== 'redirected_to_login') throw fatal(`soft_ban:${ban.reason}`);
  if (!res.ok()) throw new Error(`HTTP ${res.status()} for ${url}`);
  assertEmployerPage(res.url(), body);
  return body;
}

/**
 * ไล่หน้ารายชื่อจากใหม่ไปเก่า หยุดเมื่อเจอหน้าที่รู้จักครบทุกใบ (isKnown) หรือหมดหน้า
 * @returns {Promise<{ total: number, pages: number, rows: object[] }>}
 */
export async function listJobthaiApplications(session, { isKnown = async () => new Set(), maxPages = 40, onPage } = {}) {
  const request = session.request;
  const code = companyCodeFromCheckApplication(await getEmployerText(request, CHECK_APPLICATION_URL));
  if (!code) throw new Error('JobThai: หาเลขบริษัทในหน้าใบสมัครไม่เจอ (หน้าเว็บเปลี่ยน?)');
  const out = [];
  let total = 0;
  let pages = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const parsed = parseApplistHtml(await getEmployerText(request, applistUrl(code, page)));
    pages = page;
    total = parsed.total || total;
    if (!parsed.rows.length) break;
    const known = await isKnown(parsed.rows.map((r) => r.applicationId));
    const fresh = parsed.rows.filter((r) => !known.has(r.applicationId));
    out.push(...fresh);
    if (onPage) await onPage({ page, rows: parsed.rows.length, fresh: fresh.length });
    if (!fresh.length) break; // ทั้งหน้าเคยดึงแล้ว = ใบที่เก่ากว่าก็ดึงแล้ว
    if (page * JOBTHAI_APPLICATIONS_PER_PAGE >= total) break;
  }
  return { total, pages, rows: out };
}

export async function fetchJobthaiApplicationResume(session, row) {
  return getEmployerText(session.request, applicationResumeUrl(row.applicationId, row.resumeCode));
}

/**
 * ใบแบบ "ส่งไฟล์ประวัติ" / "ส่งอีเมล": หน้าใบ (www.jobthai.com/th/application/<id>) มีหัวข้อ "เอกสารการสมัครงาน"
 * ลิงก์ไฟล์แนบเป็น /th/files/<token>/?access_token=... (หน้าเว็บสร้างลิงก์เองหลังโหลด) — โหลดด้วยคุกกี้ของบัญชีได้ไฟล์จริง
 * (สำรวจ 2 ธ.ค. 2569: ใบส่งไฟล์ได้ PDF · ใบส่งอีเมลก็มีไฟล์แนบ + ข้อความจากผู้สมัคร)
 */
export const MAX_APPLICATION_FILES = 3;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** ชื่อไฟล์จาก content-disposition (รองรับ filename*=UTF-8'') · ไม่มี = '' */
export function filenameFromDisposition(value) {
  const s = String(value ?? '');
  const star = s.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch { /* fall through */ }
  }
  const plain = s.match(/filename\s*=\s*"?([^";]+)"?/);
  return plain ? plain[1].trim() : '';
}

const EXT_BY_MIME = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** รันในหน้าเว็บ: ลิงก์ไฟล์แนบทุกไฟล์ (ไม่ซ้ำ) พร้อมชื่อที่หน้าเว็บโชว์ */
function collectApplicationFileLinks() {
  const seen = new Map();
  for (const a of document.querySelectorAll('a[href*="/th/files/"]')) {
    const label = (a.textContent || '').trim();
    if (!seen.has(a.href) || (label && !seen.get(a.href))) seen.set(a.href, label);
  }
  return [...seen].map(([href, label]) => ({ href, label }));
}

/**
 * เปิดหน้าใบในเบราว์เซอร์ที่ล็อกอินบัญชีนี้อยู่ แล้วโหลดไฟล์แนบ (ไม่เกิน 3 ไฟล์ ไฟล์ละไม่เกิน 10 MB)
 * @returns {Promise<{ name: string, mime: string, content: Buffer }[]>}
 */
export async function fetchJobthaiApplicationFiles(session, row) {
  const page = await session.context.newPage();
  let links = [];
  try {
    await page.goto(applicationPageUrl(row.applicationId), { waitUntil: 'domcontentloaded', timeout: 60_000 });
    if (/auth\.jobthai\.com|\/login/i.test(page.url())) {
      const e = new Error('session_expired: JobThai ไม่อยู่ในระบบนายจ้าง (หน้าใบสมัคร)');
      e.needsRelogin = true;
      throw e;
    }
    // หน้าใบโหลดข้อมูลทีหลัง — รอลิงก์ไฟล์ หรือหัวข้อของใบที่ไม่มีไฟล์
    await page.waitForFunction(() => (
      document.querySelector('a[href*="/th/files/"]')
      || /ข้อความจากผู้สมัครงาน|เอกสารการสมัครงาน/.test(document.body.innerText || '')
    ), null, { timeout: 20_000, polling: 300 }).catch(() => {});
    await page.waitForTimeout(800);
    links = await page.evaluate(collectApplicationFileLinks);
  } finally {
    await page.close().catch(() => {});
  }
  const files = [];
  for (const { href, label } of links.slice(0, MAX_APPLICATION_FILES)) {
    const res = await session.request.get(href, { timeout: 60_000 });
    if (!res.ok()) throw new Error(`โหลดไฟล์แนบไม่ได้ (HTTP ${res.status()})`);
    const mime = String(res.headers()['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (/text\/html/.test(mime)) throw new Error('โหลดไฟล์แนบได้หน้าเว็บแทนไฟล์ (หลุดล็อกอิน?)');
    const content = await res.body();
    if (content.length > MAX_ATTACHMENT_BYTES) continue;
    let name = filenameFromDisposition(res.headers()['content-disposition']) || label.replace(/\.{3,}/g, '');
    if (!/\.[a-z0-9]{2,5}$/i.test(name)) name = `${name || `jobthai-${row.applicationId}`}.${EXT_BY_MIME[mime] || 'bin'}`;
    files.push({ name, mime, content });
  }
  return files;
}
