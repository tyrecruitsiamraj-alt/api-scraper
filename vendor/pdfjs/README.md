# pdfjs.mjs

pdf.js 6.4.299 แบบไฟล์เดียว (serverless build) คัดมาจาก `unpdf` 1.9.1 (`dist/pdfjs.mjs`) ตัวเดียวกับที่เว็บใช้อ่าน PDF

เก็บไว้ใน repo เพราะเครื่องค้น (RM009) อัปเดตโค้ดด้วย `git reset` อย่างเดียว ไม่ได้รัน `npm install`
ใช้ใน `src/core/pdf-text.js` เพื่ออ่านตัวหนังสือใน PDF โดยไม่ต้องลงโปรแกรมในเครื่อง

- pdf.js: Apache License 2.0 (Mozilla)
- unpdf: MIT ดู `LICENSE-unpdf`

อัปเดต: คัด `web/node_modules/unpdf/dist/pdfjs.mjs` มาทับ แล้วรัน `node --test tests/pdf-text.test.mjs`
