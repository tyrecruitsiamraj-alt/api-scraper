/**
 * กล่องใบสมัครของ JobBKK (ICMS — คนที่สมัครเข้ามาที่ประกาศของเรา) — สำรวจหน้าจริง 2 ธ.ค. 2569 บัญชี LBA
 *
 * รายชื่อ: /dashboard/employer/icms/applications?page=N หน้าละ 15 ใบ เรียงวันที่สมัครล่าสุดก่อน (เห็นย้อนหลังราว 30 วัน)
 *   หน้าเว็บวาดด้วย JS (class เป็นรหัสสุ่มของ styled-components) — อ่านจากลิงก์ในแต่ละแถวแทน class
 *   /resumes/view/detail/<b64(b64(เลขใบสมัคร))>/<b64(เลขเรซูเม่)>  = ใบแบบ "เต็ม" มีเรซูเม่
 *   /resume/preview_attach_file/<id> = ส่งไฟล์ · /resume/preview_easy_apply/<id> = สมัครด่วนแบบสั้น
 * ใบแบบเต็ม: หน้าตาเดียวกับเรซูเม่จากการค้น (.rsm-name / .contact-detail) → ใช้ตัวอ่านเดิมได้
 *   มีเบอร์ อีเมล ไลน์ Facebook ในหน้าเลย · เปิดแล้ว "ประวัติการเปิดใบสมัครงาน" +1 แต่เครดิตค้นหาไม่ลด (ทดสอบ 1 ใบ)
 * ใบแบบส่งไฟล์/สมัครด่วนแบบสั้น ยังไม่ดึง (บันทึกว่าข้าม)
 */
import { sleep } from '../../config.js';
import { fetchRenderedResumeHtml } from './client.js';

const BASE = 'https://www.jobbkk.com';
export const JOBBKK_APPLICATIONS_PER_PAGE = 15;

export function icmsListUrl(page = 1) {
  return `${BASE}/dashboard/employer/icms/applications?page=${page}`;
}

const b64 = (s) => {
  try {
    return Buffer.from(String(s), 'base64').toString('utf8');
  } catch {
    return '';
  }
};

/**
 * ลิงก์ในแถว → ชนิดใบ + เลขใบสมัคร + เลขเรซูเม่
 * view/detail: ส่วนแรกเข้ารหัส base64 สองชั้น (= เลขใบสมัคร) ส่วนที่สอง base64 ชั้นเดียว (= เลขเรซูเม่ ตรงกับ external_id ของการค้น)
 */
export function parseIcmsHref(href) {
  const path = String(href ?? '').replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0];
  let m = path.match(/^\/resumes\/view\/detail\/([^/]+)\/([^/]+)\/?$/);
  if (m) {
    const resumeId = b64(decodeURIComponent(m[2]));
    const appId = b64(b64(decodeURIComponent(m[1])));
    if (/^\d+$/.test(resumeId)) {
      return { applyType: 'resume', applicationId: /^\d+$/.test(appId) ? appId : `${m[1]}/${m[2]}`, externalId: resumeId, path };
    }
  }
  m = path.match(/^\/resume\/preview_(attach_file|easy_apply)\/(\d+)/);
  if (m) return { applyType: m[1] === 'attach_file' ? 'file' : 'easy_apply', applicationId: `${m[1]}:${m[2]}`, externalId: '', path };
  return null;
}

/** "02/12/2026" + "07:47:47" (เวลาไทย) → ISO · อ่านไม่ออก = '' */
export function parseIcmsDateTime(text) {
  const m = String(text ?? '').match(/(\d{2})\/(\d{2})\/(\d{4})(?:\D+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return '';
  const [, d, mo, y, hh = '00', mi = '00', ss = '00'] = m;
  let year = Number(y);
  if (year > 2400) year -= 543;
  return `${year}-${mo}-${d}T${hh}:${mi}:${ss}+07:00`;
}

/** แถวดิบจากหน้าเว็บ ({ href, name, position, text }) → ใบสมัครที่ใช้ต่อได้ */
export function normalizeIcmsRows(rawRows) {
  const seen = new Set();
  const out = [];
  for (const r of rawRows || []) {
    const link = parseIcmsHref(r.href);
    if (!link || seen.has(link.applicationId)) continue;
    seen.add(link.applicationId);
    out.push({
      ...link,
      url: `${BASE}${link.path}`,
      positionTitle: String(r.position ?? '').replace(/\s+/g, ' ').trim(),
      appliedAt: parseIcmsDateTime(r.text),
    });
  }
  return out;
}

/** รันในหน้าเว็บ: เก็บลิงก์ใบสมัครทุกแถว พร้อมชื่อตำแหน่ง (ย่อหน้าถัดจากลิงก์ชื่อ) และข้อความทั้งแถว (มีวันที่) */
function collectIcmsRowsInPage() {
  const links = [...document.querySelectorAll('a[href*="/resumes/view/detail/"], a[href*="/resume/preview_attach_file/"], a[href*="/resume/preview_easy_apply/"]')];
  const dateRe = /\d{2}\/\d{2}\/\d{4}/;
  const total = ((document.body.innerText || '').match(/รายการทั้งหมด\s*([\d,]+)\s*รายการ/) || [])[1] || '';
  const rows = links.map((a) => {
    let row = a;
    for (let i = 0; i < 10 && row.parentElement; i += 1) {
      row = row.parentElement;
      if (dateRe.test(row.innerText || '')) break;
    }
    const sib = a.nextElementSibling || a.parentElement?.nextElementSibling;
    return { href: a.getAttribute('href'), position: sib ? sib.textContent : '', text: (row.innerText || '').replace(/\s+/g, ' ') };
  });
  const empty = /ไม่พบข้อมูล/.test(document.body.innerText || '');
  return { rows, total: total.replace(/,/g, ''), empty };
}

async function readIcmsPage(page, n) {
  await page.goto(icmsListUrl(n), { waitUntil: 'domcontentloaded', timeout: 60_000 });
  if (/employer_login|\/login\//i.test(page.url())) {
    const e = new Error('session_expired: JobBKK ไม่อยู่ในระบบนายจ้าง');
    e.needsRelogin = true;
    throw e;
  }
  // รอแถวหรือคำว่า "ไม่พบข้อมูล" (หน้าโหลดรายชื่อทีหลัง)
  await page.waitForFunction(() => (
    document.querySelector('a[href*="/resumes/view/detail/"], a[href*="/resume/preview_"]')
    || /ไม่พบข้อมูล/.test(document.body.innerText || '')
  ), null, { timeout: 30_000, polling: 300 }).catch(() => {});
  await sleep(600);
  return page.evaluate(collectIcmsRowsInPage);
}

/**
 * ไล่หน้ารายชื่อจากใหม่ไปเก่า หยุดเมื่อเจอหน้าที่รู้จักครบทุกใบหรือหมดหน้า
 * @returns {Promise<{ total: number, pages: number, rows: object[] }>}
 */
export async function listJobbkkApplications(session, { isKnown = async () => new Set(), maxPages = 30, onPage } = {}) {
  const page = session.page ?? (await session.context.newPage());
  const out = [];
  let total = 0;
  let pages = 0;
  for (let n = 1; n <= maxPages; n += 1) {
    const raw = await readIcmsPage(page, n);
    pages = n;
    total = Number(raw.total) || total;
    const rows = normalizeIcmsRows(raw.rows);
    if (!rows.length) break;
    const known = await isKnown(rows.map((r) => r.applicationId));
    const fresh = rows.filter((r) => !known.has(r.applicationId));
    out.push(...fresh);
    if (onPage) await onPage({ page: n, rows: rows.length, fresh: fresh.length });
    if (!fresh.length) break;
    if (total && n * JOBBKK_APPLICATIONS_PER_PAGE >= total) break;
  }
  return { total, pages, rows: out };
}

export async function fetchJobbkkApplicationResume(session, row, runtime = {}) {
  return fetchRenderedResumeHtml(session, row.url, runtime, `render_application_${row.externalId}`);
}
