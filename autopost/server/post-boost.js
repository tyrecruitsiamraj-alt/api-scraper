/**
 * ═══ ดันโพสต์งานที่ Jarvis ยังรับคน (เจ้าของ 14 ธ.ค. 2569) ═══
 * - เม้นดัน: โพสต์ที่อนุมัติแล้ว + ใบ Jarvis ยังรับคน → บัญชีที่โพสต์เม้น "📌" ใต้โพสต์ตัวเอง วันละครั้ง
 *   ทำในรอบเก็บคอมเมนต์ (เปิดโพสต์อยู่แล้ว) · "ทุกวันแต่เฉพาะงานที่ Jarvis ยังรับคน" · คำ = "อิโมจิที่เป็นแบบปักหมุด"
 * - แชร์: รอบเลี้ยงบัญชีแชร์โพสต์งานของเราที่ใบยังรับคน 1 โพสต์ (บัญชีเดียวกันไม่แชร์โพสต์เดิมซ้ำ)
 *
 * ใบยังรับคนไหม: So Scraping อ่าน ERP ไม่ได้ → ถาม Jarvis ทุก 30 นาที (POST /api/integrations/so-scraping/request-status)
 * เก็บผลใน jarvis_request_status · ใช้ได้เฉพาะคำตอบ "open" ที่ถามไม่เกิน 24 ชม. · ถามไม่ได้/unknown = ไม่ดัน ไม่แชร์ (ห้ามเดาว่ายังเปิด)
 *
 * CJS ไม่มี dependency — runner (ESM) import ได้ · เทสต์ได้ด้วย node --test
 */

const BUMP_TEXT = '📌';
/** เม้นดันซ้ำได้เมื่อเม้นครั้งก่อนเกิน 20 ชม. (วันละครั้ง ไม่ล็อกเวลาเป๊ะ เพราะรอบเก็บคอมเมนต์ทุก 4 ชม.) */
const BUMP_EVERY_HOURS = 20;
/** โพสต์ที่ดัน/แชร์ได้ อายุไม่เกินกี่วัน (ช่วงเดียวกับที่ถามสถานะใบ) */
const BOOST_POST_DAYS = 30;
const STATUS_FRESH_HOURS = 24;
const STATUS_SYNC_MINUTES = 30;
const STATUS_BATCH = 200;
const STATUS_VALUES = new Set(['open', 'closed', 'unknown']);
const STATUS_POSTED = 'อนุมัติเเล้ว';

/** job_id ของงานจาก Jarvis = 'jv-' + เลขใบตัวเล็ก (src/core/jarvis-post-sync.js) */
function requestNoOfJobId(jobId) {
  const m = /^jv-(.+)$/i.exec(String(jobId ?? '').trim());
  return m ? m[1].toUpperCase() : null;
}

const requestNoSql = (col) => `upper(regexp_replace(${col}, '^jv-', '', 'i'))`;

/** เงื่อนไข SQL: งานของโพสต์ (alias.job_id) เป็นใบ Jarvis ที่ยังรับคน · tablePrefix = 'schema.' เมื่อไม่ได้ตั้ง search_path */
function jobOpenSql(alias = 'pl', tablePrefix = '') {
  return `(${alias}.job_id ILIKE 'jv-%' AND EXISTS (
     SELECT 1 FROM ${tablePrefix}jarvis_request_status s
      WHERE s.request_no = ${requestNoSql(`${alias}.job_id`)}
        AND s.status = 'open' AND s.checked_at > NOW() - INTERVAL '${STATUS_FRESH_HOURS} hours'))`;
}

function statusTableDdl(prefix = '') {
  return `CREATE TABLE IF NOT EXISTS ${prefix}jarvis_request_status (
    request_no TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
}

/**
 * ถามสถานะใบจาก Jarvis แล้วเก็บ · rowsOf(sql, params) คืน rows · schema = schema ของ autopost
 * @returns {Promise<{ asked: number, saved: number, error: string|null, skipped?: string }>}
 */
async function syncJarvisRequestStatus({ rowsOf, fetchImpl = fetch, baseUrl, apiKey, schema, timeoutMs = 20_000, force = false }) {
  const out = { asked: 0, saved: 0, error: null };
  if (!apiKey || !baseUrl) return { ...out, skipped: 'no_key' };
  const S = `"${String(schema || 'so_autopost_apiscraper').replace(/"/g, '')}".`;
  await rowsOf(statusTableDdl(S), []);
  if (!force) {
    const [last] = await rowsOf(`SELECT max(checked_at) AS at FROM ${S}jarvis_request_status`, []);
    if (last?.at && Date.now() - new Date(last.at).getTime() < STATUS_SYNC_MINUTES * 60_000) return { ...out, skipped: 'fresh' };
  }
  const rows = await rowsOf(
    `SELECT DISTINCT ${requestNoSql('job_id')} AS request_no FROM ${S}post_logs
      WHERE job_id ILIKE 'jv-%' AND created_at > NOW() - INTERVAL '${BOOST_POST_DAYS} days'`,
    []
  );
  const nos = rows.map((r) => String(r.request_no || '').trim()).filter(Boolean);
  const base = String(baseUrl).replace(/\/+$/, '');
  for (let i = 0; i < nos.length; i += STATUS_BATCH) {
    const batch = nos.slice(i, i + STATUS_BATCH);
    out.asked += batch.length;
    let res;
    try {
      res = await fetchImpl(`${base}/api/integrations/so-scraping/request-status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ request_nos: batch }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      out.error = `ต่อ Jarvis ไม่ได้: ${e?.message ?? e}`;
      return out;
    }
    if (!res.ok) {
      out.error = res.status === 404 ? 'Jarvis ยังไม่มีเส้นบอกสถานะใบ' : `Jarvis ตอบ ${res.status}`;
      return out;
    }
    const body = await res.json().catch(() => null);
    const statuses = body && typeof body.statuses === 'object' && body.statuses ? body.statuses : null;
    if (!statuses) {
      out.error = 'Jarvis ตอบรูปแบบที่อ่านไม่ออก';
      return out;
    }
    for (const no of batch) {
      const raw = String(statuses[no] ?? 'unknown').toLowerCase();
      const status = STATUS_VALUES.has(raw) ? raw : 'unknown';
      await rowsOf(
        `INSERT INTO ${S}jarvis_request_status (request_no, status, checked_at) VALUES ($1, $2, NOW())
         ON CONFLICT (request_no) DO UPDATE SET status = EXCLUDED.status, checked_at = NOW()`,
        [no, status]
      );
      out.saved += 1;
    }
  }
  return out;
}

let columnsReady = false;
/**
 * เพิ่มคอลัมน์/ตาราง (เพิ่มอย่างเดียว) ผ่าน db.query — ตั้ง search_path และล็อกสั้นให้เอง ทำครั้งเดียวต่อ process (server/ddl-once.js)
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 */
async function ensureBoostColumns(db) {
  if (columnsReady) return true;
  await db.query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS bumped_at TIMESTAMPTZ`);
  await db.query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS bump_count INTEGER NOT NULL DEFAULT 0`);
  await db.query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS bump_error TEXT`);
  await db.query(statusTableDdl());
  await db.query(
    `CREATE TABLE IF NOT EXISTS warmup_shares (
       user_id VARCHAR(50) NOT NULL,
       post_log_id TEXT NOT NULL,
       shared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       PRIMARY KEY (user_id, post_log_id)
     )`
  );
  columnsReady = true;
  return true;
}

const BUMP_DUE_SQL = `pl.post_status = '${STATUS_POSTED}'
  AND COALESCE(pl.post_link, '') <> ''
  AND pl.created_at > NOW() - INTERVAL '${BOOST_POST_DAYS} days'
  AND (pl.bumped_at IS NULL OR pl.bumped_at < NOW() - INTERVAL '${BUMP_EVERY_HOURS} hours')
  AND ${jobOpenSql('pl')}`;

/** โพสต์นี้ถึงรอบเม้นดันไหม */
async function postDueBump(db, postLogId) {
  if (!postLogId) return false;
  await ensureBoostColumns(db);
  const { rows } = await db.query(`SELECT 1 FROM post_logs pl WHERE pl.id = $1 AND ${BUMP_DUE_SQL}`, [String(postLogId)]);
  return rows.length > 0;
}

/** โพสต์ของบัญชีที่ถึงรอบเม้นดัน — พ่วงเข้ารอบเก็บคอมเมนต์ (บัญชีที่ไม่มีโพสต์ใหม่ก็ได้ดัน) */
async function takePostLogsDueBump(db, userId, limit = 30) {
  await ensureBoostColumns(db);
  const { rows } = await db.query(
    `SELECT pl.id FROM post_logs pl WHERE pl.user_id = $1 AND ${BUMP_DUE_SQL} ORDER BY pl.bumped_at NULLS FIRST, pl.created_at DESC LIMIT $2`,
    [String(userId), Math.max(1, Math.min(50, Number(limit) || 30))]
  );
  return rows.map((r) => String(r.id));
}

/** จดผลเม้นดัน · posted = กดส่งแล้ว (นับว่าดันแล้ววันนี้ กันเม้นซ้ำ) · ไม่งั้นจดเหตุ รอบหน้าลองใหม่ */
async function markBump(db, postLogId, { posted, note }) {
  const text = note ? String(note).slice(0, 300) : null;
  if (posted) {
    await db.query(`UPDATE post_logs SET bumped_at = NOW(), bump_count = bump_count + 1, bump_error = $2 WHERE id = $1`, [String(postLogId), text]);
  } else {
    await db.query(`UPDATE post_logs SET bump_error = $2 WHERE id = $1`, [String(postLogId), text]);
  }
}

/** โพสต์งานของเราที่บัญชีนี้จะแชร์ในรอบเลี้ยงบัญชี: อนุมัติแล้ว + ใบยังรับคน + บัญชีนี้ยังไม่เคยแชร์ · ไม่มี = null */
async function pickShareTarget(db, userId) {
  await ensureBoostColumns(db);
  const { rows } = await db.query(
    `SELECT pl.id, pl.post_link, pl.job_title FROM post_logs pl
      WHERE pl.post_status = '${STATUS_POSTED}' AND COALESCE(pl.post_link, '') <> ''
        AND pl.created_at > NOW() - INTERVAL '${BOOST_POST_DAYS} days'
        AND ${jobOpenSql('pl')}
        AND NOT EXISTS (SELECT 1 FROM warmup_shares w WHERE w.user_id = $1 AND w.post_log_id = pl.id::text)
      ORDER BY random() LIMIT 1`,
    [String(userId)]
  );
  return rows[0] ? { id: String(rows[0].id), post_link: String(rows[0].post_link), job_title: rows[0].job_title || null } : null;
}

async function recordShare(db, userId, postLogId) {
  await db.query(`INSERT INTO warmup_shares (user_id, post_log_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [String(userId), String(postLogId)]);
}

module.exports = {
  BUMP_TEXT,
  BUMP_EVERY_HOURS,
  BOOST_POST_DAYS,
  STATUS_SYNC_MINUTES,
  requestNoOfJobId,
  jobOpenSql,
  statusTableDdl,
  syncJarvisRequestStatus,
  ensureBoostColumns,
  postDueBump,
  takePostLogsDueBump,
  markBump,
  pickShareTarget,
  recordShare,
};
