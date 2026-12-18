/**
 * Map a So Recruit job snapshot + operator overrides into JobBKK scrape criteria.
 * Empty / ไม่ระบุ / ERP "O" fields stay omitted — never invented.
 */

const EDUCATION_LEVELS = [
  'มัธยมศึกษาตอนต้น',
  'มัธยมศึกษาตอนปลาย',
  'ปวช.',
  'ปวส./อนุปริญญา',
  'ปริญญาตรี',
  'ปริญญาโท',
  'ปริญญาเอก',
];

const EDUCATION_ALIASES = [
  { test: /ปวส|อนุปริญญา/u, value: 'ปวส./อนุปริญญา' },
  { test: /ปวช/u, value: 'ปวช.' },
  { test: /ปริญญาเอก|ป\.?\s*เอก/u, value: 'ปริญญาเอก' },
  { test: /ปริญญาโท|ป\.?\s*โท/u, value: 'ปริญญาโท' },
  { test: /ปริญญาตรี|ป\.?\s*ตรี/u, value: 'ปริญญาตรี' },
  { test: /มัธยมศึกษาตอนปลาย|ม\.?\s*6|มปลาย|ม\.ปลาย/u, value: 'มัธยมศึกษาตอนปลาย' },
  { test: /มัธยมศึกษาตอนต้น|ม\.?\s*3|มต้น|ม\.ต้น/u, value: 'มัธยมศึกษาตอนต้น' },
];

const OPEN_GENDER = new Set([
  'o', 'all', 'any', 'a',
  'ไม่จำกัด', 'ไม่ระบุ', 'ไม่จำกัดเพศ', 'ทุกเพศ', 'ทั้งสองเพศ', 'ชายหญิง',
]);

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function digits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

export function snapshotText(snapshot = {}, ...keys) {
  for (const key of keys) {
    const value = clean(snapshot?.[key]);
    if (value) return value;
  }
  return '';
}

export function hasSearchValue(value) {
  const text = clean(value);
  return text !== '' && text !== 'ไม่ระบุ';
}

/** JobBKK Normal Search gender labels. ERP O/all/ไม่ระบุ → skip. */
export function normalizeScrapeGender(value) {
  const raw = clean(value);
  if (!raw) return '';
  const compact = raw.toLowerCase().replace(/[\s,._\-–—/()[\]:]+/g, '');
  if (OPEN_GENDER.has(compact)) return '';
  if (/ชาย/.test(raw) && /หญิง/.test(raw)) return '';
  if (/^(?:f|female|หญิง|เพศหญิง)$/i.test(raw) || /หญิง/.test(raw)) return 'หญิง';
  if (/^(?:m|male|ชาย|เพศชาย)$/i.test(raw) || /ชาย/.test(raw)) return 'ชาย';
  return '';
}

export function normalizeScrapeEducation(value) {
  const raw = clean(value);
  if (!hasSearchValue(raw)) return '';
  const exact = EDUCATION_LEVELS.find((level) => raw === level || raw.includes(level));
  if (exact) return exact;
  const aliased = EDUCATION_ALIASES.find((entry) => entry.test.test(raw));
  return aliased ? aliased.value : '';
}

/**
 * Salary bounds from explicit min/max keys, or from a simple income figure.
 * Mixed prose like "เงินเดือน 12,000 + ค่าเที่ยว" is not mapped — operator fills it.
 */
export function parseSalaryBounds(snapshot = {}) {
  const explicitMin = digits(snapshotText(snapshot, 'salaryMin', 'salary_min', 'min_salary'));
  const explicitMax = digits(snapshotText(snapshot, 'salaryMax', 'salary_max', 'max_salary'));
  if (explicitMin || explicitMax) {
    return { salaryMin: explicitMin, salaryMax: explicitMax };
  }

  const income = snapshotText(snapshot, 'income', 'salary');
  if (!income) return { salaryMin: '', salaryMax: '' };

  // กติกาเจ้าของ 3 พ.ย. 2569: "รายได้" ของงานเป็นแค่ข้อมูล ไม่ใช่เพดานที่ผู้สมัครขอได้ — เป็นขอบเขตเฉพาะเมื่อใบขอเขียนคำบอกเอง
  // "ไม่เกิน 15,000" = ช่องสูงสุด · "15,000 ขึ้นไป" / "15,000+" = ช่องต่ำสุด · เลขเดียวหรือช่วง = ไม่ใส่ช่องเงินเดือน
  // เดิมเลขเดียวเป็นเพดาน: ใบคนขับรถกรุงเทพ รายได้ 11,160 ตกเพราะเงินเดือน 48 จาก 49 คน (คนขับรถขอ 12,000–65,000) คนสรรหาไม่ได้เห็นใครเลย
  const compact = income.replace(/\s+/g, '');
  const capped = compact.match(/^(?:ไม่เกิน|ไม่ถึง|สูงสุด)([\d,]+)(?:บาท|\/เดือน)*$/u);
  if (capped) return { salaryMin: '', salaryMax: digits(capped[1]) };
  const floored = compact.match(/^([\d,]+)(?:บาท|\/เดือน)*(?:\+|ขึ้นไป)(?:บาท|\/เดือน)*$/u);
  if (floored) return { salaryMin: digits(floored[1]), salaryMax: '' };
  return { salaryMin: '', salaryMax: '' };
}

function pickOverrideOrSnapshot(overrides, key, snapshot, ...snapKeys) {
  const override = overrides?.[key];
  if (override !== undefined && override !== null) return clean(override);
  return snapshotText(snapshot, ...snapKeys);
}

/** ERP/job titles that are only a headcount, e.g. 「1 อัตรา」— not a search term. */
export function isHeadcountOnlyTitle(value) {
  return /^\d+\s*อัตรา$/u.test(clean(value));
}

/**
 * True when every token of keyword/position actually appears in เนื้องาน.
 * 「ไฟฟ้า」 vs 「ระบบสุขาภิบาล」 is not grounded; 「ช่างไฟฟ้า」 vs electrical duties is.
 */
export function keywordGroundedInDescription(keyword, jobDesc) {
  const kw = clean(keyword).toLocaleLowerCase('th-TH');
  const desc = clean(jobDesc).toLocaleLowerCase('th-TH');
  if (!kw || !desc) return false;
  if (desc.includes(kw)) return true;
  const stripped = kw.replace(/^(?:ช่าง|พนักงาน|เจ้าหน้าที่|นัก)/u, '').trim();
  if (stripped.length >= 2 && desc.includes(stripped)) return true;
  const tokens = kw.split(/[\s,./+|&\-_|]+/u).map((token) => token.trim()).filter((token) => token.length >= 2);
  return tokens.length > 0 && tokens.every((token) => desc.includes(token));
}

/**
 * Decide whether stored position/keyword should drive search, or เนื้องาน should.
 * Headcount-only titles are not a search identity.
 */
export function resolveSearchIdentityFromDescription(criteria = {}) {
  const jobDesc = clean(criteria.job_description);
  const rawPosition = clean(criteria.position);
  const keyword = clean(criteria.keyword);
  const searchTitle = rawPosition && !isHeadcountOnlyTitle(rawPosition) ? rawPosition : '';
  const hasPosition = Boolean(searchTitle || keyword);
  const identity = searchTitle || keyword;
  const grounded = hasPosition && keywordGroundedInDescription(identity, jobDesc);
  return {
    jobDesc,
    searchTitle,
    keyword,
    hasPosition,
    grounded,
    // มีเนื้องาน = แปลงเนื้องานเป็นชื่อตำแหน่งเสมอ แม้มีคนพิมพ์ชื่อตำแหน่งมา (ชื่อตำแหน่งยังเป็นคำค้นด้วย ไม่ทิ้ง)
    // เจ้าของ 18 ธ.ค. 2569 "เนื้องานคือตัวตัดสิน ส่วนชื่อตำแหน่งให้มาก็ไม่ทิ้งยังเอาไว้"
    // เดิมชื่อที่อยู่ในเนื้องานข้ามการแปลง: งาน Operation Manager ค้นคำเดียว ได้ 15 คน
    planFromDescription: Boolean(jobDesc),
  };
}

const CONTACT_LINE = /(https?:\/\/|www\.|line\s*(id)?\s*[:：@]|@\w|โทร|ติดต่อ|สมัคร(งาน)?(ได้)?ที่|inbox|ทักแชท|\b0\d[\d\s-]{7,11}\d\b)/iu;

/**
 * เนื้องานสำหรับค้นหาจากคำขอ Jarvis: แคปชั่นของคำสั่งโพสต์ใบเดียวกัน (ตัดบรรทัดเบอร์/ลิงก์/ช่องทางสมัคร)
 * แล้วต่อด้วยช่องข้อมูลที่แคปชั่นยังไม่มี. ไม่มีแคปชั่นก็ประกอบจากช่องข้อมูลอย่างเดียว.
 */
export function jobDescriptionFromJarvis({ caption = '', snapshot = {} } = {}) {
  const lines = String(caption ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !CONTACT_LINE.test(line));
  const body = lines.join('\n');
  const has = (value) => body.includes(clean(value));
  const extras = [];
  const field = (label, ...keys) => {
    const value = snapshotText(snapshot, ...keys);
    if (value && !has(value)) extras.push(`${label}: ${value}`);
  };
  field('ตำแหน่ง', 'position', 'request_name', 'title');
  field('หน้าที่', 'job_description', 'job_detail', 'duties', 'responsibilities', 'detail');
  field('สถานที่ทำงาน', 'location', 'province');
  field('รายได้', 'income', 'salary');
  field('เวลางาน', 'work_schedule');
  field('เพศ', 'gender');
  const ageMin = snapshotText(snapshot, 'age_min', 'min_age');
  const ageMax = snapshotText(snapshot, 'age_max', 'max_age');
  if ((ageMin || ageMax) && !/อายุ/u.test(body)) extras.push(`อายุ: ${[ageMin, ageMax].filter(Boolean).join('-')} ปี`);
  field('คุณสมบัติ', 'qualifications', 'requirements');
  return [body, ...extras].filter(Boolean).join('\n').slice(0, 2000).trim();
}

/**
 * Criteria keys the JobBKK worker already reads:
 * position, keyword, industry, province, education, gender, salaryMin/Max, ageMin/Max.
 */
export function buildScrapeCriteria({
  snapshot = {},
  overrides = {},
  erpTitle = '',
  erpProvince = '',
  descriptionFallback = '',
} = {}) {
  const rawPosition = pickOverrideOrSnapshot(overrides, 'position', snapshot, 'position') || clean(erpTitle);
  const position = isHeadcountOnlyTitle(rawPosition) ? '' : rawPosition;
  const provinceRaw = pickOverrideOrSnapshot(overrides, 'province', snapshot, 'location', 'province') || clean(erpProvince);
  // Unwrap "สมุทรปราการ" / reject bare quotes so JobBKK never gets a `"` tag.
  const province = (() => {
    let text = clean(provinceRaw);
    const wrapped = text.match(/^["'](.+)["']$/u);
    if (wrapped) text = clean(wrapped[1]);
    text = text.replace(/^["']+|["']+$/g, '').trim();
    if (!text || /^["'\\.\-_/]+$/.test(text) || !/[ก-๙]/.test(text)) return '';
    return text;
  })();
  const keyword = pickOverrideOrSnapshot(overrides, 'keyword', snapshot, 'keyword', 'keywords');
  const industry = pickOverrideOrSnapshot(overrides, 'industry', snapshot, 'industry', 'occupation', 'job_types', 'jobTypes');
  const jobDescription = pickOverrideOrSnapshot(
    overrides,
    'job_description',
    snapshot,
    'job_description',
    'job_detail',
    'duties',
    'responsibilities',
    'detail',
  ) || clean(descriptionFallback);
  const gender = normalizeScrapeGender(pickOverrideOrSnapshot(overrides, 'gender', snapshot, 'gender'));
  const education = normalizeScrapeEducation(pickOverrideOrSnapshot(overrides, 'education', snapshot, 'education', 'degree', 'edu'));

  const fromSnap = parseSalaryBounds(snapshot);
  const formSalaryMin = overrides?.salaryMin !== undefined && overrides?.salaryMin !== null
    ? digits(overrides.salaryMin)
    : fromSnap.salaryMin;
  const formSalaryMax = overrides?.salaryMax !== undefined && overrides?.salaryMax !== null
    ? digits(overrides.salaryMax)
    : fromSnap.salaryMax;
  const salaryMin = formSalaryMin;
  const salaryMax = formSalaryMax;

  const ageMinRaw = pickOverrideOrSnapshot(overrides, 'ageMin', snapshot, 'age_min', 'min_age', 'ageMin');
  const ageMaxRaw = pickOverrideOrSnapshot(overrides, 'ageMax', snapshot, 'age_max', 'max_age', 'ageMax');
  const ageNumber = (value) => Number.parseInt(String(value).replace(/[^\d]/g, ''), 10);
  const minAge = ageMinRaw ? ageNumber(ageMinRaw) : NaN;
  const maxAge = ageMaxRaw ? ageNumber(ageMaxRaw) : NaN;

  const criteria = {};
  if (position) criteria.position = position;
  if (keyword) criteria.keyword = keyword;
  if (jobDescription) criteria.job_description = jobDescription;
  if (industry) criteria.industry = industry;
  if (province) criteria.province = province;
  if (education) criteria.education = education;
  if (gender) criteria.gender = gender;
  if (salaryMin) criteria.salaryMin = salaryMin;
  if (salaryMax) criteria.salaryMax = salaryMax;
  if (Number.isFinite(minAge)) criteria.ageMin = String(minAge);
  if (Number.isFinite(maxAge)) criteria.ageMax = String(maxAge);
  return criteria;
}

/**
 * กติกาใบขอ Scrap ที่ผิดเพราะใบขอเอง — สั่งไม่ได้ตั้งแต่แรก (เจ้าของ 4 พ.ย. 2569:
 * "ถ้าไม่ผ่านเพราะใบขอ ให้เขาสั่งมาไม่ได้แต่แรกเลย") · Jarvis อ่านชุดเดียวกันจาก /options (scrape_rules)
 * - ชื่อตำแหน่งกว้างเกิน: "ช่าง" ค้นจริง 14 รอบได้ 0 ทุกรอบ (JobBKK ไม่รับเป็นตำแหน่ง)
 * - ช่วงอายุแคบเกิน: "20–20 ปี" เจอในใบจริง
 */
export const SCRAPE_RULES = Object.freeze({
  too_generic_titles: Object.freeze(['ช่าง', 'พนักงาน', 'เจ้าหน้าที่', 'ผู้ช่วย']),
  min_age_span: 2,
  age_min: 15,
  age_max: 80,
});

/**
 * ปัญหาของใบขอที่ทำให้ค้นไม่ได้ (ว่าง = สั่งได้) — คำบนจอสำหรับคนสั่ง
 * ชื่อตำแหน่งกว้าง (ช่าง · พนักงาน …) ตีกลับเฉพาะใบที่ไม่มีเนื้องาน — ใบที่มีเนื้องานวางแผนคำค้นจากเนื้องานอยู่แล้ว
 * (`plan_from_description`) ชื่อตำแหน่งเป็นแค่หมวดงาน เนื้องานบอกว่าต้องหาใคร ระดับไหน
 * (เจ้าของ 25 พ.ย. 2569: "เราสนใจตำแหน่งแค่รู้ว่ามันคืองานอะไร เช่น ช่าง แต่เนื้องานบอก ผู้คุมหัวหน้าช่าง … ก็ต้องหาระดับพวกหัวหน้า"
 *  — LAM6909001 ตำแหน่ง "ช่าง" มีเนื้องานซ่อมบำรุงอาคาร ไฟฟ้า ประปา แอร์ ครบ แต่โดนตีกลับ 5 รอบ)
 */
export function scrapeRequestProblems(criteria = {}) {
  const problems = [];
  const position = clean(criteria.position);
  const fromDescription = Boolean(clean(criteria.job_description)) && criteria.plan_from_description === true;
  if (position && !fromDescription && SCRAPE_RULES.too_generic_titles.includes(position)) {
    problems.push(position === 'ช่าง'
      ? 'ชื่อตำแหน่ง "ช่าง" กว้างเกินไป เว็บหางานไม่รับ ใส่ให้ชัด เช่น ช่างไฟฟ้า ช่างอาคาร ช่างแอร์'
      : `ชื่อตำแหน่ง "${position}" กว้างเกินไป เว็บหางานไม่รับ ใส่ชื่อตำแหน่งเต็ม`);
  }
  const minAge = criteria.ageMin ? Number.parseInt(criteria.ageMin, 10) : NaN;
  const maxAge = criteria.ageMax ? Number.parseInt(criteria.ageMax, 10) : NaN;
  const outOfRange = (n) => !Number.isFinite(n) || n < SCRAPE_RULES.age_min || n > SCRAPE_RULES.age_max;
  if ((criteria.ageMin && outOfRange(minAge)) || (criteria.ageMax && outOfRange(maxAge))) {
    problems.push(`ช่วงอายุต้องอยู่ระหว่าง ${SCRAPE_RULES.age_min}–${SCRAPE_RULES.age_max} ปี`);
  } else if (Number.isFinite(minAge) && Number.isFinite(maxAge)) {
    if (minAge > maxAge) problems.push(`อายุต่ำสุด ${minAge} ปี มากกว่าอายุสูงสุด ${maxAge} ปี`);
    else if (maxAge - minAge < SCRAPE_RULES.min_age_span) {
      problems.push(`ช่วงอายุ ${minAge}–${maxAge} ปี แคบเกินไป ต้องห่างกันอย่างน้อย ${SCRAPE_RULES.min_age_span} ปี`);
    }
  }
  return problems;
}

export function assertAgeRange(criteria) {
  const minAge = criteria.ageMin ? Number.parseInt(criteria.ageMin, 10) : NaN;
  const maxAge = criteria.ageMax ? Number.parseInt(criteria.ageMax, 10) : NaN;
  if ((criteria.ageMin && (!Number.isFinite(minAge) || minAge < 15 || minAge > 80))
      || (criteria.ageMax && (!Number.isFinite(maxAge) || maxAge < 15 || maxAge > 80))) {
    throw new Error('ช่วงอายุต้องอยู่ระหว่าง 15–80 ปี');
  }
  if (Number.isFinite(minAge) && Number.isFinite(maxAge) && minAge > maxAge) {
    throw new Error('อายุต่ำสุดต้องไม่มากกว่าอายุสูงสุด');
  }
}

/**
 * Fill empty snapshot fields from ERP staging / jobs row.
 * Existing So Recruit values win. job_family is never copied into industry.
 */
const SNAPSHOT_ALIASES = {
  position: ['position', 'request_name', 'staff_title_name', 'job_description_name', 'title'],
  location: ['location', 'location_address', 'work_addr', 'site_name', 'province'],
  income: ['income', 'salary'],
  qty: ['qty', 'request_qty'],
  work_schedule: ['work_schedule', 'work_time', 'work_hours', 'worktime'],
  gender: ['gender', 'sex'],
  age_min: ['age_min', 'min_age', 'ageMin'],
  age_max: ['age_max', 'max_age', 'ageMax'],
  education: ['education', 'degree', 'edu'],
  unit_name: ['unit_name'],
  note: ['note'],
  keyword: ['keyword', 'keywords'],
  industry: ['industry', 'occupation', 'job_types', 'jobTypes'],
  job_description: ['job_description', 'job_detail', 'duties', 'responsibilities', 'detail'],
};

export function hydrateJobSnapshot(snapshot = {}, ...sources) {
  const bags = [snapshot, ...sources].filter((bag) => bag && typeof bag === 'object');
  const merged = { ...snapshot };
  for (const [key, aliases] of Object.entries(SNAPSHOT_ALIASES)) {
    if (clean(merged[key])) continue;
    for (const bag of bags) {
      const value = snapshotText(bag, ...aliases);
      if (value) {
        merged[key] = value;
        break;
      }
    }
  }
  return merged;
}

/** Prefill Orchestrator "แผนการค้น" selects without inventing missing fields. */
export function prefillScrapePlan(snapshot = {}, extras = {}) {
  const salary = parseSalaryBounds(snapshot);
  const gender = normalizeScrapeGender(snapshotText(snapshot, 'gender')) || 'ไม่ระบุ';
  const education = normalizeScrapeEducation(snapshotText(snapshot, 'education', 'degree', 'edu')) || 'ไม่ระบุ';
  return {
    position: (() => {
      const title = snapshotText(snapshot, 'position') || clean(extras.position);
      return isHeadcountOnlyTitle(title) ? '' : title;
    })(),
    location: snapshotText(snapshot, 'location', 'province') || clean(extras.location),
    income: snapshotText(snapshot, 'income'),
    qty: snapshotText(snapshot, 'qty') || clean(extras.qty),
    work_schedule: snapshotText(snapshot, 'work_schedule'),
    gender,
    age_min: snapshotText(snapshot, 'age_min', 'min_age', 'ageMin'),
    age_max: snapshotText(snapshot, 'age_max', 'max_age', 'ageMax'),
    unit_name: snapshotText(snapshot, 'unit_name'),
    note: snapshotText(snapshot, 'note'),
    keyword: snapshotText(snapshot, 'keyword', 'keywords'),
    industry: snapshotText(snapshot, 'industry', 'occupation', 'job_types', 'jobTypes'),
    education,
    salary_min: salary.salaryMin,
    salary_max: salary.salaryMax,
  };
}
