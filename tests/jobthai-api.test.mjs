import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ageFromBirthDate,
  buildSearchVariables,
  contactsFrom,
  creditStatus,
  creditStopReason,
  enrichContacts,
  externalId,
  fetchResumeHtml,
  genderId,
  isApiPayload,
  parseResumeJson,
  provinceCode,
  resumeDetailUrl,
} from '../src/providers/jobthai/api.js';
import { jobthaiProvider } from '../src/providers/jobthai/index.js';

const NOW = new Date('2026-12-21T05:00:00Z');

test('ตัวกรองหน้าค้นใหม่: คำค้น จังหวัด อายุ เพศ วันอัปเดต (ค่าที่หน้าเว็บส่งจริง 21 ธ.ค. 2569)', () => {
  const v = buildSearchVariables({
    position: 'แม่บ้าน', province: 'สมุทรปราการ', ageMin: '27', ageMax: '48', gender: 'หญิง', updatedWithinDays: 7,
  }, { now: NOW });
  assert.deepEqual(v.filter, {
    keywords: 'แม่บ้าน',
    keywordOption: { field: 'all', operator: 'and' },
    genderID: 2,
    ageRange: { min: 27, max: 48 },
    location: { code: '59', type: 'province' },
    searchType: 'all',
    lastUpdate: { startDate: '2026-12-14', endDate: '2026-12-21' },
  });
  assert.deepEqual(v.orderBy, { field: 'lastUpdate', sort: 'desc' });
  assert.deepEqual(v.pagination, { limit: 20, page: 1 });
});

test('ตัวกรอง: วันที่เริ่มอัปเดตแบบระบุวัน · ไม่มีเงื่อนไขอื่น = ไม่ส่งช่องนั้น', () => {
  const v = buildSearchVariables({ position: 'พนักงานขับรถ', updatedSince: '2026-12-01' }, { page: 3, now: NOW });
  assert.deepEqual(v.filter.lastUpdate, { startDate: '2026-12-01', endDate: '2026-12-21' });
  assert.equal(v.filter.genderID, undefined);
  assert.equal(v.filter.ageRange, undefined);
  assert.equal(v.filter.location, undefined);
  assert.equal(v.pagination.page, 3);
  // ไม่ระบุช่วงอัปเดต = 30 วันล่าสุด
  assert.equal(buildSearchVariables({}, { now: NOW }).filter.lastUpdate.startDate, '2026-11-21');
});

test('รหัสจังหวัด เพศ', () => {
  assert.equal(provinceCode('กรุงเทพมหานคร'), '01');
  assert.equal(provinceCode('กทม.'), '01');
  assert.equal(provinceCode('ไม่มีจังหวัดนี้'), '');
  assert.equal(genderId('ชาย'), 1);
  assert.equal(genderId('F'), 2);
  assert.equal(genderId(''), null);
});

test('ลิงก์ประวัติหน้าใหม่ และเลขประวัติจากลิงก์ใหม่/เก่า', () => {
  assert.equal(externalId(resumeDetailUrl('8123456')), '8123456');
  assert.equal(externalId('https://www3.jobthai.com/resume/0,7123456.html'), '7123456');
  assert.equal(jobthaiProvider.externalId(jobthaiProvider.resumeDetailUrl('9000001')), '9000001');
});

test('อายุจากวันเกิด (ค.ศ./พ.ศ.)', () => {
  assert.equal(ageFromBirthDate('1998-12-25T00:00:00.000Z', NOW), 27);
  assert.equal(ageFromBirthDate('1998-12-01', NOW), 28);
  assert.equal(ageFromBirthDate('2541-12-01', NOW), 28);
  assert.ok(Number.isNaN(ageFromBirthDate('', NOW)));
});

// ข้อมูลสมมติ หน้าตาเหมือนคำตอบของ JobThai
const resume = (over = {}) => ({
  _id: 9000001,
  secret: { tel: false, email: false, photo: false, mobile: false, address: false, lastName: false, firstName: false, lineID: false },
  firstName: 'สมหญิง',
  lastName: 'ทดสอบดี',
  gender: { id: 2, name: 'หญิง', code: 'F' },
  birthDate: '1995-03-10T00:00:00.000Z',
  address: {
    label: '',
    province: { id: 59, name: 'สมุทรปราการ', code: '59' },
    district: { id: 1, name: 'เมืองสมุทรปราการ', code: '5901' },
    subDistrict: { id: 2, name: 'ปากน้ำ', code: '590101' },
  },
  preferredPosition: ['แม่บ้าน', 'พนักงานทำความสะอาด'],
  workplace: ['สมุทรปราการ'],
  salary: '15,000',
  jobContract: { fullTime: true, partTime: false, freelance: false, intern: false },
  graduation: [{ school: 'โรงเรียนตัวอย่างวิทยา', degree: 'มัธยมศึกษาตอนปลาย', fieldName: 'สายสามัญ', GPA: '2.80', graduatedYear: '2556', isStudying: false, educationLevel: { id: 5, name: 'ม.6', code: '5' } }],
  workingExperience: [{
    companyName: 'บริษัท ตัวอย่าง จำกัด', jobPosition: 'แม่บ้านประจำอาคาร', salary: '12,000',
    startDate: '2022-01-01T00:00:00.000Z', endDate: null, present: true,
    jobResponsibility: 'ทำความสะอาดห้องประชุม และพื้นที่ส่วนกลาง',
  }],
  training: [{ courseName: 'การใช้น้ำยาทำความสะอาด', instituteName: 'ศูนย์ฝึกตัวอย่าง' }],
  languageSkill: [{ language: { name: 'ไทย' }, speakLevel: { name: 'ดีมาก' } }],
  driving: { motorcycle: true },
  hasVehicle: { motorcycle: true },
  ability: 'รีดผ้า',
  photo: 'abcdef0123456789abcdef0123456789abcdef01',
  mobileNumber: '08x-xxx-xxxx',
  tel: '',
  email: 'xxxx@xxxx.com',
  lineID: '',
  ...over,
});
const payload = (r, view = { hasUsedRVC: false }) => JSON.stringify({ jobthaiApi: 1, id: '9000001', resume: r, view });

test('แปลงประวัติจาก API เป็นรูปเดิม ครบช่องที่ตัวคัดใช้ · ข้อมูลติดต่อที่ยังปิดไม่เก็บ', () => {
  const html = payload(resume());
  assert.ok(isApiPayload(html));
  const rec = parseResumeJson(html, { sourceUrl: resumeDetailUrl('9000001'), index: 1 }, NOW);
  assert.equal(rec.name, 'สมหญิง ทดสอบดี');
  assert.equal(rec.gender, 'หญิง');
  assert.equal(rec.age, '31');
  assert.equal(rec.province, 'สมุทรปราการ');
  assert.match(rec.address, /ปากน้ำ เมืองสมุทรปราการ สมุทรปราการ/);
  assert.equal(rec.desired_positions, 'แม่บ้าน, พนักงานทำความสะอาด');
  assert.equal(rec.job_type, 'งานประจำ');
  assert.equal(rec.education[0].institution, 'โรงเรียนตัวอย่างวิทยา');
  assert.equal(rec.work_experience[0].company, 'บริษัท ตัวอย่าง จำกัด');
  assert.match(rec.work_experience[0].period, /01\/2565 - ปัจจุบัน/);
  assert.equal(rec.phone, '');
  assert.equal(rec.email, '');
  assert.equal(rec.profile_image_url, 'https://www.jobthai.com/resume/9000001/image/abcdef0123456789abcdef0123456789abcdef01');
  assert.match(rec.raw_text, /ประวัติการทำงาน/);
  assert.match(rec.raw_text, /ทำความสะอาดห้องประชุม/);
  assert.doesNotMatch(rec.raw_text, /08x|@/);
  assert.equal(rec.jobthai_used_credit, false);
  assert.equal(rec.source, 'jobthai_api');
});

test('ผู้สมัครซ่อนชื่อ/รูป = ไม่มีชื่อ ไม่มีลิงก์รูป และติดป้ายซ่อนชื่อ', () => {
  const rec = parseResumeJson(payload(resume({
    secret: { firstName: true, lastName: true, photo: true }, firstName: 'xxxx', lastName: 'xxxx',
  })), { sourceUrl: 'x' }, NOW);
  assert.equal(rec.name, '');
  assert.equal(rec.name_hidden, true);
  assert.equal(rec.profile_image_url, '');
});

test('ตัวรันอ่านผ่าน provider ได้ (ประวัติจาก API ผ่าน finalize แล้วช่องหลักยังอยู่)', () => {
  const rec = jobthaiProvider.parseResumeHtml(payload(resume()), { sourceUrl: resumeDetailUrl('9000001'), index: 1 });
  assert.equal(rec.name, 'สมหญิง ทดสอบดี');
  assert.equal(rec.gender, 'หญิง');
  assert.equal(rec.work_experience.length, 1);
  assert.equal(rec.education.length, 1);
  assert.equal(rec.phone, '');
});

test('ข้อมูลติดต่อ: เก็บเฉพาะเบอร์มือถือจริง อีเมลจริง', () => {
  assert.deepEqual(contactsFrom({ mobileNumber: '081-234-5678', email: 'somying.t@mailtest.co', lineID: 'somying95' }),
    { phone: '0812345678', email: 'somying.t@mailtest.co', line_id: 'somying95' });
  assert.deepEqual(contactsFrom({ mobileNumber: '08x-xxx-xxxx', tel: '02-123-4567', email: 'xxxx@xxxx.com', lineID: 'xxxxx' }),
    { phone: '', email: '', line_id: '' });
});

test('เครดิต: เหลือ = เพดาน − ใช้ไป (แบบแถบบนหน้าเว็บ JobThai) · หยุดเมื่อถึงยอดกันไว้', () => {
  const s = creditStatus({ rvc: { countResumeViewCredit: 6012, totalMaxResumeViewCredit: 8000, resumeViewCreditStatus: 'NORMAL', isBanned: false }, notPaidStatus: null, companyExpiredAt: '2027-03-01' });
  assert.equal(s.remaining, 1988);
  assert.equal(s.max, 8000);
  assert.equal(s.expires_at, '2027-03-01');
  assert.equal(creditStopReason(s, 200), null);
  assert.match(creditStopReason({ ...s, remaining: 200 }, 200), /เหลือ 200 จาก 8000/);
  assert.match(creditStopReason(creditStatus({ rvc: { isBanned: true } }), 0), /ระงับ/);
  assert.match(creditStopReason(creditStatus({ rvc: { totalMaxResumeViewCredit: 100 }, notPaidStatus: 'ACCOUNT_EXPIRED' }), 0), /ACCOUNT_EXPIRED/);
  assert.equal(creditStopReason(creditStatus({ rvc: { resumeViewCreditStatus: 'UNLIMITED', countResumeViewCredit: 50000 } }), 200), null);
});

/** request ปลอม: จด operation ที่ยิง ตอบตามที่กำหนด */
function fakeRequest(answers) {
  const calls = [];
  return {
    calls,
    async get() {
      return { ok: () => true, status: () => 200, json: async () => ({ access_token: 'tok-test', user_type_id: 'company', expires_in: Date.now() + 3_600_000 }) };
    },
    async storageState() { return { cookies: [] }; },
    async post(_url, { data }) {
      calls.push(data.operationName);
      const body = answers[data.operationName]?.(data.variables) ?? { data: {} };
      return { ok: () => true, status: () => 200, json: async () => body };
    },
  };
}

const credit = (used) => ({ data: { getCompanyCreditAndPackageStatus: { rvc: { countResumeViewCredit: used, totalMaxResumeViewCredit: 8000, resumeViewCreditStatus: 'NORMAL', isBanned: false }, notPaidStatus: null } } });
const contacts = { data: { getResumeByIDAtCompanyResumeDetail: { data: { resume: { mobileNumber: '0898765432', email: 'demo.person@mailtest.co', lineID: '', tel: '' }, companyViewStatusInfo: { hasUsedRVC: true } } } } };

test('เปิดเบอร์คนใหม่: เช็กเครดิต → ใช้ 1 เครดิต → อ่านเบอร์', async () => {
  const req = fakeRequest({ GetCompanyCreditAndPackageStatus: () => credit(100), ClickRVC: () => ({ data: { useRVC: true } }), GetResumeByIDAtCompanyResumeDetail: () => contacts });
  const seen = [];
  const rec = await enrichContacts(req, '9000001', { name: 'สมหญิง ทดสอบดี', source: 'jobthai_api' }, { onJobthaiCredit: (s) => seen.push(s.remaining) });
  assert.deepEqual(req.calls, ['GetCompanyCreditAndPackageStatus', 'ClickRVC', 'GetResumeByIDAtCompanyResumeDetail']);
  assert.deepEqual(seen, [7900]);
  assert.equal(rec.phone, '0898765432');
  assert.equal(rec.email, 'demo.person@mailtest.co');
  assert.equal(rec.parse_status, 'success');
});

test('คนที่บริษัทเคยเปิดแล้ว: อ่านเบอร์ได้เลย ไม่ใช้เครดิต', async () => {
  const req = fakeRequest({ GetResumeByIDAtCompanyResumeDetail: () => contacts });
  const rec = await enrichContacts(req, '9000001', { name: 'สมหญิง ทดสอบดี', source: 'jobthai_api', jobthai_used_credit: true });
  assert.deepEqual(req.calls, ['GetResumeByIDAtCompanyResumeDetail']);
  assert.equal(rec.phone, '0898765432');
});

test('เครดิตถึงยอดกันไว้: ไม่ใช้เครดิต หยุดทั้งรอบ (stopRun)', async () => {
  const req = fakeRequest({ GetCompanyCreditAndPackageStatus: () => credit(7850) });
  await assert.rejects(
    enrichContacts(req, '9000001', { name: 'x', source: 'jobthai_api' }),
    (e) => e.stopRun === true && /เหลือ 150 จาก 8000/.test(e.message),
  );
  assert.deepEqual(req.calls, ['GetCompanyCreditAndPackageStatus']);
});

test('รอบแรกที่เปิดรายละเอียด: เทียบเครดิตก่อน/หลัง ลดลง = หยุดทั้งรอบ · ไม่ลด = เปิดต่อโดยไม่เช็กซ้ำ', async () => {
  const detail = { data: { getResumeByIDAtCompanyResumeDetail: { data: { resume: { _id: 9000001, firstName: 'ก' }, companyViewStatusInfo: { hasUsedRVC: false } } } } };
  let used = 100;
  const costly = fakeRequest({ GetCompanyCreditAndPackageStatus: () => credit(used), GetResumeByIDAtCompanyResumeDetail: () => { used += 1; return detail; } });
  await assert.rejects(fetchResumeHtml({ request: costly }, '9000001'), (e) => e.stopRun === true && /เครดิตลด 1/.test(e.message));

  const free = fakeRequest({ GetCompanyCreditAndPackageStatus: () => credit(100), GetResumeByIDAtCompanyResumeDetail: () => detail });
  const html = await fetchResumeHtml({ request: free }, '9000001');
  assert.ok(isApiPayload(html));
  await fetchResumeHtml({ request: free }, '9000002');
  assert.deepEqual(free.calls, ['GetCompanyCreditAndPackageStatus', 'GetResumeByIDAtCompanyResumeDetail', 'GetCompanyCreditAndPackageStatus', 'GetResumeByIDAtCompanyResumeDetail']);
});
