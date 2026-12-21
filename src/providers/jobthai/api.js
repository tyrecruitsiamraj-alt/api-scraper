/**
 * JobThai หน้าค้นประวัติแบบใหม่ (21 ธ.ค. 2569)
 *
 * หน้าค้นเก่า www3.jobthai.com/findresume ตอบ "เกิดข้อผิดพลาด Code : 401" ตั้งแต่ 8 โมง 18 ธ.ค. 2569
 * ทั้งที่บัญชียังใช้ได้ (สมาชิกถึง 1 มี.ค. 70) — JobThai ย้ายไปหน้า www.jobthai.com/th/company/search-resume
 * ซึ่งดึงข้อมูลผ่าน GraphQL ที่ api.jobthai.com
 *
 * ขั้นตอนเหมือนหน้าเว็บ:
 *   1) GET www.jobthai.com/user (คุกกี้ของบัญชีที่ล็อกอิน) → access_token
 *   2) POST api.jobthai.com/v1/graphql พร้อม header accesstoken + phpsessid
 * ค้นรายชื่อและอ่านรายละเอียดไม่เสียเครดิต · เปิดเบอร์ = ใช้ 1 เครดิต (useRVC)
 */
import { requestGapMs, sleep } from '../../config.js';
import { fatal, withRetry } from '../../core/anti-ban.js';
import { isRealEmail } from '../../core/candidate-email.js';
import { regionCode } from './regions.js';
import { CONTACTS_QUERY, CREDIT_QUERY, DETAIL_QUERY, SEARCH_QUERY, USE_RVC_MUTATION } from './queries.js';

export const WEB = 'https://www.jobthai.com';
export const GRAPHQL_URL = 'https://api.jobthai.com/v1/graphql';
const USER_URL = `${WEB}/user`;
export const SEARCH_PAGE_URL = `${WEB}/th/company/search-resume`;
const PAGE_SIZE = 20;

/** เครดิตที่กันไว้ให้คนในทีมเปิดเบอร์เองบนหน้าเว็บ ระบบหยุดใช้เมื่อเหลือเท่านี้ */
export const CREDIT_RESERVE = Math.max(0, Number.parseInt(process.env.JOBTHAI_CREDIT_RESERVE ?? '200', 10) || 0);

function reloginError(message) {
  const e = new Error(message);
  e.needsRelogin = true;
  return e;
}

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- auth + call

const tokens = new WeakMap();

async function accessToken(request, { force = false } = {}) {
  const cached = tokens.get(request);
  if (!force && cached && Date.now() < cached.expiresAt - 60_000) return cached;
  const res = await request.get(USER_URL, { timeout: 30_000, maxRedirects: 3, headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => null);
  if (!res.ok() || !body?.access_token || body.user_type_id !== 'company') {
    tokens.delete(request);
    throw reloginError(`session_expired: JobThai /user ไม่คืนบัญชีบริษัท (HTTP ${res.status()})`);
  }
  // หน้าเว็บเทียบ expires_in กับเวลาปัจจุบันตรง ๆ = เป็นเวลาหมดอายุ (มิลลิวินาที) ไม่ใช่จำนวนวินาที
  const exp = Number(body.expires_in);
  const expiresAt = Number.isFinite(exp) && exp > Date.now() ? exp : Date.now() + 10 * 60_000;
  const state = await request.storageState().catch(() => ({ cookies: [] }));
  const phpsessid = state.cookies?.find((c) => c.name === 'PHPSESSID' && /jobthai\.com$/i.test(c.domain))?.value || '';
  const auth = { token: body.access_token, phpsessid, expiresAt };
  tokens.set(request, auth);
  return auth;
}

/** ข้อความผิดพลาดของ GraphQL ที่แปลว่าต้องล็อกอินใหม่ */
export function isAuthGraphqlError(message) {
  return /unauthori[sz]ed|unauthenticated|token|login|forbidden|permission denied/i.test(String(message ?? ''));
}

export async function gql(request, operationName, query, variables = {}, runtime = {}) {
  return withRetry(async () => {
    let auth = await accessToken(request);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await request.post(GRAPHQL_URL, {
        timeout: 60_000,
        headers: {
          accept: '*/*',
          'content-type': 'application/json',
          accesstoken: auth.token,
          ...(auth.phpsessid ? { phpsessid: auth.phpsessid } : {}),
          origin: WEB,
          referer: `${SEARCH_PAGE_URL}`,
        },
        data: { operationName, variables, query },
      });
      const status = res.status();
      const body = await res.json().catch(() => null);
      const message = body?.errors?.map((e) => e?.message).filter(Boolean).join(' · ') || '';
      const authFail = status === 401 || status === 403 || (message && isAuthGraphqlError(message));
      if (authFail && attempt === 0) {
        auth = await accessToken(request, { force: true });
        continue;
      }
      if (authFail) throw reloginError(`session_expired: JobThai ${operationName} ${status} ${message}`.trim());
      if (status === 429) throw fatal(`soft_ban:rate_limited JobThai ${operationName}`);
      if (!res.ok()) throw new Error(`JobThai ${operationName} HTTP ${status}`);
      if (message) {
        const e = new Error(`JobThai ${operationName}: ${message}`);
        // คำสั่งผิดรูปแบบ (JobThai เปลี่ยน API) — ยิงซ้ำก็ผิดเหมือนเดิม
        if (/cannot query field|unknown argument|syntax error|validation/i.test(message)) e.fatal = true;
        throw e;
      }
      if (!body?.data) throw new Error(`JobThai ${operationName}: ไม่มีข้อมูลตอบกลับ`);
      return body.data;
    }
    throw new Error(`JobThai ${operationName}: unreachable`);
  }, { debug: runtime.debug, label: operationName, retries: 2 });
}

// ---------------------------------------------------------------- search

function num(v) {
  const d = String(v ?? '').replace(/[^\d]/g, '');
  return d ? Number.parseInt(d, 10) : NaN;
}

function ymd(date) {
  // วันที่ตามเวลาไทย
  return new Date(date.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
}

/** รหัสจังหวัดของหน้าใหม่ = 2 หลักท้ายของรหัสหน้าเก่า (สมุทรปราการ 0659 → 59 ตรวจกับหน้าเว็บ 21 ธ.ค. 2569) */
export function provinceCode(province) {
  const old = regionCode(province);
  return /^\d{4}$/.test(old) ? old.slice(2) : '';
}

/** เพศ: ชาย 1 · หญิง 2 (ตรวจกับหน้าเว็บ 21 ธ.ค. 2569) */
export function genderId(gender) {
  const g = String(gender ?? '').trim();
  if (g === 'ชาย' || /^m$/i.test(g)) return 1;
  if (g === 'หญิง' || /^f$/i.test(g)) return 2;
  return null;
}

/**
 * ตัวกรองของหน้าค้นใหม่ จากเงื่อนไขของใบงาน
 * - วุฒิการศึกษาไม่ส่ง ให้ตัวคัดโปรไฟล์คัดเอง (เหมือนเดิม) · เงินเดือนไม่ส่ง: คนไม่กรอกเงินเดือนจะหลุด
 * - อายุส่งเป็นช่วงจริงได้แล้ว (หน้าเก่าเลือกได้แค่ช่วงสำเร็จรูป)
 */
export function buildSearchVariables(criteria = {}, { position = criteria.position, page = 1, limit = PAGE_SIZE, now = new Date() } = {}) {
  const words = [clean(position), clean(criteria.keyword)].filter(Boolean);
  const filter = {};
  if (words.length) {
    filter.keywords = [...new Set(words)].join(' ');
    filter.keywordOption = { field: 'all', operator: 'and' };
  }
  const gid = genderId(criteria.gender);
  if (gid) filter.genderID = gid;
  const ageMin = num(criteria.ageMin);
  const ageMax = num(criteria.ageMax);
  if (Number.isFinite(ageMin) || Number.isFinite(ageMax)) {
    filter.ageRange = { min: Number.isFinite(ageMin) ? ageMin : 15, max: Number.isFinite(ageMax) ? ageMax : 65 };
  }
  const code = provinceCode(criteria.province);
  if (code) filter.location = { code, type: 'province' };
  filter.searchType = 'all';
  const since = clean(criteria.updatedSince);
  const days = num(criteria.updatedWithinDays);
  if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    filter.lastUpdate = { startDate: since, endDate: ymd(now) };
  } else {
    const back = Number.isFinite(days) && days > 0 ? days : 30;
    filter.lastUpdate = { startDate: ymd(new Date(now.getTime() - back * 86_400_000)), endDate: ymd(now) };
  }
  return {
    filter,
    orderBy: { field: 'lastUpdate', sort: 'desc' },
    pagination: { limit, page },
  };
}

/** อายุจากวันเกิด (ไม่รู้ = NaN) · ปี พ.ศ. แปลงเป็น ค.ศ. */
export function ageFromBirthDate(value, now = new Date()) {
  const m = String(value ?? '').match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return NaN;
  let year = Number(m[1]);
  if (year > 2400) year -= 543;
  const month = Number(m[2]);
  const day = Number(m[3]);
  const t = new Date(now.getTime() + 7 * 3_600_000);
  let age = t.getUTCFullYear() - year;
  if (t.getUTCMonth() + 1 < month || (t.getUTCMonth() + 1 === month && t.getUTCDate() < day)) age -= 1;
  return age > 0 && age < 100 ? age : NaN;
}

/** ใบงานใส่หลายตำแหน่งในช่องเดียว (ขึ้นบรรทัด, จุลภาค, "หรือ") — ค้นทีละตำแหน่ง */
export function splitPositions(position) {
  const parts = String(position ?? '').split(/\r?\n|,|，|\s+หรือ\s+/u).map((t) => t.trim()).filter(Boolean);
  return parts.length ? [...new Set(parts)] : [''];
}

/** อายุนอกช่วงที่ใบขอกำหนด · ไม่รู้อายุ = ไม่ตัด */
function ageOutOfRange(age, criteria) {
  if (!Number.isFinite(age)) return false;
  const min = num(criteria.ageMin);
  const max = num(criteria.ageMax);
  return (Number.isFinite(min) && age < min) || (Number.isFinite(max) && age > max);
}

/**
 * ค้นรายชื่อ เรียงอัปเดตล่าสุดก่อน · ไม่เสียเครดิต
 * คืน ids เหมือนตัวค้นเดิม (ตัวรันเปิดรายละเอียดทีละคนต่อ)
 */
export async function searchResumeIds(session, criteria, runtime = {}) {
  const request = session?.request ?? session;
  const need = criteria.maxCandidates;
  const ids = [];
  const seen = new Set();
  let pagesScanned = 0;
  let skippedByAge = 0;
  let totalAvailable = 0;
  const positions = splitPositions(criteria.position);
  for (const position of positions) {
    if (ids.length >= need) break;
    for (let page = 1; ids.length < need; page += 1) {
      pagesScanned += 1;
      const data = await gql(request, 'GetSearchResume', SEARCH_QUERY, buildSearchVariables(criteria, { position, page }), runtime);
      const block = data?.searchResume?.data;
      const rows = Array.isArray(block?.result) ? block.result : [];
      if (page === 1) totalAvailable += Number(block?.total) || 0;
      for (const row of rows) {
        const id = String(row?.id ?? '').trim();
        if (!/^\d+$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        // คนที่ JobThai บอกว่าเปิดไม่ได้แล้ว (ลบบัญชี/ซ่อน/โดนแบน) ไม่ต้องเปิด
        if (row.isAccountDeleted || row.isUnavailable || row.hideProfile || row.isBlacklistUser) continue;
        if (ageOutOfRange(ageFromBirthDate(row.birthDate), criteria)) {
          skippedByAge += 1;
          continue;
        }
        ids.push(id);
        if (ids.length >= need) break;
      }
      if (!rows.length || page * PAGE_SIZE >= (Number(block?.total) || 0)) break;
      await sleep(requestGapMs(runtime));
    }
  }
  if (skippedByAge) console.log(`  [jobthai] ข้าม ${skippedByAge} คนที่อายุนอกช่วง (ไม่เปิดโปรไฟล์)`);
  return { ids: ids.slice(0, need), totalAvailable, pagesScanned, skippedByAge };
}

// ---------------------------------------------------------------- detail

export function resumeDetailUrl(id) {
  return `${SEARCH_PAGE_URL}?searchBy=searchQuery&keywords=${id}&searchType=applicationId`;
}

/** เลขประวัติจากลิงก์ ทั้งลิงก์หน้าใหม่ (keywords=เลข) และหน้าเก่า (/resume/0,เลข.html) */
export function externalId(url) {
  const s = String(url ?? '');
  return (s.match(/\/resume\/\d+,(\d+)/) || s.match(/[?&]keywords=(\d+)(?:&|$)/) || [])[1] || '';
}

const detailCostChecked = new WeakSet();

/**
 * รายละเอียดประวัติ — คืน JSON string ให้ parseResumeHtml อ่าน
 * หน้าเว็บ JobThai เปิดรายละเอียดก่อน แล้วค่อยมีปุ่มใช้เครดิตดูข้อมูลติดต่อ จึงเชื่อว่าการเปิดรายละเอียดไม่เสียเครดิต
 * แต่ยังไม่เคยพิสูจน์กับบัญชีจริง: ครั้งแรกของแต่ละรอบ เทียบเครดิตก่อน/หลัง ลดลง = หยุดทั้งรอบ
 */
export async function fetchResumeHtml(session, id, runtime = {}) {
  const request = session?.request ?? session;
  const firstCall = !detailCostChecked.has(request);
  const before = firstCall ? await fetchCreditStatus(request, runtime).catch(() => null) : null;
  const data = await gql(request, 'GetResumeByIDAtCompanyResumeDetail', DETAIL_QUERY, {
    id: Number(id), l: 'th', skipLastViewResumeUpdate: false, afterUsedRVC: false,
  }, runtime);
  if (firstCall) {
    detailCostChecked.add(request);
    const after = before && !before.unlimited ? await fetchCreditStatus(request, runtime).catch(() => null) : null;
    if (after && after.used > before.used) {
      const e = new Error(`เปิดดูรายละเอียดประวัติ JobThai แล้วเครดิตลด ${after.used - before.used} — หยุดก่อน ไม่เปิดต่อ`);
      e.stopRun = true;
      throw e;
    }
  }
  const block = data?.getResumeByIDAtCompanyResumeDetail?.data;
  if (!block?.resume) throw new Error(`JobThai resume ${id}: ไม่พบประวัติ`);
  return JSON.stringify({ jobthaiApi: 1, id: String(id), resume: block.resume, view: block.companyViewStatusInfo ?? null });
}

export function isApiPayload(text) {
  return /^\s*\{"jobthaiApi":1/.test(String(text ?? ''));
}

// ---------------------------------------------------------------- mapping

const name = (v) => clean(typeof v === 'object' && v ? (v.name ?? v.nameTH ?? v.th ?? v.label ?? '') : v);
const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(name).filter(Boolean);

function dateText(v) {
  const m = String(v ?? '').match(/(\d{4})-(\d{2})/);
  if (!m) return clean(v);
  let year = Number(m[1]);
  if (year < 2400) year += 543;
  return `${m[2]}/${year}`;
}

/** ค่าที่ JobThai ปิดไว้ (xxx, ***) ไม่ใช่ค่าจริง */
const masked = (v) => /x{3,}|\*{2,}|ปิดข้อมูล/i.test(String(v ?? ''));
const real = (v) => (masked(v) ? '' : clean(v));
const mobileDigits = (v) => String(v ?? '').replace(/\D/g, '');
export const isThaiMobile = (digits) => /^(?:0|66)[689]\d{8}$/.test(String(digits || ''));

const JOB_CONTRACT = { fullTime: 'งานประจำ', partTime: 'งานพาร์ทไทม์', freelance: 'งานอิสระ', intern: 'ฝึกงาน' };
const DRIVING = { car: 'รถยนต์', motorcycle: 'รถจักรยานยนต์', truck: 'รถบรรทุก', pickup: 'รถกระบะ', forklift: 'รถยก' };

const truthyKeys = (obj, labels) => Object.entries(labels).filter(([k]) => obj?.[k] === true).map(([, v]) => v);

/** เบอร์/อีเมล/ไลน์จริงจากคำตอบของ JobThai (ค่าที่ยังปิดอยู่ไม่เก็บ) */
export function contactsFrom(resume = {}) {
  const phone = [resume.mobileNumber, resume.tel].map(mobileDigits).find(isThaiMobile) || '';
  const email = isRealEmail(real(resume.email)) ? real(resume.email) : '';
  const line = real(resume.lineID);
  return { phone, email, line_id: line };
}

/** แปลงรายละเอียดประวัติจาก API เป็นรูปเดียวกับตัวอ่านหน้าเก่า */
export function parseResumeJson(payload, { sourceUrl, index, focusPosition = '-' } = {}, now = new Date()) {
  const { id, resume: r = {}, view } = typeof payload === 'string' ? JSON.parse(payload) : payload;
  const secret = r.secret || {};
  const first = secret.firstName ? '' : real(r.firstName);
  const last = secret.lastName ? '' : real(r.lastName);
  const fullName = [first, last].filter(Boolean).join(' ');
  const age = ageFromBirthDate(r.birthDate, now);
  const addr = r.address || {};
  const province = name(addr.province);
  const address = secret.address
    ? province
    : clean(addr.label) || [name(addr.subDistrict), name(addr.district), province].filter(Boolean).join(' ');

  const education = (Array.isArray(r.graduation) ? r.graduation : []).map((g) => ({
    institution: clean(g?.school),
    graduation_year: g?.isStudying ? 'กำลังศึกษา' : clean(g?.graduatedYear),
    degree: name(g?.educationLevel) || clean(g?.degree),
    faculty: clean(g?.faculty),
    major: clean(g?.fieldName),
    gpa: clean(g?.GPA),
  })).filter((e) => e.institution || e.degree || e.major);

  const work = (Array.isArray(r.workingExperience) ? r.workingExperience : []).map((w) => {
    const start = dateText(w?.startDate);
    const end = w?.present ? 'ปัจจุบัน' : dateText(w?.endDate);
    const period = [start, end].filter(Boolean).join(' - ');
    return {
      period,
      year: (period.match(/\d{4}/) || [])[0] || '',
      company: clean(w?.companyName),
      position: clean(w?.jobPosition),
      salary: clean(w?.salary),
      responsibilities: clean(w?.jobResponsibility),
    };
  }).filter((w) => w.company || w.position);

  const training = (Array.isArray(r.training) ? r.training : [])
    .map((t) => [clean(t?.courseName), clean(t?.instituteName)].filter(Boolean).join(' · '))
    .filter(Boolean);
  const languages = (Array.isArray(r.languageSkill) ? r.languageSkill : [])
    .map((l) => [name(l?.language), name(l?.speakLevel) && `พูด${name(l.speakLevel)}`].filter(Boolean).join(' '))
    .filter(Boolean);
  const driving = truthyKeys(r.driving, DRIVING);
  const vehicle = truthyKeys(r.hasVehicle, DRIVING);
  const desired = list(r.preferredPosition).join(', ');
  const workplace = list(r.workplace).join(', ');
  const salary = name(r.salary);
  const jobType = truthyKeys(r.jobContract, JOB_CONTRACT).join(', ');

  const contacts = contactsFrom(r);
  const rec = {
    prefix: '', name: fullName, first_name: first, last_name: last,
    profile_image_url: !secret.photo && clean(r.photo) ? `${WEB}/resume/${id}/image/${clean(r.photo)}` : '',
    phone: contacts.phone, email: contacts.email, line_id: contacts.line_id, facebook: '',
    address, intro: '',
    desired_positions: desired, desired_work_area: workplace, job_type: jobType,
    expected_salary: salary, available_start: clean(r.startWorkDate),
    education, work_experience: work,
    education_summary: education.map((e) => [e.degree, e.institution, e.faculty, e.major, e.graduation_year].filter(Boolean).join(' ')).join('\n').slice(0, 1000),
    experience_summary: work.map((w) => [w.period, w.company, w.position, w.salary, w.responsibilities].filter(Boolean).join(' | ')).join('\n').slice(0, 4000),
    gender: name(r.gender), age: Number.isFinite(age) ? String(age) : '', birth_date: clean(r.birthDate).slice(0, 10),
    nationality: name(r.nationality), religion: name(r.religion), height: clean(r.height), weight: clean(r.weight),
    marital_status: name(r.maritalStatus), military_status: name(r.militaryStatus),
    vehicle: vehicle.join(', '), driving_license: '', driving_ability: driving.join(', '),
    hard_skills: list(r.ability), soft_skills: [], language_skills: languages,
    province: province || workplace,
  };
  if (!fullName && (secret.firstName || secret.lastName)) rec.name_hidden = true;

  // ข้อความทั้งประวัติ (ไม่มีข้อมูลติดต่อ) ให้ตัวเทียบเนื้องานและคนอ่าน
  const lines = [
    fullName && `ชื่อ ${fullName}`,
    rec.gender && `เพศ ${rec.gender}`,
    rec.age && `อายุ ${rec.age} ปี`,
    address && `ที่อยู่ ${address}`,
    desired && `ตำแหน่งงานที่ต้องการ ${desired}`,
    jobType && `ลักษณะงาน ${jobType}`,
    salary && `เงินเดือนที่ต้องการ ${salary}`,
    workplace && `สถานที่ที่ต้องการทำงาน ${workplace}`,
    education.length && 'ประวัติการศึกษา',
    ...education.map((e) => `- ${[e.degree, e.institution, e.faculty, e.major, e.gpa && `เกรด ${e.gpa}`, e.graduation_year].filter(Boolean).join(' ')}`),
    work.length && 'ประวัติการทำงาน',
    ...work.map((w) => `- ${[w.period, w.company, w.position, w.salary && `เงินเดือน ${w.salary}`].filter(Boolean).join(' · ')}${w.responsibilities ? `\n  ${w.responsibilities}` : ''}`),
    training.length && `การฝึกอบรม ${training.join(' / ')}`,
    rec.hard_skills.length && `ความสามารถ ${rec.hard_skills.join(', ')}`,
    languages.length && `ภาษา ${languages.join(', ')}`,
    driving.length && `ขับขี่ได้ ${driving.join(', ')}`,
    vehicle.length && `มียานพาหนะ ${vehicle.join(', ')}`,
    clean(r.masterpiece) && `ผลงาน ${clean(r.masterpiece)}`,
  ].filter(Boolean);
  const rawText = lines.join('\n');

  return {
    index,
    scraped_at: now.toISOString(),
    focus_position: focusPosition,
    source: 'jobthai_api',
    contact_unlocked: Boolean(view?.hasUsedRVC),
    platform: 'jobthai',
    source_url: sourceUrl,
    ...rec,
    jobthai_used_credit: Boolean(view?.hasUsedRVC),
    raw_text: rawText,
    raw_text_preview: rawText.slice(0, 500),
    parse_status: rec.name ? 'partial' : 'failed',
  };
}

// ---------------------------------------------------------------- credits + contacts

const NO_CREDIT_STATUSES = new Set(['NEW_ACCOUNT', 'WAITING_FOR_PAYMENT', 'AVAILABLE_SOON', 'ACCOUNT_EXPIRED']);

/**
 * สถานะบัญชีจาก getCompanyCreditAndPackageStatus — คำนวณแบบเดียวกับแถบเครดิตบนหน้าเว็บ JobThai:
 * เหลือ = เพดาน − ที่ใช้ไป · UNLIMITED = ไม่จำกัด · notPaidStatus บางค่า = ไม่มีเครดิต
 */
export function creditStatus(raw = {}) {
  const rvc = raw.rvc || {};
  const max = Number(rvc.totalMaxResumeViewCredit) || 0;
  const used = Number(rvc.countResumeViewCredit) || 0;
  const unlimited = rvc.resumeViewCreditStatus === 'UNLIMITED';
  const blocked = Boolean(rvc.isBanned) || NO_CREDIT_STATUSES.has(String(raw.notPaidStatus ?? ''));
  return {
    unlimited,
    remaining: unlimited ? null : blocked ? 0 : Math.max(0, max - used),
    max: unlimited ? null : max,
    used,
    banned: Boolean(rvc.isBanned),
    not_paid_status: raw.notPaidStatus ?? null,
    expires_at: raw.companyExpiredAt ?? null,
    checked_at: new Date().toISOString(),
  };
}

export async function fetchCreditStatus(request, runtime = {}) {
  const data = await gql(request, 'GetCompanyCreditAndPackageStatus', CREDIT_QUERY, {}, runtime);
  return creditStatus(data?.getCompanyCreditAndPackageStatus || {});
}

/** ข้อความหยุดเมื่อเครดิตไม่พอ (null = ใช้ได้) */
export function creditStopReason(status, reserve = CREDIT_RESERVE) {
  if (!status) return null;
  if (status.banned) return 'JobThai ระงับการใช้เครดิตดูเบอร์ของบัญชีนี้';
  if (status.not_paid_status && NO_CREDIT_STATUSES.has(status.not_paid_status)) {
    return `บัญชี JobThai ยังใช้เครดิตไม่ได้ (${status.not_paid_status})`;
  }
  if (status.unlimited) return null;
  if (status.remaining <= reserve) {
    return `เครดิตดูเบอร์ JobThai เหลือ ${status.remaining} จาก ${status.max} — หยุดเปิดเบอร์ เก็บไว้ ${reserve} ให้ทีมใช้เอง`;
  }
  return null;
}

async function fetchContacts(request, id, runtime) {
  const data = await gql(request, 'GetResumeByIDAtCompanyResumeDetail', CONTACTS_QUERY, {
    id: Number(id), l: 'th', skipLastViewResumeUpdate: true, afterUsedRVC: true,
  }, runtime);
  return data?.getResumeByIDAtCompanyResumeDetail?.data || {};
}

/**
 * เปิดข้อมูลติดต่อ: คนที่บริษัทเคยเปิดแล้วอ่านได้เลยไม่เสียเครดิต · คนใหม่ใช้ 1 เครดิต
 * เช็กเครดิตก่อนใช้ทุกครั้ง เหลือถึงยอดกันไว้ = หยุดทั้งรอบ (fatal) ไม่เปิดต่อ
 */
export async function enrichContacts(request, id, record, runtime = {}) {
  if (isThaiMobile(record.phone) || isRealEmail(record.email)) {
    if (record.name) record.parse_status = 'success';
    return record;
  }
  if (!record.jobthai_used_credit) {
    const status = await fetchCreditStatus(request, runtime);
    runtime.onJobthaiCredit?.(status);
    const stop = creditStopReason(status);
    if (stop) {
      // หยุดทั้งรอบ แต่ไม่พักบัญชี (ไม่ใช่เว็บบล็อก) — ตัวรันอ่าน stopRun
      const e = new Error(stop);
      e.stopRun = true;
      throw e;
    }
    await gql(request, 'ClickRVC', USE_RVC_MUTATION, { resumeID: String(id) }, runtime);
    record.jobthai_used_credit = true;
  }
  const block = await fetchContacts(request, id, runtime);
  const c = contactsFrom(block.resume || {});
  if (c.phone) record.phone = c.phone;
  if (c.email) record.email = c.email;
  if (c.line_id) record.line_id = c.line_id;
  record.contact_unlocked = Boolean(block.companyViewStatusInfo?.hasUsedRVC ?? record.jobthai_used_credit);
  if (!record.phone && !record.email) record.contact_hidden = true;
  if (record.name && (record.phone || record.email)) record.parse_status = 'success';
  return record;
}

/** ล็อกอินอยู่ไหม: /user คืนบัญชีบริษัท */
export async function isCompanyLoggedIn(request) {
  try {
    await accessToken(request, { force: true });
    return true;
  } catch {
    return false;
  }
}
