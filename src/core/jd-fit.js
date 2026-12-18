/**
 * เทียบผู้สมัครกับเนื้องานด้วย AI ก่อนนับว่าผ่าน
 *
 * 18 ธ.ค. 2569 เจ้าของ: "เนื้องานคือตัวตัดสิน" — ใบ Operation Manager (BPO คุมหลายไซต์ รับผิดชอบ P&L)
 * ได้คนจากคลัง 9 คนที่ผ่านเพราะชื่อตำแหน่งมีคำว่าผู้จัดการ/Manager เช่น Project Manager งานตกแต่งภายใน
 * ช่างเขียนแบบ ธุรการ — เทียบคำในชื่อตำแหน่งอย่างเดียวแยกสายงานไม่ออก
 *
 * ส่งให้ AI แค่ตำแหน่งที่อยากทำและชื่อตำแหน่งที่เคยทำ ไม่ส่งชื่อ เบอร์ อีเมล ที่อยู่
 * AI ตอบไม่ได้ = ตัดสินไม่ได้ (คืน null) ไม่ใช่ผ่าน
 */
import { chatJson, withTextModel } from './ai-models.js';

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
export const FIT_BATCH = 15;

/** ข้อมูลที่ส่งให้ AI ต่อคน: ตำแหน่งที่อยากทำ + ชื่อตำแหน่งที่เคยทำ (ไม่มีข้อมูลระบุตัวคน) */
export function fitProfile(candidate = {}) {
  const work = Array.isArray(candidate.work_experience) ? candidate.work_experience : [];
  const titles = work
    .map((w) => {
      const title = clean(w?.position);
      if (!title) return '';
      const period = clean(w?.period || w?.duration || [w?.start, w?.end].filter(Boolean).join('–'));
      return period ? `${title} (${period.slice(0, 40)})` : title;
    })
    .filter(Boolean)
    .slice(0, 8);
  return {
    desired: clean(candidate.desired_positions).slice(0, 240),
    titles,
  };
}

export function buildFitRequest(jobDesc, profiles) {
  const system = [
    'คุณคือผู้สรรหาบุคลากรที่ตัดสินว่าผู้สมัครแต่ละคน "ตรงกับเนื้องาน" หรือไม่',
    'ดูจากหน้าที่ สายงาน และระดับงานในเนื้องาน เทียบกับตำแหน่งที่ผู้สมัครเคยทำและอยากทำ',
    'ห้ามตัดสินจากคำที่ซ้ำกันในชื่อตำแหน่งอย่างเดียว เช่น เนื้องานผู้จัดการฝ่ายปฏิบัติการงานบริการ BPO แต่ผู้สมัครเป็น Project Manager งานตกแต่งภายใน = ไม่ตรง',
    'ตรง (fit=true) เมื่อหน้าที่หลักที่เคยทำเป็นสายเดียวกันและระดับใกล้เคียงกับที่เนื้องานต้องการ แม้มาจากอุตสาหกรรมอื่น (เช่น เคยเป็น Operation Manager ธุรกิจบริการ = ตรงกับผู้จัดการฝ่ายปฏิบัติการ)',
    'เงื่อนไขที่เนื้องานเขียนว่า "พิจารณาเป็นพิเศษ" หรือ "จะได้เปรียบ" เป็นข้อดี ไม่ใช่ข้อบังคับ ห้ามใช้ตัดคนออก',
    'มีแค่ชื่อตำแหน่ง ไม่มีรายละเอียดงาน ให้ตัดสินจากชื่อตำแหน่งและระดับ ห้ามตัดเพราะ "ข้อมูลไม่พอ" ถ้าชื่อตำแหน่งที่เคยทำตรงสายและระดับ',
    'ไม่ตรง (fit=false) เมื่อเคยทำแต่สายอื่น ระดับต่ำกว่ามาก หรือไม่มีประวัติงานเลยและตำแหน่งที่อยากทำก็คนละสาย',
    'ตอบเป็น JSON: {"results":[{"id":"c1","fit":true,"reason":"เหตุผลสั้น ๆ ภาษาไทย"}]} ครบทุก id',
  ].join('\n');
  const people = profiles.map((p) => ({ id: p.id, อยากทำ: p.desired || '-', เคยทำ: p.titles.length ? p.titles : ['-'] }));
  const user = `เนื้องาน:\n"""${clean(jobDesc).slice(0, 3000)}"""\n\nผู้สมัคร:\n${JSON.stringify(people)}`;
  return { system, user };
}

/** อ่านคำตอบ AI → Map(id → {fit, reason}) · id ที่ไม่ได้ถามหรือ fit ไม่ใช่ true/false = ไม่นับ */
export function parseFitAnswer(content, ids) {
  const wanted = new Set(ids);
  let out;
  try {
    out = JSON.parse(String(content ?? '').replace(/```(?:json)?/g, '').trim());
  } catch {
    return new Map();
  }
  const list = Array.isArray(out?.results) ? out.results : Array.isArray(out) ? out : [];
  const map = new Map();
  for (const r of list) {
    const id = clean(r?.id);
    if (!wanted.has(id) || typeof r?.fit !== 'boolean') continue;
    map.set(id, { fit: r.fit, reason: clean(r?.reason).slice(0, 200) });
  }
  return map;
}

const FIT_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, fit: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['id', 'fit', 'reason'],
      },
    },
  },
  required: ['results'],
};

/**
 * @param {{ jobDesc: string, candidates: Array<Record<string, unknown>> }} args
 * @returns {Promise<null | Map<number, {fit: boolean, reason: string}>>} index ของ candidates → ผล · null = AI ตัดสินไม่ได้
 */
export async function judgeJobFit({ jobDesc, candidates }) {
  const desc = clean(jobDesc);
  if (!desc || !candidates?.length) return new Map();
  const result = new Map();
  for (let start = 0; start < candidates.length; start += FIT_BATCH) {
    const batch = candidates.slice(start, start + FIT_BATCH);
    const profiles = batch.map((c, i) => ({ id: `c${i + 1}`, ...fitProfile(c) }));
    const { system, user } = buildFitRequest(desc, profiles);
    let answer;
    try {
      answer = await withTextModel(async (model) => {
        const r = await chatJson({ model, system, user, schema: FIT_SCHEMA, options: { temperature: 0, num_predict: 2048 }, timeoutMs: 120_000 });
        const parsed = parseFitAnswer(r.content, profiles.map((p) => p.id));
        if (!parsed.size) throw new Error(`อ่านคำตอบไม่ได้ (${r.doneReason ?? 'ไม่มีเหตุ'})`);
        return parsed;
      }); // เครื่องบริษัทไม่ตอบ = ใช้ DeepSeek ได้ (เจ้าของ 18 ธ.ค. 2569) เพราะส่งแค่ชื่อตำแหน่ง ไม่มีข้อมูลระบุตัวคน
    } catch (e) {
      console.warn(`  [jd-fit] เทียบเนื้องานไม่สำเร็จ: ${String(e?.message).slice(0, 160)}`);
      return null;
    }
    profiles.forEach((p, i) => {
      const r = answer.get(p.id);
      if (r) result.set(start + i, r);
    });
  }
  return result;
}
