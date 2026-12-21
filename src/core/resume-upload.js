/**
 * อัปโหลดเรซูเม่เข้าคลังผู้สมัคร (เจ้าของ 12 พ.ย. 2569)
 * ไฟล์ (PDF / Word .docx / รูป) → ข้อความ → AI ของบริษัทแยกเป็นช่องข้อมูล → บันทึก/เทียบคนเดิม
 * เรซูเม่มีข้อมูลส่วนบุคคล: ใช้โมเดลในบริษัทเท่านั้น ห้าม cloud (เหมือน OCR ไฟล์แนบ)
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { envInt } from '../config.js';
import { chatJson, deepseekModel, ollamaBase, withTextModel } from './ai-models.js';
import { extractAttachment, OCR_LOOP_STATUS } from './ollama.js';
import { applyThaiNameSplit } from './thai-name.js';
import { pdfTextJs } from './pdf-text.js';
import { ResumeReadError, MIN_TEXT_CHARS, cleanControlChars, docxText } from './resume-files.js';

export { ResumeReadError, MAX_FILE_BYTES, MAX_FILES, MIN_TEXT_CHARS, cleanControlChars, fileKind, docxText } from './resume-files.js';

const execFileP = promisify(execFile);

/**
 * ข้อความใน PDF ที่มีตัวอักษรจริง · pdf.js ก่อน (ทำงานทุกเครื่อง) · ไม่ได้ค่อยลอง pdftotext · ไม่มีทั้งคู่ = ''
 */
async function pdfTextLayer(buffer) {
  try {
    const text = await pdfTextJs(buffer);
    if (text.replace(/\s+/g, '').length >= MIN_TEXT_CHARS) return text;
  } catch (e) {
    if (/password/i.test(String(e?.name ?? '') + String(e?.message ?? ''))) throw new ResumeReadError('ไฟล์ PDF ติดรหัสผ่าน เปิดไม่ได้');
    // อ่านด้วย pdf.js ไม่ได้ ลองตัวในเครื่องต่อ
  }
  return pdfToText(buffer);
}

/** poppler: pdftotext · ไม่มีเครื่องมือ = '' */
async function pdfToText(buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'resume-'));
  try {
    const path = join(dir, 'in.pdf');
    await writeFile(path, buffer);
    const { stdout } = await execFileP('pdftotext', ['-layout', '-enc', 'UTF-8', path, '-'], { maxBuffer: 20 * 1024 * 1024 });
    return String(stdout ?? '').trim();
  } catch (e) {
    if (e?.code === 'ENOENT') return '';
    throw new ResumeReadError('เปิดไฟล์ PDF ไม่ได้ ไฟล์อาจเสียหรือติดรหัสผ่าน');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** ให้ AI อ่านรูป/PDF สแกน · บอกเหตุเป็นภาษาคนเมื่ออ่านไม่ได้ */
async function ocrText(buffer, fileType) {
  const r = await extractAttachment(buffer, fileType);
  if (r.status === 'success' && r.text) return r.text;
  if (r.waiting === 'no_ocr_model') throw new ResumeReadError('ตอนนี้เซิร์ฟเวอร์ AI ของบริษัทไม่มีโมเดลอ่านรูป อ่านไฟล์รูปหรือ PDF สแกนไม่ได้');
  if (r.waiting === 'no_pdf_tool') throw new ResumeReadError('ไฟล์นี้เป็น PDF สแกน (ในไฟล์ไม่มีตัวหนังสือ) เครื่องที่อ่านไฟล์ยังแปลง PDF เป็นรูปให้ AI อ่านไม่ได้');
  if (r.status === OCR_LOOP_STATUS) throw new ResumeReadError('AI อ่านรูปนี้ไม่จบ (อ่านวนซ้ำ) ลองส่งเป็น PDF หรือรูปที่ชัดกว่า');
  if (r.waiting) throw new ResumeReadError('ต่อเซิร์ฟเวอร์ AI ของบริษัทไม่ได้ ลองอัปโหลดใหม่อีกครั้ง');
  throw new ResumeReadError('อ่านตัวหนังสือในไฟล์ไม่ได้ ภาพอาจไม่ชัด');
}

/** ไฟล์ → ข้อความ · คืน { text, via } */
export async function extractResumeText(buffer, kind) {
  const { text, via } = await rawResumeText(buffer, kind);
  return { text: cleanControlChars(text), via };
}

async function rawResumeText(buffer, kind) {
  if (kind === 'doc') throw new ResumeReadError('ไฟล์ Word แบบเก่า (.doc) อ่านไม่ได้ เปิดแล้วบันทึกเป็น .docx หรือ PDF ก่อน');
  if (kind === 'docx') return { text: docxText(buffer), via: 'docx' };
  if (kind === 'image') return { text: await ocrText(buffer, 'png'), via: 'ocr' };
  if (kind === 'pdf') {
    const layer = await pdfTextLayer(buffer);
    if (layer.replace(/\s+/g, '').length >= MIN_TEXT_CHARS) return { text: layer, via: 'pdf' };
    return { text: await ocrText(buffer, 'pdf'), via: 'ocr' };
  }
  throw new ResumeReadError('รับเฉพาะไฟล์ PDF, Word (.docx) และรูป (JPG, PNG)');
}

const str = { type: 'string' };
const RESUME_SCHEMA = {
  type: 'object',
  properties: {
    prefix: str, first_name: str, last_name: str, full_name: str,
    phone: str, email: str, line_id: str,
    gender: str, age: str, birth_date: str, nationality: str, religion: str,
    height: str, weight: str, marital_status: str, military_status: str, driving_license: str,
    address: str, province: str, desired_positions: str, expected_salary: str, intro: str,
    education: {
      type: 'array',
      items: { type: 'object', properties: { degree: str, major: str, institution: str, graduation_year: str, gpa: str } },
    },
    work_experience: {
      type: 'array',
      items: { type: 'object', properties: { position: str, company: str, period: str, salary: str, responsibilities: str } },
    },
    hard_skills: { type: 'array', items: str },
    soft_skills: { type: 'array', items: str },
    language_skills: { type: 'array', items: { type: 'object', properties: { language: str, level: str } } },
  },
  required: ['full_name', 'phone', 'email'],
};

const SYSTEM = [
  'คุณอ่านเรซูเม่ผู้สมัครงาน แล้วแยกข้อมูลลงช่องตามโครงสร้าง JSON ที่กำหนด',
  'ใช้เฉพาะข้อมูลที่เขียนในเรซูเม่ ห้ามเดาหรือแต่งเพิ่ม ช่องไหนไม่มีให้เว้นว่าง ("" หรือ [])',
  'ความหมายของแต่ละช่อง:',
  '- prefix คำนำหน้า (นาย/นาง/นางสาว) · first_name ชื่อ · last_name นามสกุล · full_name ชื่อเต็มรวมคำนำหน้า',
  '- phone เบอร์มือถือของผู้สมัครเบอร์เดียว ตัวเลขล้วน · email · line_id',
  '- gender เพศ · age อายุเป็นตัวเลขปี (เช่น "อายุ 27 ปี" → "27") · birth_date วันเกิดตามที่เขียน',
  '- nationality สัญชาติ · religion ศาสนา · height ส่วนสูง · weight น้ำหนัก · marital_status สถานภาพ · military_status การเกณฑ์ทหาร · driving_license ใบขับขี่ที่มี',
  '- address ที่อยู่ · province จังหวัดภาษาไทย',
  '- desired_positions ตำแหน่งที่ต้องการสมัคร (หลายตำแหน่งคั่นด้วย ", ") · expected_salary เงินเดือนที่ต้องการตามที่เขียน',
  '- intro ข้อความแนะนำตัว/เป้าหมายอาชีพ (ถ้ามี)',
  '- education ทุกระดับที่เขียน เรียงล่าสุดก่อน: degree วุฒิ · major คณะ/สาขา · institution สถานศึกษา · graduation_year ปีที่จบ · gpa เกรดเฉลี่ย',
  '- work_experience ทุกงาน เรียงล่าสุดก่อน: position ตำแหน่ง · company บริษัท · period ช่วงเวลา · salary เงินเดือน · responsibilities หน้าที่',
  '  งานที่มีบริษัทหรือช่วงเวลาแต่ไม่เห็นตำแหน่ง ให้ใส่ด้วย position เว้นว่าง ห้ามตัดทิ้ง · ข้อความอาจมาจากการอ่านรูปทีละช่วง บางบรรทัดซ้ำกัน ให้รวมเป็นรายการเดียว',
  '- hard_skills ทักษะเฉพาะทาง/โปรแกรม/เครื่องมือ (เช่น Excel, ขับรถยนต์, พิมพ์ดีด) · soft_skills ทักษะทั่วไป (เช่น ทำงานเป็นทีม)',
  '- language_skills เฉพาะภาษาที่เรซูเม่เขียนถึง: language ภาษา · level ระดับ',
  'ตอบเป็น JSON เท่านั้น ห้ามอธิบาย',
].join('\n');

function parseJsonLoose(raw) {
  const s = String(raw ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').trim();
  try {
    return JSON.parse(s);
  } catch {
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i >= 0 && j > i) {
      try {
        return JSON.parse(s.slice(i, j + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * ข้อความเรซูเม่ → ช่องข้อมูล · เครื่องบริษัทก่อน ไม่ตอบใน 30 วิ = DeepSeek
 * (ไม่ส่ง cloud ของ Ollama · DeepSeek รับเรซูเม่ได้ตามที่เจ้าของตัดสิน 9 ธ.ค. 2569)
 */
export async function structureResume(text) {
  const base = ollamaBase();
  if (!base && !(await deepseekModel())) throw new ResumeReadError('เครื่องที่อ่านไฟล์ยังไม่ได้ตั้งเซิร์ฟเวอร์ AI ของบริษัท และยังไม่ได้วางกุญแจ DeepSeek');
  const body = String(text).slice(0, 12000);
  try {
    return await withTextModel(async (model) => {
      const { content } = await chatJson({
        base,
        model,
        system: SYSTEM,
        user: `เรซูเม่:\n${body}`,
        schema: RESUME_SCHEMA,
        // ค่าเริ่มของเซิร์ฟเวอร์ 4096 ไม่พอ: เราส่งเรซูเม่ได้ถึง 12,000 ตัวอักษร + คำสั่ง + คำตอบ เรซูเม่ยาวถูกตัดท้ายก่อนถึง AI
        options: { temperature: 0, num_predict: 4096, num_ctx: envInt('RESUME_NUM_CTX', 16384) },
        timeoutMs: 240_000,
      });
      const out = parseJsonLoose(content);
      if (!out || typeof out !== 'object') throw new Error('AI ตอบไม่ใช่ JSON');
      return { parsed: normalizeParsed(out, text), model };
    }, { localOnly: true });
  } catch (e) {
    if (e instanceof ResumeReadError) throw e;
    throw new ResumeReadError(`AI อ่านเรซูเม่ไม่สำเร็จ (${String(e.message).slice(0, 120)})`);
  }
}

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const list = (v) => (Array.isArray(v) ? v : []);

/** ปีล่าสุดในช่วงเวลางาน (พ.ศ. แปลงเป็น ค.ศ.) · "ปัจจุบัน" = ล่าสุดเสมอ · ไม่มีปี = null */
function latestYear(period) {
  const p = String(period ?? '');
  if (/ปัจจุบัน|present|current|now/i.test(p)) return Infinity;
  const years = (p.match(/\d{4}/g) ?? []).map(Number).map((y) => (y > 2400 ? y - 543 : y)).filter((y) => y > 1950 && y < 2100);
  return years.length ? Math.max(...years) : null;
}

/**
 * งานเรียงล่าสุดก่อนเสมอ (หัวเรซูเม่ใช้ตำแหน่งงานแรกเป็นตำแหน่งปัจจุบัน) · งานซ้ำ (บริษัท+ช่วงเวลาเดียวกัน) เหลืออันเดียว
 * 19 พ.ย. 2569: อ่านรูปทีละแถบแล้ว AI วางงานล่าสุด "2567-2568 C1 Property" ไว้ท้าย ตำแหน่งใต้ชื่อเลยเป็นงานเก่า
 */
export function orderWork(work) {
  const seen = new Map();
  for (const w of work) {
    const key = `${w.company.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')}|${w.period.replace(/\s/g, '')}`;
    const prev = seen.get(key);
    if (!prev || (w.position + w.responsibilities).length > (prev.position + prev.responsibilities).length) seen.set(key, w);
  }
  // งานที่ไม่มีปี ติดอยู่ใต้งานก่อนหน้ามัน
  let last = -Infinity;
  return [...seen.values()]
    .map((w, i) => {
      const y = latestYear(w.period);
      if (y !== null) last = y;
      return { w, i, y: y ?? last };
    })
    .sort((a, b) => (b.y === a.y ? a.i - b.i : b.y > a.y ? 1 : -1))
    .map((x) => x.w);
}

const YEAR = '(?:19|20|25)\\d{2}';
const WORK_HEAD = /ประวัติการทำงาน|ประสบการณ์(?:การ)?ทำงาน|work\s*experience|employment\s*history/i;
// หัวข้อส่วนถัดไป: บรรทัด markdown "#" หรือบรรทัดสั้นที่เป็นชื่อหัวข้อทั้งบรรทัด (กันบรรทัดหน้าที่งานที่ขึ้นต้นด้วย "ติดต่อ..." ตัดส่วนก่อนจบ)
const OTHER_HEAD = /^#|^(?:ข้อมูลส่วนตัว|ประวัติ(?:การ|ส่วนตัว)?ศึกษา|การศึกษา|ทักษะ|คุณสมบัติ|ช่องทางการติดต่อ|ข้อมูลการติดต่อ|ความสามารถ|education|skills|contact|personal)[^\d]{0,25}$/i;
const WORK_LINE = new RegExp(`^[*•\\-\\s]*(?:\\*\\*)?\\s*(${YEAR}\\s*[-–—]\\s*(?:${YEAR}|ปัจจุบัน|present|current))\\s*(?:\\*\\*)?\\s*[:：-]?\\s*(.+)$`, 'i');
const POSITION_LINE = /^[*•\-\s]*ตำแหน่ง\s*[:：-]?\s*(.+)$/;
const workKey = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * งานในส่วน "ประวัติการทำงาน" ของข้อความที่อ่านจากไฟล์ แบบบรรทัด "ปี-ปี บริษัท" (+ บรรทัด "ตำแหน่ง ..." ถัดไป)
 * ไม่เจอหัวข้อประวัติการทำงาน = ไม่เดา คืนค่าว่าง
 */
export function workLinesFromText(rawText) {
  const lines = String(rawText ?? '').split('\n').map((l) => l.trim());
  const start = lines.findIndex((l) => WORK_HEAD.test(l));
  if (start < 0) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (OTHER_HEAD.test(line.replace(/^[*•\-\s]+|\*\*/g, '')) && !WORK_HEAD.test(line)) break;
    const m = line.match(WORK_LINE);
    if (!m) continue;
    const company = clean(m[2].replace(/\*\*/g, ''));
    if (company.length < 2) continue;
    const next = lines.slice(i + 1).find(Boolean) ?? '';
    const position = next.match(POSITION_LINE)?.[1] ?? '';
    out.push({ position: clean(position), company, period: m[1].replace(/\s/g, ''), salary: '', responsibilities: '' });
  }
  return out;
}

/**
 * งานที่ข้อความในไฟล์มี แต่ AI ไม่ตอบกลับมา → เติมจากข้อความ (นับว่ามีแล้วเมื่อช่วงเวลาหรือบริษัทตรงกัน)
 * 23 พ.ย. 2569: งานล่าสุด "2567-2568 CI Property Management" ไม่มีบรรทัดตำแหน่ง AI ตัดทิ้ง ทั้งที่สั่งไว้ว่าห้ามตัด — ขึ้น 8 จาก 9 งาน
 */
export function addWorkLinesAiDropped(work, rawText) {
  const have = work.map((w) => ({ p: w.period.replace(/\D/g, ''), c: workKey(w.company) }));
  const extra = workLinesFromText(rawText).filter((t) => {
    const p = t.period.replace(/\D/g, '');
    const c = workKey(t.company);
    return !have.some((h) => (p && h.p === p) || (c && h.c && (h.c.includes(c) || c.includes(h.c))));
  });
  return [...work, ...extra];
}

/** จัดค่าที่ AI ตอบให้อยู่ในรูปเดียวกับคนที่ได้จาก Scrap */
export function normalizeParsed(out, rawText = '') {
  const r = {};
  for (const k of [
    'prefix', 'first_name', 'last_name', 'full_name', 'phone', 'email', 'line_id', 'gender', 'age', 'birth_date',
    'nationality', 'religion', 'height', 'weight', 'marital_status', 'military_status', 'driving_license',
    'address', 'province', 'desired_positions', 'expected_salary', 'intro',
  ]) r[k] = clean(out?.[k]);
  const digits = r.phone.replace(/\D/g, '');
  r.phone = digits.length >= 9 && digits.length <= 12 ? digits : '';
  r.email = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(r.email) ? r.email.toLowerCase() : '';
  r.age = r.age.match(/\d{2}/)?.[0] ?? '';
  if (!r.full_name) r.full_name = [r.prefix, r.first_name, r.last_name].filter(Boolean).join(' ');
  r.education = list(out?.education)
    .map((e) => ({ degree: clean(e?.degree), major: clean(e?.major), institution: clean(e?.institution), graduation_year: clean(e?.graduation_year), gpa: clean(e?.gpa) }))
    .filter((e) => e.institution || e.degree || e.major);
  r.work_experience = list(out?.work_experience)
    .map((w) => ({ position: clean(w?.position), company: clean(w?.company), period: clean(w?.period), salary: clean(w?.salary), responsibilities: String(w?.responsibilities ?? '').trim() }))
    .filter((w) => w.position || w.company);
  r.work_experience = orderWork(addWorkLinesAiDropped(r.work_experience, rawText));
  r.hard_skills = list(out?.hard_skills).map(clean).filter(Boolean);
  r.soft_skills = list(out?.soft_skills).map(clean).filter(Boolean);
  r.language_skills = list(out?.language_skills)
    .map((l) => ({ language: clean(l?.language), level: clean(l?.level) }))
    .filter((l) => l.language);
  // ใช้ตัวแยกชื่อไทยเดียวกับคนที่ได้จาก Scrap (คำนำหน้า / ชื่อ / นามสกุล)
  const named = applyThaiNameSplit({ name: r.full_name, prefix: r.prefix, first_name: r.first_name, last_name: r.last_name }, rawText);
  r.prefix = clean(named.prefix ?? r.prefix);
  r.first_name = clean(named.first_name ?? r.first_name);
  r.last_name = clean(named.last_name ?? r.last_name);
  r.full_name = clean(named.name ?? r.full_name) || r.full_name;
  return r;
}

/** ข้อมูลพอให้เป็นผู้สมัครไหม: ต้องมีชื่อ และมีเบอร์หรืออีเมลอย่างน้อยหนึ่งอย่าง */
export function missingEssentials(parsed) {
  if (!clean(parsed?.full_name)) return 'อ่านชื่อผู้สมัครจากไฟล์ไม่ได้';
  if (!clean(parsed?.phone) && !clean(parsed?.email)) return 'ในไฟล์ไม่มีเบอร์โทรหรืออีเมลของผู้สมัคร';
  return null;
}
