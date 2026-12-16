import { execFile } from 'node:child_process';
import { envString } from '../config.js';
import { DEEPSEEK_BASE, DEEPSEEK_MODEL_SETTING, DEEPSEEK_SECRET, OPENROUTER_BASE, aiApiBase, isOpenRouterKey, keyProviderName } from './deepseek-config.js';

/**
 * เลือกโมเดล AI จากที่เซิร์ฟเวอร์ Ollama มีอยู่จริง (ไม่ฝังชื่อโมเดลตัวเดียว — เซิร์ฟเวอร์เปลี่ยนโมเดลได้ตลอด)
 * - งานข้อความ (แปลงเนื้องาน/เขียนคอนเทนต์): ตัวที่ตั้งไว้ → ในบริษัทตัวอื่น → cloud ของ Ollama
 * - อ่านเรซูเม่ (localOnly): ในบริษัทเท่านั้น ห้าม cloud ของ Ollama
 * - DeepSeek (กุญแจของบริษัท วางที่หน้า ตั้งค่า › AI): สำรองทุกงานข้อความ รวมเรซูเม่ (เจ้าของตัดสิน 9 ธ.ค. 2569)
 *   เครื่องบริษัทก่อน ไม่ตอบใน 30 วิ = ใช้ DeepSeek · เพราะ 9 ธ.ค. 2569 เซิร์ฟเวอร์ AI โหลดโมเดลไม่ลงการ์ดจอ
 *   ทุกโมเดลไม่ตอบเกิน 3 นาที งานแปลงเนื้องาน/เขียนประกาศ/อ่านเรซูเม่ค้างหมด
 * - OCR (อ่านรูป): ในบริษัทเท่านั้น DeepSeek อ่านรูปไม่ได้
 */
export const DEFAULT_TEXT_MODEL = 'qwen3.5:9b';
export const DEFAULT_OCR_MODEL = 'scb10x/typhoon-ocr1.5-3b:latest';
const CACHE_MS = 5 * 60 * 1000;
const FAIL_CACHE_MS = 60 * 1000;
// เซิร์ฟเวอร์ลิสต์โมเดลที่เรียกไม่ได้ด้วย (cloud แบบเสียเงินตอบ 402) — ข้ามตัวนั้น 30 นาที
const UNUSABLE_MS = 30 * 60 * 1000;
const PROBE_MS = 10 * 60 * 1000;
const MAX_TEXT_ATTEMPTS = 3;
// เครื่องบริษัทต้องตอบคำสั้น ๆ ภายในนี้ ไม่งั้นถือว่าค้าง แล้วใช้ DeepSeek ไป 5 นาทีก่อนลองใหม่
export const LOCAL_PROBE_TIMEOUT_MS = 30_000;
const LOCAL_DOWN_MS = 5 * 60 * 1000;

export { DEEPSEEK_BASE, DEEPSEEK_SECRET };
const DEEPSEEK_PREFIX = 'deepseek:';
const DEEPSEEK_TIMEOUT_MS = 180_000;
const KEY_CACHE_MS = 60 * 1000;

let tagsCache = { at: 0, base: '', models: null, ttl: CACHE_MS };
let pdfToolCache = null;
const unusableUntil = new Map();
let localProbe = { at: 0, ttl: 0, up: false, model: null };
let keyCache = { at: 0, key: null, choice: null };
let deepseekModelCache = { at: 0, key: null, choice: null, model: null, choices: [], ttl: 0 };
let deepseekLastError = null;

export const isDeepseekModel = (name) => String(name).startsWith(DEEPSEEK_PREFIX);

/** ค่าจากตาราง integration_secrets (เข้ารหัส) · ตอนรันเทสต์ไม่แตะฐาน */
async function loadSecretFromDb(name) {
  if (process.env.NODE_TEST_CONTEXT) return null;
  const [{ query }, { decryptSecret }] = await Promise.all([import('../db/pool.js'), import('../db/crypto.js')]);
  const { rows } = await query(`SELECT secret_enc FROM "so-candidate-data".integration_secrets WHERE name = $1`, [name]);
  return rows[0]?.secret_enc ? decryptSecret(rows[0].secret_enc) : null;
}
let keyLoader = () => loadSecretFromDb(DEEPSEEK_SECRET);
let choiceLoader = () => loadSecretFromDb(DEEPSEEK_MODEL_SETTING);

/** เทสต์ใส่ตัวอ่านกุญแจ/รุ่นที่เลือกเอง (ห้ามต่อฐาน) · ล้างที่จำไว้ทั้งหมด */
export function setDeepseekKeyLoader(fn, choiceFn = async () => null) {
  keyLoader = fn;
  choiceLoader = choiceFn;
  keyCache = { at: 0, key: null, choice: null };
  deepseekModelCache = { at: 0, key: null, choice: null, model: null, choices: [], ttl: 0 };
  localProbe = { at: 0, ttl: 0, up: false, model: null };
  deepseekLastError = null;
  unusableUntil.clear();
}

async function loadKeyAndChoice() {
  if (keyCache.at && Date.now() - keyCache.at < KEY_CACHE_MS) return keyCache;
  let key = null;
  let choice = null;
  try {
    key = String((await keyLoader()) ?? '').trim() || null;
    choice = key ? String((await choiceLoader()) ?? '').trim() || null : null;
  } catch (e) {
    // ตารางยังไม่มี = ยังไม่เคยวางกุญแจ
    if (e?.code !== '42P01') console.warn(`  [ai-models] อ่านกุญแจ DeepSeek ไม่ได้ (${e.message})`);
  }
  keyCache = { at: Date.now(), key, choice };
  return keyCache;
}

async function deepseekKey() {
  return (await loadKeyAndChoice()).key;
}

/** เลือกโมเดล DeepSeek จากรายชื่อที่บัญชีใช้ได้จริง · ไม่มีกุญแจ/กุญแจใช้ไม่ได้ = null */
export async function deepseekModel() {
  const { key, choice } = await loadKeyAndChoice();
  if (!key) {
    deepseekLastError = null;
    return null;
  }
  const c = deepseekModelCache;
  if (c.key === key && c.choice === choice && Date.now() - c.at < c.ttl) return c.model;
  let model = null;
  let choices = [];
  let ttl = CACHE_MS;
  try {
    const auth = { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) };
    const provider = keyProviderName(key);
    // OpenRouter เปิดรายชื่อโมเดลให้ทุกคน กุญแจผิดก็ยังได้รายชื่อ → ลองกุญแจที่ /key ก่อน
    if (isOpenRouterKey(key)) {
      const check = await fetch(`${OPENROUTER_BASE}/key`, auth);
      if (!check.ok) throw new Error(`${provider} ไม่รับกุญแจ (HTTP ${check.status})`);
    }
    const res = await fetch(`${aiApiBase(key)}/models`, auth);
    if (!res.ok) throw new Error(`${provider} HTTP ${res.status}`);
    const ids = ((await res.json())?.data ?? []).map((m) => String(m?.id ?? '')).filter(Boolean);
    choices = deepseekChoices(ids);
    model = pickDeepseekModel(ids, choice || envString('DEEPSEEK_MODEL'));
    deepseekLastError = model ? null : `บัญชี ${provider} ไม่มีโมเดล DeepSeek ให้ใช้`;
  } catch (e) {
    deepseekLastError = String(e.message);
    ttl = FAIL_CACHE_MS;
  }
  deepseekModelCache = { at: Date.now(), key, choice, model: model ? `${DEEPSEEK_PREFIX}${model}` : null, choices, ttl };
  return deepseekModelCache.model;
}

/**
 * ตัวที่ตั้งไว้ (ถ้ามีจริง) → deepseek-chat → ตัวแรกที่ไม่ใช่โมเดลคิดนาน (reasoner/r1)
 * รายชื่อจาก OpenRouter มีทุกค่าย: เอาเฉพาะ deepseek/… ไม่เอาตัวแปรท้าย ":" (:free จำกัดจำนวนครั้ง · :batch · :tee) และตัวย่อส่วน (distill/prover)
 */
export function pickDeepseekModel(ids, preferred = '') {
  const pool = deepseekChoices(ids);
  if (preferred && pool.includes(preferred)) return preferred;
  const chat = ids.some((id) => id.includes('/')) ? 'deepseek/deepseek-chat' : 'deepseek-chat';
  if (pool.includes(chat)) return chat;
  return pool.find((id) => !/reason|[-/]r1\b/i.test(id)) ?? pool[0] ?? null;
}

/** รุ่นที่ให้คนเลือกในหน้าเว็บ: รายชื่อ OpenRouter เอาเฉพาะ deepseek/… ตัวหลัก (ไม่มี :free/:batch/:tee) ไม่เอาตัวย่อส่วน · DeepSeek ตรง = ทุกตัว */
export function deepseekChoices(ids) {
  const viaRouter = ids.some((id) => id.includes('/'));
  return viaRouter ? ids.filter((id) => id.startsWith('deepseek/') && !id.includes(':') && !/distill|prover/i.test(id)) : [...ids];
}

const isTimeout = (e) => e?.name === 'TimeoutError' || e?.name === 'AbortError' || /aborted|timeout/i.test(String(e?.message ?? ''));

/**
 * เรียกโมเดลให้ตอบ JSON — Ollama ของบริษัท หรือ DeepSeek (ชื่อขึ้นต้น deepseek:) ด้วยหน้าตาเดียวกัน
 * options: temperature · num_predict (จำนวนคำตอบสูงสุด) · num_ctx (Ollama เท่านั้น)
 * คืน { content, doneReason }
 */
export async function chatJson({ model, system, user, schema, options = {}, timeoutMs = 180_000, base = ollamaBase() }) {
  if (isDeepseekModel(model)) {
    const key = await deepseekKey();
    if (!key) throw new Error('deepseek HTTP 401 ยังไม่ได้วางกุญแจ');
    const schemaNote = schema ? `\nตอบเป็น JSON object ตามโครงสร้างนี้เท่านั้น:\n${JSON.stringify(schema)}` : '\nตอบเป็น JSON object เท่านั้น';
    const res = await fetch(`${aiApiBase(key)}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(Math.min(timeoutMs, DEEPSEEK_TIMEOUT_MS)),
      body: JSON.stringify({
        model: model.slice(DEEPSEEK_PREFIX.length),
        stream: false,
        response_format: { type: 'json_object' },
        // รุ่นใหม่ที่คิดก่อนตอบ (deepseek-v4.1-flash-1214) นับ token ที่คิดรวมในเพดาน บางรอบคิดจนหมดไม่เหลือคำตอบ
        // (16 ธ.ค. 2569: แปลงเนื้องานล้ม 2 ใน 6 รอบ ตอบว่างพร้อม done_reason=length) — ปิดการคิดเหมือน think:false ฝั่งเครื่องบริษัท
        // รุ่นที่ตั้งใจคิด (r1/reasoner) ไม่ปิด · ส่งเฉพาะ OpenRouter เพราะ DeepSeek ตรงไม่รู้จักช่องนี้
        ...(isOpenRouterKey(key) && !/reason|[-/]r1\b/i.test(model) ? { reasoning: { enabled: false } } : {}),
        ...(options.temperature != null ? { temperature: options.temperature } : {}),
        ...(options.num_predict ? { max_tokens: options.num_predict } : {}),
        messages: [
          { role: 'system', content: `${system}${schemaNote}` },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${keyProviderName(key)} HTTP ${res.status}`);
    const json = await res.json();
    const choice = json?.choices?.[0];
    return { content: String(choice?.message?.content ?? ''), doneReason: choice?.finish_reason ?? null };
  }
  if (!base) throw new Error('ยังไม่ได้ตั้งเซิร์ฟเวอร์ AI ของบริษัท');
  const res = await fetch(`${base.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      stream: false,
      think: false, // qwen3.5 เป็น thinking model — ปิด reasoning ไม่ให้กิน token จนไม่เหลือออก JSON
      options,
      ...(schema ? { format: schema } : {}),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`ollama HTTP ${res.status}`);
  const json = await res.json();
  return { content: String(json?.message?.content ?? ''), doneReason: json?.done_reason ?? null };
}

/** ชื่อโมเดลที่จดลงงาน: ollama:<ชื่อ> หรือ deepseek:<ชื่อ> */
export const modelLabel = (model) => (isDeepseekModel(model) ? model : `ollama:${model}`);

export function ollamaBase() {
  return (envString('OLLAMA_HOST') || envString('OLLAMA_BASE_URL')).replace(/\/$/, '');
}

export const isCloudModel = (name) => /(?::|-)cloud$/i.test(String(name));
export const isOcrModel = (name) => /ocr/i.test(String(name));
const isEmbeddingModel = (name) => /embed/i.test(String(name));

/** รายชื่อโมเดลบนเซิร์ฟเวอร์ (จำไว้ 5 นาที · ต่อไม่ได้ = [] จำไว้ 1 นาที) */
export async function listOllamaModels(base = ollamaBase()) {
  if (!base) return [];
  const fresh = tagsCache.models && tagsCache.base === base && Date.now() - tagsCache.at < tagsCache.ttl;
  if (fresh) return tagsCache.models;
  let models = [];
  let ttl = CACHE_MS;
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    models = (json?.models ?? []).map((m) => String(m?.name ?? '')).filter(Boolean);
  } catch (e) {
    console.warn(`  [ai-models] อ่านรายชื่อโมเดลไม่ได้ (${e.message})`);
    ttl = FAIL_CACHE_MS;
  }
  tagsCache = { at: Date.now(), base, models, ttl };
  return models;
}

function configured(listEnv, singleEnv, fallback) {
  const list = envString(listEnv).split(',').map((s) => s.trim()).filter(Boolean);
  return [...new Set([...list, envString(singleEnv), fallback].filter(Boolean))];
}

/** ลำดับโมเดลข้อความ: ที่ตั้งไว้ (ถ้ามีบนเซิร์ฟเวอร์) → ในบริษัทตัวอื่น → cloud */
export function orderTextModels(available, preferred) {
  const usable = available.filter((m) => !isOcrModel(m) && !isEmbeddingModel(m));
  const pref = preferred.filter((m) => usable.includes(m));
  const local = usable.filter((m) => !isCloudModel(m) && !pref.includes(m));
  const cloud = usable.filter((m) => isCloudModel(m) && !pref.includes(m));
  return [...pref, ...local, ...cloud];
}

/** ลำดับโมเดล OCR: ในบริษัทเท่านั้น — ที่ตั้งไว้ก่อน แล้วโมเดลที่ชื่อมี ocr */
export function orderOcrModels(available, preferred) {
  const local = available.filter((m) => !isCloudModel(m));
  const pref = preferred.filter((m) => local.includes(m));
  return [...pref, ...local.filter((m) => isOcrModel(m) && !pref.includes(m))];
}

/** 401/402/403/404 = เรียกโมเดลนี้ไม่ได้เลย (กุญแจผิด/เงินหมด/ไม่มีสิทธิ์/ไม่มีจริง) ต่างจากช้าหรือล่มชั่วคราว */
export const isUnusableModelError = (e) => /HTTP 40[1234]\b/.test(String(e?.message ?? e));

export function markModelUnusable(model) {
  unusableUntil.set(model, Date.now() + UNUSABLE_MS);
  if (localProbe.model === model) localProbe = { at: 0, ttl: 0, up: false, model: null };
  if (deepseekModelCache.model === model) deepseekModelCache = { at: 0, key: null, model: null, ttl: 0 };
}

const isUsable = (model) => !(unusableUntil.get(model) > Date.now());

/** เครื่องบริษัทค้าง (ไม่ตอบในเวลา) → ใช้ DeepSeek ไปก่อน 5 นาที */
function markLocalDown(model) {
  localProbe = { at: Date.now(), ttl: LOCAL_DOWN_MS, up: false, model };
}

/** ลองคำสั้น ๆ กับเครื่องบริษัท ตอบใน 30 วิ = ใช้ได้ (จำไว้ 10 นาที) · ไม่ตอบ = ค้าง (จำไว้ 5 นาที) */
async function localUp(model) {
  if (localProbe.model === model && Date.now() - localProbe.at < localProbe.ttl) return localProbe.up;
  let up = false;
  try {
    await chatJson({ model, system: 'ตอบสั้นที่สุด', user: 'ok', options: { num_predict: 1 }, timeoutMs: LOCAL_PROBE_TIMEOUT_MS });
    up = true;
  } catch (e) {
    if (isUnusableModelError(e)) markModelUnusable(model);
  }
  localProbe = { at: Date.now(), ttl: up ? PROBE_MS : LOCAL_DOWN_MS, up, model };
  return up;
}

/**
 * โมเดลของเซิร์ฟเวอร์บริษัทที่จะลองตามลำดับ ไม่รวมตัวที่เพิ่งเรียกไม่ได้
 * localOnly = ข้อความมีข้อมูลผู้สมัคร (อ่านเรซูเม่ที่อัปโหลด) ห้ามส่งไป cloud ของ Ollama
 */
export async function textModelCandidates({ localOnly = false } = {}) {
  const available = await listOllamaModels();
  return orderTextModels(available, configured('OLLAMA_TEXT_MODELS', 'OLLAMA_MODEL', DEFAULT_TEXT_MODEL))
    .filter(isUsable)
    .filter((m) => !localOnly || !isCloudModel(m));
}

/**
 * ลำดับที่จะลอง: เครื่องบริษัทตอบได้ = เครื่องบริษัท แล้ว DeepSeek ท้ายสุด · เครื่องบริษัทค้าง = DeepSeek ก่อน
 * ไม่มีกุญแจ DeepSeek = เหมือนเดิม (ไม่ต้องลองคำสั้นก่อน)
 */
async function textModelPlan({ localOnly = false } = {}) {
  const candidates = await textModelCandidates({ localOnly });
  const ds = await deepseekModel();
  if (!ds || !isUsable(ds)) return candidates;
  const firstLocal = candidates.find((m) => !isCloudModel(m));
  if (firstLocal && (await localUp(firstLocal))) return [...candidates, ds];
  return [ds, ...candidates.filter((m) => isCloudModel(m))];
}

/**
 * เรียก call(model) ไล่ตามลำดับจนสำเร็จ — ตัวที่เรียกไม่ได้ (402/403/404) ข้ามทันทีไม่นับรอบ
 * ล้มแบบอื่น (ช้า/ตอบผิดรูป) ลองเครื่องบริษัทได้ไม่เกิน 3 ตัว เพราะรอบละนานได้ถึง 3 นาที
 * DeepSeek ได้ลองเสมอ · เครื่องบริษัทไม่ตอบในเวลา = ข้ามตัวที่เหลือของเครื่องบริษัทไปที่ DeepSeek เลย
 */
export async function withTextModel(call, { localOnly = false } = {}) {
  const models = await textModelPlan({ localOnly });
  if (!models.length) throw new Error(localOnly ? 'เซิร์ฟเวอร์ AI ของบริษัทไม่มีโมเดลข้อความที่ใช้ได้' : 'เซิร์ฟเวอร์ AI ไม่มีโมเดลที่ใช้ได้');
  const errors = [];
  let attempts = 0;
  let localStuck = false;
  for (const model of models) {
    const deepseek = isDeepseekModel(model);
    if (!deepseek && (attempts >= MAX_TEXT_ATTEMPTS || (localStuck && !isCloudModel(model)))) continue;
    try {
      return await call(model);
    } catch (e) {
      errors.push(`${model}: ${e.message}`);
      if (deepseek) deepseekLastError = String(e.message);
      if (isUnusableModelError(e)) {
        markModelUnusable(model);
        continue;
      }
      if (deepseek) continue;
      attempts += 1;
      if (isTimeout(e) && !isCloudModel(model)) {
        markLocalDown(model);
        localStuck = true;
      }
    }
  }
  throw new Error(errors.join(' · '));
}

/** โมเดลข้อความที่ใช้ได้ตอนนี้ (บอกบนหน้าเว็บ): เครื่องบริษัทที่ตอบใน 30 วิ → DeepSeek → cloud ของ Ollama ที่ตอบได้ */
async function workingTextModel() {
  const candidates = await textModelCandidates();
  const firstLocal = candidates.find((m) => !isCloudModel(m));
  if (firstLocal && (await localUp(firstLocal))) return firstLocal;
  const ds = await deepseekModel();
  if (ds && isUsable(ds)) return ds;
  for (const model of candidates.filter((m) => isCloudModel(m)).slice(0, MAX_TEXT_ATTEMPTS)) {
    try {
      await chatJson({ model, system: 'ตอบสั้นที่สุด', user: 'ok', options: { num_predict: 1 }, timeoutMs: LOCAL_PROBE_TIMEOUT_MS });
      return model;
    } catch (e) {
      if (isUnusableModelError(e)) markModelUnusable(model);
    }
  }
  return null;
}

/** โมเดล OCR ที่ใช้ได้ตอนนี้ หรือ null = ยังไม่มีในบริษัท */
export async function ocrModel() {
  const available = await listOllamaModels();
  return orderOcrModels(available, configured('OCR_MODELS', 'OCR_MODEL', DEFAULT_OCR_MODEL))[0] ?? null;
}

const visionCache = new Map();

/** โมเดลนี้ดูรูปได้ไหม (ถามเซิร์ฟเวอร์ครั้งเดียวต่อโมเดล) */
async function canSeeImages(base, model) {
  if (visionCache.has(model)) return visionCache.get(model);
  let ok = false;
  try {
    const res = await fetch(`${base}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(8000),
    });
    ok = res.ok && ((await res.json())?.capabilities ?? []).includes('vision');
  } catch {
    return false;
  }
  visionCache.set(model, ok);
  return ok;
}

/**
 * โมเดลในบริษัทที่ดูรูปได้ (ไม่ใช่โมเดล OCR) — ใช้หาตำแหน่งรูปหน้าคนในเรซูเม่ · ห้าม cloud เพราะเป็นรูปผู้สมัคร
 * ลำดับ: RESUME_PHOTO_MODELS ที่ตั้งไว้ → ตัวอื่นในบริษัทที่ดูรูปได้ · ไม่มี = null (ข้ามการใส่รูป)
 */
export async function photoModel() {
  const base = ollamaBase();
  const available = (await listOllamaModels(base)).filter((m) => !isCloudModel(m) && !isOcrModel(m) && !isEmbeddingModel(m) && isUsable(m));
  const pref = configured('RESUME_PHOTO_MODELS', 'RESUME_PHOTO_MODEL', '').filter((m) => available.includes(m));
  for (const m of [...pref, ...available.filter((x) => !pref.includes(x))]) {
    if (await canSeeImages(base, m)) return m;
  }
  return null;
}

/** เครื่องนี้มีตัวแปลง PDF (poppler: pdftoppm) ไหม */
export async function hasPdfTool() {
  if (pdfToolCache !== null) return pdfToolCache;
  pdfToolCache = await new Promise((resolve) => {
    execFile('pdftoppm', ['-v'], (error) => resolve(!error || error.code !== 'ENOENT'));
  });
  return pdfToolCache;
}

/** สถานะ AI ของเครื่องนี้ ส่งไปกับ heartbeat ให้หน้าเว็บบอกได้ว่าใช้ได้ไหม */
export async function aiStatus() {
  const base = ollamaBase();
  const [text, ocr, pdf] = await Promise.all([workingTextModel(), ocrModel(), hasPdfTool()]);
  const key = await deepseekKey();
  return {
    server: Boolean(base),
    text_model: text,
    ocr_model: ocr,
    pdf_tool: pdf,
    // เครื่องบริษัทตอบได้ไหม (null = ไม่ได้ลอง เพราะไม่มีโมเดลในบริษัท) · DeepSeek: ยังไม่วางกุญแจ / ใช้ได้ / ใช้ไม่ได้พร้อมเหตุ
    local_ok: localProbe.model ? localProbe.up : null,
    deepseek: !key ? 'no_key' : (await deepseekModel()) ? 'ok' : 'error',
    deepseek_model: deepseekModelCache.model,
    deepseek_error: deepseekLastError,
    // ให้หน้า ตั้งค่า › AI แสดงรุ่นให้เลือก · รุ่นที่เลือกไว้แต่บัญชีไม่มีแล้ว = ใช้อัตโนมัติแทน (หน้าเว็บบอก)
    deepseek_models: key ? deepseekModelCache.choices : [],
    deepseek_choice: key ? keyCache.choice : null,
  };
}
