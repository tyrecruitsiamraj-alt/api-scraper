import 'server-only';
import { pool, q } from './db';
import { decryptSecret, encryptSecret } from './crypto';
import { INTEGRATION_SECRETS_DDL } from '../../src/core/jarvis-comment-leads.js';
import { DEEPSEEK_MODEL_SETTING, DEEPSEEK_SECRET, keyCheckUrl, keyProviderName } from '../../src/core/deepseek-config.js';

// กุญแจ DeepSeek ของบริษัท: เครื่อง Scrap ใช้แทนเซิร์ฟเวอร์ AI บริษัทเมื่อไม่ตอบใน 30 วิ (เจ้าของสั่ง 9 ธ.ค. 2569)

export type DeepseekKeyStatus = {
  configured: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  /** รุ่นที่เลือกไว้ · null = อัตโนมัติ */
  model: string | null;
};

export async function deepseekKeyStatus(): Promise<DeepseekKeyStatus> {
  let row: { updated_at: string; updated_by: string | null } | undefined;
  try {
    [row] = await q<{ updated_at: string; updated_by: string | null }>(
      `SELECT updated_at, updated_by FROM integration_secrets WHERE name = $1`,
      [DEEPSEEK_SECRET],
    );
  } catch {
    row = undefined; // ตารางยังไม่ถูกสร้าง = ยังไม่เคยวางกุญแจ
  }
  let model: string | null = null;
  try {
    const [m] = await q<{ secret_enc: string }>(`SELECT secret_enc FROM integration_secrets WHERE name = $1`, [DEEPSEEK_MODEL_SETTING]);
    model = m ? decryptSecret(m.secret_enc) : null;
  } catch {
    model = null;
  }
  return { configured: Boolean(row), updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null, model };
}

/** ลองกุญแจก่อนเก็บ (DeepSeek หรือ OpenRouter ตามหน้าตากุญแจ): ใช้ได้ = null · ใช้ไม่ได้ = เหตุเป็นคำ */
export async function checkDeepseekKey(key: string): Promise<string | null> {
  const name = keyProviderName(key);
  try {
    const res = await fetch(keyCheckUrl(key), {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    });
    if (res.status === 401 || res.status === 403) return `${name} ไม่รับกุญแจนี้ คัดลอกใหม่ทั้งก้อน`;
    if (!res.ok) return `${name} ตอบ ${res.status} ลองใหม่อีกครั้ง`;
    return null;
  } catch {
    return `ต่อ ${name} ไม่ได้ ลองใหม่อีกครั้ง`;
  }
}

/** เลือกรุ่น · ว่าง = อัตโนมัติ (ลบแถว) */
export async function saveDeepseekModel(model: string, by: string | null): Promise<void> {
  if (!model) {
    await q(`DELETE FROM integration_secrets WHERE name = $1`, [DEEPSEEK_MODEL_SETTING]);
    return;
  }
  await saveSecret(DEEPSEEK_MODEL_SETTING, model, by);
}

export async function saveDeepseekKey(key: string, by: string | null): Promise<void> {
  await saveSecret(DEEPSEEK_SECRET, key, by);
}

async function saveSecret(name: string, value: string, by: string | null): Promise<void> {
  const enc = encryptSecret(value);
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '3s'`);
    await client.query(INTEGRATION_SECRETS_DDL);
    await client.query(
      `INSERT INTO integration_secrets (name, secret_enc, updated_by, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (name) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [name, enc, by],
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** เอากุญแจออก (พร้อมรุ่นที่เลือก): เครื่อง Scrap กลับไปใช้เซิร์ฟเวอร์ AI บริษัทอย่างเดียว */
export async function deleteDeepseekKey(): Promise<void> {
  await q(`DELETE FROM integration_secrets WHERE name = ANY($1)`, [[DEEPSEEK_SECRET, DEEPSEEK_MODEL_SETTING]]);
}
