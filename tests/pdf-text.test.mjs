import test from 'node:test';
import assert from 'node:assert/strict';
import { pdfTextJs } from '../src/core/pdf-text.js';
import { cleanControlChars, extractResumeText } from '../src/core/resume-upload.js';

/** PDF หน้าเดียวที่มีตัวหนังสือ (ข้อมูลสมมติ) · ทำ xref ให้ตรงตำแหน่งจริง */
function makePdf(lines) {
  const content = ['BT', '/F1 11 Tf', '14 TL', '50 780 Td', ...lines.map((l) => `(${l}) Tj T*`), 'ET'].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const RESUME = [
  'Somsak Example - Resume',
  'Phone 080-000-0000 Email somsak@example.test',
  'Work experience 2020 - 2024 Example Logistics Co., Ltd.',
  'Position: Company driver',
];

test('อ่านตัวหนังสือใน PDF ได้โดยไม่ต้องมี pdftotext ในเครื่อง', async () => {
  const text = await pdfTextJs(makePdf(RESUME));
  for (const line of RESUME) assert.ok(text.includes(line), `ไม่เจอ "${line}" ใน ${JSON.stringify(text)}`);
});

test('เรซูเม่ PDF ที่มีตัวหนังสือ ไม่ต้องส่งให้ AI อ่านรูป', async () => {
  const { text, via } = await extractResumeText(makePdf(RESUME), 'pdf');
  assert.equal(via, 'pdf');
  assert.match(text, /Example Logistics/);
});

test('PDF ที่ไม่มีตัวหนังสือ (สแกน) คืนค่าว่าง', async () => {
  assert.equal(await pdfTextJs(makePdf([])), '');
});

test('ไฟล์ที่ไม่ใช่ PDF จริง โยนข้อผิดพลาด', async () => {
  await assert.rejects(pdfTextJs(Buffer.from('not a pdf at all')));
});

test('ตัด 0x00 และอักขระควบคุมออก เก็บขึ้นบรรทัดไว้ (ฐานไม่รับ 0x00 · 21 ธ.ค. 2569)', () => {
  assert.equal(cleanControlChars('Somchai\u0000 Jaidee\nDriver\u0007\tBangkok\u007F'), 'Somchai Jaidee\nDriver\tBangkok');
  assert.equal(cleanControlChars(null), '');
});

