import test from 'node:test';
import assert from 'node:assert/strict';
import { extractCardAges, ageOutOfRange } from '../src/providers/jobthai/client.js';

// โครงเดียวกับหน้ารายการผลค้น JobThai จริง (16 ธ.ค. 2569): ป้ายอายุอยู่ในตารางย่อยของแถวการ์ด
// ลิงก์เรซูเม่อยู่อีกเซลล์ของแถวเดียวกัน · เลขทั้งหมดสมมติ
const card = (id, age) => `
<tr>
  <td><table><tbody><tr><td><div><span class="font-xs font-sarabun">100%</span></div></td></tr>
    <tr><td><div><span class="font-xs font-sarabun">${age} ปี</span></div></td></tr></tbody></table></td>
  <td><table><tbody><tr><td onclick="window.open('/resume/0,${id}.html')">1. สมัครตำแหน่ง : Operation Manager</td></tr>
    <tr><td>จังหวัด : กรุงเทพมหานคร เงินเดือน : 50,000</td></tr></tbody></table></td>
</tr>`;
const html = `<table><tbody>${card('900001', 43)}${card('900002', 31)}${card('900003', 38)}
<tr><td><table><tbody><tr><td><span>ไม่ระบุ</span></td></tr></tbody></table></td>
<td><a href="/resume/0,900004.html">สมัครตำแหน่ง : Area Manager</a></td></tr></tbody></table>`;

test('อ่านอายุบนการ์ดคู่กับเลขเรซูเม่ของแถวเดียวกัน', () => {
  const ages = extractCardAges(html);
  assert.equal(ages.get('900001'), 43);
  assert.equal(ages.get('900002'), 31);
  assert.equal(ages.get('900003'), 38);
  assert.equal(ages.has('900004'), false); // การ์ดไม่บอกอายุ = ไม่รู้
});

test('ตัดเฉพาะคนที่อายุนอกช่วง · ขอบเขตนับรวม · ไม่รู้อายุไม่ตัด', () => {
  const c = { ageMax: '38' };
  assert.equal(ageOutOfRange(43, c), true);
  assert.equal(ageOutOfRange(38, c), false);
  assert.equal(ageOutOfRange(31, c), false);
  assert.equal(ageOutOfRange(undefined, c), false);
  assert.equal(ageOutOfRange(22, { ageMin: 25 }), true);
  assert.equal(ageOutOfRange(40, {}), false);
});
