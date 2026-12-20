/**
 * ตัวหนังสือใน PDF ด้วย pdf.js ล้วน (ไม่ต้องลงโปรแกรมในเครื่อง) — วิธีเดียวกับที่เว็บอ่านตอนรับไฟล์
 * 20 ธ.ค. 2569: เครื่องค้นบน RM009 ไม่มี pdftotext ใบสมัครจากกล่อง JobBKK/JobThai (ไม่มีข้อความจากเว็บ)
 * เลยตกไปให้ AI อ่านรูปทุกไฟล์ แล้วล้ม 36 จาก 38 ไฟล์ ทั้งที่ PDF ส่วนใหญ่มีตัวหนังสืออยู่แล้ว
 */

/** ข้อความรวมทุกหน้า · PDF สแกน = '' · ไฟล์เสีย/ติดรหัสผ่าน = throw */
export async function pdfTextJs(buffer) {
  const { getDocument } = await import('../../vendor/pdfjs/pdfjs.mjs');
  const task = getDocument({
    data: new Uint8Array(buffer),
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      pages.push(items.filter((it) => it.str != null).map((it) => it.str + (it.hasEOL ? '\n' : '')).join(''));
      page.cleanup();
    }
    return pages
      .join('\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      // PDF บางไฟล์เก็บ "ำ" เป็นนิคหิต + า (จํากัด) — รวมกลับเป็นสระอำ เหมือนที่เว็บทำ
      .replace(/\u0E4D\u0E32/g, '\u0E33')
      .trim();
  } finally {
    await task.destroy();
  }
}
