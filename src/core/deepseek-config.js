// ค่ากลางของ DeepSeek ใช้ทั้งเครื่อง Scrap (ai-models.js) และหน้าเว็บ (ตั้งค่า › AI) — ไฟล์นี้ห้าม import อะไรเพิ่ม
// กุญแจมาได้ 2 ทาง: platform.deepseek.com (ขึ้นต้น sk-) หรือ OpenRouter (ขึ้นต้น sk-or-) ดูจากหน้าตากุญแจ
// เพราะ 9 ธ.ค. 2569 เจ้าของมีกุญแจ OpenRouter แต่ระบบรอบแรกส่งไป DeepSeek ตรง ได้ "ไม่รับกุญแจนี้"
export const DEEPSEEK_SECRET = 'deepseek-api-key';
// รุ่นที่คนเลือกในหน้า ตั้งค่า › AI (ไม่มีแถว = อัตโนมัติ) เก็บในตารางเดียวกับกุญแจ
export const DEEPSEEK_MODEL_SETTING = 'deepseek-model';
export const DEEPSEEK_BASE = 'https://api.deepseek.com';
export const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

export const isOpenRouterKey = (key) => /^sk-or-/i.test(String(key ?? '').trim());
/** ที่อยู่ API ตามชนิดกุญแจ (ต่อท้ายด้วย /models · /chat/completions เหมือนกัน) */
export const aiApiBase = (key) => (isOpenRouterKey(key) ? OPENROUTER_BASE : DEEPSEEK_BASE);
/** ที่อยู่สำหรับลองกุญแจ: ต้องได้ 200 · OpenRouter /models เปิดให้ทุกคน จึงต้องลองที่ /key */
export const keyCheckUrl = (key) => (isOpenRouterKey(key) ? `${OPENROUTER_BASE}/key` : `${DEEPSEEK_BASE}/models`);
export const keyProviderName = (key) => (isOpenRouterKey(key) ? 'OpenRouter' : 'DeepSeek');
