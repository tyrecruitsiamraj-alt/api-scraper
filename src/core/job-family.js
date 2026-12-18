import Anthropic from '@anthropic-ai/sdk';
import { chatJson, modelLabel, withTextModel } from './ai-models.js';
import { envString } from '../config.js';

/**
 * AI Job-Family classifier + adjacent-position suggester + เนื้องาน→ตำแหน่ง.
 *
 * ใช้ได้ 2 โหมด:
 *   1. suggestAdjacentPositions({position}) — จัดตำแหน่งเข้า Family แล้วเสนอตำแหน่ง
 *      ใกล้เคียง 3 tier (ใช้ตอน scrape ตำแหน่งหนึ่งได้ไม่ครบ target แล้วขยาย)
 *   2. positionsFromDescription({description}) — รับ "เนื้องาน" (คำอธิบายงาน) แล้ว
 *      คืน "ชุดคำค้นตำแหน่ง" ที่ค้นผู้สมัครในเว็บหางานได้จริง เรียงจากตรงสุด→ใกล้เคียง
 *      (ใช้ตอนผู้ใช้กรอกเนื้องานแทนตำแหน่ง แล้วอยากได้ครบ N คนจากตำแหน่งไหนก็ได้ที่เข้าข่าย)
 *
 * Provider เลือกอัตโนมัติเหมือน src/core/content-gen.js:
 *   มี ANTHROPIC_API_KEY → anthropic, ไม่มีแต่มี OLLAMA_BASE_URL → ollama (ฟรี), ไม่มีทั้งคู่ → ปิดเงียบ (คืน null).
 * เป็น pure caller — ไม่แตะ DB. การ cache/persist ทำที่ผู้เรียก (tasks-worker).
 */

// สรุปแกนของ Skill — ฝังเป็น context ให้โมเดล reasoning ตามบริบท (ไม่ใช่ lookup ตายตัว)
const TAXONOMY = `คุณคือผู้เชี่ยวชาญ Sourcing ของบริษัท Outsource ไทย หน้าที่: จัดตำแหน่งงานเข้า "Job Family" แล้วเสนอตำแหน่งใกล้เคียงที่ดึงมาค้นหาผู้สมัครแทนกันได้

## Job Family (แก่นของงาน — ต่างกันโดยสิ้นเชิง)
- A 🎭 Presentation-Forward: ภาพลักษณ์/บุคลิก/การสื่อสารคือแก่น (PR, ต้อนรับ, Reception, GRO, Concierge, MC, Brand Ambassador, Ground Staff). Gate: ภาพลักษณ์+มารยาท+สื่อสารกับลูกค้าโดยตรง
- B 🔧 Technical-Skilled: ทักษะเทคนิค/ใบรับรองคือแก่น (ช่างไฟฟ้า, ช่างเครื่องกล, ช่างอาคาร/MEP, Programmer, IT Support, IT Infra). Gate: ใบรับรอง/วุฒิ+ผลงานจับต้องได้
- C 🚗 Transport/Driver: วินัย+ประวัติปลอดภัยคือแก่น (พนักงานขับรถผู้บริหาร/ส่วนกลาง, Valet). Gate: ใบขับขี่+ประวัติสะอาด
- D 📋 Service-Operational: ความถูกต้อง/ละเอียด/ระบบคือแก่น (ธุรการ, แคชเชียร์, คลังสินค้า, แม่บ้าน). Gate: รอบคอบ/ซื่อสัตย์
- E 🛡️ Security/Control: ความเข้มแข็ง/เผชิญเหตุคือแก่น (รปภ.). Gate: ใบอนุญาต รปภ.+บุคลิกมั่นคง (ตรงข้าม A)
- F 🌳 Field/Outdoor Labor: แรงกาย/ทนสภาพอากาศคือแก่น (คนสวน, รุกขกร, ดูแลพื้นที่สีเขียว). Gate: แข็งแรง+ใบรับรองงานที่สูง(รุกขกร)

## กฎเหล็ก
- 2 ตำแหน่งจะ "ใกล้เคียงกัน" ได้เฉพาะเมื่ออยู่ Job Family เดียวกันเท่านั้น
- ห้ามใช้ "อยู่สถานที่เดียวกัน" หรือ "รายได้ใกล้กัน" เป็นเกณฑ์ความใกล้เคียง
- Cross-Family มีแค่ 2 กรณี: Valet(C)↔A (แต่ Gate C บังคับก่อน), IT Support หน้าเคาน์เตอร์(B)↔A (แต่ Gate B บังคับก่อน) — นอกนั้นห้ามข้าม Family

## จัด 3 tier ตามความพร้อมใช้แทนกันทันที (ทุกตำแหน่งต้องอยู่ Family เดียวกับตำแหน่งต้นทาง)
- green 🟢 ใกล้มาก: ผ่าน Gate ครบ + ความเข้ม/environment ใกล้เคียง → ใช้แทนได้ทันที
- yellow 🟡 ใกล้ปานกลาง: ผ่าน Gate หลัก แต่มีตัวแปรต้องเช็ค (เงินเดือนคาดหวัง, ต้อง orientation)
- red 🔴 ใกล้น้อย: ผ่าน Gate บางส่วน ต้องประเมินรายคน
- excluded: ตำแหน่งที่ "ดูใกล้แต่ต้องตัดออก" (คนละ Family) พร้อมเหตุผลอ้างอิง Gate ที่ไม่ผ่าน

ตำแหน่งใน green/yellow/red ต้องเป็น "คำค้นหางานภาษาไทยสั้น ๆ" ที่ใช้ค้นในเว็บหางานได้จริง (เช่น "ช่างเครื่องกล", "พนักงานต้อนรับ") ไม่ใช่ประโยคอธิบาย ห้ามใส่ตำแหน่งต้นทางซ้ำ`;

const TOOL = {
  name: 'adjacent_positions',
  description: 'ส่งผลการจัด Job Family และตำแหน่งใกล้เคียง 3 tier',
  input_schema: {
    type: 'object',
    properties: {
      family: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E', 'F'], description: 'Job Family ของตำแหน่งต้นทาง' },
      family_label: { type: 'string', description: 'ชื่อ Family พร้อม emoji เช่น "🔧 Technical-Skilled"' },
      gate: { type: 'array', items: { type: 'string' }, description: 'Gate criteria ที่ต้องผ่านของ Family นี้' },
      green: { type: 'array', items: { type: 'string' }, description: 'ตำแหน่งใกล้มาก 🟢 (คำค้นไทยสั้น)' },
      yellow: { type: 'array', items: { type: 'string' }, description: 'ตำแหน่งใกล้ปานกลาง 🟡' },
      red: { type: 'array', items: { type: 'string' }, description: 'ตำแหน่งใกล้น้อย 🔴' },
      excluded: {
        type: 'array',
        description: 'ตำแหน่งที่ดูใกล้แต่ตัดออก (คนละ Family)',
        items: {
          type: 'object',
          properties: { name: { type: 'string' }, reason: { type: 'string' } },
          required: ['name', 'reason'],
        },
      },
      reason: { type: 'string', description: 'เหตุผลการจัด Family + แนวคิดการเลือกตำแหน่งใกล้เคียง (สั้น)' },
    },
    required: ['family', 'family_label', 'green', 'yellow', 'red', 'reason'],
  },
};

// โหมดเนื้องาน → ชุดคำค้นตำแหน่ง (เรียงจากตรงสุด→ใกล้เคียง)
const DESC_TOOL = {
  name: 'positions_from_description',
  description: 'แปลงคำอธิบายเนื้องาน (ภาระงาน/หน้าที่) เป็นชุดคำค้นตำแหน่งที่ใช้หาผู้สมัครในเว็บหางานได้จริง',
  input_schema: {
    type: 'object',
    properties: {
      family: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E', 'F'], description: 'Job Family ที่เนื้องานนี้สังกัด' },
      family_label: { type: 'string', description: 'ชื่อ Family พร้อม emoji' },
      positions: {
        type: 'array',
        items: { type: 'string' },
        description:
          'คำค้นตำแหน่ง "ภาษาไทยเท่านั้น" สั้น ๆ ที่ตรงกับเนื้องานนี้ ค้นในเว็บหางานไทยได้จริง อย่างน้อย 6 คำ รวมคำพ้องและตำแหน่งใกล้เคียงในสาย Family เดียวกัน เรียงจากตรงสุดก่อน ไม่ใช่ประโยคอธิบาย. ห้ามภาษาอังกฤษเด็ดขาด แม้เนื้องานจะมีศัพท์อังกฤษก็ต้องแปลงเป็นคำไทยที่คนไทยใช้ตั้งชื่อตำแหน่งในเรซูเม่',
      },
      job_dna: { type: 'string', description: 'แก่นของงานที่ใช้ตัดสินว่าผู้สมัครยังอยู่ในสายงานเดียวกัน' },
      level: { type: 'string', enum: ['manager', 'supervisor', 'staff'], description: 'manager = บริหารหลายทีม/หลายไซต์ผ่านหัวหน้างาน รับผิดชอบงบ กำไรขาดทุน หรือเป้าหมายธุรกิจ · supervisor = คุมทีมหน้างานเอง (วางแผน/ควบคุมทีม จัดสรรกำลังคน ตรวจงาน/การเข้างานของลูกทีม) · staff = ลงมือทำเอง' },
      hard_filters: {
        type: 'array',
        description: 'เงื่อนไขบังคับที่ระบุชัดในเนื้องานเท่านั้น ห้ามอนุมานเพิ่ม',
        items: {
          type: 'object',
          properties: {
            field: { type: 'string', enum: ['license', 'skill', 'experience', 'education', 'location', 'other'] },
            value: { type: 'string' },
            evidence_terms: { type: 'array', items: { type: 'string' }, description: 'คำที่ควรพบใน Resume เพื่อยืนยันเงื่อนไข' },
          },
          required: ['field', 'value', 'evidence_terms'],
        },
      },
      reason: { type: 'string', description: 'เหตุผลสั้น ๆ ว่าทำไมเนื้องานนี้ควรค้นด้วยตำแหน่งเหล่านี้' },
    },
    required: ['family', 'family_label', 'positions', 'job_dna', 'level', 'hard_filters', 'reason'],
  },
};

// JobThai: คำค้นอังกฤษได้ — schema เดิมสั่ง "ห้ามอังกฤษเด็ดขาด" ซึ่งขัดกับคำสั่งในข้อความ
const DESC_TOOL_EN = {
  ...DESC_TOOL,
  input_schema: {
    ...DESC_TOOL.input_schema,
    properties: {
      ...DESC_TOOL.input_schema.properties,
      positions: {
        type: 'array',
        items: { type: 'string' },
        description:
          'คำค้นตำแหน่งสั้น ๆ ที่ตรงกับเนื้องานนี้ ไทยหรืออังกฤษตามที่คนเขียนในเรซูเม่จริง อย่างน้อย 6 คำ รวมคำพ้องและตำแหน่งใกล้เคียงในสาย Family และระดับงานเดียวกัน เรียงจากตรงสุดก่อน ไม่ใช่ประโยคอธิบาย',
      },
    },
  },
};

const FAMILIES = new Set(['A', 'B', 'C', 'D', 'E', 'F']);

const KNOWN_DESCRIPTION_PLANS = [
  {
    match: /ขับรถ|คนขับ|พนักงานขับ|รถรับส่ง|รถผู้บริหาร|พนักงานขับรถ/u,
    family: 'C',
    familyLabel: '🚗 Transport/Driver',
    positions: ['พนักงานขับรถ', 'คนขับรถ', 'พนักงานขับรถผู้บริหาร', 'พนักงานขับรถส่วนกลาง', 'พนักงานขับรถส่งของ', 'พนักงานขับรถตู้'],
    jobDna: 'ขับรถรับส่งคนหรือสินค้าอย่างปลอดภัย ตรงเวลา และดูแลรถตามกติกา',
  },
  {
    match: /ทดสอบระบบ|ทดสอบซอฟต์แวร์|ตรวจสอบซอฟต์แวร์|qa|quality assurance|tester/iu,
    family: 'B',
    familyLabel: '🔧 Technical-Skilled',
    positions: ['เจ้าหน้าที่ทดสอบระบบ', 'นักทดสอบซอฟต์แวร์', 'เจ้าหน้าที่ควบคุมคุณภาพ', 'เจ้าหน้าที่ประกันคุณภาพ', 'ผู้ทดสอบระบบ', 'เจ้าหน้าที่ตรวจสอบระบบ'],
    jobDna: 'ทดสอบระบบตามกรณีทดสอบ บันทึกข้อผิดพลาด และตรวจผลให้ถูกต้องก่อนใช้งาน',
  },
  {
    match: /ธุรการ|เอกสาร|คีย์ข้อมูล|ประสานงานสำนักงาน|แอดมินสำนักงาน/u,
    family: 'D',
    familyLabel: '📋 Service-Operational',
    positions: ['ธุรการ', 'เจ้าหน้าที่ธุรการ', 'แอดมิน', 'คีย์ข้อมูล', 'ประสานงาน', 'เจ้าหน้าที่สำนักงาน'],
    jobDna: 'จัดการเอกสารและข้อมูล ประสานงาน และทำงานตามขั้นตอนอย่างถูกต้อง',
  },
  {
    match: /คลังสินค้า|สโตร์|แพ็คสินค้า|จัดส่งสินค้า|หยิบสินค้า/u,
    family: 'D',
    familyLabel: '📋 Service-Operational',
    positions: ['พนักงานคลังสินค้า', 'พนักงานสโตร์', 'เจ้าหน้าที่คลังสินค้า', 'พนักงานแพ็คสินค้า', 'พนักงานจัดส่ง', 'เจ้าหน้าที่จัดส่ง'],
    jobDna: 'รับจ่ายและจัดเก็บสินค้า ตรวจนับ และทำงานตามระบบคลังให้ถูกต้อง',
  },
  {
    match: /รักษาความปลอดภัย|รปภ|ยาม|ตรวจตราอาคาร/u,
    family: 'E',
    familyLabel: '🛡️ Security/Control',
    positions: ['พนักงานรักษาความปลอดภัย', 'รปภ', 'เจ้าหน้าที่รักษาความปลอดภัย', 'ยาม', 'หัวหน้ารักษาความปลอดภัย'],
    jobDna: 'ตรวจตราพื้นที่ ควบคุมการเข้าออก และรับมือเหตุผิดปกติตามระเบียบ',
  },
  {
    match: /แม่บ้าน|ทำความสะอาด|ดูแลความสะอาด/u,
    family: 'D',
    familyLabel: '📋 Service-Operational',
    positions: ['พนักงานทำความสะอาด', 'แม่บ้าน', 'พนักงานแม่บ้าน', 'เจ้าหน้าที่ทำความสะอาด'],
    jobDna: 'ดูแลความสะอาดพื้นที่ตามมาตรฐานและตารางงาน',
  },
  {
    // Must sit before the generic electrician/ซ่อมบำรุง plan so ระบบสุขาภิบาล
    // is not searched as ช่างไฟฟ้า.
    match: /สุขาภิบาล|ประปา|ท่อ/u,
    family: 'B',
    familyLabel: '🔧 Technical-Skilled',
    positions: ['ช่างประปา', 'ช่างสุขาภิบาล', 'ช่างท่อ', 'ช่างอาคาร'],
    jobDna: 'ตรวจสอบ ซ่อมแซม และแก้ไขปรับปรุงระบบสุขาภิบาล ประปา หรือท่อ',
  },
  {
    match: /ช่างไฟ|ช่างซ่อม|ซ่อมบำรุง|ช่างเทคนิค|ช่างอาคาร/u,
    family: 'B',
    familyLabel: '🔧 Technical-Skilled',
    positions: ['ช่างเทคนิค', 'ช่างซ่อมบำรุง', 'ช่างไฟฟ้า', 'ช่างอาคาร', 'เจ้าหน้าที่ซ่อมบำรุง'],
    jobDna: 'ตรวจซ่อมและบำรุงรักษาอุปกรณ์หรือระบบตามขั้นตอนความปลอดภัย',
  },
  {
    match: /(?:ฝ่าย)?ขาย|เซลล์|เสนอขาย|ปิดการขาย|พัฒนาธุรกิจ|ดูแลลูกค้า/u,
    family: 'A',
    familyLabel: '🎭 Presentation-Forward',
    positions: ['พนักงานขาย', 'เซลล์', 'เจ้าหน้าที่ฝ่ายขาย', 'ที่ปรึกษาการขาย', 'นักพัฒนาธุรกิจ', 'ฝ่ายขาย'],
    jobDna: 'ค้นหาลูกค้า นำเสนอสินค้า ดูแลความสัมพันธ์ และปิดการขาย',
  },
];

/**
 * ยึดแผนคำค้นกับชื่อตำแหน่งในใบขอ (11 ธ.ค. 2569 เจ้าของแจ้ง "Scrap มาไม่ตรง")
 * เนื้องานในใบมักเขียนกว้าง ๆ เช่น "ปฏิบัติงานตามแผน รายงานหัวหน้า" — AI เดาสายงานจากเนื้องานแล้วพาไปคนละสาย:
 * ขอ "ช่างไฟฟ้า" ได้พนักงานฝ่ายผลิต · ขอคนขับรถได้ธุรการ · ขอดูแลสวนได้คนขับรถ (16 จาก 215 ใบใน 30 วัน)
 * - พจนานุกรมรู้จักสายของชื่อตำแหน่ง แต่แผนอยู่คนละสาย → ใช้สายของชื่อตำแหน่ง (เก็บเงื่อนไขบังคับจากเนื้องานไว้)
 * - คำค้นแรก = ตำแหน่งในพจนานุกรมที่อยู่ในชื่อ (ยาวสุด) เช่น "พนักงานขับรถ นายไทย" → "พนักงานขับรถ" · ไม่รู้จัก = ชื่อตำแหน่งเอง
 * ชื่อตำแหน่งเต็มเข้ารายการตำแหน่งที่นับว่าตรงสายเสมอ (titleTerm) — ผู้เรียกใส่ใน accepted_positions
 */
/**
 * ชื่อใบที่ไม่ใช่ชื่อตำแหน่ง (15 ธ.ค. 2569): ใบ One Bangkok ตั้งชื่อ "ทั่วไป" — ค้นคำนี้ได้คนทุกสาย
 * และนับว่าตรงสายกับทุกคนที่เคยเป็น "พนักงานทั่วไป" · ใช้ทั้งค้นและนับผ่านไม่ได้
 */
const NOT_A_TITLE = /^(?:ทั่วไป|งานทั่วไป|ตำแหน่งทั่วไป|อื่น\s*ๆ|อื่นๆ|ไม่ระบุ|-+)$/u;
export function titleUsableAsRole(title) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  return Boolean(t) && !NOT_A_TITLE.test(t);
}

/**
 * ชื่อใบที่เอาไปค้นในเว็บหางานได้ตรง ๆ: เป็นชื่อตำแหน่ง ไม่มีอังกฤษ ไม่ยาวเกิน (กติกาเดียวกับคำค้นจาก AI)
 * เช่น "A/Reception" ใช้นับผ่านได้ แต่ไม่เอาไปค้น เพราะเรซูเม่ส่วนใหญ่เขียนตำแหน่งเป็นไทย
 */
export function titleUsableAsSearchTerm(title, { allowEnglish = false } = {}) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  return titleUsableAsRole(t) && isSearchableTerm(t, { allowEnglish });
}

/**
 * ความยาวคำแบบที่คนอ่าน: ไม่นับสระบน-ล่างและวรรณยุกต์ (อักขระที่ซ้อนบนพยัญชนะ)
 * 16 ธ.ค. 2569: "ผู้จัดการฝ่ายปฏิบัติการ" นับแบบเดิมได้ 24 เกินเพดาน 22 — ถูกตัดทิ้งทุกรอบ
 * งาน Operation Manager เลยเหลือคำค้น "ผู้จัดการฝ่ายงาน" ที่ไม่มีใครใช้
 */
const THAI_COMBINING = /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/gu;
export function visibleLength(term) {
  return String(term ?? '').replace(THAI_COMBINING, '').length;
}

/**
 * คำค้นที่เว็บหางานรับได้: ไม่ใช่วลีบรรยายยาว (นับแบบไม่รวมสระ/วรรณยุกต์)
 * JobBKK รับแค่คำไทยจากรายการของเว็บ · JobThai ค้นข้อความอิสระ คำอังกฤษได้ผล
 * (16 ธ.ค. 2569: "Operation Manager" บน JobThai เจอ 25 คน — ตำแหน่งระดับผู้จัดการคนเขียนเป็นอังกฤษ)
 */
export function siteAcceptsEnglish(platform) {
  return platform === 'jobthai';
}
export function isSearchableTerm(term, { allowEnglish = false } = {}) {
  const t = String(term ?? '').trim();
  if (!t) return false;
  if (/[A-Za-z]/.test(t)) return allowEnglish && /^[A-Za-z][A-Za-z &/.-]*$/.test(t) && t.length <= 30;
  return visibleLength(t) <= 22;
}

/** งานหัวหน้าต้องมีคำค้นอย่างน้อยเท่านี้ — 15 ธ.ค. 2569 ใบ "ช่างเทคนิค" เหลือคำเดียว "ช่างควบคุมงาน" */
const MIN_SUPERVISOR_TERMS = 3;

export function anchorPlanToTitle(plan, title, { allowEnglish = false } = {}) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!t || !plan) return plan;
  if (!titleUsableAsRole(t)) return plan;
  const searchTitle = titleUsableAsSearchTerm(t, { allowEnglish }) ? t : '';
  const titlePlan = knownPositionsFromDescription(t);
  let anchored = plan;
  if (titlePlan && plan.family && titlePlan.family !== plan.family) {
    console.warn(`  [job-family] แผนจากเนื้องานอยู่สาย ${plan.familyLabel || plan.family} แต่ใบขอ "${t}" อยู่สาย ${titlePlan.familyLabel} — ใช้สายของชื่อตำแหน่ง`);
    anchored = {
      ...titlePlan,
      level: plan.level,
      jobDna: plan.jobDna || titlePlan.jobDna,
      hardFilters: plan.hardFilters || [],
      reason: `เนื้องานพาไปสาย ${plan.familyLabel || plan.family} แต่ใบขอระบุ "${t}" — ค้นตามสายของชื่อตำแหน่ง`,
      model: plan.model,
    };
  }
  const inTitle = (titlePlan?.positions || []).filter((p) => t.includes(p)).sort((a, b) => b.length - a.length)[0];
  // ระดับงานดูจากเนื้องาน: ชื่อ "ช่างอาคาร" แต่เนื้องานวางแผน/คุมทีม = หัวหน้า — ชื่อตำแหน่งบอกแค่สายงาน
  // ห้ามเอาชื่อระดับพนักงานกลับมาเป็นคำค้นหรือนับว่าผ่าน (เจ้าของ 16 พ.ย. 2569 "ค้นหาคนสวน ต่อให้เจอก็ไม่ตอบโจทย์")
  if (anchored.level === 'manager') {
    const titleIsManager = keepLevelTerms([t], 'manager').length > 0;
    const positions = keepLevelTerms([titleIsManager ? searchTitle : '', ...anchored.positions], 'manager');
    return { ...anchored, positions: positions.length ? positions : anchored.positions, titleTerm: titleIsManager ? t : undefined };
  }
  if (anchored.level === 'supervisor') {
    const titleIsSupervisor = keepLevelTerms([t], 'supervisor').length > 0;
    let positions = keepLevelTerms([titleIsSupervisor ? searchTitle : inTitle || searchTitle, ...anchored.positions], 'supervisor');
    if (positions.length < MIN_SUPERVISOR_TERMS) {
      const core = (inTitle || searchTitle).replace(/^(?:เจ้าหน้าที่|พนักงาน)\s*/u, '').trim();
      const extra = [core ? `หัวหน้า${core}` : '', !core || core.startsWith('ช่าง') ? 'หัวหน้าช่าง' : '', 'หัวหน้างาน', 'ผู้ควบคุมงาน'];
      positions = positions.length ? cleanList([...positions, ...extra]) : cleanList(extra);
    }
    return { ...anchored, positions, titleTerm: titleIsSupervisor ? t : undefined };
  }
  return { ...anchored, positions: cleanList([inTitle || searchTitle, ...anchored.positions]), titleTerm: t };
}

/**
 * งานระดับหัวหน้า: เก็บเฉพาะคำค้นที่เป็นตำแหน่งคุมคน (เจ้าของ 16 พ.ย. 2569 "ค้นหาคนสวน ต่อให้เจอก็ไม่ตอบโจทย์")
 * ใช้กับคำจาก AI · Google Trends · คำที่เคยได้คนเยอะ — ไม่พึ่งให้ AI ทำตามคำสั่งเอง
 */
const SUPERVISOR_TERM = /หัวหน้า|ผู้ควบคุม|ควบคุมงาน|โฟร์แมน|ฟอร์แมน|ซุปเปอร์ไวเซอร์|ซูเปอร์ไวเซอร์|ผู้จัดการ|ผู้ดูแลทีม|ผู้ประสานงานโครงการ|supervisor|manager|foreman|leader/i;
/**
 * งานระดับผู้จัดการ: เก็บแค่ตำแหน่งผู้จัดการ/หัวหน้าฝ่ายขึ้นไป
 * 16 ธ.ค. 2569: ใบ Operation Manager (คุมหลายไซต์ผ่านหัวหน้างาน รับผิดชอบ P&L) ระบบมีแค่ระดับหัวหน้า
 * AI ใส่ "หัวหน้างาน" "ซุปเปอร์ไวเซอร์" "ผู้ควบคุมงาน" ปน — JobBKK ได้หัวหน้าไลน์ผลิต ช่างซ่อมบำรุง ไม่ตรงงาน
 */
const MANAGER_TERM = /ผู้จัดการ|ผู้อำนวยการ|หัวหน้าฝ่าย|manager|director|head of/i;
export function keepLevelTerms(terms, level) {
  const list = cleanList(terms);
  if (level === 'manager') return list.filter((t) => MANAGER_TERM.test(t));
  return level === 'supervisor' ? list.filter((t) => SUPERVISOR_TERM.test(t)) : list;
}

/**
 * Fast, deterministic safety net for common Thai job descriptions.  A known
 * short title must not wait three minutes for AI and then search only one term.
 * It expands within the same Job Family and never invents a Hard Filter.
 */
export function knownPositionsFromDescription(description) {
  const text = String(description || '').trim();
  if (!text) return null;
  const plan = KNOWN_DESCRIPTION_PLANS.find((item) => item.match.test(text));
  if (!plan) return null;
  return {
    family: plan.family,
    familyLabel: plan.familyLabel,
    positions: [...plan.positions],
    jobDna: plan.jobDna,
    hardFilters: [],
    reason: 'ใช้พจนานุกรมคำค้นตำแหน่งไทยที่อยู่ใน Job Family เดียวกันเมื่อ AI ช้าหรือใช้งานไม่ได้',
    model: 'deterministic:thai-job-family',
  };
}

/**
 * ตำแหน่งที่นับว่า "สายงานตรง" ตอนคัดโปรไฟล์ เมื่องานระบุตำแหน่งตรง ๆ (ไม่ได้วางแผนจากเนื้องาน)
 * เดิมรับเฉพาะชื่อตำแหน่งนั้นทั้งคำ เช่น "พนักงานขับรถ นายไทย" ทำให้คนที่เคย "ขับรถส่วนกลาง"
 * ถูกตัดว่าไม่ตรงสายงาน ตอนนี้รับตำแหน่งในสายงานเดียวกันจากพจนานุกรมด้วย (ถ้าพจนานุกรมรู้จัก)
 */
export function acceptedPositionsForTitle(title) {
  const direct = String(title || '').trim();
  if (!direct) return [];
  const family = knownPositionsFromDescription(direct);
  return qualifyingPositions([direct, ...(family?.positions || [])], direct);
}

/**
 * ชื่อตำแหน่งกว้างที่ใช้ "ค้น" ได้ (เว็บหางานต้องค้นกว้างถึงจะได้คนพอ) แต่ห้าม "นับว่าตรงสาย"
 * เพราะช่างโรงงาน/คนอยากทำฝ่ายผลิตก็เขียนแบบนี้ — 11 ธ.ค. 2569 ใบช่างอาคารบุญถาวร 11–12 จาก 60 คนที่ผ่านเป็นแบบนี้
 * ยกเว้นใบขอใช้ชื่อนี้เอง (เช่นใบ "ช่างเทคนิค")
 */
const BROAD_ROLE_TERM = /^(?:ช่างเทคนิค|ช่างทั่วไป|พนักงานทั่วไป|พนักงานผลิต|พนักงานฝ่ายผลิต|พนักงานโรงงาน|พนักงานปฏิบัติการ|พนักงานปฏิบัติงาน|โอเปอเรเตอร์|operator)$/iu;

/** ตำแหน่งที่นับว่าตรงสาย = คำค้นที่ไม่กว้าง + ชื่อตำแหน่งในใบขอ (เข้าเสมอ) */
export function qualifyingPositions(terms, title) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  return cleanList([t, ...(terms || [])]).filter((term) => term === t || !BROAD_ROLE_TERM.test(term.replace(/\s+/g, '')));
}

function cleanList(v) {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  for (const x of v) {
    const s = String(x ?? '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/** เลือก provider เหมือน content-gen: anthropic (มี key) / ollama (มี base, ฟรี) / ปิด */
function pickProvider() {
  const apiKey = envString('ANTHROPIC_API_KEY');
  const ollamaBase = envString('OLLAMA_BASE_URL');
  const provider = envString('JOBFAMILY_PROVIDER', apiKey ? 'anthropic' : ollamaBase ? 'ollama' : '');
  return { provider, apiKey, ollamaBase };
}

/** parse JSON แบบทนทาน — เผื่อโมเดลใส่ reasoning/```json fence/ข้อความนำหน้า */
function parseJsonLoose(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* ลองวิธีอื่น */ }
  // ตัด <think>…</think> + code fence ออก
  const cleaned = s.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').trim();
  try { return JSON.parse(cleaned); } catch { /* ลอง extract {…} */ }
  const i = cleaned.indexOf('{');
  const j = cleaned.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(cleaned.slice(i, j + 1)); } catch { /* ยอมแพ้ */ }
  }
  return null;
}

/** Claude — structured tool output */
async function callAnthropic({ apiKey, system, tool, userMsg }) {
  const model = envString('JOBFAMILY_MODEL', 'claude-haiku-4-5');
  const client = new Anthropic({ apiKey });
  const msg = await client.messages.create({
    model,
    max_tokens: 1024,
    system,
    tools: [tool],
    tool_choice: { type: 'tool', name: tool.name },
    messages: [{ role: 'user', content: userMsg }],
  });
  const block = msg.content?.find((b) => b.type === 'tool_use' && b.name === tool.name);
  return { out: block?.input ?? null, modelUsed: model };
}

/** Ollama: ลองโมเดลที่เซิร์ฟเวอร์มีจริงตามลำดับ (ในบริษัทก่อน แล้ว cloud) — ตัวแรกที่ตอบ JSON ได้ชนะ */
async function callOllama({ base, system, tool, userMsg }) {
  return withTextModel((model) => callOllamaModel({ base, model, system, tool, userMsg }));
}

/** Ollama (server บริษัท ฟรี) — บังคับ JSON ตาม schema ผ่าน `format` (เหมือน content-gen) */
async function callOllamaModel({ base, model, system, tool, userMsg }) {
  // เครื่องบริษัท หรือ DeepSeek (ชื่อขึ้นต้น deepseek:) — chatJson เลือกทางให้
  const { content, doneReason } = await chatJson({
    base,
    model,
    system: system + '\nตอบเป็นภาษาไทย และตอบเป็น JSON ตามโครงสร้างที่กำหนดเท่านั้น ห้ามอธิบายนำ',
    user: userMsg,
    schema: tool.input_schema,
    options: { temperature: 0.4, num_predict: 2048 },
    timeoutMs: 180_000,
  });
  const out = parseJsonLoose(content);
  if (!out) throw new Error(`${model} ตอบไม่ใช่ JSON (done_reason=${doneReason ?? '?'})`);
  return { out, modelUsed: modelLabel(model) };
}

/** เรียกโมเดลตาม provider ที่เลือก — คืน {out, modelUsed} หรือ null (ปิด/ล้มเหลว) */
async function callModel({ system, tool, userMsg }) {
  const { provider, apiKey, ollamaBase } = pickProvider();
  if (!provider) return null;
  try {
    if (provider === 'ollama') return await callOllama({ base: ollamaBase, system, tool, userMsg });
    return await callAnthropic({ apiKey, system, tool, userMsg });
  } catch (e) {
    console.warn(`  [job-family] AI call failed (${provider}): ${e.message} — ข้าม`);
    return null;
  }
}

/**
 * @returns {Promise<null | {
 *   family: string, familyLabel: string, gate: string[],
 *   tiers: { green: string[], yellow: string[], red: string[], excluded: {name:string,reason:string}[] },
 *   reason: string, model: string
 * }>}
 */
export async function suggestAdjacentPositions({ position, keyword, province, platform } = {}) {
  const src = String(position || keyword || '').trim();
  if (!src) return null;

  const ctx = [
    `ตำแหน่งต้นทาง: "${src}"`,
    keyword && keyword !== position ? `คำค้นเสริม: "${keyword}"` : '',
    province ? `จังหวัด: ${province}` : '',
    platform ? `เว็บหางาน: ${platform}` : '',
  ].filter(Boolean).join('\n');

  const res = await callModel({
    system: TAXONOMY,
    tool: TOOL,
    userMsg: `จัด Job Family และเสนอตำแหน่งใกล้เคียงสำหรับ:\n${ctx}`,
  });
  if (!res) return null;
  const out = res.out;
  if (!out || !FAMILIES.has(String(out.family))) {
    console.warn('  [job-family] AI คืนผลไม่ถูกรูปแบบ (family นอก A–F) — ข้าม');
    return null;
  }

  const drop = new Set([src, keyword].filter(Boolean).map((s) => s.trim()));
  const filt = (list) => cleanList(list).filter((x) => !drop.has(x));

  return {
    family: out.family,
    familyLabel: String(out.family_label || out.family),
    gate: cleanList(out.gate),
    tiers: {
      green: filt(out.green),
      yellow: filt(out.yellow),
      red: filt(out.red),
      excluded: Array.isArray(out.excluded)
        ? out.excluded.map((e) => ({ name: String(e?.name ?? '').trim(), reason: String(e?.reason ?? '').trim() })).filter((e) => e.name)
        : [],
    },
    reason: String(out.reason || '').trim(),
    model: res.modelUsed,
  };
}

/**
 * โหมดเนื้องาน: รับคำอธิบายภาระงาน คืนชุดคำค้นตำแหน่งที่ค้นผู้สมัครได้จริง
 * (เรียงจากตรงสุด→ใกล้เคียงใน Family เดียวกัน).
 * @param {{ description: string, province?: string, platform?: string, title?: string }} args — title = ชื่อตำแหน่งในใบขอ (ยึดสายงานตามนี้)
 * @returns {Promise<null | { family:string, familyLabel:string, positions:string[], reason:string, model:string }>}
 */
export async function positionsFromDescription({ description, province, platform, title } = {}) {
  const desc = String(description || '').trim();
  if (!desc) return null;

  const allowEnglish = siteAcceptsEnglish(platform);
  const knownPlan = knownPositionsFromDescription(desc);
  // A short phrase is already a recognizable job title, not a detailed job
  // description. Prefer the stable dictionary and start sourcing immediately.
  if (knownPlan && desc.length <= 40) return anchorPlanToTitle(knownPlan, title, { allowEnglish });

  const ctx = [
    `เนื้องาน/ภาระงานที่ต้องการหาคนมาทำ:\n"${desc}"`,
    title ? `ชื่อตำแหน่งในใบขอ: "${title}" — คำค้นทุกคำต้องอยู่สายงานเดียวกับชื่อตำแหน่งนี้ ถ้าเนื้องานเขียนกว้าง ๆ ไม่บอกสายงาน ให้ยึดชื่อตำแหน่ง` : '',
    province ? `จังหวัดที่ทำงาน: ${province}` : '',
    platform ? `เว็บหางาน: ${platform}` : '',
  ].filter(Boolean).join('\n');

  const res = await callModel({
    system:
      TAXONOMY +
      '\n\n## งานตอนนี้\nผู้ใช้ให้ "เนื้องาน" (ไม่ใช่ชื่อตำแหน่ง) มา จงสรุปว่าเนื้องานนี้อยู่ Family ไหน แล้วเสนอ "คำค้นตำแหน่ง" ที่คนทำงานเนื้อแบบนี้มักใช้ตั้งชื่อตำแหน่งในเรซูเม่ เรียงจากตรงที่สุดไปใกล้เคียง เพื่อเอาไปค้นในเว็บหางานให้ได้ผู้สมัครมากที่สุด\nเป้าหมายคือ "กวาดผู้สมัครให้ได้จำนวนมาก" ให้คำค้นหลากหลาย 8–10 คำ (ระบบจะลองค้นทุกคำบนเว็บแล้วเรียงตามจำนวนคนที่เจอเอง) ครอบคลุมคำพ้องและตำแหน่งใกล้เคียงในสาย Family เดียวกัน ห้ามหลุดนอก Family' +
      '\n\n## สำคัญมาก: คำค้นต้องเป็นภาษาไทยเท่านั้น และต้อง "สั้น-กว้าง-เป็นคำที่คนใช้จริง"\nเว็บหางานเป็นเว็บไทย เรซูเม่คนไทยตั้งชื่อตำแหน่งเป็นไทย ถ้าตอบเป็นอังกฤษจะค้นไม่เจอเลย (ได้ 0 คน). ห้ามมีตัวอักษรอังกฤษในคำค้นแม้แต่คำเดียว.\nกฎความสั้น (สำคัญที่สุด): คำค้นคือ "ชื่อตำแหน่งกว้าง ๆ" ที่คนเขียนในเรซูเม่จริง ยาวไม่เกิน ~4 พยางค์หลัก ห้ามเป็นวลีบรรยายสเปกงาน.\nดี: "พนักงานขาย", "เซลล์", "ที่ปรึกษาการขาย", "นักพัฒนาธุรกิจ", "ธุรการ", "โปรแกรมเมอร์"\nแย่ (ห้ามเด็ดขาด — ค้นแล้วได้ 0): "ผู้เชี่ยวชาญด้านเทคโนโลยีการสื่อสารองค์กร", "เจ้าหน้าที่พรีเซลซอฟต์แวร์", "ที่ปรึกษาการขายโซลูชันดิจิทัล", "พนักงานขายระบบคอมพิวเตอร์"\nข้อมูลจริงจากเว็บ: "เซลล์"=100 คน, "พนักงานขาย"=200+, "นักพัฒนาธุรกิจ"=3, "นักขายซอฟต์แวร์"=0 — คำประกอบหลายส่วนแทบไม่มีใครเขียนในเรซูเม่.\nกฎบังคับ: อย่างน้อยครึ่งหนึ่งของลิสต์ต้องเป็น "คำตำแหน่งพื้นฐานยอดนิยม" (1 คำ เช่น "เซลล์", "ธุรการ", "แคชเชียร์") และเรียงคำพื้นฐานพวกนี้ไว้ต้น ๆ. ระบบมีตัวกรอง อายุ/วุฒิ/จังหวัด แม่น ๆ อยู่หลังบ้านแล้ว ไม่ต้องกลัวกว้างเกิน' +
      '\n\n## ระดับงาน (สำคัญ — ดูจากหน้าที่ ไม่ใช่ชื่อตำแหน่งที่แนบมา)\nชื่อตำแหน่งในใบขอเป็นแค่คำใบ้และอาจผิด ถ้าหน้าที่บอกว่าคุมคนอื่น เช่น วางแผน/ควบคุมการปฏิบัติงานของทีม จัดสรรกำลังคน ตรวจงานลูกทีม ตรวจการเข้างาน ขาด ลา ของพนักงาน ประสานลูกค้าแก้ปัญหาหน้างาน = งานระดับหัวหน้า\nงานระดับหัวหน้า (level = supervisor): ทุกคำค้นต้องเป็นตำแหน่งหัวหน้าในสายเดียวกัน (เช่น งานสวน → "หัวหน้าคนสวน", "หัวหน้างานสวน", "หัวหน้าไซต์งาน", "ผู้ควบคุมงาน", "โฟร์แมน", "ซุปเปอร์ไวเซอร์") ห้ามมีตำแหน่งพนักงานปฏิบัติการ (เช่น "คนสวน", "พนักงานดูแลสวน") เพราะต่อให้เจอก็ทำงานคุมทีมไม่ได้\nถ้าหน้าที่เป็นงานลงมือทำเอง ไม่มีการคุมคน (level = staff) ให้ใช้ระดับพนักงานตามปกติ\nงานระดับผู้จัดการ (level = manager): บริหารหลายทีม/หลายไซต์/หลายโครงการผ่านหัวหน้างาน หรือรับผิดชอบงบ กำไรขาดทุน (P&L) เป้าหมายธุรกิจ ทุกคำค้นต้องเป็นตำแหน่งผู้จัดการ (เช่น "ผู้จัดการฝ่ายปฏิบัติการ", "ผู้จัดการโครงการ", "ผู้จัดการไซต์") ห้ามคำระดับหัวหน้างาน เช่น "หัวหน้างาน", "ซุปเปอร์ไวเซอร์", "ผู้ควบคุมงาน" เพราะประสบการณ์ไม่ถึง และห้ามคำกว้างยอดนิยมที่ไม่ใช่ผู้จัดการ' +
      (allowEnglish
        ? '\n\n## เว็บนี้ค้นคำอังกฤษได้\nเว็บนี้ (JobThai) ค้นข้อความอิสระ และคนไทยระดับผู้จัดการ/สายออฟฟิศมักเขียนชื่อตำแหน่งในเรซูเม่เป็นอังกฤษ ให้ใส่ชื่อตำแหน่งภาษาอังกฤษที่คนใช้จริงได้ (เช่น "Operation Manager", "Project Manager") ปนกับคำไทย ยกเว้นกฎ "ไทยเท่านั้น" ข้างบน แต่ยังต้องสั้นและเป็นชื่อตำแหน่ง ไม่ใช่วลีบรรยาย'
        : '') +
      '\n\n## Hard Filter\nดึงเฉพาะเงื่อนไขบังคับที่ผู้ใช้เขียนชัดในเนื้องาน เช่น ต้องมีใบขับขี่หรือทักษะเฉพาะ ห้ามสร้างเงื่อนไขเพิ่มเอง ถ้าไม่มีให้ส่ง hard_filters เป็น [] แต่ยังต้องสรุป job_dna ของสายงาน\n\n## รูปแบบคำตอบ (บังคับ)\nตอบเป็น JSON object เดียว ใช้ key เป๊ะ ๆ ตามนี้ ห้ามใช้ job_family หรือ reasoning:\n{"family":"D","family_label":"📋 Service-Operational","level":"staff","positions":["พนักงานคลังสินค้า","พนักงานสโตร์","พนักงานแพ็คสินค้า","พนักงานขับโฟล์คลิฟท์","ธุรการคลัง","เจ้าหน้าที่จัดส่ง"],"job_dna":"ความถูกต้องและการทำงานตามระบบคลัง","hard_filters":[{"field":"license","value":"ใบขับขี่โฟล์คลิฟท์","evidence_terms":["ใบขับขี่โฟล์คลิฟท์","ใบอนุญาตขับโฟล์คลิฟท์"]}],"reason":"..."}',
    tool: allowEnglish ? DESC_TOOL_EN : DESC_TOOL,
    userMsg: `แปลงเนื้องานนี้เป็นชุดคำค้นตำแหน่ง:\n${ctx}`,
  });
  if (!res) return anchorPlanToTitle(knownPlan, title, { allowEnglish });
  const out = res.out;
  let positions = cleanList(out?.positions);
  // sanitize กันโมเดลดื้อ: ตัดคำที่มีอังกฤษปน + วลียาวเกินจริง (คนไม่เขียนแบบนี้ในเรซูเม่ → ค้นได้ 0)
  const isSearchable = (term) => isSearchableTerm(term, { allowEnglish });
  const searchable = positions.filter(isSearchable);
  if (searchable.length > 0) {
    if (searchable.length < positions.length) {
      console.warn(`  [job-family] ตัดคำค้นที่ยาว/มีอังกฤษออก ${positions.length - searchable.length} คำ: ${positions.filter((p) => !isSearchable(p)).join(', ')}`);
    }
    positions = searchable;
  } else {
    // ทุกคำโดนตัดหมด — เก็บ 3 คำที่สั้นสุดไว้ดีกว่าไม่มีอะไรเลย
    positions = positions.sort((a, b) => a.length - b.length).slice(0, 3);
    console.warn(`  [job-family] คำค้นทุกคำยาวเกิน — ใช้ 3 คำสั้นสุดแทน: ${positions.join(', ')}`);
  }
  const level = out?.level === 'manager' || out?.level === 'supervisor' ? out.level : 'staff';
  if (level !== 'staff') {
    const kept = keepLevelTerms(positions, level);
    if (kept.length < positions.length) console.warn(`  [job-family] งานระดับ${level === 'manager' ? 'ผู้จัดการ' : 'หัวหน้า'} ตัดคำค้นที่ระดับต่ำกว่าออก: ${positions.filter((p) => !kept.includes(p)).join(', ')}`);
    positions = kept;
  }
  if (!out || positions.length === 0) {
    console.warn('  [job-family] แปลงเนื้องานไม่สำเร็จ (ไม่ได้ตำแหน่ง) — ข้าม');
    return null;
  }

  const generatedPlan = {
    family: FAMILIES.has(String(out.family)) ? out.family : '',
    familyLabel: String(out.family_label || out.family || ''),
    positions,
    level,
    jobDna: String(out.job_dna || '').trim(),
    hardFilters: Array.isArray(out.hard_filters)
      ? out.hard_filters.map((f) => ({
          field: String(f?.field || 'other'),
          value: String(f?.value || '').trim(),
          evidence_terms: cleanList(f?.evidence_terms),
        })).filter((f) => f.value)
      : [],
    reason: String(out.reason || '').trim(),
    model: res.modelUsed,
  };
  return anchorPlanToTitle(generatedPlan, title, { allowEnglish });
}
