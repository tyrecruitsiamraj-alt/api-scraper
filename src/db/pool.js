import pg from 'pg';
import { envString } from '../config.js';

export const DB_SCHEMA = envString('DB_SCHEMA', 'so-candidate-data');

function buildConfig() {
  // Scope every connection to our schema at connect time (no race, no extra
  // round-trip). Hyphenated schema → double-quoted inside the search_path GUC.
  // ฐานใช้ร่วมกับ Jarvis และระบบอื่น: รอล็อกไม่เกิน 10 วิ (ไม่ตัด transaction ที่ค้าง — OCR ย้อนหลังถือ advisory lock ระหว่างอ่านไฟล์นานหลายนาที)
  // (24 พ.ย. 2569 ล็อกค้างทำให้ทั้งบริษัทเข้า Jarvis ไม่ได้ · ตรวจระบบ 5 ธ.ค. 2569 pool นี้ไม่มีเพดานเลย)
  const options = `-c search_path="${DB_SCHEMA}",public -c lock_timeout=10000`;
  const url = envString('DATABASE_URL');
  if (url) return { connectionString: url, options };
  // ที่อยู่ฐานข้อมูลอยู่ใน .env เท่านั้น ห้ามฝังในโค้ด (repo นี้เคยเป็น public)
  const host = envString('PGHOST');
  if (!host) throw new Error('ยังไม่ได้ตั้ง DATABASE_URL หรือ PGHOST ใน .env');
  return {
    host,
    port: Number.parseInt(envString('PGPORT', '5432'), 10),
    user: envString('PGUSER', 'root'),
    password: envString('PGPASSWORD'),
    database: envString('PGDATABASE', 'ocr_service'),
    options,
  };
}

let pool = null;

export function getPool() {
  if (pool) return pool;
  pool = new pg.Pool({ ...buildConfig(), max: 5, idleTimeoutMillis: 30_000 });
  pool.on('error', (err) => console.error('pg pool error:', err.message));
  return pool;
}

export async function query(text, params) {
  return getPool().query(text, params);
}

/** Run fn inside a transaction with a scoped client. */
export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query(`SET search_path TO "${DB_SCHEMA}"`);
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function closePool() {
  if (pool) {
    await pool.end().catch(() => {});
    pool = null;
  }
}
