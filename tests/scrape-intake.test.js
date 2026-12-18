import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAgeRange,
  buildScrapeCriteria,
  hydrateJobSnapshot,
  isHeadcountOnlyTitle,
  jobDescriptionFromJarvis,
  keywordGroundedInDescription,
  normalizeScrapeEducation,
  normalizeScrapeGender,
  parseSalaryBounds,
  prefillScrapePlan,
  resolveSearchIdentityFromDescription,
} from '../web/lib/scrape-intake.js';
import { planTalentNormalFilters } from '../src/providers/jobbkk/talent-filter-plan.js';

test('ERP open gender codes are omitted, not stored as ไม่ระบุ', () => {
  assert.equal(normalizeScrapeGender('O'), '');
  assert.equal(normalizeScrapeGender('all'), '');
  assert.equal(normalizeScrapeGender('ไม่ระบุ'), '');
  assert.equal(normalizeScrapeGender('ชาย/หญิง'), '');
  assert.equal(normalizeScrapeGender('M'), 'ชาย');
  assert.equal(normalizeScrapeGender('เพศหญิง'), 'หญิง');
});

test('education aliases map to JobBKK labels and unknown text is skipped', () => {
  assert.equal(normalizeScrapeEducation('ป.ตรี'), 'ปริญญาตรี');
  assert.equal(normalizeScrapeEducation('ปริญญาตรี'), 'ปริญญาตรี');
  assert.equal(normalizeScrapeEducation('ไม่ระบุ'), '');
  assert.equal(normalizeScrapeEducation('จบอะไรก็ได้'), '');
});

test('salary comes from explicit bounds or a simple income figure, not mixed prose', () => {
  assert.deepEqual(parseSalaryBounds({ salary_min: '20,000', salary_max: '25000' }), {
    salaryMin: '20000',
    salaryMax: '25000',
  });
  // 3 พ.ย. 2569: รายได้ของงานเป็นแค่ข้อมูล ไม่ใช่เพดานที่ผู้สมัครขอได้ (คนขับรถกรุงเทพตกเพราะเงินเดือน 48/49 คน)
  assert.deepEqual(parseSalaryBounds({ income: '19500' }), {
    salaryMin: '',
    salaryMax: '',
  });
  assert.deepEqual(parseSalaryBounds({ income: '15,000 บาท/เดือน' }), {
    salaryMin: '',
    salaryMax: '',
  });
  assert.deepEqual(parseSalaryBounds({ income: 'ไม่เกิน 15,000 บาท' }), {
    salaryMin: '',
    salaryMax: '15000',
  });
  assert.deepEqual(parseSalaryBounds({ income: '15,000 ขึ้นไป' }), {
    salaryMin: '15000',
    salaryMax: '',
  });
  assert.deepEqual(parseSalaryBounds({ income: '25,000+' }), {
    salaryMin: '25000',
    salaryMax: '',
  });
  // ช่วงรายได้ของงานก็เป็นข้อมูลเหมือนกัน ไม่ใช่กรอบที่คัดคน
  assert.deepEqual(parseSalaryBounds({ income: '20000-25000' }), {
    salaryMin: '',
    salaryMax: '',
  });
  assert.deepEqual(parseSalaryBounds({ income: 'เงินเดือน 12,000 + ค่าเที่ยว 3,000 บาท' }), {
    salaryMin: '',
    salaryMax: '',
  });
});

test('province with wrapping quotes is unwrapped; bare quote is dropped', () => {
  const quoted = buildScrapeCriteria({
    snapshot: { location: '"สมุทรปราการ"' },
  });
  assert.equal(quoted.province, 'สมุทรปราการ');
  const junk = buildScrapeCriteria({
    snapshot: { location: '"' },
  });
  assert.equal(junk.province, undefined);
});

test('criteria keeps operator overrides and skips empty snapshot fields', () => {
  const criteria = buildScrapeCriteria({
    snapshot: {
      position: 'พนักงานขาย',
      location: 'สมุทรปราการ',
      gender: 'O',
      education: '',
      job_family: 'Sales',
      income: '25000',
      age_min: '25',
      age_max: '45',
    },
    overrides: {
      keyword: 'ขาย',
      industry: 'การขาย',
      education: 'ปริญญาตรี',
    },
    erpTitle: 'พนักงานขาย',
    erpProvince: 'สมุทรปราการ',
  });
  assert.deepEqual(criteria, {
    position: 'พนักงานขาย',
    keyword: 'ขาย',
    industry: 'การขาย',
    province: 'สมุทรปราการ',
    education: 'ปริญญาตรี',
    ageMin: '25',
    ageMax: '45',
  });
  assert.equal('gender' in criteria, false);
  assert.equal('job_family' in criteria, false);
});

test('operator ไม่ระบุ wins over a snapshot gender code', () => {
  const criteria = buildScrapeCriteria({
    snapshot: { position: 'พนักงานขาย', gender: 'M' },
    overrides: { gender: 'ไม่ระบุ' },
  });
  assert.equal(criteria.gender, undefined);
  assert.equal('gender' in criteria, false);
});

test('cleared salary override does not fall back to snapshot income', () => {
  const criteria = buildScrapeCriteria({
    snapshot: { position: 'พนักงานขาย', income: '25000+' },
    overrides: { salaryMin: '', salaryMax: '' },
  });
  assert.equal('salaryMin' in criteria, false);
  assert.equal('salaryMax' in criteria, false);
});

test('job_family is not copied into industry', () => {
  const criteria = buildScrapeCriteria({
    snapshot: { position: 'พนักงานขับรถ', job_family: 'Labor Contract - Driver' },
  });
  assert.equal(criteria.position, 'พนักงานขับรถ');
  assert.equal('industry' in criteria, false);
});

test('orchestrator prefill shows ไม่ระบุ instead of ERP O, without inventing keyword', () => {
  const plan = prefillScrapePlan({
    position: 'เจ้าหน้าที่ IT',
    location: 'นนทบุรี',
    gender: 'O',
    income: '30000',
    qty: '5',
  });
  assert.equal(plan.gender, 'ไม่ระบุ');
  assert.equal(plan.education, 'ไม่ระบุ');
  assert.equal(plan.keyword, '');
  assert.equal(plan.industry, '');
  assert.equal(plan.salary_min, '');
  assert.equal(plan.salary_max, '');
});

test('intake criteria is what Talent Normal Search actually applies', () => {
  const criteria = buildScrapeCriteria({
    snapshot: {
      position: 'เจ้าหน้าที่ IT',
      location: 'สมุทรปราการ',
      keyword: 'ขาย',
      industry: 'การขาย',
      education: 'ปริญญาตรี',
      income: 'ไม่เกิน 25000',
      age_min: '25',
    },
    overrides: { gender: 'ไม่ระบุ' },
  });
  const plan = planTalentNormalFilters(criteria);
  assert.deepEqual(plan.map((step) => step.field), [
    'position', 'keyword', 'jobTypes', 'province', 'education', 'salary', 'age',
  ]);
  // รายได้เฉย ๆ ไม่ใส่ช่องเงินเดือนบนเว็บ (3 พ.ย. 2569)
  const plain = planTalentNormalFilters(buildScrapeCriteria({
    snapshot: { position: 'เจ้าหน้าที่ IT', location: 'สมุทรปราการ', income: '25000' },
    overrides: {},
  }));
  assert.equal(plain.some((step) => step.field === 'salary'), false);
});

test('hydrate fills empty snapshot fields from ERP/jobs without inventing or overwriting', () => {
  const hydrated = hydrateJobSnapshot(
    { position: 'พนักงานขาย', gender: 'O', job_family: 'Sales' },
    { request_name: 'ไม่ใช้ชื่อนี้', work_addr: 'สมุทรปราการ', request_qty: 4, income: '25000' },
    { staff_title_name: 'เจ้าหน้าที่', education: 'ปริญญาตรี', work_schedule: 'จ-ศ 08.00-17.00', job_family: 'ไม่ใช่ประเภทงาน' },
  );
  assert.equal(hydrated.position, 'พนักงานขาย');
  assert.equal(hydrated.location, 'สมุทรปราการ');
  assert.equal(hydrated.qty, '4');
  assert.equal(hydrated.income, '25000');
  assert.equal(hydrated.education, 'ปริญญาตรี');
  assert.equal(hydrated.work_schedule, 'จ-ศ 08.00-17.00');
  assert.equal(hydrated.gender, 'O');
  assert.equal(hydrated.industry, undefined);
  assert.equal(hydrated.keyword, undefined);
});

test('age range is rejected when inverted', () => {
  assert.throws(() => assertAgeRange({ ageMin: '45', ageMax: '25' }), /อายุต่ำสุด/);
  assert.doesNotThrow(() => assertAgeRange({ ageMin: '25', ageMax: '45' }));
});

test('ERP title ที่เป็นแค่จำนวนอัตราไม่ถูกใช้เป็นคำค้น', () => {
  assert.equal(isHeadcountOnlyTitle('1 อัตรา'), true);
  assert.equal(isHeadcountOnlyTitle('10อัตรา'), true);
  assert.equal(isHeadcountOnlyTitle('พนักงาน 1 อัตรา'), false);
  const criteria = buildScrapeCriteria({
    snapshot: {
      keyword: 'ไฟฟ้า',
      job_description: 'ตรวจสอบ ซ่อมแซม แก้ไขปรับปรุง ระบบสุขาภิบาล',
    },
    erpTitle: '1 อัตรา',
    erpProvince: 'กรุงเทพมหานคร',
  });
  assert.equal('position' in criteria, false);
  assert.equal(criteria.keyword, 'ไฟฟ้า');
  assert.equal(criteria.job_description, 'ตรวจสอบ ซ่อมแซม แก้ไขปรับปรุง ระบบสุขาภิบาล');
  assert.equal(criteria.province, 'กรุงเทพมหานคร');
  const plan = prefillScrapePlan({
    position: '1 อัตรา',
    job_description: 'ตรวจสอบ ซ่อมแซม แก้ไขปรับปรุง ระบบสุขาภิบาล',
  });
  assert.equal(plan.position, '');
});

test('keyword ไฟฟ้า ไม่ grounded ในเนื้องานสุขาภิบาล แต่ช่างไฟฟ้า grounded ในงานไฟ', () => {
  assert.equal(
    keywordGroundedInDescription('ไฟฟ้า', 'ตรวจสอบ ซ่อมแซม แก้ไขปรับปรุง ระบบสุขาภิบาล'),
    false,
  );
  assert.equal(
    keywordGroundedInDescription('ช่างไฟฟ้า', 'ซ่อมระบบไฟฟ้าและวงจร'),
    true,
  );
});

test('มีเนื้องานสุขาภิบาลแล้วคำค้นไฟฟ้าไม่ตรง ต้องวางแผนจากเนื้องาน', () => {
  const identity = resolveSearchIdentityFromDescription({
    position: '1 อัตรา',
    keyword: 'ไฟฟ้า',
    job_description: 'ตรวจสอบ ซ่อมแซม แก้ไขปรับปรุง ระบบสุขาภิบาล',
  });
  assert.equal(identity.searchTitle, '');
  assert.equal(identity.grounded, false);
  assert.equal(identity.planFromDescription, true);
});

test('มีเนื้องานแล้วแปลงเนื้องานเสมอ แม้ชื่อตำแหน่งอยู่ในเนื้องาน (ชื่อตำแหน่งยังเก็บไว้เป็นคำค้น)', () => {
  const identity = resolveSearchIdentityFromDescription({
    position: 'ช่างไฟฟ้า',
    keyword: 'ไฟฟ้า',
    job_description: 'ตรวจซ่อมระบบไฟฟ้าในอาคาร',
  });
  assert.equal(identity.searchTitle, 'ช่างไฟฟ้า');
  assert.equal(identity.grounded, true);
  assert.equal(identity.planFromDescription, true);
});

test('hydrate copies duties into job_description without inventing filters', () => {
  const hydrated = hydrateJobSnapshot(
    { position: '1 อัตรา' },
    { detail: 'ตรวจสอบ ซ่อมแซม แก้ไขปรับปรุง ระบบสุขาภิบาล' },
  );
  assert.equal(hydrated.job_description, 'ตรวจสอบ ซ่อมแซม แก้ไขปรับปรุง ระบบสุขาภิบาล');
});

test('jobDescriptionFromJarvis: caption without phone/link lines plus missing fields', () => {
  const desc = jobDescriptionFromJarvis({
    caption: 'รับสมัครพนักงานขับรถ Valet parking ประจำปทุมวัน\nเงินเดือน 13,000\nโทร 0901978522 (คุณแบงค์)\nหรือสมัครงานได้ที่ : https://jarvis.example/apply/p/x\nอายุ 25–45 ปี',
    snapshot: { position: 'พนักงาน', location: 'กรุงเทพมหานคร', income: '13,000', work_schedule: 'จันทร์-ศุกร์ 10:00-22:00', age_min: 25, age_max: 45 },
  });
  assert.match(desc, /Valet parking/);
  assert.doesNotMatch(desc, /0901978522|https?:|สมัครงานได้ที่/);
  assert.match(desc, /สถานที่ทำงาน: กรุงเทพมหานคร/);
  assert.match(desc, /เวลางาน: จันทร์-ศุกร์/);
  // already in the caption → not repeated
  assert.doesNotMatch(desc, /รายได้: 13,000/);
  assert.doesNotMatch(desc, /อายุ: 25-45/);
});

test('jobDescriptionFromJarvis: fields only when there is no caption', () => {
  const desc = jobDescriptionFromJarvis({ snapshot: { position: 'แม่บ้าน', location: 'นนทบุรี', age_min: 30, age_max: 50 } });
  assert.equal(desc, 'ตำแหน่ง: แม่บ้าน\nสถานที่ทำงาน: นนทบุรี\nอายุ: 30-50 ปี');
});

test('plan_from_description forces planning even when the position is grounded', () => {
  const job_description = 'รับสมัครพนักงานขับรถ Valet parking';
  assert.equal(resolveSearchIdentityFromDescription({ position: 'พนักงาน', job_description }).planFromDescription, true);
  assert.equal(resolveSearchIdentityFromDescription({ position: 'พนักงาน', job_description, plan_from_description: true }).planFromDescription, true);
  assert.equal(resolveSearchIdentityFromDescription({ position: 'พนักงาน', plan_from_description: true }).planFromDescription, false);
});

test('buildScrapeCriteria uses the description fallback only when the snapshot has none', () => {
  assert.equal(buildScrapeCriteria({ snapshot: { position: 'ช่าง' }, descriptionFallback: 'งานซ่อมบำรุง' }).job_description, 'งานซ่อมบำรุง');
  assert.equal(buildScrapeCriteria({ snapshot: { position: 'ช่าง', job_description: 'งานไฟฟ้า' }, descriptionFallback: 'งานซ่อมบำรุง' }).job_description, 'งานไฟฟ้า');
});

// เจ้าของ 4 พ.ย. 2569: ใบที่ผิดเพราะตัวใบขอเอง ต้องสั่งไม่ได้ตั้งแต่แรก
test('ใบขอ Scrap ที่ตำแหน่งกว้างเกินหรืออายุใช้ไม่ได้ สั่งไม่ได้ พร้อมบอกเหตุ', async () => {
  const { scrapeRequestProblems, SCRAPE_RULES } = await import('../web/lib/scrape-intake.js');
  assert.deepEqual(scrapeRequestProblems({ position: 'ช่าง', ageMin: '20', ageMax: '20' }), [
    'ชื่อตำแหน่ง "ช่าง" กว้างเกินไป เว็บหางานไม่รับ ใส่ให้ชัด เช่น ช่างไฟฟ้า ช่างอาคาร ช่างแอร์',
    'ช่วงอายุ 20–20 ปี แคบเกินไป ต้องห่างกันอย่างน้อย 2 ปี',
  ]);
  assert.deepEqual(scrapeRequestProblems({ position: 'เจ้าหน้าที่' }), ['ชื่อตำแหน่ง "เจ้าหน้าที่" กว้างเกินไป เว็บหางานไม่รับ ใส่ชื่อตำแหน่งเต็ม']);
  assert.deepEqual(scrapeRequestProblems({ ageMin: '45', ageMax: '25' }), ['อายุต่ำสุด 45 ปี มากกว่าอายุสูงสุด 25 ปี']);
  assert.deepEqual(scrapeRequestProblems({ ageMin: '10', ageMax: '40' }), ['ช่วงอายุต้องอยู่ระหว่าง 15–80 ปี']);
  // ใบปกติสั่งได้
  assert.deepEqual(scrapeRequestProblems({ position: 'ช่างอาคาร', ageMin: '23', ageMax: '48' }), []);
  assert.deepEqual(scrapeRequestProblems({ position: 'พนักงานขับรถ', ageMin: '25' }), []);
  assert.deepEqual(scrapeRequestProblems({}), []);
  assert.ok(SCRAPE_RULES.too_generic_titles.includes('ช่าง'));
});

// เจ้าของ 25 พ.ย. 2569: ตำแหน่งบอกแค่หมวดงาน — มีเนื้องานแล้ววางแผนคำค้นจากเนื้องาน ไม่ตีกลับ (LAM6909001 โดนตีกลับ 5 รอบ)
test('ตำแหน่งกว้างแต่มีเนื้องาน + วางแผนจากเนื้องาน = สั่งได้ · ไม่มีเนื้องาน = ยังตีกลับ', async () => {
  const { scrapeRequestProblems } = await import('../web/lib/scrape-intake.js');
  const job_description = 'ดูแล แก้ไข ซ่อม ตรวจสอบ อุปกรณ์ในห้องพักแขกและส่วนกลาง ระบบไฟฟ้า ประปา เครื่องปรับอากาศ';
  assert.deepEqual(scrapeRequestProblems({ position: 'ช่าง', job_description, plan_from_description: true, ageMin: '22', ageMax: '45' }), []);
  // มีเนื้องานแต่ไม่ได้ตั้งให้วางแผนจากเนื้องาน = ค้นด้วยชื่อตำแหน่ง ⇒ ยังตีกลับ
  assert.equal(scrapeRequestProblems({ position: 'ช่าง', job_description }).length, 1);
  assert.equal(scrapeRequestProblems({ position: 'ช่าง', job_description: '  ', plan_from_description: true }).length, 1);
  // อายุใช้ไม่ได้ยังตีกลับแม้มีเนื้องาน
  assert.deepEqual(scrapeRequestProblems({ position: 'ช่าง', job_description, plan_from_description: true, ageMin: '20', ageMax: '20' }), [
    'ช่วงอายุ 20–20 ปี แคบเกินไป ต้องห่างกันอย่างน้อย 2 ปี',
  ]);
});
