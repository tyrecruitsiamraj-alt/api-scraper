import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  APPLICANT_INBOX_HOURS,
  ENQUEUE_DUE_INBOX_SQL,
  ENQUEUE_UPLOAD_BATCH_SQL,
  FIND_UPLOAD_BY_SHA_SQL,
  INSERT_UPLOAD_SQL,
  KNOWN_APPLICATIONS_SQL,
  SAVE_APPLICATION_SQL,
  hasResume,
  latestInboxSlot,
  pickResumeFile,
  pullApplicantInbox,
} from '../src/core/applicant-inbox.js';
import { filenameFromDisposition } from '../src/providers/jobthai/applications.js';
import { RESUME_UPLOADS_DDL } from '../src/db/resume-uploads-ddl.js';
import { createHash } from 'node:crypto';

const createHashHex = (buf) => createHash('sha256').update(buf).digest('hex');
import {
  applicationHeader,
  applicationPageUrl,
  applicationResumeUrl,
  applistUrl,
  companyCodeFromCheckApplication,
  parseApplistHtml,
  parseThaiShortDate,
} from '../src/providers/jobthai/applications.js';
import { normalizeIcmsRows, parseIcmsDateTime, parseIcmsHref } from '../src/providers/jobbkk/applications.js';
import { jobthaiProvider } from '../src/providers/jobthai/index.js';
import { applicantApplicationLabel, inboxAccountLabel } from '../src/core/applicant-inbox-label.js';
import { APPLICANT_INBOX_DDL } from '../src/db/applicant-inbox-ddl.js';

// 2 ธ.ค. 2569: เจ้าของให้ดึงคนที่สมัครเข้ามาเองที่ประกาศของเรา (กล่องใบสมัคร JobBKK/JobThai) วันละ 2 รอบ 08:00 และ 17:00
// fixture ทั้งหมดเป็นข้อมูลปลอม จำลองโครงหน้าจริงที่สำรวจวันเดียวกัน (ไม่มีข้อมูลผู้สมัครจริง)

const b64 = (s) => Buffer.from(String(s)).toString('base64');

// ---- JobThai: หน้ารายชื่อ applist.php (แถวคั่นวันที่ + 2 แถวต่อใบ ช่อง td<n>_<เลขใบ>)
const APPLIST_HTML = `
<span id="listCheckApplication-text-totalApplication-headerTable">ใบสมัคร 536 รายการ</span>
<table>
  <tr bgcolor="#bbbbbb"><td colspan="1"></td><td colspan="6"><span id="listCheckApplication-text-date1-contentTable">1 ธ.ค. 69</span></td></tr>
  <tr><td id="td2_243000001" class="unread_normal">1</td>
      <td id="td6_243000001" class="unread_normal" onclick="window.open('https://www.jobthai.com/th/application/243000001');readapp('243000001','I');"><span id="pos_243000001">Full-Stack Develope...</span></td>
      <td id="td7_243000001" class="unread_normal">ทดสอบ ระบบดี   (7000001)</td></tr>
  <tr><td id="td11_243000001" class="unread_normal">สมัครด่วน</td><td id="td9_243000001">ช. / 27 ปี / ปวส. 3 ปี</td><td id="td10_243000001"></td></tr>
  <tr bgcolor="#bbbbbb"><td colspan="1"></td><td colspan="6"><span id="listCheckApplication-text-date7-contentTable">30 พ.ย. 69</span></td></tr>
  <tr><td id="td6_243000002" class="out_tr"><span>พนักงานฝ่ายผลิต</span></td><td id="td7_243000002">someone.test@example-mail.com</td></tr>
  <tr><td id="td11_243000002">ส่งไฟล์ประวัติ</td><td id="td10_243000002">Document : 1</td></tr>
</table>`;

// ---- JobThai: ตัวเรซูเม่ของใบสมัคร (resume_detail_short.php) — โครงเดียวกับเรซูเม่จากการค้น
// ทุกป้ายกับค่าอยู่คนละบรรทัด ตามโครงหน้าจริง ("ชื่อ\n<ชื่อ>\nนามสกุล\n<นามสกุล>\n...Email\n<อีเมล>\nMobile\n<เบอร์>")
const RESUME_HTML = `<html><body>
<div>วันที่สมัคร :</div><div>1 ธ.ค. 69</div><div>สมัครตำแหน่ง :</div><div>Full-Stack Developer ประจำชลบุรี</div>
<div>รหัส : 7000001</div><div>แก้ไขประวัติล่าสุด : 1 ธันวาคม 2569</div>
<div>ชื่อ</div><div>ทดสอบ</div><div>นามสกุล</div><div>ระบบดี</div>
<div>ที่อยู่</div><div>1/1 ต.ทดสอบ อ.เมือง</div><div>ชลบุรี 20000</div>
<div><span id="tagMail_1">Email</span><span>tester.inbox@gmail.com</span></div>
<div><span id="tagMobile_1">Mobile</span><span>081-234-5678</span></div>
<div><span id="tagLineID_1">Line ID</span><span>tester.line</span></div>
<div>รายละเอียดส่วนตัว</div><div>เพศ</div><div>ชาย</div><div>อายุ</div><div>27 ปี</div>
</body></html>`;

test('JobThai: วันที่แบบไทยสั้น (พ.ศ. 2 หลัก) → วันที่จริง', () => {
  assert.equal(parseThaiShortDate('1 ธ.ค. 69'), '2026-12-01');
  assert.equal(parseThaiShortDate('30 พ.ย. 69'), '2026-11-30');
  assert.equal(parseThaiShortDate('อะไรก็ไม่รู้'), '');
});

test('JobThai: อ่านรายชื่อใบสมัคร — ชนิดใบ รหัสเรซูเม่ ตำแหน่ง วันที่สมัคร', () => {
  const { total, rows } = parseApplistHtml(APPLIST_HTML);
  assert.equal(total, 536);
  assert.deepEqual(rows, [
    { applicationId: '243000001', applyType: 'resume', resumeCode: '7000001', positionTitle: 'Full-Stack Develope', appliedOn: '2026-12-01' },
    { applicationId: '243000002', applyType: 'file', resumeCode: '', positionTitle: 'พนักงานฝ่ายผลิต', appliedOn: '2026-11-30' },
  ]);
  assert.equal(hasResume('jobthai', rows[0]), true);
  assert.equal(hasResume('jobthai', rows[1]), false);
});

test('JobThai: ลิงก์รายชื่อ/ใบสมัคร/ตัวเรซูเม่ ตรงกับที่หน้าเว็บใช้', () => {
  assert.equal(companyCodeFromCheckApplication('<iframe src="https://www3.jobthai.com/postjob/applist.php?view=normal&code=123456"></iframe>'), '123456');
  assert.equal(companyCodeFromCheckApplication('<html></html>'), '');
  const list = new URL(applistUrl('123456', 3));
  assert.equal(list.pathname, '/postjob/applist.php');
  assert.deepEqual(Object.fromEntries(list.searchParams), { view: 'normal', l: 'th', code: '123456', status: 'I', page: '3', sortby: 'ApplyDate' });
  const resume = new URL(applicationResumeUrl('243000001', '7000001'));
  assert.equal(resume.pathname, '/findresume/resume_detail_short.php');
  assert.equal(resume.searchParams.get('getfromappcode'), '243000001');
  assert.equal(resume.searchParams.get('resumecode'), '7000001');
  assert.equal(resume.searchParams.get('viewapplication'), 'true');
  assert.equal(applicationPageUrl('243000001'), 'https://www.jobthai.com/th/application/243000001');
});

test('JobThai: ตัวอ่านเรซูเม่เดิมอ่านใบสมัครได้ (ชื่อ เบอร์ อีเมล) + หัวใบให้ตำแหน่งเต็มและวันที่สมัคร', () => {
  const rec = jobthaiProvider.parseResumeHtml(RESUME_HTML, { sourceUrl: applicationPageUrl('243000001'), index: 1 });
  assert.equal(rec.first_name, 'ทดสอบ');
  assert.equal(rec.last_name, 'ระบบดี');
  assert.equal(rec.phone, '0812345678');
  assert.equal(rec.email, 'tester.inbox@gmail.com');
  assert.deepEqual(applicationHeader(RESUME_HTML), { positionTitle: 'Full-Stack Developer ประจำชลบุรี', appliedOn: '2026-12-01' });
});

test('JobBKK: ลิงก์ใบสมัคร ICMS → เลขใบสมัคร + เลขเรซูเม่ (ตรงกับ external_id ของการค้น)', () => {
  const href = `/resumes/view/detail/${b64(b64('39000001'))}/${b64('4000001')}`;
  assert.deepEqual(parseIcmsHref(href), { applyType: 'resume', applicationId: '39000001', externalId: '4000001', path: href });
  assert.deepEqual(parseIcmsHref('/resume/preview_attach_file/4194624'), { applyType: 'file', applicationId: 'attach_file:4194624', externalId: '', path: '/resume/preview_attach_file/4194624' });
  assert.equal(parseIcmsHref('/resume/preview_easy_apply/4184627').applyType, 'easy_apply');
  assert.equal(parseIcmsHref('/jobs/lists'), null);
});

test('JobBKK: วันที่ในรายชื่อ (เวลาไทย) และแถวซ้ำถูกตัด', () => {
  assert.equal(parseIcmsDateTime('หญิง 24 2 ปี 95 % 02/12/2026 07:47:47 นัดสัมภาษณ์'), '2026-12-02T07:47:47+07:00');
  assert.equal(parseIcmsDateTime('ไม่มีวันที่'), '');
  const href = `/resumes/view/detail/${b64(b64('39000001'))}/${b64('4000001')}`;
  const rows = normalizeIcmsRows([
    { href, position: ' เจ้าหน้าที่ธุรการ HR ', text: 'เต็ม ทดสอบ 01/12/2026 21:30:10' },
    { href, position: 'ซ้ำ', text: '' },
    { href: '/resume/preview_attach_file/4194624', position: 'พนักงานต้อนรับ', text: '30/11/2026 23:25:10' },
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    applyType: 'resume', applicationId: '39000001', externalId: '4000001', path: href,
    url: `https://www.jobbkk.com${href}`, positionTitle: 'เจ้าหน้าที่ธุรการ HR', appliedAt: '2026-12-01T21:30:10+07:00',
  });
  assert.equal(hasResume('jobbkk', rows[0]), true);
  assert.equal(hasResume('jobbkk', rows[1]), false);
});

test('รอบดึง 08:00 และ 17:00 เวลาไทย — เครื่องดับตอนถึงเวลา เปิดกลับมาก็ยังเป็นรอบเดิม', () => {
  assert.deepEqual(APPLICANT_INBOX_HOURS, [8, 17]);
  assert.equal(latestInboxSlot(new Date('2026-12-02T05:00:00Z')).toISOString(), '2026-12-02T01:00:00.000Z'); // 12:00 → 08:00 วันนี้
  assert.equal(latestInboxSlot(new Date('2026-12-02T10:30:00Z')).toISOString(), '2026-12-02T10:00:00.000Z'); // 17:30 → 17:00 วันนี้
  assert.equal(latestInboxSlot(new Date('2026-12-02T00:00:00Z')).toISOString(), '2026-12-01T10:00:00.000Z'); // 07:00 → 17:00 เมื่อวาน
  assert.equal(latestInboxSlot(new Date('2026-12-01T17:30:00Z')).toISOString(), '2026-12-01T10:00:00.000Z'); // 00:30 → 17:00 เมื่อวาน
});

test('ใส่คิวเฉพาะบัญชี JobBKK/JobThai ที่เปิดอยู่ ไม่ซ้ำรอบ ไม่ซ้อนงานที่ค้าง', () => {
  assert.match(ENQUEUE_DUE_INBOX_SQL, /c\.platform IN \('jobbkk', 'jobthai'\)/);
  assert.match(ENQUEUE_DUE_INBOX_SQL, /c\.enabled AND c\.deleted_at IS NULL/);
  assert.match(ENQUEUE_DUE_INBOX_SQL, /q\.created_at >= \$1::timestamptz OR q\.status IN \('queued', 'running'\)/);
  assert.match(KNOWN_APPLICATIONS_SQL, /status <> 'failed'/); // ใบที่เปิดไม่ได้ ลองใหม่รอบหน้า
  assert.match(APPLICANT_INBOX_DDL, /UNIQUE \(platform, connector_id, application_id\)/);
  assert.match(APPLICANT_INBOX_DDL, /REFERENCES candidates\(id\) ON DELETE SET NULL/);
});

function harness({ rows, pages = {}, maxOpen, uploadedSha = {} }) {
  const calls = { saved: [], candidates: [], sources: [], finish: null, opened: [], known: 0, knownParams: null, ddl: 0, loggedOut: 0, uploads: [], enqueued: [] };
  const client = {
    query: async (sql, params) => {
      if (/lock_timeout/.test(sql)) return { rows: [] };
      if (sql === APPLICANT_INBOX_DDL) { calls.ddl += 1; return { rows: [] }; }
      if (sql === RESUME_UPLOADS_DDL) return { rows: [] };
      if (sql === SAVE_APPLICATION_SQL) { calls.saved.push(params); return { rows: [] }; }
      throw new Error(`unexpected tx sql ${sql.slice(0, 40)}`);
    },
  };
  const deps = {
    runtime: { delayMin: 0, delayMax: 0 },
    maxOpen,
    withTransaction: async (fn) => fn(client),
    query: async (sql, params) => {
      if (sql === KNOWN_APPLICATIONS_SQL) { calls.known += 1; calls.knownParams = params; return { rows: [] }; }
      if (sql === SAVE_APPLICATION_SQL) { calls.saved.push(params); return { rows: [] }; }
      if (sql === FIND_UPLOAD_BY_SHA_SQL) return { rows: uploadedSha[params[0]] ? [{ id: uploadedSha[params[0]] }] : [] };
      if (sql === INSERT_UPLOAD_SQL) { calls.uploads.push(params); return { rows: [{ id: `up-${calls.uploads.length}` }] }; }
      if (sql === ENQUEUE_UPLOAD_BATCH_SQL) { calls.enqueued.push(params[0]); return { rows: [] }; }
      throw new Error(`unexpected sql ${sql.slice(0, 40)}`);
    },
    startRun: async () => 'run1',
    finishRun: async (_id, r) => { calls.finish = r; },
    touchRun: async () => {},
    saveConnectorSession: async () => {},
    upsertCandidate: async (_c, parsed, src) => { calls.candidates.push({ name: parsed.name, src }); return { id: `cand-${src.externalId}`, isNew: true }; },
    upsertSource: async (_c, candId, s) => { calls.sources.push({ candId, ...s }); return `src-${candId}`; },
    saveAsset: async () => {},
    markCandidateNameHidden: async () => {},
    provider: {
      getSession: async () => ({ request: {}, context: {}, browser: { close: async () => {} }, dumpState: async () => ({}) }),
      parseResumeHtml: (html) => ({ ...pages[html] }),
      finalizeCandidateRecord: (r) => r,
      logout: async () => { calls.loggedOut += 1; },
    },
    source: {
      list: async (_s, { isKnown }) => { await isKnown(rows.map((r) => r.applicationId)); return { total: rows.length, pages: 1, rows }; },
      fetchResume: async (_s, row) => { calls.opened.push(row.applicationId); return row.applicationId; },
      externalId: (row) => row.resumeCode,
      sourceUrl: (row) => `https://example.test/app/${row.applicationId}`,
      details: (row) => ({ positionTitle: row.positionTitle, appliedAt: '2026-12-01T00:00:00+07:00' }),
    },
  };
  const connector = { id: 'lba', label: 'JobThai-LBA', platform: 'jobthai', username: 'u', password: () => 'p', session_state: {} };
  return { deps, connector, calls };
}

const person = { name: 'ทดสอบ ระบบดี', first_name: 'ทดสอบ', last_name: 'ระบบดี', phone: '0812345678', raw_text: 'x' };

test('ดึงใบสมัคร: เปิดเฉพาะใบที่มีเรซูเม่ บันทึกผู้สมัคร + ใบสมัคร ไม่นับโควต้าเปิดโปรไฟล์', async () => {
  const rows = [
    { applicationId: 'A1', applyType: 'resume', resumeCode: '7000001', positionTitle: 'ช่างอาคาร' },
    { applicationId: 'A2', applyType: 'file', resumeCode: '', positionTitle: 'พนักงานผลิต' },
    { applicationId: 'A3', applyType: 'resume', resumeCode: '7000003', positionTitle: 'ธุรการ' },
  ];
  const { deps, connector, calls } = harness({ rows, pages: { A1: person, A3: { name: 'ไม่มี เบอร์', first_name: 'ไม่มี', last_name: 'เบอร์' } } });
  const r = await pullApplicantInbox(connector, deps);
  assert.deepEqual(calls.opened, ['A1', 'A3']);
  assert.deepEqual({ saved: r.saved, skipped: r.skipped, failed: r.failed, opened: r.opened }, { saved: 1, skipped: 2, failed: 0, opened: 2 });
  assert.equal(calls.ddl, 1);
  assert.equal(calls.known, 1);
  assert.deepEqual(calls.candidates, [{ name: 'ทดสอบ ระบบดี', src: { platform: 'jobthai', externalId: '7000001' } }]);
  assert.equal(calls.sources[0].sourceUrl, 'https://example.test/app/A1');
  const byId = Object.fromEntries(calls.saved.map((p) => [p[2], p]));
  assert.equal(byId.A1[8], 'saved');
  assert.equal(byId.A1[7], 'cand-7000001');
  assert.equal(byId.A2[8], 'skipped');
  assert.match(byId.A2[9], /ส่งไฟล์ประวัติ/);
  assert.equal(byId.A3[8], 'skipped'); // ไม่มีเบอร์/อีเมล = ไม่บันทึกผู้สมัคร (กติกาเดียวกับการค้น)
  assert.match(byId.A3[9], /ไม่มีเบอร์และอีเมล/);
  assert.equal(calls.finish.opened, 0);
  assert.equal(calls.finish.status, 'success');
  assert.equal(calls.loggedOut, 1);
});

test('ดึงใบสมัคร: รอบแรกใบเยอะ เปิดได้ไม่เกินเพดานต่อรอบ ที่เหลือรอบหน้า', async () => {
  const rows = ['B1', 'B2', 'B3'].map((id, i) => ({ applicationId: id, applyType: 'resume', resumeCode: `70000${i}`, positionTitle: 'x' }));
  const { deps, connector, calls } = harness({ rows, pages: { B1: person, B2: person, B3: person }, maxOpen: 2 });
  const r = await pullApplicantInbox(connector, deps);
  assert.deepEqual(calls.opened, ['B1', 'B2']);
  assert.equal(r.left_for_next_run, 1);
  assert.equal(calls.finish.status, 'partial');
  assert.equal(calls.saved.some((p) => p[2] === 'B3'), false); // ไม่จดใบที่ยังไม่เปิด รอบหน้าจะเห็นเป็นใบใหม่
});

test('ดึงใบสมัคร: เปิดใบไม่ได้ จดว่า failed (รอบหน้าลองใหม่) แล้วไปใบถัดไป', async () => {
  const rows = [
    { applicationId: 'C1', applyType: 'resume', resumeCode: '7100001', positionTitle: 'x' },
    { applicationId: 'C2', applyType: 'resume', resumeCode: '7100002', positionTitle: 'y' },
  ];
  const { deps, connector, calls } = harness({ rows, pages: { C2: person } });
  deps.source.fetchResume = async (_s, row) => { if (row.applicationId === 'C1') throw new Error('timeout'); return row.applicationId; };
  const r = await pullApplicantInbox(connector, deps);
  assert.deepEqual({ saved: r.saved, failed: r.failed }, { saved: 1, failed: 1 });
  assert.equal(calls.saved.find((p) => p[2] === 'C1')[8], 'failed');
});

test('ป้าย "สมัครเอง" ตามที่เจ้าของเคาะ', () => {
  assert.equal(inboxAccountLabel({ platform: 'jobthai', department: 'lba' }), 'JobThai LBA');
  assert.equal(
    applicantApplicationLabel({ platform: 'jobthai', department: 'LBA', position_title: 'ช่างอาคาร', applied_at: '2026-12-01T00:00:00+07:00' }),
    'สมัครเอง · JobThai LBA · ช่างอาคาร · 1 ธ.ค.',
  );
  assert.equal(applicantApplicationLabel({ platform: 'jobbkk', department: null, position_title: '', applied_at: null }), 'สมัครเอง · JobBKK');
});

test('ตัวรันรับงานดึงใบสมัคร ใส่คิวตามรอบ และไม่รันซ้อนงานค้นของบัญชีเดียวกัน', () => {
  const runner = fs.readFileSync(new URL('../workers/runner.js', import.meta.url), 'utf8');
  assert.match(runner, /async applicant_inbox\(job\)/);
  assert.match(runner, /await enqueueApplicantInboxIfDue\(\)/);
  assert.match(runner, /q\.type IN \('scrape', 'applicant_inbox'\)/);
});

// ---- รอบสอง (เจ้าของสั่ง "ทำต่อเลย" 2 ธ.ค. 2569): ใบส่งไฟล์/ส่งอีเมลของ JobThai → ไฟล์แนบเข้าคิวอ่านเรซูเม่ที่อัปโหลด
const pdf = (s) => ({ name: `${s}.pdf`, mime: 'application/pdf', content: Buffer.from(`%PDF-${s}`) });

test('เลือกไฟล์เรซูเม่จากไฟล์แนบ: PDF ก่อน Word ก่อนรูป · .doc เก่า/ไฟล์อื่น/ไฟล์ว่าง ไม่เอา', () => {
  const img = { name: 'photo.jpg', mime: 'image/jpeg', content: Buffer.from('img') };
  const docx = { name: 'cv.docx', mime: '', content: Buffer.from('docx') };
  const doc = { name: 'old.doc', mime: 'application/msword', content: Buffer.from('doc') };
  assert.equal(pickResumeFile([img, docx, pdf('cv')]).name, 'cv.pdf');
  assert.equal(pickResumeFile([img, docx]).name, 'cv.docx');
  assert.equal(pickResumeFile([doc, img]).name, 'photo.jpg');
  assert.equal(pickResumeFile([doc, { name: 'x.zip', mime: 'application/zip', content: Buffer.from('z') }]), null);
  assert.equal(pickResumeFile([{ name: 'empty.pdf', mime: 'application/pdf', content: Buffer.alloc(0) }]), null);
  assert.equal(pickResumeFile([]), null);
});

test('ชื่อไฟล์จาก content-disposition (ชื่อไทยแบบ filename*)', () => {
  assert.equal(filenameFromDisposition(`attachment; filename*=UTF-8''${encodeURIComponent('ประวัติ ทดสอบ.pdf')}`), 'ประวัติ ทดสอบ.pdf');
  assert.equal(filenameFromDisposition('inline; filename="resume.pdf"'), 'resume.pdf');
  assert.equal(filenameFromDisposition(''), '');
});

test('ใบที่เคยข้ามเพราะไม่มีเรซูเม่ในเว็บ กลับมาดึงได้เมื่อเว็บนั้นดึงไฟล์แนบได้แล้ว', () => {
  assert.match(KNOWN_APPLICATIONS_SQL, /NOT \(\$4::boolean AND status = 'skipped' AND note LIKE '%ไม่มีเรซูเม่ในเว็บ'\)/);
  assert.match(FIND_UPLOAD_BY_SHA_SQL, /status <> 'failed'/);
  assert.match(ENQUEUE_UPLOAD_BATCH_SQL, /'resume_upload', 'scraper', 'upload:' \|\| \$1::text/);
});

test('ดึงใบ: ใบส่งไฟล์/อีเมลโหลดไฟล์แนบเข้าคิวอ่าน · ไฟล์เดิมใช้แถวเดิม · ไม่มีไฟล์ = ข้าม · ส่งรอบให้เครื่องอ่านไฟล์', async () => {
  const rows = [
    { applicationId: 'F1', applyType: 'file', resumeCode: '', positionTitle: 'พนักงานผลิต' },
    { applicationId: 'F2', applyType: 'email', resumeCode: '', positionTitle: 'โปรแกรมเมอร์' },
    { applicationId: 'F3', applyType: 'email', resumeCode: '', positionTitle: 'ธุรการ' },
  ];
  const files = { F1: [pdf('a')], F2: [pdf('b')], F3: [] };
  const sha = (s) => createHashHex(Buffer.from(`%PDF-${s}`));
  const { deps, connector, calls } = harness({ rows, uploadedSha: { [sha('b')]: 'up-old' } });
  connector.department = 'LBA';
  deps.source.fetchFiles = async (_s, row) => { calls.opened.push(row.applicationId); return files[row.applicationId]; };
  deps.source.fileTypes = ['file', 'email', 'other'];
  const r = await pullApplicantInbox(connector, deps);
  assert.deepEqual({ uploaded: r.uploaded, skipped: r.skipped, opened: r.opened }, { uploaded: 2, skipped: 1, opened: 3 });
  assert.equal(calls.knownParams[3], true);
  assert.equal(calls.uploads.length, 1); // F2 ไฟล์เดิมเคยเข้าแล้ว ไม่เข้าซ้ำ
  const [batchId, by, name, mime, size] = calls.uploads[0];
  assert.deepEqual([by, name, mime, size], ['ใบสมัคร JobThai LBA', 'a.pdf', 'application/pdf', 6]);
  const byId = Object.fromEntries(calls.saved.map((p) => [p[2], p]));
  assert.deepEqual([byId.F1[8], byId.F1[12]], ['uploaded', 'up-1']);
  assert.deepEqual([byId.F2[8], byId.F2[12]], ['uploaded', 'up-old']);
  assert.deepEqual([byId.F3[8], byId.F3[9]], ['skipped', 'ไม่มีไฟล์เรซูเม่แนบ (PDF, Word หรือรูป)']);
  assert.deepEqual(calls.enqueued, [batchId]);
  assert.equal(calls.finish.reasonCounts.applicant_inbox_uploaded, 2);
  assert.equal(calls.finish.opened, 0);
});

test('ดึงใบ: เว็บที่ยังดึงไฟล์แนบไม่ได้ (JobBKK) ใบส่งไฟล์ยังข้ามเหมือนเดิม และไม่วนกลับมาเปิดทุกรอบ', async () => {
  const rows = [{ applicationId: 'attach_file:1', applyType: 'file', resumeCode: '', positionTitle: 'x' }];
  const { deps, connector, calls } = harness({ rows });
  const r = await pullApplicantInbox(connector, deps);
  assert.equal(r.skipped, 1);
  assert.equal(calls.knownParams[3], false);
  assert.equal(calls.enqueued.length, 0);
});
