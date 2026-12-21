/**
 * AUTO-POST Database Layer - PostgreSQL
 */
require('dotenv').config();
const { Pool } = require('pg');
const { classifyPostFailure } = require('./failure-learning');
const {
  FB_LIMIT_LOG_PREFIX, STRIKE_WINDOW_DAYS, MAX_PAUSE_HOURS, LIMIT_WARMUP_DAYS, RETIRE_AT_STRIKES, RETIRED_REASON_PREFIX, RETIRED_UNTIL,
  facebookLimitPauseHours, facebookLimitReason, facebookLimitRetireLog, retiredReason, isRetiredReason, inLimitWarmupWindow,
  strikesSinceReturnSql, returnToPostingStatements, retireByPersonStatements,
} = require('./fb-limit-pause');
const contentStatus = require('./post-content-status');
const { stopCodeForText, stopReasonLine } = require('./post-stop');
const { NETWORK_ERROR_PG, NETWORK_BACKOFF_MINUTES } = require('./network-error');
const { fbNetworkClearSql } = require('./fb-network-gate');
const postBoost = require('./post-boost');
const { linkMatchHint } = require('./jarvis-post-image');
/** โพสต์เก่าที่พ่วงไปเช็กแท็บ "เนื้อหาของคุณ" ต่อบัญชีต่อรอบเก็บคอมเมนต์ (0 = ปิด) */
const STATUS_CHECK_PER_USER = Math.max(0, Math.min(20, Number(process.env.STATUS_CHECK_PER_USER ?? 5)));
const { dailyCapCeiling, effectiveDailyCapFor, personalDailyCapFor, asPageIdOf, dailyStartOffsetMin, bangkokDay, needsWarmup, warmupStartOffsetMin, NURTURE_REASON_PREFIX } = require('./post-pacing');
/** เพดานระบบ 8 กลุ่ม/บัญชี/วัน ใน SQL (ตัวเลข ไม่ใช่ข้อความจากผู้ใช้) — ตัวเลือกบัญชีสำรองต้องเห็นเพดานเดียวกับตอนโพสต์ */
const DAILY_CAP_MAX_SQL = Number(dailyCapCeiling());

const DATABASE_URL = process.env.DATABASE_URL;
const SCHEMA = process.env.DB_SCHEMA || 'so_autopost_apiscraper';
const ASSIGNMENTS_TABLE = SCHEMA.includes('-') ? `"${SCHEMA}".assignments` : `${SCHEMA}.assignments`;
const CANDIDATE_SCHEMA = process.env.SCRAPER_SCHEMA || 'so-candidate-data';
if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(CANDIDATE_SCHEMA)) {
  throw new Error(`SCRAPER_SCHEMA ไม่ถูกต้อง: ${CANDIDATE_SCHEMA}`);
}
const CANDIDATE = `"${CANDIDATE_SCHEMA}"`;

/** ค่าตั้งของทุก connection: รอล็อกไม่เกิน 10 วิ · transaction ที่เปิดค้างเฉย ๆ เกิน 2 นาทีถูกตัด */
const POOL_SESSION_OPTIONS = '-c lock_timeout=10000 -c idle_in_transaction_session_timeout=120000';
/**
 * เพิ่มตาราง/คอลัมน์/ดัชนีแบบ IF NOT EXISTS — ทำครั้งเดียวต่อ process (เจ้าของสั่งแก้ 5 ธ.ค. 2569)
 * เดิมเครื่องโพสต์สั่ง ALTER TABLE users/post_run_queue ซ้ำทุก 5 วิตอนรับงาน ALTER ต้องล็อกทั้งตารางแม้คอลัมน์มีแล้ว
 * มีใครถือตารางค้าง = ALTER รอ แล้วทุกคำสั่งที่อ่านตารางนั้นต่อคิวตามจนช่องต่อฐานเต็ม
 * ทำแล้วจำไว้ · รอล็อกไม่เกิน 3 วิ ไม่ได้ = โยน error ให้ผู้เรียกเห็น รอบหน้าลองใหม่
 */
const { DDL_LOCK_TIMEOUT, isIdempotentDdl } = require('./ddl-once');
const ddlDone = new Set();

let pool = null;

function getPool() {
  if (!DATABASE_URL) {
    throw new Error('DATABASE_URL ไม่ได้ตั้งค่าใน .env');
  }
  if (!pool) {
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('sslmode=require') ? { rejectUnauthorized: false } : false,
      // ฐานใช้ร่วมกับ Jarvis และระบบอื่น — ห้ามรอล็อกไม่มีกำหนด ห้ามค้าง transaction (24 พ.ย. 2569 ล็อกค้างทั้งบริษัทเข้า Jarvis ไม่ได้)
      options: POOL_SESSION_OPTIONS,
    });
    pool.on('error', (err) => {
      console.error('[db] pool idle client error:', err?.message || err);
    });
  }
  return pool;
}

async function query(sql, params = []) {
  const once = isIdempotentDdl(sql, params);
  if (once && ddlDone.has(sql)) return { rows: [], rowCount: 0, command: 'SKIPPED' };
  const client = await getPool().connect();
  try {
    const schemaName = SCHEMA.includes('-') ? `"${SCHEMA}"` : SCHEMA;
    await client.query(`SET search_path TO ${schemaName}`);
    if (once) await client.query(`SET lock_timeout = '${DDL_LOCK_TIMEOUT}'`);
    const result = await client.query(sql, params);
    if (once) ddlDone.add(sql);
    return result;
  } finally {
    if (once) await client.query('RESET lock_timeout').catch(() => {});
    client.release();
  }
}

function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// --- Job Owners ---
async function ensureJobOwnersTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS job_owners (
      name VARCHAR(255) PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function getJobOwners() {
  await ensureJobOwnersTable();
  const { rows } = await query('SELECT name FROM job_owners ORDER BY name');
  return rows;
}

async function addJobOwner(name) {
  const ownerName = String(name || '').trim();
  if (!ownerName) throw new Error('name is required');
  await ensureJobOwnersTable();
  const { rows } = await query(
    `INSERT INTO job_owners (name)
     VALUES ($1)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
     RETURNING name`,
    [ownerName]
  );
  return rows[0];
}

async function deleteJobOwner(name) {
  const ownerName = String(name || '').trim();
  if (!ownerName) return false;
  await ensureJobOwnersTable();
  const { rowCount } = await query('DELETE FROM job_owners WHERE name = $1', [ownerName]);
  return rowCount > 0;
}

// --- Job Positions ---
async function ensureJobPositionsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS job_positions (
      name VARCHAR(255) PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function getJobPositions() {
  await ensureJobPositionsTable();
  const { rows } = await query('SELECT name FROM job_positions ORDER BY name');
  return rows;
}

async function addJobPosition(name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('name is required');
  await ensureJobPositionsTable();
  const { rows } = await query(
    `INSERT INTO job_positions (name)
     VALUES ($1)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
     RETURNING name`,
    [n]
  );
  return rows[0];
}

async function deleteJobPosition(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  await ensureJobPositionsTable();
  const { rowCount } = await query('DELETE FROM job_positions WHERE name = $1', [n]);
  return rowCount > 0;
}

// --- Group adders (ผู้เพิ่ม Group) ---
async function ensureGroupAddersTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS group_adders (
      name VARCHAR(255) PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function getGroupAdders() {
  await ensureGroupAddersTable();
  const { rows } = await query('SELECT name FROM group_adders ORDER BY name');
  return rows;
}

async function addGroupAdder(name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('name is required');
  await ensureGroupAddersTable();
  const { rows } = await query(
    `INSERT INTO group_adders (name)
     VALUES ($1)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
     RETURNING name`,
    [n]
  );
  return rows[0];
}

async function deleteGroupAdder(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  await ensureGroupAddersTable();
  const { rowCount } = await query('DELETE FROM group_adders WHERE name = $1', [n]);
  return rowCount > 0;
}

// --- Assignment doers (ผู้ทำ Assignment) ---
async function ensureAssignmentDoersTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS assignment_doers (
      name VARCHAR(255) PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function getAssignmentDoers() {
  await ensureAssignmentDoersTable();
  const { rows } = await query('SELECT name FROM assignment_doers ORDER BY name');
  return rows;
}

async function addAssignmentDoer(name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('name is required');
  await ensureAssignmentDoersTable();
  const { rows } = await query(
    `INSERT INTO assignment_doers (name)
     VALUES ($1)
     ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
     RETURNING name`,
    [n]
  );
  return rows[0];
}

async function deleteAssignmentDoer(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  await ensureAssignmentDoersTable();
  const { rowCount } = await query('DELETE FROM assignment_doers WHERE name = $1', [n]);
  return rowCount > 0;
}

async function deleteAllGroups() {
  const { rowCount } = await query('DELETE FROM groups');
  return rowCount;
}

// --- Users ---
async function getUsers() {
  const { rows } = await query('SELECT * FROM users ORDER BY COALESCE(NULLIF(trim(name), \'\'), env_key), env_key');
  return rows.map((r) => {
    const { fb_access_token, ...rest } = r;
    const base = `USER_${String(r.env_key || r.id).toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`;
    return {
      ...rest,
      has_fb_token: !!(fb_access_token || process.env[`${base}_FB_ACCESS_TOKEN`]),
      group_ids: r.group_ids || [],
      blacklist_groups: r.blacklist_groups || [],
      post_settings: r.post_settings || {},
    };
  });
}

async function getUserFbToken(userId) {
  const { rows } = await query('SELECT env_key, fb_access_token FROM users WHERE id = $1', [userId]);
  if (rows.length === 0) return null;
  const r = rows[0];
  const token = r.fb_access_token || process.env[`USER_${String(r.env_key || userId).toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_FB_ACCESS_TOKEN`];
  return token || null;
}

async function getUserById(id) {
  const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);
  if (rows.length === 0) return null;
  const r = rows[0];
  const { fb_access_token, ...rest } = r;
  return { ...rest, group_ids: r.group_ids || [], blacklist_groups: r.blacklist_groups || [], post_settings: r.post_settings || {} };
}

async function createUser(data) {
  const id = generateId();
  const envKey = data.env_key || id;
  const contactPhone =
    data.contact_phone != null && String(data.contact_phone).trim()
      ? String(data.contact_phone).trim().slice(0, 64)
      : null;
  await query(
    `INSERT INTO users (id, env_key, name, poster_name, sheet_url, email, password, group_ids, blacklist_groups, post_settings, fb_access_token, contact_phone)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      envKey,
      data.name || null,
      data.poster_name || null,
      data.sheet_url || null,
      data.email || null,
      data.password || null,
      JSON.stringify(data.group_ids || []),
      JSON.stringify(data.blacklist_groups || []),
      JSON.stringify(data.post_settings || {}),
      data.fb_access_token || null,
      contactPhone,
    ]
  );
  return getUserById(id);
}

async function updateUser(id, data) {
  const contactPhoneParam =
    data.contact_phone !== undefined
      ? data.contact_phone != null && String(data.contact_phone).trim()
        ? String(data.contact_phone).trim().slice(0, 64)
        : null
      : null;
  await query(
    `UPDATE users SET
      env_key = COALESCE($2, env_key),
      name = COALESCE($3, name),
      poster_name = COALESCE($4, poster_name),
      sheet_url = COALESCE($5, sheet_url),
      email = COALESCE($6, email),
      password = CASE WHEN $7::text IS NOT NULL AND $7::text <> '' THEN $7::text ELSE password END,
      group_ids = COALESCE($8, group_ids),
      blacklist_groups = COALESCE($9, blacklist_groups),
      post_settings = COALESCE($10, post_settings),
      fb_access_token = CASE WHEN $11::text IS NOT NULL THEN NULLIF($11::text, '') ELSE fb_access_token END,
      contact_phone = CASE WHEN $12::text IS NOT NULL THEN NULLIF(TRIM($12::text), '') ELSE contact_phone END,
      updated_at = NOW()
    WHERE id = $1`,
    [
      id,
      data.env_key,
      data.name,
      data.poster_name,
      data.sheet_url,
      data.email,
      data.password !== undefined ? data.password : null,
      data.group_ids ? JSON.stringify(data.group_ids) : null,
      data.blacklist_groups ? JSON.stringify(data.blacklist_groups) : null,
      data.post_settings ? JSON.stringify(data.post_settings) : null,
      data.fb_access_token !== undefined ? data.fb_access_token : null,
      data.contact_phone !== undefined ? contactPhoneParam ?? '' : null,
    ]
  );
  return getUserById(id);
}

/** ปุ่มลบในคอนโซล = เลิกใช้โพสต์ ไม่ลบแถว (ลบแถวแล้วงานโพสต์หายตาม CASCADE ใบ Jarvis จับคู่โพสต์ไม่ได้) */
async function deleteUser(id, actor = 'คอนโซล Autopost') {
  const [upd, log] = retireByPersonStatements('users', 'run_logs', id, actor);
  const client = await getPool().connect();
  try {
    await client.query(`SET search_path TO ${SCHEMA.includes('-') ? `"${SCHEMA}"` : SCHEMA}`);
    await client.query('BEGIN');
    const { rowCount } = await client.query(upd.sql, upd.params);
    if (rowCount) await client.query(log.sql, log.params);
    await client.query('COMMIT');
    return rowCount > 0;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// --- Groups ---
async function getGroups() {
  const { rows } = await query('SELECT * FROM groups ORDER BY name');
  return rows;
}

async function getGroupById(id) {
  const { rows } = await query('SELECT * FROM groups WHERE id = $1', [id]);
  return rows[0] || null;
}

async function getGroupByFbId(fbGroupId) {
  const { rows } = await query('SELECT * FROM groups WHERE fb_group_id = $1', [fbGroupId]);
  return rows[0] || null;
}

function normalizeStringArray(val) {
  if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean);
  if (typeof val === 'string') return val.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  return [];
}

async function createGroup(data) {
  await ensureGroupsDepartmentColumn();
  const id = data.id || generateId();
  const positions = normalizeStringArray(data.job_positions);
  const blacklistGroups = normalizeStringArray(data.blacklist_groups);
  const addedBy = data.added_by != null ? String(data.added_by).trim() : null;
  const provinceNote = data.province_note != null ? String(data.province_note).trim() : null;
  const department = data.department != null ? String(data.department).trim() || null : null;
  if (addedBy) await addGroupAdder(addedBy);
  const { rows } = await query(
    `INSERT INTO groups (id, name, fb_group_id, province, province_note, sheet_url, blacklist_groups, job_type, job_positions, added_by, department)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
     ON CONFLICT (fb_group_id) DO UPDATE SET
       name = COALESCE($2, groups.name),
       province = COALESCE($4, groups.province),
       province_note = COALESCE($5, groups.province_note),
       sheet_url = COALESCE($6, groups.sheet_url),
       blacklist_groups = COALESCE($7::jsonb, groups.blacklist_groups),
       job_type = COALESCE($8, groups.job_type),
       job_positions = COALESCE($9, groups.job_positions),
       added_by = COALESCE($10, groups.added_by),
       department = COALESCE($11, groups.department)
     RETURNING *`,
    [
      id,
      data.name || null,
      data.fb_group_id,
      data.province || null,
      provinceNote,
      data.sheet_url || null,
      JSON.stringify(blacklistGroups),
      data.job_type || null,
      JSON.stringify(positions),
      addedBy,
      department,
    ]
  );
  return rows[0] || getGroupById(id);
}

async function upsertGroupByFbId(fbGroupId, name = null, province = null) {
  const id = generateId();
  const { rows } = await query(
    `INSERT INTO groups (id, name, fb_group_id, province) VALUES ($1, $2, $3, $4)
     ON CONFLICT (fb_group_id) DO UPDATE SET name = COALESCE($2, groups.name), province = COALESCE($4, groups.province)
     RETURNING *`,
    [id, name || fbGroupId, fbGroupId, province]
  );
  return rows[0];
}

/** worker อ่านชื่อกลุ่มจากหน้า Facebook แล้วบันทึก (เดิมเป็น "Group <เลขกลุ่ม>") — คืน true ถ้าเปลี่ยน */
async function saveGroupName(fbGroupId, name) {
  const clean = String(name || '').trim().slice(0, 150);
  if (!clean) return false;
  const { rowCount } = await query(
    `UPDATE groups SET name = $2 WHERE fb_group_id = $1 AND name IS DISTINCT FROM $2`,
    [String(fbGroupId), clean]
  );
  return rowCount > 0;
}

async function updateGroup(id, data) {
  await ensureGroupsDepartmentColumn();
  const positions = data.job_positions !== undefined ? JSON.stringify(normalizeStringArray(data.job_positions)) : null;
  const blacklistGroups = data.blacklist_groups !== undefined ? JSON.stringify(normalizeStringArray(data.blacklist_groups)) : null;
  const addedByRaw = data.added_by;
  const addedBy = addedByRaw !== undefined && addedByRaw != null ? String(addedByRaw).trim() : null;
  const provinceNoteRaw = data.province_note;
  const provinceNote = provinceNoteRaw !== undefined && provinceNoteRaw != null ? String(provinceNoteRaw).trim() : null;
  const departmentRaw = data.department;
  const department = departmentRaw !== undefined && departmentRaw != null ? String(departmentRaw).trim() || null : null;
  if (addedBy) await addGroupAdder(addedBy);
  await query(
    `UPDATE groups SET
      name = COALESCE($2, name),
      fb_group_id = COALESCE($3, fb_group_id),
      province = COALESCE($4, province),
      province_note = COALESCE($5, province_note),
      sheet_url = COALESCE($6, sheet_url),
      blacklist_groups = COALESCE($7::jsonb, blacklist_groups),
      job_type = COALESCE($8, job_type),
      job_positions = COALESCE($9, job_positions),
      added_by = COALESCE($10, added_by),
      department = COALESCE($11, department)
    WHERE id = $1`,
    [
      id,
      data.name,
      data.fb_group_id,
      data.province,
      provinceNoteRaw !== undefined ? provinceNote : null,
      data.sheet_url,
      blacklistGroups,
      data.job_type,
      positions,
      addedByRaw !== undefined ? addedBy : null,
      departmentRaw !== undefined ? department : null,
    ]
  );
  return getGroupById(id);
}

async function deleteGroup(id) {
  const { rowCount } = await query('DELETE FROM groups WHERE id = $1', [id]);
  return rowCount > 0;
}

// --- Jobs ---
function normalizeJobRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  if (out.province == null && out.Province != null) out.province = out.Province;
  if (out.province_note == null && out.provinceNote != null) out.province_note = out.provinceNote;
  if (out.province_note == null && out.Province_note != null) out.province_note = out.Province_note;
  return out;
}

async function getJobs() {
  await ensureJobsProvinceColumns();
  await ensureJobsImageColumn();
  const { rows } = await query('SELECT * FROM jobs ORDER BY created_at DESC');
  return rows.map(normalizeJobRow);
}

async function getJobById(id) {
  await ensureJobsProvinceColumns();
  await ensureJobsImageColumn();
  const { rows } = await query('SELECT * FROM jobs WHERE id = $1', [id]);
  return normalizeJobRow(rows[0]) || null;
}

async function createJob(data) {
  await ensureJobsDepartmentColumn();
  await ensureJobsProvinceColumns();
  await ensureJobsImageColumn();
  if (data.owner) await addJobOwner(data.owner);
  if (data.job_position) await addJobPosition(data.job_position);
  const department = data.department != null ? String(data.department).trim() || null : null;
  const rawProv = data.province != null && data.province !== undefined ? data.province : data.Province;
  const rawProvNote =
    data.province_note != null && data.province_note !== undefined ? data.province_note : data.provinceNote;
  const province = rawProv != null ? String(rawProv).trim() || null : null;
  const provinceNote = rawProvNote != null ? String(rawProvNote).trim() || null : null;
  const id = generateId();
  await query(
    `INSERT INTO jobs (id, title, job_position, owner, company, department, province, province_note, caption, apply_link, comment_reply, job_type, status, image_ref)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      id,
      data.title,
      data.job_position || null,
      data.owner,
      data.company,
      department,
      province,
      provinceNote,
      data.caption || '',
      data.apply_link || null,
      data.comment_reply || null,
      data.job_type || null,
      data.status || 'pending',
      data.image_ref || null,
    ]
  );
  return getJobById(id);
}

function normJobTextField(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s.length ? s : null;
}

async function updateJob(id, data) {
  await ensureJobsDepartmentColumn();
  await ensureJobsProvinceColumns();
  await ensureJobsImageColumn();
  if (data.owner) await addJobOwner(data.owner);
  if (data.job_position) await addJobPosition(data.job_position);
  const ex = await getJobById(id);
  if (!ex) return null;

  const hasProv =
    data != null &&
    typeof data === 'object' &&
    (Object.prototype.hasOwnProperty.call(data, 'province') ||
      Object.prototype.hasOwnProperty.call(data, 'Province'));
  const hasProvNote =
    data != null &&
    typeof data === 'object' &&
    (Object.prototype.hasOwnProperty.call(data, 'province_note') ||
      Object.prototype.hasOwnProperty.call(data, 'provinceNote'));

  const rawP = data?.province !== undefined && data?.province !== null ? data.province : data?.Province;
  const rawN =
    data?.province_note !== undefined && data?.province_note !== null ? data.province_note : data?.provinceNote;

  let province;
  let provinceNote;
  if (!hasProv || !hasProvNote) {
    province = hasProv ? normJobTextField(rawP) : ex.province ?? null;
    provinceNote = hasProvNote ? normJobTextField(rawN) : ex.province_note ?? null;
  } else {
    province = normJobTextField(rawP);
    provinceNote = normJobTextField(rawN);
  }

  const { rows, rowCount } = await query(
    `UPDATE jobs SET
      title = COALESCE($2, title),
      job_position = COALESCE($3, job_position),
      owner = COALESCE($4, owner),
      company = COALESCE($5, company),
      department = COALESCE($6, department),
      province = $7,
      province_note = $8,
      caption = COALESCE($9, caption),
      apply_link = COALESCE($10, apply_link),
      comment_reply = COALESCE($11, comment_reply),
      status = COALESCE($12, status),
      image_ref = COALESCE($13, image_ref),
      updated_at = NOW()
    WHERE id = $1
    RETURNING *`,
    [
      id,
      data.title,
      data.job_position,
      data.owner,
      data.company,
      data.department,
      province,
      provinceNote,
      data.caption,
      data.apply_link,
      data.comment_reply,
      data.status,
      data.image_ref !== undefined ? data.image_ref : null,
    ]
  );
  if (!rowCount) return null;
  return normalizeJobRow(rows[0]) || null;
}

async function deleteJob(id) {
  const { rowCount } = await query('DELETE FROM jobs WHERE id = $1', [id]);
  return rowCount > 0;
}

// --- Templates ---
async function getTemplates() {
  const { rows } = await query('SELECT * FROM templates ORDER BY name');
  return rows;
}

async function getTemplateById(id) {
  const { rows } = await query('SELECT * FROM templates WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createTemplate(data) {
  if (data.owner) await addJobOwner(data.owner);
  if (data.job_position) await addJobPosition(data.job_position);
  const id = generateId();
  await query(
    `INSERT INTO templates (id, name, title, job_position, owner, company, caption, apply_link, comment_reply)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      data.name || data.title,
      data.title,
      data.job_position || null,
      data.owner,
      data.company,
      data.caption || '',
      data.apply_link || null,
      data.comment_reply || null,
    ]
  );
  return getTemplateById(id);
}

async function updateTemplate(id, data) {
  if (data.owner) await addJobOwner(data.owner);
  if (data.job_position) await addJobPosition(data.job_position);
  await query(
    `UPDATE templates SET name = COALESCE($2, name), title = COALESCE($3, title), job_position = COALESCE($4, job_position), owner = COALESCE($5, owner),
     company = COALESCE($6, company), caption = COALESCE($7, caption), apply_link = COALESCE($8, apply_link),
     comment_reply = COALESCE($9, comment_reply) WHERE id = $1`,
    [id, data.name, data.title, data.job_position, data.owner, data.company, data.caption, data.apply_link, data.comment_reply]
  );
  return getTemplateById(id);
}

async function deleteTemplate(id) {
  const { rowCount } = await query('DELETE FROM templates WHERE id = $1', [id]);
  return rowCount > 0;
}

// --- Assignments ---
/** cache: null = ยังไม่รู้, true/false = probe แล้ว */
let cachedAssignmentsHasJobIdsColumn = null;
/** Set ของชื่อคอลัมน์จริงในตาราง assignments (lower case) */
let cachedAssignmentColumnSet = null;

function invalidateAssignmentsJobIdsCache() {
  cachedAssignmentsHasJobIdsColumn = null;
  cachedAssignmentColumnSet = null;
}

async function getAssignmentColumnSet() {
  if (cachedAssignmentColumnSet !== null) return cachedAssignmentColumnSet;
  const set = new Set();
  /** ใช้ SCHEMA จาก env + regclass ของเป้าหมาย INSERT โดยตรง — อย่าพึ่ง current_schema() อย่างเดียว (อาจคนละ schema กับ ASSIGNMENTS_TABLE) */
  const { rows: iRows } = await query(
    `SELECT column_name AS c
     FROM information_schema.columns
     WHERE table_schema = $1
       AND table_name = 'assignments'`,
    [SCHEMA]
  );
  for (const r of iRows) {
    const c = String(r.c || '').toLowerCase();
    if (c) set.add(c);
  }
  try {
    const { rows: pRows } = await query(
      `SELECT a.attname::text AS c
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.oid = $1::regclass
         AND a.attnum > 0
         AND NOT a.attisdropped`,
      [ASSIGNMENTS_TABLE]
    );
    for (const r of pRows) {
      const c = String(r.c || '').toLowerCase();
      if (c) set.add(c);
    }
  } catch (_) {
    /** regclass ไม่ resolve (ชื่อผิด) — ใช้แค่ information_schema */
  }
  cachedAssignmentColumnSet = set;
  return cachedAssignmentColumnSet;
}

function is42703UndefinedJobIdColumn(err) {
  if (!err || String(err.code) !== '42703') return false;
  const s = String(err.message || '');
  return /\bjob_id\b/i.test(s) && (/does not exist/i.test(s) || /undefined column/i.test(s));
}

function isNotNullJobIdViolation(err) {
  let e = err;
  for (let i = 0; i < 5 && e; i++) {
    const code = String(e.code ?? '');
    const msg = String(e.message || '');
    if (code === '23502' && /\bjob_id\b/i.test(msg)) return true;
    e = e.cause || e.originalError;
  }
  return false;
}

/**
 * INSERT ตามคอลัมน์ที่มีจริง — ถ้ามีทั้ง job_ids และ job_id จะใส่ทั้งคู่ (กันฐานเก่า NOT NULL job_id)
 */
async function insertAssignmentRow({ id, jobIds, groupIds, doerName, department, userId, firstJobId }) {
  if (!firstJobId) {
    throw new Error('ต้องเลือกงาน (Jobs) อย่างน้อย 1 รายการใน Assignment');
  }

  const execInsert = async (cols, alwaysIncludeJobId) => {
    if (!cols.has('id')) throw new Error('ตาราง assignments ไม่มีคอลัมน์ id');
    if (!cols.has('user_id')) throw new Error('ตาราง assignments ไม่มีคอลัมน์ user_id');
    if (!cols.has('job_ids') && !cols.has('job_id') && !alwaysIncludeJobId) {
      throw new Error('ตาราง assignments ต้องมีคอลัมน์ job_ids หรือ job_id');
    }

    const names = [];
    const params = [];
    const ph = [];
    const add = (name, val, cast = '') => {
      names.push(name);
      params.push(val);
      ph.push(`$${params.length}${cast}`);
    };

    add('id', id);
    if (cols.has('job_ids')) {
      add('job_ids', JSON.stringify(jobIds), '::jsonb');
    }
    if (cols.has('group_ids')) {
      add('group_ids', JSON.stringify(Array.isArray(groupIds) ? groupIds : []), '::jsonb');
    }
    if (cols.has('doer_name')) {
      add('doer_name', doerName);
    }
    if (cols.has('department')) {
      add('department', department);
    }
    add('user_id', userId);
    if (alwaysIncludeJobId) {
      add('job_id', firstJobId);
    } else if (cols.has('job_id')) {
      add('job_id', firstJobId);
    }

    await query(
      `INSERT INTO ${ASSIGNMENTS_TABLE} (${names.join(', ')}) VALUES (${ph.join(', ')})`,
      params
    );
  };

  let cols = await getAssignmentColumnSet();
  if (!cols.has('id') || !cols.has('user_id')) {
    throw new Error(
      'ตาราง assignments ไม่มี id หรือ user_id — ตรวจสอบ DB_SCHEMA ใน .env ให้ตรง schema ที่มีตารางนี้: ' +
        ASSIGNMENTS_TABLE
    );
  }

  try {
    /** ลองใส่ job_id เสมอเมื่อมีงาน — กันฐานเก่า NOT NULL ที่ discovery พลาด */
    await execInsert(cols, true);
  } catch (e) {
    if (is42703UndefinedJobIdColumn(e)) {
      invalidateAssignmentsJobIdsCache();
      cols = await getAssignmentColumnSet();
      await execInsert(cols, false);
      return;
    }
    if (isNotNullJobIdViolation(e)) {
      await relaxAssignmentsJobIdConstraint();
      invalidateAssignmentsJobIdsCache();
      cols = await getAssignmentColumnSet();
      await execInsert(cols, true);
      return;
    }
    throw e;
  }
}

async function runAssignmentUpdateSql(id, { jobIds, groupIds, doerName, department, user_id }) {
  const cols = await getAssignmentColumnSet();
  const assigns = [];
  const params = [];

  if (jobIds !== null && cols.has('job_ids')) {
    const idx = params.length + 1;
    params.push(JSON.stringify(jobIds));
    const pj = `$${idx}`;
    assigns.push(`job_ids = COALESCE(${pj}::jsonb, job_ids)`);
    if (cols.has('job_id')) {
      assigns.push(
        `job_id = CASE WHEN jsonb_array_length(COALESCE(${pj}::jsonb, '[]'::jsonb)) > 0 THEN (${pj}::jsonb->>0) ELSE job_id END`
      );
    }
  } else if (jobIds !== null && !cols.has('job_ids') && cols.has('job_id') && jobIds.length > 0) {
    params.push(jobIds[0]);
    assigns.push(`job_id = COALESCE($${params.length}, job_id)`);
  }

  if (groupIds !== null && cols.has('group_ids')) {
    params.push(JSON.stringify(groupIds));
    assigns.push(`group_ids = COALESCE($${params.length}::jsonb, group_ids)`);
  }
  if (doerName !== undefined && cols.has('doer_name')) {
    params.push(doerName);
    assigns.push(`doer_name = COALESCE($${params.length}, doer_name)`);
  }
  if (department !== undefined && cols.has('department')) {
    params.push(department);
    assigns.push(`department = COALESCE($${params.length}, department)`);
  }
  if (user_id !== undefined && cols.has('user_id')) {
    params.push(user_id);
    assigns.push(`user_id = COALESCE($${params.length}, user_id)`);
  }

  if (assigns.length === 0) return;
  params.push(id);
  const idPh = `$${params.length}`;
  await query(`UPDATE ${ASSIGNMENTS_TABLE} SET ${assigns.join(', ')} WHERE id = ${idPh}`, params);
}

function isMissingJobIdsColumnError(err) {
  if (err && String(err.code) === '42703') {
    const s = String(err.message || '');
    return /job_ids/i.test(s);
  }
  const s = String(err?.message || err || '');
  if (!/job_ids/i.test(s)) return false;
  return /does not exist/i.test(s) || /undefined column/i.test(s);
}

/** ค่า job id ที่ใช้ได้จริง (กันพวยพวย [null], [""], length โกง) */
function normalizeAssignmentJobIds(data) {
  const raw = Array.isArray(data.job_ids)
    ? data.job_ids
    : data.job_id != null && String(data.job_id).trim() !== ''
      ? [data.job_id]
      : [];
  return raw.map((x) => (x == null ? '' : String(x).trim())).filter(Boolean);
}

/**
 * คลาย NOT NULL ของ job_id บนตารางจริง (ASSIGNMENTS_TABLE / DB_SCHEMA)
 * ห้ามพึ่ง current_schema() ใน EXISTS — ถ้า search_path ไม่ตรง env จะไม่ ALTER แล้ว INSERT job_ids จะชน NOT NULL ตลอด
 */
async function relaxAssignmentsJobIdConstraint() {
  try {
    await query(`ALTER TABLE ${ASSIGNMENTS_TABLE} ALTER COLUMN job_id DROP NOT NULL`);
  } catch (e) {
    const m = String(e?.message || e || '');
    if (/column "job_id" of relation/i.test(m) && /does not exist/i.test(m)) return;
    if (/does not exist/i.test(m) && /assignments/i.test(m)) return;
    console.warn('[db] relaxAssignmentsJobIdConstraint:', m);
  }
}

/**
 * ตรวจจาก pg_catalog ว่า "ตารางจริง" assignments มีคอลัมน์ job_ids หรือไม่
 * (ไม่ใช้ SELECT job_ids เพราะ view อาจมีคอลัมน์นี้ แต่ INSERT/UPDATE ไปที่ heap แล้วพัง)
 */
async function assignmentsHasJobIdsColumn() {
  if (cachedAssignmentsHasJobIdsColumn !== null) return cachedAssignmentsHasJobIdsColumn;
  const { rows: heapRows } = await query(
    `SELECT EXISTS (
       SELECT 1
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1
         AND c.relname = 'assignments'
         AND c.relkind IN ('r', 'p', 'f')
         AND a.attname = 'job_ids'
         AND a.attnum > 0
         AND NOT a.attisdropped
     ) AS has_job_ids`,
    [SCHEMA]
  );
  if (heapRows[0] && heapRows[0].has_job_ids) {
    cachedAssignmentsHasJobIdsColumn = true;
    return true;
  }
  const { rows: viewRows } = await query(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'assignments'
         AND column_name = 'job_ids'
     ) AS has_job_ids`,
    [SCHEMA]
  );
  cachedAssignmentsHasJobIdsColumn = !!(viewRows[0] && viewRows[0].has_job_ids);
  return cachedAssignmentsHasJobIdsColumn;
}

async function ensureAssignmentsJobIdsColumn() {
  await relaxAssignmentsJobIdConstraint();
  try {
    await query(`ALTER TABLE ${ASSIGNMENTS_TABLE} ADD COLUMN IF NOT EXISTS job_ids JSONB NOT NULL DEFAULT '[]'`);
    await query(`ALTER TABLE ${ASSIGNMENTS_TABLE} ADD COLUMN IF NOT EXISTS group_ids JSONB NOT NULL DEFAULT '[]'`);
    await query(`ALTER TABLE ${ASSIGNMENTS_TABLE} ADD COLUMN IF NOT EXISTS doer_name VARCHAR(255)`);
    await query(`ALTER TABLE ${ASSIGNMENTS_TABLE} ADD COLUMN IF NOT EXISTS department VARCHAR(255)`);
    invalidateAssignmentsJobIdsCache();
    const { rows: jc } = await query(
      `SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = $1
          AND table_name = 'assignments'
          AND column_name = 'job_id'
      ) AS x`,
      [SCHEMA]
    );
    if (jc[0] && jc[0].x) {
      await query(
        `UPDATE ${ASSIGNMENTS_TABLE}
         SET job_ids = jsonb_build_array(job_id)
         WHERE job_id IS NOT NULL
           AND (job_ids IS NULL OR job_ids = '[]'::jsonb)`
      );
      await query(`ALTER TABLE ${ASSIGNMENTS_TABLE} ALTER COLUMN job_id DROP NOT NULL`);
    }
    invalidateAssignmentsJobIdsCache();
  } catch (_) {
    // สิทธิ์ไม่พอ / ตารางพิเศษ: ใช้โหมด job_id เดิม
  }
}

async function ensureGroupsDepartmentColumn() {
  try {
    await query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS department VARCHAR(255)`);
  } catch (_) {
    // ignore if no permission / table variation
  }
}

async function ensureJobsDepartmentColumn() {
  try {
    await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS department VARCHAR(255)`);
  } catch (_) {
    // ignore if no permission / table variation
  }
}

async function ensureJobsProvinceColumns() {
  try {
    await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS province VARCHAR(255)`);
    await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS province_note VARCHAR(255)`);
  } catch (e) {
    console.error('ensureJobsProvinceColumns:', e?.message || e);
  }
}

/**
 * jobs.image_ref — ตัวชี้รูปแนบโพสต์ (Content Orchestrator เฟส 3).
 * รูปแบบที่รองรับตอนนี้: 'campaign-content:<uuid>' → รูปที่ AI สร้างเก็บใน
 * "so-candidate-data".campaign_contents.image_bytes (worker resolve → temp file → อัปโหลด FB).
 */
async function ensureJobsImageColumn() {
  try {
    await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS image_ref TEXT`);
    // ลิงก์สมัครแยกกลุ่มจาก Jarvis (server/group-apply-link.js) — DB เดิมที่ยังไม่มีคอลัมน์
    await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS group_links JSONB`);
  } catch (_) {
    // ignore if no permission / table variation
  }
}

/**
 * ดึง image bytes ของร่างคอนเทนต์จาก schema ฝั่ง scraper (cross-schema, DB เดียวกัน).
 * ใช้ตอน worker แนบรูปเข้าโพสต์. คืน null ถ้าไม่มีรูป/ไม่พบ.
 * @returns {Promise<null | { bytes: Buffer, mime: string }>}
 */
async function getCampaignContentImage(contentId) {
  const id = String(contentId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const scraperSchema = process.env.SCRAPER_DB_SCHEMA || 'so-candidate-data';
  const tbl = scraperSchema.includes('-') ? `"${scraperSchema}".campaign_contents` : `${scraperSchema}.campaign_contents`;
  try {
    const { rows } = await query(
      `SELECT image_bytes, image_mime, poster_fields FROM ${tbl} WHERE id = $1`,
      [id],
    );
    const r = rows[0];
    if (!r || !r.image_bytes) return null;
    const storedVersion = Number(r.poster_fields?.templateVersion) || 0;
    if (storedVersion !== 3) {
      throw new Error('โปสเตอร์ยังเป็นรุ่นเก่า ห้ามส่งรูปเก่าไปโพสต์ กรุณากลับไปประกอบใหม่ก่อนเผยแพร่');
    }
    return { bytes: r.image_bytes, mime: r.image_mime || 'image/png' };
  } catch (e) {
    console.error('getCampaignContentImage:', e?.message || e);
    throw e;
  }
}

async function getAssignments() {
  await ensureAssignmentsJobIdsColumn();
  const hasMulti = await assignmentsHasJobIdsColumn();
  // เรียงลำดับจากเก่าไปใหม่ เพื่อให้ลำดับการสร้าง Assignment = ลำดับการโพสต์
  const { rows } = await query(`SELECT * FROM ${ASSIGNMENTS_TABLE} ORDER BY created_at ASC`);
  if (hasMulti) {
    return rows.map((r) => ({ ...r, job_ids: r.job_ids || [], group_ids: r.group_ids || [] }));
  }
  return rows.map((r) => ({ ...r, job_ids: r.job_id ? [r.job_id] : [], group_ids: r.group_ids || [] }));
}

async function getAssignmentById(id) {
  await ensureAssignmentsJobIdsColumn();
  const hasMulti = await assignmentsHasJobIdsColumn();
  const { rows } = await query(`SELECT * FROM ${ASSIGNMENTS_TABLE} WHERE id = $1`, [id]);
  if (rows.length === 0) return null;
  const r = rows[0];
  if (hasMulti) {
    return { ...r, job_ids: r.job_ids || [], group_ids: r.group_ids || [] };
  }
  return { ...r, job_ids: r.job_id ? [r.job_id] : [], group_ids: r.group_ids || [] };
}

async function getAssignmentsByUserId(userId) {
  await ensureAssignmentsJobIdsColumn();
  const hasMulti = await assignmentsHasJobIdsColumn();
  // เรียง Assignment ของ User นี้จากเก่าไปใหม่ เพื่อให้ลำดับการโพสต์ตรงกับลำดับที่สร้าง
  const { rows } = await query(`SELECT * FROM ${ASSIGNMENTS_TABLE} WHERE user_id = $1 ORDER BY created_at ASC`, [
    userId,
  ]);
  if (hasMulti) {
    return rows.map((r) => ({ ...r, job_ids: r.job_ids || [], group_ids: r.group_ids || [] }));
  }
  return rows.map((r) => ({ ...r, job_ids: r.job_id ? [r.job_id] : [], group_ids: r.group_ids || [] }));
}

async function createAssignment(data) {
  await ensureAssignmentsJobIdsColumn();
  await relaxAssignmentsJobIdConstraint();
  const id = generateId();
  const jobIds = normalizeAssignmentJobIds(data);
  const groupIds = Array.isArray(data.group_ids) ? data.group_ids : [];
  if (!jobIds.length) {
    throw new Error('ต้องเลือกงาน (Jobs) อย่างน้อย 1 รายการใน Assignment');
  }
  const firstJobId = jobIds[0];
  const doerName = data.doer_name != null ? String(data.doer_name).trim() : null;
  const department = data.department != null ? String(data.department).trim() || null : null;
  if (doerName) await addAssignmentDoer(doerName);
  invalidateAssignmentsJobIdsCache();
  const row = {
    id,
    jobIds,
    groupIds,
    doerName,
    department,
    userId: data.user_id,
    firstJobId,
  };
  try {
    await insertAssignmentRow(row);
  } catch (err) {
    if (!isMissingJobIdsColumnError(err)) throw err;
    cachedAssignmentsHasJobIdsColumn = false;
    invalidateAssignmentsJobIdsCache();
    await insertAssignmentRow(row);
  }
  return getAssignmentById(id);
}

async function updateAssignment(id, data) {
  await ensureAssignmentsJobIdsColumn();
  await relaxAssignmentsJobIdConstraint();
  const jobIds =
    data.job_ids !== undefined
      ? normalizeAssignmentJobIds({ job_ids: Array.isArray(data.job_ids) ? data.job_ids : [] })
      : null;
  const groupIds = data.group_ids !== undefined ? (Array.isArray(data.group_ids) ? data.group_ids : []) : null;
  const doerName = data.doer_name !== undefined
    ? (data.doer_name != null ? String(data.doer_name).trim() : null)
    : undefined;
  const department = data.department !== undefined
    ? (data.department != null ? String(data.department).trim() || null : null)
    : undefined;
  if (doerName) await addAssignmentDoer(doerName);
  invalidateAssignmentsJobIdsCache();
  const fields = {
    jobIds,
    groupIds,
    doerName,
    department,
    user_id: data.user_id,
  };
  try {
    await runAssignmentUpdateSql(id, fields);
  } catch (err) {
    if (!isMissingJobIdsColumnError(err)) throw err;
    cachedAssignmentsHasJobIdsColumn = false;
    invalidateAssignmentsJobIdsCache();
    await runAssignmentUpdateSql(id, fields);
  }
  return getAssignmentById(id);
}

async function deleteAssignment(id) {
  const { rowCount } = await query(`DELETE FROM ${ASSIGNMENTS_TABLE} WHERE id = $1`, [id]);
  return rowCount > 0;
}

// --- Run Logs ---
function generateRunId() {
  return 'run_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function createRunLog(data) {
  const id = generateId();
  await query(
    `INSERT INTO run_logs (id, run_id, assignment_id, user_id, job_id, group_id, level, message, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      data.run_id || '',
      data.assignment_id || null,
      data.user_id || null,
      data.job_id || null,
      data.group_id || null,
      data.level || 'info',
      data.message || '',
      JSON.stringify(data.meta || {}),
    ]
  );
  return id;
}

async function getRunLogs(opts = {}) {
  const { run_id, limit = 200 } = opts;
  let sql = 'SELECT * FROM run_logs';
  const params = [];
  if (run_id) {
    params.push(run_id);
    sql += ` WHERE run_id = $1`;
  }
  sql += ' ORDER BY created_at DESC';
  if (limit) {
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
  }
  const { rows } = await query(sql, params);
  return rows;
}

// --- Post Logs (รูปแบบ Log File) ---
/** ลิงก์โพสต์ที่แถวอื่น (คนละงาน/คนละรอบ) ใช้อยู่แล้ว — 1 โพสต์บน Facebook ต้องมีแถวเดียว */
async function postLinkUsedElsewhere(link, { jobId = null, assignmentId = null, exceptId = null } = {}) {
  const url = String(link || '').trim().split('?')[0].replace(/\/$/, '');
  if (!url) return false;
  const { rows } = await query(
    `SELECT 1 FROM post_logs
      WHERE RTRIM(split_part(TRIM(post_link), '?', 1), '/') = $1
        AND ($4::varchar IS NULL OR id <> $4)
        AND NOT (COALESCE(job_id, '') = COALESCE($2, '') AND COALESCE(assignment_id, '') = COALESCE($3, ''))
      LIMIT 1`,
    [url, jobId, assignmentId, exceptId]
  );
  return rows.length > 0;
}

async function createPostLog(data) {
  const id = generateId();
  // บอทหยิบลิงก์โพสต์เก่าของเราในกลุ่มเดียวกันมาได้ (เคยเกิด 27 ต.ค. 2569) — ไม่บันทึกลิงก์ซ้ำ
  // ให้แถวนี้เป็น "ไม่พบลิงก์หลังโพสต์" แล้วตัวเก็บคอมเมนต์จะไปหาลิงก์ที่ถูกให้ภายหลัง
  if (data.post_link && (await postLinkUsedElsewhere(data.post_link, { jobId: data.job_id, assignmentId: data.assignment_id }))) {
    console.warn(`[post_logs] ลิงก์ ${data.post_link} มีโพสต์อื่นใช้แล้ว — บันทึกแบบไม่มีลิงก์ (job=${data.job_id || '-'} group=${data.group_id || '-'})`);
    data = { ...data, post_link: '', post_status: 'ไม่พบลิงก์หลังโพสต์' };
  }
  await query(
    `INSERT INTO post_logs (id, run_id, assignment_id, user_id, job_id, group_id, poster_name, owner, job_title, company, group_name, member_count, post_link, post_status, comment_count, customer_phone)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      id,
      data.run_id || null,
      data.assignment_id || null,
      data.user_id || null,
      data.job_id || null,
      data.group_id || null,
      data.poster_name || null,
      data.owner || null,
      data.job_title || null,
      data.company || null,
      data.group_name || null,
      data.member_count || '0',
      data.post_link || null,
      data.post_status || null,
      data.comment_count ?? 0,
      data.customer_phone || null,
    ]
  );
  // โพสต์ในนามเพจ (เจ้าของ 15 ธ.ค. 2569) — แยกนับเพดานส่วนตัวกับเพจ (buildDailyPostPlan)
  if (data.as_page_id && /^\d{5,25}$/.test(String(data.as_page_id))) {
    await ensurePostLogsPageColumn();
    await query(`UPDATE post_logs SET as_page_id = $2 WHERE id = $1`, [id, String(data.as_page_id)]);
  }
  // โพสต์รูปอย่างเดียว: แคปชันรอคอมเมนต์ใต้โพสต์ (server/caption-comment.js · คอลัมน์สร้างก่อนเปิดใช้)
  if (data.caption_comment && String(data.caption_comment).trim()) {
    await query(`UPDATE post_logs SET caption_comment = $2 WHERE id = $1`, [id, String(data.caption_comment)]);
  }
  return id;
}

async function getPostLogs(opts = {}) {
  const { run_id, limit = 500 } = opts;
  let sql = 'SELECT * FROM post_logs';
  const params = [];
  if (run_id) {
    params.push(run_id);
    sql += ` WHERE run_id = $1`;
  }
  sql += ' ORDER BY created_at ASC';
  if (limit) {
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
  }
  const { rows } = await query(sql, params);
  return rows;
}

/**
 * โพสต์สำหรับหน้า «เก็บ Comment»: ช่วงวันที่ (เขตไทย) + บัญชีที่โพสต์ต้องตรง + มีลิงก์โพสต์
 * รองรับ start_date/end_date หรือ date เดียว (เดิม)
 */
async function getPostLogsForCommentCollect(opts = {}) {
  let startStr = String(opts.start_date || opts.date || '').trim();
  let endStr = String(opts.end_date || opts.date || '').trim();
  if (startStr && !endStr) endStr = startStr;
  if (!startStr && endStr) startStr = endStr;
  const userId = String(opts.user_id || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startStr) || !/^\d{4}-\d{2}-\d{2}$/.test(endStr)) {
    throw new Error('รูปแบบวันที่ไม่ถูกต้อง ใช้ YYYY-MM-DD (start_date / end_date หรือ date)');
  }
  if (startStr > endStr) {
    throw new Error('วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด');
  }
  if (!userId) {
    throw new Error('ต้องระบุ user_id (บัญชีที่โพสต์)');
  }
  const limit = Math.min(Math.max(parseInt(String(opts.limit), 10) || 500, 1), 2000);
  const userMatchSql = `
    (
        pl.user_id = $3::varchar
        OR (
          pl.user_id IS NULL
          AND NULLIF(TRIM(COALESCE(pl.poster_name, '')), '') IS NOT NULL
          AND (
            (NULLIF(TRIM(COALESCE(sel.poster_name, '')), '') IS NOT NULL
              AND LOWER(TRIM(pl.poster_name)) = LOWER(TRIM(sel.poster_name)))
            OR (NULLIF(TRIM(COALESCE(sel.name, '')), '') IS NOT NULL
              AND LOWER(TRIM(pl.poster_name)) = LOWER(TRIM(sel.name)))
          )
        )
      )`;
  const statsSql = `
    SELECT
      COUNT(*)::int AS total_in_range,
      COUNT(*) FILTER (WHERE pl.post_link IS NOT NULL AND TRIM(pl.post_link) <> '')::int AS with_link
    FROM post_logs pl
    INNER JOIN users sel ON sel.id = $3::varchar
    LEFT JOIN users u ON u.id = pl.user_id
    WHERE (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date BETWEEN $1::date AND $2::date
      AND ${userMatchSql}
  `;
  const sql = `
    SELECT
      pl.id,
      pl.created_at,
      pl.run_id,
      pl.assignment_id,
      pl.user_id,
      pl.job_id,
      pl.group_id,
      pl.poster_name,
      pl.owner,
      pl.job_title,
      pl.company,
      pl.group_name,
      pl.member_count,
      pl.post_link,
      pl.post_status,
      pl.comment_count,
      pl.customer_phone,
      COALESCE(u.name, sel.name) AS fb_account_name,
      COALESCE(u.email, sel.email) AS fb_account_email
    FROM post_logs pl
    INNER JOIN users sel ON sel.id = $3::varchar
    LEFT JOIN users u ON u.id = pl.user_id
    WHERE (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date BETWEEN $1::date AND $2::date
      AND ${userMatchSql}
      AND (
        (pl.post_link IS NOT NULL AND TRIM(pl.post_link) <> '')
        OR (
          $5::boolean
          AND NULLIF(TRIM(COALESCE(pl.group_id, '')), '') IS NOT NULL
          AND pl.created_at > NOW() - INTERVAL '7 days'
          AND NOT EXISTS (
            SELECT 1 FROM post_logs o
            WHERE o.id <> pl.id
              AND o.user_id = pl.user_id
              AND o.group_id = pl.group_id
              AND COALESCE(o.job_id, '') = COALESCE(pl.job_id, '')
              AND o.post_link IS NOT NULL AND TRIM(o.post_link) <> ''
          )
        )
      )
    ORDER BY pl.created_at ASC
    LIMIT $4
  `;
  const [statsRes, { rows }] = await Promise.all([
    query(statsSql, [startStr, endStr, userId]),
    // include_missing_link: โพสต์ 7 วันล่าสุดที่ยังไม่มีลิงก์ (เช่นรอแอดมินอนุมัติตอนโพสต์) ให้ตัวเก็บคอมเมนต์ไปหาลิงก์ซ้ำ
    query(sql, [startStr, endStr, userId, limit, opts.include_missing_link === true]),
  ]);
  const s = statsRes.rows[0] || {};
  return {
    rows,
    stats: {
      total_in_range: Number(s.total_in_range) || 0,
      with_link: Number(s.with_link) || 0,
    },
  };
}

async function getPostLogsByIdsForUser(ids, userId) {
  const idList = (Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean);
  if (idList.length === 0) return [];
  const uid = String(userId || '').trim();
  if (!uid) return [];
  const placeholders = idList.map((_, i) => `$${i + 2}`).join(', ');
  const sql = `SELECT * FROM post_logs WHERE user_id = $1 AND id IN (${placeholders})`;
  const { rows } = await query(sql, [uid, ...idList]);
  return rows;
}

/** post_logs.reactions / shares — engagement เพิ่ม (ไลก์/แชร์) จากตัวเก็บคอมเมนต์ */
async function ensurePostLogsEngagementColumns() {
  try {
    await query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS reactions INT DEFAULT 0`);
    await query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS shares INT DEFAULT 0`);
    await query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS last_collected_at TIMESTAMPTZ`);
    await query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS collect_count INT DEFAULT 0`);
  } catch (_) {
    // ignore if no permission / table variation
  }
}

/**
 * บันทึกผลเก็บคอมเมนต์ลง post_logs + เวลานับยอดล่าสุด (หน้า "นับยอดล่าสุด" เดิมว่างทุกโพสต์ เพราะไม่เคยจด)
 * อ่านไม่ขึ้นห้ามลบของเดิม (18 พ.ย. 2569): Facebook โหลดไม่ทันได้ 0 → เดิมทับยอดจริงเป็น 0
 * (โพสต์ที่เก็บคอมเมนต์ได้ 19 รายการ ยอดคอมเมนต์ขึ้น 0) จึง:
 * - ยอดคอมเมนต์ ไม่น้อยกว่าคอมเมนต์ที่เก็บไว้ใน comment_leads ของโพสต์นี้ — ตัวเลขกดดูรายการได้ครบ
 * - ไลก์/แชร์ อ่านได้ 0 = คงค่าเดิม · เบอร์ อ่านไม่เจอ = คงค่าเดิม
 */
async function updatePostLogCollectResult(id, commentCount, customerPhone, reactions, shares) {
  const phoneStr =
    customerPhone != null && String(customerPhone).trim() ? String(customerPhone).trim().slice(0, 2000) : null;
  const toInt = (v) => (v == null ? null : Math.max(0, parseInt(String(v), 10) || 0));
  await ensurePostLogsEngagementColumns();
  await query(
    `UPDATE post_logs pl
        SET comment_count = GREATEST($2, (SELECT count(*)::int FROM comment_leads cl WHERE cl.post_log_id = pl.id)),
            customer_phone = COALESCE($3, pl.customer_phone),
            reactions = COALESCE(NULLIF($4, 0), pl.reactions),
            shares = COALESCE(NULLIF($5, 0), pl.shares),
            last_collected_at = NOW(),
            collect_count = COALESCE(pl.collect_count, 0) + 1
      WHERE pl.id = $1`,
    [
      String(id),
      commentCount == null ? 0 : Math.max(0, parseInt(String(commentCount), 10) || 0),
      phoneStr,
      toInt(reactions),
      toInt(shares),
    ],
  );
}

/**
 * ข้อมูลช่วยหาลิงก์โพสต์ที่ขาด: ข้อความประกาศของงาน (ใช้จับคู่กับโพสต์บนหน้า "โพสต์ของฉัน")
 * และลิงก์ที่มีแถวอื่นใช้แล้วในกลุ่มนั้น (ห้ามหยิบซ้ำ)
 */
async function getFindLinkHints(groupIds = [], jobIds = []) {
  const gids = [...new Set(groupIds.map((x) => String(x || '').trim()).filter(Boolean))];
  const jids = [...new Set(jobIds.map((x) => String(x || '').trim()).filter(Boolean))];
  const captions = {};
  const imageOnly = {};
  const knownLinks = {};
  if (jids.length) {
    // post_text ผ่าน to_jsonb — ฐานที่ยังไม่มีคอลัมน์ (เพิ่ม 8 ธ.ค. 2569) ไม่ล้ม
    const { rows } = await query(
      `SELECT id, caption, image_ref, to_jsonb(j)->>'post_text' AS post_text,
              to_jsonb(j)->>'caption_to_comment' AS caption_to_comment
         FROM jobs j WHERE id = ANY($1::varchar[])`,
      [jids]
    );
    for (const r of rows) {
      const hint = linkMatchHint(r);
      captions[String(r.id)] = hint.caption;
      if (hint.imageOnly) imageOnly[String(r.id)] = true;
    }
  }
  if (gids.length) {
    const { rows } = await query(
      `SELECT group_id, post_link FROM post_logs
        WHERE group_id = ANY($1::varchar[]) AND post_link IS NOT NULL AND TRIM(post_link) <> ''`,
      [gids]
    );
    for (const r of rows) (knownLinks[String(r.group_id)] ||= []).push(String(r.post_link).trim());
  }
  return { captions, imageOnly, knownLinks };
}

/**
 * ปิดงานที่ค้าง "running" ของเครื่องนี้จาก process ก่อนหน้า — เรียกตอน worker เปิดขึ้นมาใหม่
 * (กด start-workers / ปิดเปิดสวิตช์ระหว่างมีงาน) เดิมงานค้างไว้ 3 ชม. แล้วบังงานอื่นของบัญชีเดียวกัน
 * worker_id = ชื่อเครื่อง-pid → งานที่ชื่อเครื่องตรงกันแต่ pid ต่าง = ของ process เก่าที่ตายไปแล้ว
 */
async function releaseOrphanedJobs(kind, workerId) {
  const table = kind === 'collect' ? 'collect_run_queue' : 'post_run_queue';
  const wid = String(workerId || '').trim();
  const m = /^(.+)-(\d+)$/.exec(wid);
  if (!m) return [];
  const reason = 'เครื่องเริ่มใหม่ระหว่างทำงาน งานนี้ถูกหยุดกลางทาง สั่งใหม่ได้เลย';
  if (table === 'post_run_queue') await ensurePostRunQueueTable();
  const stopSet = table === 'post_run_queue' ? `, stop_code = 'machine', stop_reason = $3` : '';
  const { rows } = await query(
    `UPDATE ${table}
        SET status = 'failed', error = $3, message = $3, finished_at = NOW(), updated_at = NOW()${stopSet}
      WHERE status = 'running'
        AND worker_id IS NOT NULL AND worker_id <> $1
        AND regexp_replace(worker_id, '-[0-9]+$', '') = $2
      RETURNING id`,
    [wid, m[1], reason]
  );
  return rows.map((r) => String(r.id));
}

/** ตัวเก็บคอมเมนต์หาลิงก์โพสต์ที่ขาดเจอ — เขียนทับเฉพาะแถวที่ยังไม่มีลิงก์ */
async function updatePostLogFoundLink(id, postLink, postStatus) {
  const link = String(postLink || '').trim();
  if (!/^https:\/\/www\.facebook\.com\/groups\/[^/]+\/(posts|permalink)\/\d+/.test(link)) {
    throw new Error('post_link ต้องเป็นลิงก์โพสต์ในกลุ่ม Facebook');
  }
  if (await postLinkUsedElsewhere(link, { exceptId: String(id) })) return false;
  const { rowCount } = await query(
    `UPDATE post_logs SET post_link = $2, post_status = COALESCE(NULLIF($3, ''), post_status)
      WHERE id = $1 AND (post_link IS NULL OR TRIM(post_link) = '')`,
    [String(id), link, String(postStatus || '').trim()],
  );
  return rowCount > 0;
}

/**
 * ข้อความประกาศ + ลิงก์สมัครทุกอันของงาน (ลิงก์หลัก + ลิงก์แยกกลุ่ม) — ใช้ยืนยันว่าโพสต์ที่เปิดเป็นของงานนี้จริง
 * (Jarvis 17 พ.ย. 2569 ลิงก์ "เปิดดูโพสต์" ของ สวก. ชี้โพสต์นายไทยเก่า · group-post-link.js postLinkVerdict)
 * @returns {Promise<Record<string, string>>} job_id → ข้อความ
 */
async function getJobOwnApplyTexts(jobIds = []) {
  const ids = [...new Set(jobIds.map((x) => String(x || '').trim()).filter(Boolean))];
  if (!ids.length) return {};
  await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS group_links JSONB`);
  const { rows } = await query(`SELECT id, caption, apply_link, group_links FROM jobs WHERE id = ANY($1::varchar[])`, [ids]);
  const out = {};
  for (const r of rows) {
    const links = Array.isArray(r.group_links) ? r.group_links.map((g) => (g && g.apply_link) || '') : [];
    out[String(r.id)] = [r.caption || '', r.apply_link || '', ...links].filter(Boolean).join('\n');
  }
  return out;
}

/** ลิงก์โพสต์ที่ตรวจแล้วว่าเป็นโพสต์ของงานอื่น → ล้างทิ้ง ให้รอบเก็บคอมเมนต์หาโพสต์ที่ถูกใหม่ (เฉพาะแถวที่ลิงก์ยังเป็นตัวเดิม) */
async function clearWrongPostLink(id, wrongLink) {
  const { rowCount } = await query(
    `UPDATE post_logs SET post_link = NULL, post_status = 'ไม่พบลิงก์หลังโพสต์' WHERE id = $1 AND post_link = $2`,
    [String(id), String(wrongLink || '')],
  );
  return rowCount > 0;
}

/** เวลาที่ตัวเก็บคอมเมนต์เช็กแท็บ "เนื้อหาของคุณ" ของโพสต์นี้ล่าสุด (เพิ่มคอลัมน์อย่างเดียว) */
async function ensurePostLogStatusCheckColumn() {
  await query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS status_checked_at TIMESTAMPTZ`);
}

/**
 * ผลเช็กแท็บ "เนื้อหาของคุณ" (เผยแพร่แล้ว/รอดำเนินการ/ปฏิเสธแล้ว/ลบออกแล้ว) ของโพสต์หนึ่งแถว
 * foundStatus ว่าง = เช็กแล้วไม่เจอในแท็บไหน จดแค่เวลาเช็ก · เปลี่ยนสถานะตาม nextPostStatus เท่านั้น
 * postLink เติมให้เฉพาะแถวที่ยังไม่มีลิงก์ และไม่ซ้ำกับแถวอื่น
 */
async function updatePostLogContentStatus(id, foundStatus, postLink) {
  await ensurePostLogStatusCheckColumn();
  const { rows } = await query(`SELECT post_status, post_link FROM post_logs WHERE id = $1`, [String(id)]);
  if (!rows[0]) throw new Error('ไม่พบแถว post_logs');
  const cur = rows[0].post_status;
  const next = contentStatus.nextPostStatus(cur, foundStatus);
  let link = String(postLink || '').trim();
  const hasLink = String(rows[0].post_link || '').trim() !== '';
  if (hasLink || !/^https:\/\/www\.facebook\.com\/groups\/[^/]+\/(posts|permalink)\/\d+/.test(link)) link = '';
  if (link && (await postLinkUsedElsewhere(link, { exceptId: String(id) }))) link = '';
  const { rowCount } = await query(
    `UPDATE post_logs
        SET status_checked_at = NOW(),
            post_status = COALESCE($3, post_status),
            post_link = CASE WHEN $4 <> '' THEN $4 ELSE post_link END
      WHERE id = $1 AND post_status IS NOT DISTINCT FROM $2`,
    [String(id), cur, next, link],
  );
  return { updated: rowCount > 0 && Boolean(next || link), from: cur, to: next };
}

/**
 * โพสต์เก่าของบัญชีที่ยังรอดำเนินการ/หาโพสต์ไม่เจอ ให้รอบเก็บคอมเมนต์ไปเช็กแท็บต่อ (ไม่เกิน 30 วัน)
 * ทีละไม่กี่โพสต์ต่อวัน — ไม่ให้บัญชีเปิด Facebook มากขึ้นจนโดนจำกัด · เช็กแล้วรอ 2 วันค่อยเช็กซ้ำ
 */
async function getPostLogsDueStatusCheck(userId, limit) {
  await ensurePostLogStatusCheckColumn();
  const n = Math.max(0, Math.min(20, Number(limit) || 0));
  if (!n) return [];
  const { rows } = await query(
    `SELECT id FROM post_logs
      WHERE user_id = $1
        AND post_status IN ($2, $3)
        AND NULLIF(TRIM(COALESCE(group_id, '')), '') IS NOT NULL
        AND created_at > NOW() - INTERVAL '30 days'
        AND (status_checked_at IS NULL OR status_checked_at < NOW() - INTERVAL '2 days')
      ORDER BY status_checked_at NULLS FIRST, created_at
      LIMIT $4`,
    [String(userId), contentStatus.STATUS_PENDING, contentStatus.STATUS_NOT_FOUND, n],
  );
  return rows.map((r) => String(r.id));
}

/**
 * นับยอดโพสต์ที่เลยช่วงเก็บปกติ (3 วันล่าสุด) ซ้ำ (เจ้าของ 24 พ.ย. 2569)
 * ตรวจทั้งระบบ: 363 จาก 404 โพสต์ไม่เคยถูกนับซ้ำหลังพ้น 3 วัน ยอดค้าง 62 โพสต์ต่ำกว่า Facebook
 * กติกา: โพสต์อายุไม่เกิน 14 วัน นับวันละครั้ง · เกินนั้นสัปดาห์ละครั้ง · เฉพาะโพสต์ที่อนุมัติแล้วและมีลิงก์
 * จดเวลาเข้าคิวไว้ (recount_queued_at) — โพสต์ที่เปิดไม่ได้ไม่ถูกหยิบซ้ำทุกรอบจนโพสต์อื่นไม่ได้คิว
 */
const RECOUNT_PER_USER = Math.max(0, Math.min(50, Number(process.env.RECOUNT_PER_USER ?? 15)));
let recountColumnReady = false;

async function ensureRecountColumn() {
  if (recountColumnReady) return;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'post_logs' AND column_name = 'recount_queued_at'`,
  );
  if (!rows.length) await query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS recount_queued_at TIMESTAMPTZ`);
  recountColumnReady = true;
}

/** SQL เงื่อนไข "ถึงรอบนับซ้ำ" — ใช้ร่วมกับเทสต์ ห้ามเขียนซ้ำที่อื่น */
const RECOUNT_DUE_SQL = `
  post_status = $2
  AND NULLIF(TRIM(COALESCE(post_link, '')), '') IS NOT NULL
  AND created_at < $3::date
  AND GREATEST(COALESCE(last_collected_at, 'epoch'), COALESCE(recount_queued_at, 'epoch'))
      < NOW() - CASE WHEN created_at > NOW() - INTERVAL '14 days' THEN INTERVAL '20 hours' ELSE INTERVAL '7 days' END`;

/**
 * โพสต์เก่าของบัญชีนี้ที่ถึงรอบนับซ้ำ (เก่ากว่า startDate = ไม่ซ้ำกับช่วงเก็บปกติ) แล้วจดเวลาเข้าคิว
 * เรียงโพสต์ที่ไม่ได้นับนานสุดก่อน
 */
async function takePostLogsDueRecount(userId, startDate, limit = RECOUNT_PER_USER) {
  const n = Math.max(0, Math.min(50, Number(limit) || 0));
  if (!n || !/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || ''))) return [];
  await ensurePostLogsEngagementColumns();
  await ensureRecountColumn();
  const { rows } = await query(
    `UPDATE post_logs SET recount_queued_at = NOW()
      WHERE id IN (
        SELECT id FROM post_logs
         WHERE user_id = $1 AND ${RECOUNT_DUE_SQL}
         ORDER BY GREATEST(COALESCE(last_collected_at, 'epoch'), COALESCE(recount_queued_at, 'epoch')), created_at DESC
         LIMIT $4)
      RETURNING id`,
    [String(userId), contentStatus.STATUS_POSTED, String(startDate), n],
  );
  return rows.map((r) => String(r.id));
}

/**
 * โพสต์ของบัญชีที่ถูกพัก: บัญชีพักไม่ถูกเปิด Facebook จึงไม่มีใครนับยอดโพสต์ของมัน
 * (21 ธ.ค. 2569: 306 จาก 376 โพสต์ไม่เคยนับเลย รายงานขึ้น 0 ทั้งที่ยังไม่ได้นับ)
 * → ให้บัญชีที่ยังใช้ได้ซึ่งเป็นสมาชิกกลุ่มนั้นอยู่ (group_memberships = member) เปิดนับแทน แบบนับอย่างเดียว
 * รอบนับซ้ำเท่ากับ RECOUNT_DUE_SQL (≤ 14 วันวันละครั้ง · เกินนั้นสัปดาห์ละครั้ง)
 */
const ORPHAN_RECOUNT_PER_USER = Math.max(0, Math.min(50, Number(process.env.ORPHAN_RECOUNT_PER_USER ?? 10)));
const ORPHAN_RECOUNT_DUE_SQL = `
  pl.post_status = $2
  AND NULLIF(TRIM(COALESCE(pl.post_link, '')), '') IS NOT NULL
  AND pl.user_id::text <> $1
  AND EXISTS (SELECT 1 FROM users o WHERE o.id::text = pl.user_id::text AND o.paused_until > NOW())
  AND EXISTS (SELECT 1 FROM group_memberships m
               WHERE m.user_id::text = $1 AND m.fb_group_id = pl.group_id AND m.state = 'member')
  AND GREATEST(COALESCE(pl.last_collected_at, 'epoch'), COALESCE(pl.recount_queued_at, 'epoch'))
      < NOW() - CASE WHEN pl.created_at > NOW() - INTERVAL '14 days' THEN INTERVAL '20 hours' ELSE INTERVAL '7 days' END`;

/** โพสต์ของบัญชีที่ถูกพักที่บัญชี helperId นับแทนได้ แล้วจดเวลาเข้าคิว (บัญชีถัดไปไม่หยิบซ้ำ) · ไม่เคยนับ/นับนานสุดก่อน */
async function takeOrphanPostLogsDueRecount(helperId, limit = ORPHAN_RECOUNT_PER_USER) {
  const n = Math.max(0, Math.min(50, Number(limit) || 0));
  const uid = String(helperId || '').trim();
  if (!n || !uid) return [];
  await ensurePostLogsEngagementColumns();
  await ensureRecountColumn();
  const { rows } = await query(
    `UPDATE post_logs SET recount_queued_at = NOW()
      WHERE id IN (
        SELECT pl.id FROM post_logs pl
         WHERE ${ORPHAN_RECOUNT_DUE_SQL}
         ORDER BY GREATEST(COALESCE(pl.last_collected_at, 'epoch'), COALESCE(pl.recount_queued_at, 'epoch')), pl.created_at DESC
         LIMIT $3)
      RETURNING id`,
    [uid, contentStatus.STATUS_POSTED, n],
  );
  return rows.map((r) => String(r.id));
}

/**
 * แถวโพสต์ของรอบเก็บคอมเมนต์: โพสต์ของบัญชีเอง + โพสต์ของบัญชีอื่นที่ส่งมานับแทน (count_only)
 * โพสต์ของบัญชีอื่นรับเฉพาะที่เผยแพร่แล้วและมีลิงก์ — นับยอดอย่างเดียว ห้ามคอมเมนต์/ตอบ/เปลี่ยนสถานะแทนเจ้าของ
 */
async function getPostLogsForCollectRun(ids, userId) {
  const idList = (Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean);
  const uid = String(userId || '').trim();
  if (!idList.length || !uid) return [];
  const { rows } = await query(
    `SELECT * FROM post_logs
      WHERE id::text = ANY($2::text[])
        AND (user_id::text = $1
             OR (post_status = $3 AND NULLIF(TRIM(COALESCE(post_link, '')), '') IS NOT NULL))`,
    [uid, idList, contentStatus.STATUS_POSTED],
  );
  return rows.map((r) => ({ ...r, count_only: String(r.user_id) !== uid }));
}

/** รายงานโพสต์: JOIN users + assignments (ผู้ทำ) + นับ total + แยกตามวัน/เจ้าของงาน */
async function getPostReports(opts = {}) {
  const { start_date, end_date, owner, doer, department, limit = 8000 } = opts;
  const maxLim = Math.min(Math.max(parseInt(String(limit), 10) || 8000, 1), 15000);
  const params = [];
  const where = [];
  if (start_date) {
    params.push(start_date);
    where.push(`pl.created_at >= $${params.length}::timestamptz`);
  }
  if (end_date) {
    params.push(end_date);
    where.push(`pl.created_at <= $${params.length}::timestamptz`);
  }
  if (owner && String(owner).trim()) {
    params.push(String(owner).trim());
    where.push(`COALESCE(NULLIF(pl.owner, ''), 'ไม่ระบุ') = $${params.length}`);
  }
  if (doer && String(doer).trim()) {
    params.push(String(doer).trim());
    where.push(`TRIM(COALESCE(a.doer_name, '')) = $${params.length}`);
  }
  if (department && String(department).trim()) {
    params.push(String(department).trim());
    where.push(`TRIM(COALESCE(a.department, '')) = $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const fromJoin = `
    FROM post_logs pl
    LEFT JOIN users u ON u.id = pl.user_id
    LEFT JOIN ${ASSIGNMENTS_TABLE} a ON a.id = pl.assignment_id
  `;

  const baseParams = [...params];
  const dataSelect = `SELECT
      pl.id,
      pl.created_at,
      pl.run_id,
      pl.job_title,
      pl.owner,
      pl.poster_name,
      pl.company,
      pl.group_name,
      pl.member_count,
      pl.post_link,
      pl.post_status,
      pl.comment_count,
      pl.customer_phone,
      pl.user_id,
      pl.job_id,
      pl.group_id,
      pl.assignment_id,
      u.name AS fb_account_name,
      u.email AS fb_account_email,
      a.doer_name AS assignment_doer,
      a.department AS assignment_department
    ${fromJoin}`;

  /** ไม่มีตัวกรอง: นับจาก post_logs โดยตรง = จำนวนโพสต์ทั้งหมดในระบบ (ไม่ถูกบิดจาก JOIN) */
  if (!where.length) {
    const [{ rows: countRows }, dailyRows, ownerRows, dataRows] = await Promise.all([
      query(`SELECT COUNT(*)::int AS c FROM post_logs`, []),
      query(
        `SELECT
          to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS post_date,
          COUNT(*)::int AS count
        FROM post_logs
        GROUP BY date_trunc('day', created_at)
        ORDER BY date_trunc('day', created_at) DESC
        LIMIT 62`,
        []
      ),
      query(
        `SELECT
          COALESCE(NULLIF(owner, ''), 'ไม่ระบุ') AS owner,
          COUNT(*)::int AS count
        FROM post_logs
        GROUP BY COALESCE(NULLIF(owner, ''), 'ไม่ระบุ')
        ORDER BY count DESC
        LIMIT 30`,
        []
      ),
      query(
        `${dataSelect}
    ORDER BY pl.created_at DESC
    LIMIT $1`,
        [maxLim]
      ),
    ]);
    return {
      total: countRows[0]?.c ?? 0,
      rows: dataRows.rows,
      daily_breakdown: dailyRows.rows,
      owner_breakdown: ownerRows.rows,
    };
  }

  const { rows: countRows } = await query(
    `SELECT COUNT(DISTINCT pl.id)::int AS c ${fromJoin} ${whereSql}`,
    baseParams
  );
  const total = countRows[0]?.c ?? 0;

  const [dailyRows, ownerRows, dataRows] = await Promise.all([
    query(
      `SELECT
        to_char(date_trunc('day', pl.created_at), 'YYYY-MM-DD') AS post_date,
        COUNT(DISTINCT pl.id)::int AS count
      ${fromJoin}
      ${whereSql}
      GROUP BY date_trunc('day', pl.created_at)
      ORDER BY date_trunc('day', pl.created_at) DESC
      LIMIT 62`,
      baseParams
    ),
    query(
      `SELECT
        COALESCE(NULLIF(pl.owner, ''), 'ไม่ระบุ') AS owner,
        COUNT(DISTINCT pl.id)::int AS count
      ${fromJoin}
      ${whereSql}
      GROUP BY COALESCE(NULLIF(pl.owner, ''), 'ไม่ระบุ')
      ORDER BY count DESC
      LIMIT 30`,
      baseParams
    ),
    query(
      `${dataSelect}
    ${whereSql}
    ORDER BY pl.created_at DESC
    LIMIT $${baseParams.length + 1}`,
      [...baseParams, maxLim]
    ),
  ]);

  return {
    total,
    rows: dataRows.rows,
    daily_breakdown: dailyRows.rows,
    owner_breakdown: ownerRows.rows,
  };
}

// --- Dashboard summary ---
async function getDashboardSummary(opts = {}) {
  const { start_date, end_date, owner } = opts;
  const params = [];
  const where = [];
  if (start_date) {
    params.push(start_date);
    where.push(`created_at >= $${params.length}::timestamptz`);
  }
  if (end_date) {
    params.push(end_date);
    where.push(`created_at <= $${params.length}::timestamptz`);
  }
  if (owner && String(owner).trim()) {
    params.push(String(owner).trim());
    where.push(`COALESCE(NULLIF(owner, ''), 'ไม่ระบุ') = $${params.length}`);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const [{ rows: totalRows }, { rows: todayRows }, { rows: statusRows }, { rows: ownerRows }, { rows: dailyRows }, { rows: ownersAllRows }, { rows: recentRows }] = await Promise.all([
    query(`SELECT COUNT(*)::int AS total_posts FROM post_logs ${whereSql}`, params),
    query(
      `SELECT COUNT(*)::int AS today_posts
       FROM post_logs
       WHERE created_at >= date_trunc('day', NOW())
       ${where.length > 0 ? `AND ${where.join(' AND ')}` : ''}`,
      params
    ),
    query(`
      SELECT
        COALESCE(post_status, 'unknown') AS post_status,
        COUNT(*)::int AS count
      FROM post_logs
      ${whereSql}
      GROUP BY COALESCE(post_status, 'unknown')
      ORDER BY count DESC
    `, params),
    query(`
      SELECT
        COALESCE(NULLIF(owner, ''), 'ไม่ระบุ') AS owner,
        COUNT(*)::int AS count
      FROM post_logs
      ${whereSql}
      GROUP BY COALESCE(NULLIF(owner, ''), 'ไม่ระบุ')
      ORDER BY count DESC
      LIMIT 8
    `, params),
    query(`
      SELECT
        to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS post_date,
        COUNT(*)::int AS count
      FROM post_logs
      ${whereSql}
      GROUP BY date_trunc('day', created_at)
      ORDER BY date_trunc('day', created_at) DESC
      LIMIT 31
    `, params),
    query(`
      SELECT DISTINCT COALESCE(NULLIF(owner, ''), 'ไม่ระบุ') AS owner
      FROM post_logs
      ORDER BY owner
    `),
    query(`
      SELECT *
      FROM post_logs
      ${whereSql}
      ORDER BY created_at DESC
      LIMIT 10
    `, params),
  ]);
  return {
    total_posts: totalRows[0]?.total_posts || 0,
    today_posts: todayRows[0]?.today_posts || 0,
    filters: {
      start_date: start_date || null,
      end_date: end_date || null,
      owner: owner || '',
    },
    status_breakdown: statusRows,
    top_owners: ownerRows,
    daily_breakdown: dailyRows,
    owner_options: ownersAllRows.map((r) => r.owner).filter(Boolean),
    recent_posts: recentRows,
  };
}

// --- Post schedules ---
async function ensurePostSchedulesTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS post_schedules (
      id VARCHAR(50) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      assignment_ids JSONB NOT NULL DEFAULT '[]',
      scheduled_for TIMESTAMPTZ NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      last_run_id VARCHAR(50),
      last_error TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      executed_at TIMESTAMPTZ
    )
  `);
}

function normalizeIdArray(val) {
  if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean);
  if (typeof val === 'string') return val.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  return [];
}

async function getSchedules() {
  await ensurePostSchedulesTable();
  const { rows } = await query(`SELECT * FROM post_schedules ORDER BY scheduled_for ASC, created_at ASC`);
  return rows.map((r) => ({ ...r, assignment_ids: r.assignment_ids || [] }));
}

async function getScheduleById(id) {
  await ensurePostSchedulesTable();
  const { rows } = await query(`SELECT * FROM post_schedules WHERE id = $1`, [id]);
  if (rows.length === 0) return null;
  const row = rows[0];
  return { ...row, assignment_ids: row.assignment_ids || [] };
}

async function createSchedule(data) {
  await ensurePostSchedulesTable();
  const id = generateId();
  const assignmentIds = normalizeIdArray(data.assignment_ids);
  const status = data.status || 'pending';
  await query(
    `INSERT INTO post_schedules (id, name, assignment_ids, scheduled_for, status, last_run_id, last_error)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)`,
    [
      id,
      String(data.name || '').trim(),
      JSON.stringify(assignmentIds),
      data.scheduled_for,
      status,
      data.last_run_id || null,
      data.last_error || null,
    ]
  );
  return getScheduleById(id);
}

async function updateSchedule(id, data) {
  await ensurePostSchedulesTable();
  const assignmentIds = data.assignment_ids !== undefined ? JSON.stringify(normalizeIdArray(data.assignment_ids)) : null;
  await query(
    `UPDATE post_schedules SET
      name = COALESCE($2, name),
      assignment_ids = COALESCE($3::jsonb, assignment_ids),
      scheduled_for = COALESCE($4, scheduled_for),
      status = COALESCE($5, status),
      last_run_id = COALESCE($6, last_run_id),
      last_error = COALESCE($7, last_error),
      updated_at = NOW(),
      executed_at = CASE WHEN $5 = 'completed' THEN NOW() ELSE executed_at END
     WHERE id = $1`,
    [
      id,
      data.name !== undefined ? String(data.name || '').trim() : null,
      assignmentIds,
      data.scheduled_for || null,
      data.status || null,
      data.last_run_id || null,
      data.last_error || null,
    ]
  );
  return getScheduleById(id);
}

async function deleteSchedule(id) {
  await ensurePostSchedulesTable();
  const { rowCount } = await query(`DELETE FROM post_schedules WHERE id = $1`, [id]);
  return rowCount > 0;
}

async function updateScheduleByRunId(runId, status, lastError = null) {
  await ensurePostSchedulesTable();
  if (!runId) return false;
  const { rowCount } = await query(
    `UPDATE post_schedules
     SET status = $2::varchar,
         last_error = $3::text,
         updated_at = NOW(),
         executed_at = CASE WHEN $2::varchar = 'completed' THEN NOW() ELSE executed_at END
     WHERE last_run_id = $1`,
    [runId, status, lastError]
  );
  return rowCount > 0;
}

// --- Remote post worker queue ---
async function ensurePostRunQueueTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS post_run_queue (
      id VARCHAR(50) PRIMARY KEY,
      assignment_ids JSONB NOT NULL DEFAULT '[]',
      status VARCHAR(30) NOT NULL DEFAULT 'queued', -- queued | running | completed | failed | cancelled
      run_id VARCHAR(50),
      requested_by VARCHAR(255),
      worker_id VARCHAR(255),
      message TEXT,
      error TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await query(`ALTER TABLE post_run_queue ADD COLUMN IF NOT EXISTS mode VARCHAR(30) NOT NULL DEFAULT 'post'`);
  await query(`ALTER TABLE post_run_queue ADD COLUMN IF NOT EXISTS worker_build_sha VARCHAR(64)`);
  // เหตุที่รอบหยุดก่อนโพสต์ครบ เป็นรหัส (server/post-stop.js) — ตัดสินตอนบันทึก ไม่เดาจากข้อความทีหลัง
  await query(`ALTER TABLE post_run_queue ADD COLUMN IF NOT EXISTS stop_code VARCHAR(20)`);
  await query(`ALTER TABLE post_run_queue ADD COLUMN IF NOT EXISTS stop_reason TEXT`);
}

/**
 * Audit trail for operational lessons. It intentionally stores a safe summary,
 * never credentials, post copy, Facebook content, or applicant information.
 */
async function ensureOperationalFailureLessonsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS operational_failure_lessons (
      lesson_key TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      lesson TEXT NOT NULL,
      prevention TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_queue_id VARCHAR(50),
      last_mode VARCHAR(30),
      last_requested_by VARCHAR(255),
      status VARCHAR(30) NOT NULL DEFAULT 'active',
      evidence JSONB NOT NULL DEFAULT '{}'::jsonb
    )
  `);
}

async function recordPostFailureLesson(row) {
  if (!row) return null;
  const lesson = classifyPostFailure({
    mode: row.mode,
    requestedBy: row.requested_by,
    workerBuildSha: row.worker_build_sha,
    error: row.error,
  });
  await ensureOperationalFailureLessonsTable();
  const evidence = {
    queue_id: String(row.id || ''),
    mode: String(row.mode || 'post'),
    requested_by: String(row.requested_by || ''),
    worker_build_verified: Boolean(String(row.worker_build_sha || '').trim()),
  };
  const { rows } = await query(
    `INSERT INTO operational_failure_lessons
       (lesson_key, category, lesson, prevention, last_queue_id, last_mode, last_requested_by, evidence)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
     ON CONFLICT (lesson_key) DO UPDATE SET
       occurrence_count=operational_failure_lessons.occurrence_count + 1,
       last_seen=NOW(), last_queue_id=EXCLUDED.last_queue_id,
       last_mode=EXCLUDED.last_mode, last_requested_by=EXCLUDED.last_requested_by,
       evidence=EXCLUDED.evidence
     RETURNING *`,
    [lesson.key, lesson.category, lesson.lesson, lesson.prevention, evidence.queue_id, evidence.mode, evidence.requested_by, JSON.stringify(evidence)]
  );
  return rows[0] || null;
}

/** post_run_queue.user_id — 1 คิว = 1 บัญชี (ให้ lock ต่อบัญชี + ขนานข้ามบัญชีได้) */
async function ensurePostRunQueueUserColumn() {
  await ensurePostRunQueueTable();
  await query(`ALTER TABLE post_run_queue ADD COLUMN IF NOT EXISTS user_id VARCHAR(50)`);
  /** เครื่องที่พนักงานเลือกจาก Jarvis — ถ้ามี ให้เครื่องนี้หยิบงานเท่านั้น (ทับ pin ของบัญชี) */
  await query(`ALTER TABLE post_run_queue ADD COLUMN IF NOT EXISTS target_worker VARCHAR(255)`);
  /** ห้ามหยิบก่อนเวลานี้ — รอบเช้ากระจายเวลาเริ่มของแต่ละบัญชี (post-pacing: dailyStartOffsetMin) */
  await query(`ALTER TABLE post_run_queue ADD COLUMN IF NOT EXISTS not_before TIMESTAMPTZ`);
  /** DB บังคับ: บัญชีเดียวมีงาน running ได้แถวเดียว (กัน 2 Chrome ใช้บัญชีเดียวพร้อมกัน) */
  await query(
    `CREATE UNIQUE INDEX IF NOT EXISTS post_run_queue_one_running_per_user
     ON post_run_queue (user_id) WHERE status = 'running' AND user_id IS NOT NULL`
  );
}

/** users.paused_until / pause_reason / daily_cap — circuit breaker + เพดานโพสต์ต่อวัน */
async function ensureUsersPostControlColumns() {
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS paused_until TIMESTAMPTZ`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pause_reason TEXT`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_cap INTEGER`);
}

/**
 * users.preferred_worker — ผูกบัญชี FB กับเครื่อง (pin, กันบัญชีสลับ IP/เครื่อง = ลดเสี่ยง block).
 * ค่า = ชื่อเครื่อง (WORKER_NAME หรือ hostname ของเครื่องที่รัน worker:post).
 * NULL/ว่าง = worker เครื่องไหนก็หยิบได้ (พฤติกรรมเดิม).
 */
async function ensureUsersPreferredWorkerColumn() {
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS preferred_worker VARCHAR(255)`);
}

async function enqueuePostRunJob(data = {}) {
  await ensurePostRunQueueUserColumn();
  const id = generateId();
  const assignmentIds = normalizeIdArray(data.assignment_ids);
  await query(
    `INSERT INTO post_run_queue (id, assignment_ids, user_id, status, requested_by, message, not_before, mode)
     VALUES ($1, $2::jsonb, $3, 'queued', $4, $5, COALESCE($8::timestamptz, NOW() + ($6::int * INTERVAL '1 minute')), $7)`,
    [
      id,
      JSON.stringify(assignmentIds),
      data.user_id ? String(data.user_id) : null,
      data.requested_by || null,
      data.message || 'queued from web',
      Math.max(0, Math.floor(Number(data.delay_minutes) || 0)),
      ['warmup', 'groupcheck'].includes(data.mode) ? data.mode : 'post',
      data.not_before || null,
    ]
  );
  const { rows } = await query(`SELECT * FROM post_run_queue WHERE id = $1`, [id]);
  return rows[0] || null;
}

/**
 * แตกคิวเป็น 1 งานต่อ 1 บัญชี — ทุกบัญชีโพสต์ขนานกันได้ (Chrome คนละตัว)
 * assignment_ids ว่าง = ทุก assignment ในระบบ. ข้าม user ที่มีงาน queued ค้างอยู่แล้ว (กันกดซ้ำจากหลายคน)
 */
async function enqueuePostRunJobsPerUser(data = {}) {
  await ensurePostRunQueueUserColumn();
  const wanted = normalizeIdArray(data.assignment_ids);
  const all = await getAssignments();
  const source = wanted.length > 0 ? all.filter((a) => wanted.includes(String(a.id))) : all;
  const missing = wanted.filter((id) => !all.some((a) => String(a.id) === String(id)));
  if (missing.length > 0) {
    throw new Error(`ไม่พบ Assignment: ${missing.join(', ')}`);
  }
  const byUser = new Map();
  for (const a of source) {
    const uid = String(a.user_id || '').trim();
    if (!uid) continue;
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(String(a.id));
  }
  const excludeUserIds = new Set((data.exclude_user_ids || []).map(String));
  const created = [];
  const skipped = [];
  for (const [userId, ids] of byUser.entries()) {
    if (excludeUserIds.has(userId)) {
      skipped.push({ user_id: userId, reason: 'excluded' });
      continue;
    }
    const { rows } = await query(
      `SELECT 1 FROM post_run_queue WHERE user_id = $1 AND status = 'queued' AND COALESCE(mode, 'post') = 'post' LIMIT 1`,
      [userId]
    );
    if (rows.length > 0) {
      skipped.push({ user_id: userId, reason: 'already_queued' });
      continue;
    }
    const delay = data.spread_start ? dailyStartOffsetMin(userId, bangkokDay()) : 0;
    const row = await enqueuePostRunJob({
      assignment_ids: ids,
      user_id: userId,
      requested_by: data.requested_by || null,
      message: data.message || `queued ${ids.length} assignments (per-user)`,
      delay_minutes: delay,
    });
    created.push(row);
  }
  return { created, skipped };
}

/**
 * รอบโพสต์อัตโนมัติประจำวัน (worker เรียกตอน 8:00) — แต่ละบัญชีเริ่มไม่พร้อมกัน (not_before สุ่ม 0–120 นาที) · idempotent:
 * user ที่มีงาน auto-daily ของวันนี้แล้ว (สถานะใดก็ตาม) จะไม่ถูกเข้าคิวซ้ำ
 */
async function enqueueDailyPostRunJobs() {
  await ensurePostRunQueueUserColumn();
  const { rows } = await query(
    `SELECT DISTINCT user_id FROM post_run_queue
     WHERE requested_by = 'auto-daily' AND user_id IS NOT NULL
       AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date`
  );
  return enqueuePostRunJobsPerUser({
    assignment_ids: [],
    requested_by: 'auto-daily',
    message: 'daily 8:00 auto run',
    exclude_user_ids: rows.map((r) => String(r.user_id)),
    spread_start: true,
  });
}

/**
 * อุ่นเครื่องบัญชีใหม่ วันละ 1 รอบ (เจ้าของเคาะ 9 พ.ย. 2569) — เครื่องที่รับงาน warmup เรียกเองวันละครั้ง
 * แยกจากรอบโพสต์ 8:00 เพราะเครื่อง Windows ปิดรอบนั้นไว้ (AUTO_POST_DAILY_ENABLED=0) อุ่นเครื่องจึงไม่เคยเข้าคิว
 * บัญชีที่อายุไม่ถึง 14 วัน (post-pacing: needsWarmup) ไม่ถูกพัก ไม่ติดยืนยันตัวตน → งานโหมด warmup เวลาสุ่ม 09:00–17:00
 * (เรียกหลังเวลาที่สุ่มได้ไปแล้ว = เริ่มภายในครึ่งชั่วโมง)
 * idempotent ต่อวัน · งานอุ่นเครื่องของวันก่อนที่ยังไม่ได้ทำ ยกเลิกทิ้ง (ไม่ทำย้อนหลังรวดเดียว)
 */
/** เวลาเริ่มอุ่นเครื่องของบัญชีนี้วันนี้: 08:00 (เวลาไทย) + 60–539 นาที · เลยเวลานั้นแล้ว = ภายใน 30 นาทีจากตอนนี้ */
function warmupStartAt(userId, day, now = Date.now()) {
  const at = Date.parse(`${day}T08:00:00+07:00`) + warmupStartOffsetMin(userId, day) * 60_000;
  return new Date(at > now ? at : now + Math.floor(Math.random() * 30) * 60_000).toISOString();
}

async function enqueueDailyWarmupJobs() {
  await ensurePostRunQueueUserColumn();
  await ensureUsersPostControlColumns();
  await ensureVerificationColumns();
  await retireAccountsOverStrikeLimit();
  await query(
    `UPDATE post_run_queue
        SET status = 'cancelled', finished_at = NOW(), updated_at = NOW(),
            message = 'ไม่ได้อุ่นเครื่องในวันนั้น (เครื่องไม่ได้หยิบงาน)'
      WHERE mode = 'warmup' AND status = 'queued'
        AND (created_at AT TIME ZONE 'Asia/Bangkok')::date < (NOW() AT TIME ZONE 'Asia/Bangkok')::date`
  );
  const { rows } = await query(
    `SELECT u.*, COALESCE((to_jsonb(u)->>'skip_warmup')::boolean, false) AS skip_warmup
       FROM users u
      WHERE (u.paused_until IS NULL OR u.paused_until <= NOW()
             /** ช่วงอุ่นเครื่องหลังพักจากโดนจำกัด (2 วันสุดท้ายของการพัก) */
             OR (u.pause_reason LIKE $1 AND u.paused_until <= NOW() + ($2::int * INTERVAL '1 day'))
             /** บัญชีใหม่ช่วงเลี้ยงก่อนโพสต์ — พักโพสต์แต่ยังเลี้ยงทุกวัน */
             OR u.pause_reason LIKE $3)
        AND u.needs_verification_since IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM post_run_queue q
           WHERE q.user_id = u.id AND q.mode = 'warmup'
             AND (q.created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date
        )`,
    [`${FB_LIMIT_LOG_PREFIX}%`, LIMIT_WARMUP_DAYS, `${NURTURE_REASON_PREFIX}%`]
  );
  const day = bangkokDay();
  const created = [];
  for (const u of rows) {
    const afterLimit = inLimitWarmupWindow(u);
    if (!afterLimit && !needsWarmup(u, await getAccountAgeDays(u.id))) continue;
    const row = await enqueuePostRunJob({
      assignment_ids: [],
      user_id: u.id,
      mode: 'warmup',
      requested_by: 'auto-warmup',
      message: afterLimit ? 'อุ่นเครื่องก่อนกลับมาโพสต์หลังพัก (ไม่โพสต์)' : 'เลี้ยงบัญชี: เล่นฟีด กดถูกใจ แชร์ (ไม่โพสต์)',
      not_before: warmupStartAt(u.id, day),
    });
    if (row) created.push(row);
  }
  return created;
}

/**
 * สมาชิกกลุ่มต่อบัญชี (เจ้าของ 19 พ.ย. 2569: "บัญชี ก เข้าร่วมแล้วกี่กลุ่ม กลุ่มไหนยังไม่เข้า")
 * เดิมระบบรู้แค่กลุ่มที่บัญชีเคยโพสต์ได้ (36 จาก 174 กลุ่ม) · รอบเช็กกลุ่ม (โหมด groupcheck) อ่านหน้า
 * "กลุ่มของคุณ" ของบัญชีแล้วจดที่นี่ · รอบโพสต์จดผลตอนเจอว่ายังไม่เป็นสมาชิกด้วย
 * state: member | visitor (ยังไม่ได้เข้า แต่กลุ่มให้โพสต์ได้) | pending (รอแอดมินอนุมัติ) | questions (ต้องตอบคำถามเอง) | not_member | unknown (เปิดแล้วไม่เจอทั้งช่องโพสต์และปุ่มเข้าร่วม)
 */
async function ensureGroupMembershipTable() {
  await query(
    `CREATE TABLE IF NOT EXISTS group_memberships (
       user_id VARCHAR(50) NOT NULL,
       fb_group_id VARCHAR(64) NOT NULL,
       state VARCHAR(20) NOT NULL,
       note TEXT,
       checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       join_tried_at TIMESTAMPTZ,
       PRIMARY KEY (user_id, fb_group_id)
     )`
  );
  /** ชื่อกลุ่มใน URL ที่แอดมินตั้ง (เช่น hangankhabrot) — หน้ารายชื่อกลุ่มบางกลุ่มลิงก์ด้วยชื่อนี้แทนเลข */
  await query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS fb_slug TEXT`);
}

const MEMBERSHIP_STATES = new Set(['member', 'visitor', 'pending', 'questions', 'not_member', 'unknown']);

/** จดสถานะสมาชิกของบัญชีในกลุ่มนี้ · joinTried = รอบนี้กดเข้าร่วม (ไม่กดซ้ำกลุ่มเดิมภายใน 7 วัน) */
async function recordGroupMembership(userId, fbGroupId, state, note = null, { joinTried = false } = {}) {
  if (!MEMBERSHIP_STATES.has(state) || !userId || !fbGroupId) return false;
  await ensureGroupMembershipTable();
  await query(
    `INSERT INTO group_memberships (user_id, fb_group_id, state, note, checked_at, join_tried_at)
     VALUES ($1, $2, $3, $4, NOW(), CASE WHEN $5 THEN NOW() END)
     ON CONFLICT (user_id, fb_group_id) DO UPDATE
       SET state = EXCLUDED.state, note = EXCLUDED.note, checked_at = NOW(),
           join_tried_at = COALESCE(EXCLUDED.join_tried_at, group_memberships.join_tried_at)`,
    [String(userId), String(fbGroupId), state, note ? String(note).slice(0, 300) : null, Boolean(joinTried)]
  );
  return true;
}

/**
 * บันทึกรายชื่อกลุ่มที่บัญชีเป็นสมาชิก (จากหน้า "กลุ่มของคุณ") เทียบกับทุกกลุ่มในระบบ
 * กลุ่มในระบบที่ไม่อยู่ในรายชื่อ = not_member · ยกเว้นที่ขอเข้าไว้ (pending/questions) ไม่เกิน 14 วัน ให้คงไว้
 * และที่รู้แล้วว่าโพสต์ได้โดยไม่ต้องเข้า (visitor) คงไว้ — รายชื่อบอกแค่ว่ายังไม่ได้เข้า ซึ่งตรงกับ visitor อยู่แล้ว
 * รายชื่อว่าง = อ่านหน้าไม่สำเร็จ ไม่เขียนอะไร (ไม่ตีว่าไม่ได้เป็นสมาชิกทุกกลุ่ม)
 */
async function saveJoinedGroupsList(userId, entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!userId || list.length === 0) return null;
  await ensureGroupMembershipTable();
  const { matchJoinedGroups } = require('./joined-groups');
  const { rows: groups } = await query(`SELECT fb_group_id, fb_slug, name FROM groups WHERE fb_group_id IS NOT NULL`);
  const m = matchJoinedGroups(list, groups);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO group_memberships (user_id, fb_group_id, state, note, checked_at)
       SELECT $1, g, 'member', NULL, NOW() FROM unnest($2::text[]) AS g
       ON CONFLICT (user_id, fb_group_id) DO UPDATE SET state = 'member', note = NULL, checked_at = NOW()`,
      [String(userId), m.memberIds]
    );
    await client.query(
      `INSERT INTO group_memberships (user_id, fb_group_id, state, note, checked_at)
       SELECT $1, g.fb_group_id, 'not_member', NULL, NOW() FROM groups g
        WHERE g.fb_group_id IS NOT NULL AND NOT (g.fb_group_id = ANY($2::text[]))
       ON CONFLICT (user_id, fb_group_id) DO UPDATE SET state = 'not_member', note = NULL, checked_at = NOW()
        WHERE group_memberships.state <> 'visitor'
          AND NOT (group_memberships.state IN ('pending', 'questions')
                   AND group_memberships.checked_at > NOW() - INTERVAL '14 days')`,
      [String(userId), m.memberIds]
    );
    for (const u of m.nameUpdates) {
      await client.query(`UPDATE groups SET name = $2 WHERE fb_group_id = $1 AND name ~* '^Group\\s+\\d+$'`, [u.fb_group_id, u.name]);
    }
    for (const u of m.slugUpdates) {
      await client.query(`UPDATE groups SET fb_slug = $2 WHERE fb_group_id = $1 AND fb_slug IS NULL`, [u.fb_group_id, u.slug]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return { member: m.memberIds.length, total: groups.length, unmatched: m.unmatched, names: m.nameUpdates.length };
}

/** จำชื่อกลุ่มใน URL ตอนเปิดหน้ากลุ่ม (Facebook พาไป /groups/<ชื่อ>/ เอง) */
async function saveGroupSlug(fbGroupId, slug) {
  const s = String(slug || '').trim().toLowerCase();
  if (!s || /^\d+$/.test(s) || s === String(fbGroupId)) return false;
  await ensureGroupMembershipTable();
  const { rowCount } = await query(`UPDATE groups SET fb_slug = $2 WHERE fb_group_id = $1 AND fb_slug IS DISTINCT FROM $2`, [String(fbGroupId), s]);
  return rowCount > 0;
}

/**
 * กลุ่มที่บัญชีนี้จะกดเข้าร่วมรอบนี้: รู้แน่แล้วว่ายังไม่เป็นสมาชิก (not_member จากรายชื่อ · visitor โพสต์ได้แต่ยังไม่เข้า · unknown)
 * และไม่ได้กดในกลุ่มนี้มาภายใน 7 วัน · กลุ่มที่ยังไม่มีบัญชีไหนเป็นสมาชิก และกลุ่มที่ยังไม่มีชื่อจริง ก่อน
 */
/** กลุ่มที่รอบเช็กกลุ่มจะกดเข้าร่วม — เฉพาะกลุ่มฝ่ายเดียวกับบัญชี */
async function pickGroupsToJoin(userId, limit) {
  const n = Math.max(0, Math.min(10, Math.floor(Number(limit) || 0)));
  if (!userId || n === 0) return [];
  await ensureGroupMembershipTable();
  const { rows } = await query(
    `SELECT g.fb_group_id, g.name
       FROM group_memberships gm
       JOIN groups g ON g.fb_group_id = gm.fb_group_id
       JOIN users u ON u.id = gm.user_id
      WHERE gm.user_id = $1 AND gm.state IN ('not_member', 'visitor', 'unknown')
        AND (gm.join_tried_at IS NULL OR gm.join_tried_at < NOW() - INTERVAL '7 days')
        -- เฉพาะกลุ่มฝ่ายเดียวกับบัญชี (เจ้าของ 14 ธ.ค. 2569: บัญชีขับรถไปขอเข้ากลุ่มแม่บ้าน/พนักงานขาย
        -- 14 วันกดเข้ากลุ่มผิดฝ่าย 97 จาก 168 ครั้ง) · บัญชีที่ยังไม่ได้ตั้งฝ่าย = ไม่กดเข้ากลุ่มไหน
        AND u.department IS NOT NULL AND g.department = u.department
      ORDER BY (SELECT count(*) FROM group_memberships o WHERE o.fb_group_id = g.fb_group_id AND o.state = 'member') ASC,
               (g.name ~* '^Group\\s+\\d+$') DESC,
               g.created_at ASC
      LIMIT $2`,
    [String(userId), n]
  );
  return rows;
}

/** เช็กกลุ่มวันละรอบ เวลาสุ่ม 09:00–17:00 · บัญชีที่ถูกพัก/ติดยืนยันตัวตนไม่ทำ · งานค้างจากวันก่อนยกเลิก */
async function enqueueDailyGroupCheckJobs() {
  await ensurePostRunQueueUserColumn();
  await ensureUsersPostControlColumns();
  await ensureVerificationColumns();
  await ensureGroupMembershipTable();
  await query(
    `UPDATE post_run_queue
        SET status = 'cancelled', finished_at = NOW(), updated_at = NOW(),
            message = 'ไม่ได้เช็กกลุ่มในวันนั้น (เครื่องไม่ได้หยิบงาน)'
      WHERE mode = 'groupcheck' AND status = 'queued'
        AND (created_at AT TIME ZONE 'Asia/Bangkok')::date < (NOW() AT TIME ZONE 'Asia/Bangkok')::date`
  );
  const { rows } = await query(
    `SELECT u.id FROM users u
      WHERE (u.paused_until IS NULL OR u.paused_until <= NOW() OR u.pause_reason LIKE $1)
        AND u.needs_verification_since IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM post_run_queue q
           WHERE q.user_id = u.id AND q.mode = 'groupcheck'
             AND (q.created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date
        )`,
    [`${NURTURE_REASON_PREFIX}%`]
  );
  const day = bangkokDay();
  const created = [];
  for (const u of rows) {
    const at = Date.parse(`${day}T08:00:00+07:00`) + warmupStartOffsetMin(u.id, `${day}|groups`) * 60_000;
    const row = await enqueuePostRunJob({
      assignment_ids: [],
      user_id: u.id,
      mode: 'groupcheck',
      requested_by: 'auto-groupcheck',
      message: 'เช็กกลุ่มที่บัญชีเข้าร่วมแล้ว + กดเข้าร่วมกลุ่มที่ยังไม่เข้า (ไม่โพสต์)',
      not_before: new Date(at > Date.now() ? at : Date.now() + Math.floor(Math.random() * 30) * 60_000).toISOString(),
    });
    if (row) created.push(row);
  }
  return created;
}

/**
 * Worker heartbeat — เว็บใช้เช็คว่า "เครื่องโพสต์ยังมีชีวิต" (เคสโพสต์ fail เงียบ 2 วันไม่มีใครรู้).
 * remote worker เรียก /api/worker/post/claim ทุก ~5 วิอยู่แล้ว → server แตะแถวให้ที่นั่น
 * (เครื่อง Mac ไม่ต้องแก้โค้ดเอง). fail-soft: heartbeat พังห้ามทำให้ claim พัง.
 */
async function ensureWorkersTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS workers (
      name       VARCHAR(255) PRIMARY KEY,
      kind       VARCHAR(50) NOT NULL DEFAULT 'autopost',
      last_seen  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      meta       JSONB NOT NULL DEFAULT '{}'
    )
  `);
}

const heartbeatLastByName = new Map(); // throttle ในหน่วยความจำ — ลด write ตอน poll ถี่
async function touchWorkerHeartbeat(name, meta = {}) {
  const key = String(name || '').trim();
  if (!key) return;
  const last = heartbeatLastByName.get(key) || 0;
  if (Date.now() - last < 15_000) return;
  heartbeatLastByName.set(key, Date.now());
  try {
    await ensureWorkersTable();
    await query(
      `INSERT INTO workers (name, kind, last_seen, meta)
       VALUES ($1, 'autopost', NOW(), $2::jsonb)
       ON CONFLICT (name) DO UPDATE SET last_seen = NOW(), meta = EXCLUDED.meta`,
      [key, JSON.stringify(meta)]
    );
  } catch (e) {
    console.warn(`[heartbeat] เขียนไม่ได้: ${e.message}`);
  }
}

/** กวาดงานที่ค้างกับบัญชีใช้ไม่ได้ — ทำตอนคิวว่างเท่านั้น และไม่ถี่กว่านาทีละครั้ง */
let lastStuckSweepAt = 0;
async function maybeReassignStuckJobs() {
  if (Date.now() - lastStuckSweepAt < 60_000) return 0;
  lastStuckSweepAt = Date.now();
  try {
    return await reassignStuckPostJobs();
  } catch (e) {
    console.error('[autopost] สลับบัญชีให้งานที่ค้างไม่สำเร็จ:', e && e.message);
    return 0;
  }
}

async function claimNextPostRunJob(workerId, runId, workerName, capabilities = [], buildSha = null) {
  await ensurePostRunQueueUserColumn();
  await ensureUsersPostControlColumns();
  await ensureUsersPreferredWorkerColumn();
  // ใช้ใน ORDER BY ของ claim — บัญชีที่ติดยืนยันตัวตนต้องลงท้ายคิว
  await ensureVerificationColumns();
  const wid = String(workerId || '').trim() || 'worker';
  const rid = String(runId || '').trim() || null;
  /** ชื่อเครื่องสำหรับเทียบ pin (WORKER_NAME/hostname — ไม่มี pid ต่อท้าย ต่างจาก worker_id) */
  const wname = String(workerName || '').trim() || null;
  const workerCapabilities = Array.isArray(capabilities)
    ? [...new Set(capabilities.map((item) => String(item).trim()).filter(Boolean))]
    : [];
  const workerBuildSha = String(buildSha || '').trim() || null;
  let rows;
  try {
    ({ rows } = await query(
      `WITH next AS (
         SELECT q.id
         FROM post_run_queue q
         LEFT JOIN users u ON u.id = q.user_id
         WHERE q.status = 'queued'
           /** เน็ตเพิ่งเข้า Facebook ไม่ได้ = รอในคิว ลองใหม่ทุก 30 นาที (fb-network-gate.js) */
           AND ${fbNetworkClearSql()}
           /** รอบเช้าที่ยังไม่ถึงเวลาเริ่มของบัญชีนี้ */
           AND (q.not_before IS NULL OR q.not_before <= NOW())
           /** Capability gate: Worker รับได้เฉพาะ mode ที่ประกาศไว้เท่านั้น.
                สำคัญสำหรับการเปิด Worker แบบ preflight-only เพื่อทดสอบ session
                โดยไม่มีโอกาส claim งาน post จริง. */
           AND (
             (COALESCE(q.mode, 'post') = 'preflight' AND $4::jsonb ? 'preflight')
             OR (COALESCE(q.mode, 'post') = 'post' AND $4::jsonb ? 'post')
             OR (COALESCE(q.mode, 'post') = 'warmup' AND $4::jsonb ? 'warmup')
             OR (COALESCE(q.mode, 'post') = 'groupcheck' AND $4::jsonb ? 'groupcheck')
           )
           /** งานโพสต์จริงไม่ต้องรอผลทดสอบแบบไม่โพสต์ (preflight) แล้ว — เจ้าของสั่งเอาออก 28 ต.ค. 2569
               ถ้าบัญชีล็อกอินไม่ได้ จะรู้จากผลรอบโพสต์ */
           /** ข้ามบัญชีที่โดนพัก (circuit breaker) — ยกเว้นงานอุ่นเครื่องช่วง 2 วันสุดท้ายของการพักจากโดนจำกัด */
           AND (u.paused_until IS NULL OR u.paused_until <= NOW()
                OR (COALESCE(q.mode, 'post') = 'warmup' AND u.pause_reason LIKE '${FB_LIMIT_LOG_PREFIX}%'
                    AND u.paused_until <= NOW() + INTERVAL '${LIMIT_WARMUP_DAYS} days'))
           /** pin บัญชี→เครื่อง: บัญชีที่ผูกเครื่องไว้ ให้เครื่องนั้นหยิบเท่านั้น
               (บัญชีไม่ผูก = ใครหยิบก็ได้; worker เก่าที่ไม่ส่งชื่อ = หยิบได้เฉพาะบัญชีไม่ผูก) */
           /** งานที่ระบุเครื่อง (target_worker จาก Jarvis) ให้เครื่องนั้นหยิบเท่านั้น */
           AND (
             CASE WHEN NULLIF(TRIM(q.target_worker), '') IS NOT NULL
                  THEN lower(TRIM(q.target_worker)) = lower(COALESCE($3, ''))
                  ELSE (u.preferred_worker IS NULL OR TRIM(u.preferred_worker) = '' OR u.preferred_worker = $3)
             END
           )
           /** lock ต่อบัญชี: บัญชีที่มีงาน running อยู่ ห้ามรับงานใหม่ */
           AND NOT EXISTS (
             SELECT 1 FROM post_run_queue r
             WHERE r.status = 'running' AND r.user_id IS NOT NULL AND r.user_id = q.user_id
           )
           /** บัญชีที่กำลังเก็บคอมเมนต์อยู่ ให้งานโพสต์รอคิว กัน Chrome สองตัวใช้ session เดียวกัน
               (รอบปกติไม่เกิน 40 นาที — นานกว่า 45 นาทีไม่บังงานโพสต์อีก กันงานโพสต์รอนานเพราะรอบที่ช้า/ค้าง) */
           AND NOT EXISTS (
             SELECT 1 FROM collect_run_queue c
             WHERE c.status = 'running' AND c.user_id = q.user_id
               AND COALESCE(c.started_at, c.created_at) > NOW() - INTERVAL '45 minutes'
           )
         /** บัญชีที่ใช้ได้รันก่อน: ติดยืนยันตัวตนหรือเต็มโควต้าวันนี้ = ลงท้ายคิว
             (ไม่ตัดทิ้ง เพราะพอยืนยันเสร็จ/ข้ามวัน ก็กลับมารันได้เอง) */
         ORDER BY
           (CASE WHEN u.needs_verification_since IS NOT NULL THEN 2 ELSE 0 END)
           + (CASE WHEN COALESCE((
                 SELECT count(*)::int FROM post_logs pl
                  WHERE pl.user_id = q.user_id
                    AND (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date
                        = (NOW() AT TIME ZONE 'Asia/Bangkok')::date
               ), 0) >= LEAST(COALESCE(u.daily_cap, ${DAILY_CAP_MAX_SQL}), ${DAILY_CAP_MAX_SQL}) THEN 1 ELSE 0 END) ASC,
           q.created_at ASC
         LIMIT 1
         FOR UPDATE OF q SKIP LOCKED
       )
       UPDATE post_run_queue q
       SET status = 'running',
           worker_id = $1,
           worker_build_sha = $5,
           run_id = COALESCE(q.run_id, $2),
           started_at = NOW(),
           updated_at = NOW(),
           message = 'worker accepted job'
       FROM next
       WHERE q.id = next.id
       RETURNING q.*`,
      [wid, rid, wname, JSON.stringify(workerCapabilities), workerBuildSha]
    ));
  } catch (e) {
    /** unique index (one running per user) ชนตอนสอง claim แข่งกันพอดี — ถือว่ารอบนี้ไม่มีงาน */
    if (e && e.code === '23505') return null;
    throw e;
  }
  if (rows.length === 0) {
    // ไม่มีงานให้หยิบ — อาจเพราะงานค้างอยู่กับบัญชีที่ถูกพัก/ติดยืนยันตัวตน ลองสลับให้บัญชีที่ว่างก่อน
    if (await maybeReassignStuckJobs()) {
      return claimNextPostRunJob(workerId, runId, workerName, capabilities, buildSha);
    }
    return null;
  }
  return rows[0];
}

/** พักบัญชีชั่วคราว (circuit breaker: โพสต์ fail ติดกัน / โดน checkpoint) */
async function pauseUser(userId, hours, reason) {
  await ensureUsersPostControlColumns();
  const h = Math.min(MAX_PAUSE_HOURS, Math.max(1, Number(hours) || 24));
  const { rows } = await query(
    `UPDATE users
     SET paused_until = NOW() + ($2::int * INTERVAL '1 hour'),
         pause_reason = $3,
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, name, paused_until, pause_reason`,
    [String(userId), h, String(reason || '').slice(0, 500) || null]
  );
  return rows[0] || null;
}

/**
 * Facebook จำกัดการโพสต์ของบัญชี — นับครั้งที่โดนจากบันทึกรอบ แล้วพักตามขั้น (fb-limit-pause.js)
 * เรียกก่อนเขียนบันทึกของครั้งนี้ จึงบวก 1 ให้ครั้งนี้เอง
 * - until = วันปลดล็อกที่เครื่องโพสต์อ่านได้จากหน้า Facebook → พักถึงวันนั้น (อ่านไม่ได้ = พักตามขั้น 7/14/28 วัน)
 * - ทุกครั้งต่อท้ายอุ่นเครื่อง 2 วันก่อนกลับมาโพสต์
 * - โดนครบ 4 ครั้ง (นับจากครั้งล่าสุดที่คนกดกลับมาใช้โพสต์) = เลิกใช้โพสต์ ไม่ลบบัญชี
 * คืน reason = ข้อความที่ผู้เรียกเขียนลงบันทึกรอบ (ขึ้นต้นด้วยคำที่ตัวนับใช้)
 */
async function pauseUserForFacebookLimit(userId, baseHours = 7 * 24, { until = null } = {}) {
  await ensureUsersPostControlColumns();
  const { rows } = await query(
    `SELECT (SELECT count(*)::int FROM run_logs
              WHERE user_id::text = $1 AND message LIKE $2
                AND created_at > NOW() - ($3::int * INTERVAL '1 day')) AS window_n,
            ${strikesSinceReturnSql('run_logs', '$1')} AS total_n`,
    [String(userId), `${FB_LIMIT_LOG_PREFIX}%`, STRIKE_WINDOW_DAYS]
  );
  const strikes = (rows[0]?.window_n || 0) + 1;
  const total = (rows[0]?.total_n || 0) + 1;
  if (RETIRE_AT_STRIKES > 0 && total >= RETIRE_AT_STRIKES) {
    const { rows: done } = await query(
      `UPDATE users SET paused_until = $2::timestamptz, pause_reason = $3, updated_at = NOW()
        WHERE id = $1 RETURNING id, name, paused_until, pause_reason`,
      [String(userId), RETIRED_UNTIL, retiredReason(total)]
    );
    return done[0] ? { ...done[0], hours: null, strikes, total, retired: true, reason: facebookLimitRetireLog(total) } : null;
  }
  const untilMs = until ? new Date(until).getTime() : NaN;
  const fromFacebook = Number.isFinite(untilMs) && untilMs > Date.now();
  const hours = fromFacebook ? Math.ceil((untilMs - Date.now()) / 3_600_000) : facebookLimitPauseHours(strikes, baseHours);
  const reason = facebookLimitReason(strikes, hours, { until: fromFacebook ? new Date(untilMs) : null, warmupDays: LIMIT_WARMUP_DAYS });
  const row = await pauseUser(userId, hours + LIMIT_WARMUP_DAYS * 24, reason);
  return row ? { ...row, hours, strikes, total, retired: false, reason } : null;
}

/**
 * บัญชีที่โดนครบ 4 ครั้งไปแล้วก่อนมีกติกานี้ (13 พ.ย. 2569) — เลิกใช้โพสต์ตอนเข้าคิวอุ่นเครื่องรายวัน
 * บัญชีที่คนกดกลับมาใช้โพสต์แล้ว นับใหม่จากตอนนั้น จึงไม่โดนปลดซ้ำ
 */
async function retireAccountsOverStrikeLimit() {
  if (!(RETIRE_AT_STRIKES > 0)) return [];
  await ensureUsersPostControlColumns();
  const { rows } = await query(
    `SELECT u.id, ${strikesSinceReturnSql('run_logs', 'u.id')} AS total_n
       FROM users u
      WHERE COALESCE(u.pause_reason, '') NOT LIKE $1`,
    [`${RETIRED_REASON_PREFIX}%`]
  );
  const retired = [];
  for (const r of rows) {
    if (Number(r.total_n) < RETIRE_AT_STRIKES) continue;
    await query(
      `UPDATE users SET paused_until = $2::timestamptz, pause_reason = $3, updated_at = NOW() WHERE id = $1`,
      [String(r.id), RETIRED_UNTIL, retiredReason(r.total_n)]
    );
    await createRunLog({ level: 'warn', user_id: r.id, message: `${retiredReason(r.total_n)} — เลิกใช้บัญชีนี้โพสต์ กด "กลับมาใช้โพสต์" ที่หน้าบัญชีถ้าจะใช้ต่อ`, meta: { kind: 'retired', strikes: r.total_n } });
    retired.push(r.id);
  }
  return retired;
}

/**
 * บัญชีโพสต์ต่อไม่ได้ (ถูกพัก/เต็มโควต้า) แต่ยังเหลือกลุ่มที่ยังไม่ได้ลง —
 * ส่งต่อให้บัญชีอื่นที่ว่างโพสต์แทน: สร้าง assignment ใหม่ของกลุ่มที่เหลือ + เข้าคิวให้บัญชีนั้น
 *
 * เลือกบัญชีสำรองเฉพาะตัวที่ว่างจริง: ไม่ถูกพัก · ไม่ติดยืนยันตัวตน · ยังเหลือโควต้าวันนี้
 * โควต้าคิดจากเพดานจริงของบัญชีรับ (effectiveDailyCapFor: วอร์มบัญชีใหม่ / กลับมาทีละน้อยหลังโดนจำกัด / สุ่มรายวัน)
 * และแบ่งกลุ่มให้หลายบัญชีตามที่แต่ละบัญชีเหลือ — เจ้าของ 9 พ.ย. 2569: เดิมคิดเพดานแค่ min(daily_cap, 8)
 * บัญชีใหม่ (เพดานจริง 5) รับไป 14 + 12 กลุ่มแล้วโดนจำกัดที่กลุ่มที่ 9
 * เรียงเครื่องออนไลน์ก่อน แล้วเอาตัวที่ใช้โควต้าวันนี้น้อยสุด (กระจายโหลด)
 * คืน null เมื่อไม่มีบัญชีว่าง — ผู้เรียกบันทึกบันทึกรอบไว้ให้คนเห็น
 */
async function handoffRemainingGroups({ fromUserId, jobIds, groupIds, requestedBy, excludeUserIds = [] }) {
  const jobs = normalizeIdArray(jobIds);
  const groups = normalizeIdArray(groupIds);
  if (!jobs.length || !groups.length) return null;
  await ensurePostRunQueueUserColumn();
  await ensureUsersPostControlColumns();
  await ensureVerificationColumns();

  const skip = [String(fromUserId || ''), ...excludeUserIds.map(String)].filter(Boolean);
  const { rows } = await query(
    `SELECT u.*, COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS label,
            EXISTS (SELECT 1 FROM workers w
                     WHERE w.name = u.preferred_worker AND w.last_seen > NOW() - INTERVAL '2 minutes') AS worker_online,
            COALESCE((SELECT COUNT(*)::int FROM post_logs pl
                       WHERE pl.user_id = u.id
                         AND (pl.created_at AT TIME ZONE 'Asia/Bangkok')::date
                             = (NOW() AT TIME ZONE 'Asia/Bangkok')::date), 0) AS used_today
       FROM users u
      WHERE (u.paused_until IS NULL OR u.paused_until <= NOW())
        AND u.needs_verification_since IS NULL
        AND NOT (u.id = ANY($1::text[]))`,
    [skip]
  );
  const candidates = [];
  for (const u of rows) {
    const cap = await getEffectiveDailyCap(u);
    const room = Math.max(0, cap - Number(u.used_today));
    if (room > 0) candidates.push({ ...u, cap, room });
  }
  candidates.sort(
    (a, b) =>
      Number(b.worker_online) - Number(a.worker_online) ||
      Number(a.used_today) / a.cap - Number(b.used_today) / b.cap ||
      String(a.label).localeCompare(String(b.label))
  );

  // แบ่งกลุ่มที่เหลือตามโควต้าที่แต่ละบัญชีเหลือวันนี้ — ที่เกินทุกบัญชีปล่อยไว้ให้รอบหน้า
  const given = [];
  let next = 0;
  for (const c of candidates) {
    if (next >= groups.length) break;
    const take = groups.slice(next, next + c.room);
    next += take.length;
    const assignmentId = generateId();
    await query(
      `INSERT INTO ${ASSIGNMENTS_TABLE} (id, job_ids, group_ids, user_id)
       VALUES ($1, $2::jsonb, $3::jsonb, $4)`,
      [assignmentId, JSON.stringify(jobs), JSON.stringify(take), c.id]
    );
    const queued = await enqueuePostRunJob({
      assignment_ids: [assignmentId],
      user_id: c.id,
      requested_by: requestedBy || 'handoff',
      message: `สลับบัญชีมาจากตัวที่โพสต์ต่อไม่ได้ — ${take.length} กลุ่ม`,
    });
    given.push({ id: c.id, label: c.label, groups: take.length, queue_id: queued ? queued.id : null });
  }
  if (!given.length) return null;
  const moved = given.reduce((n, g) => n + g.groups, 0);
  return {
    account: { id: given[0].id, label: given.map((g) => `${g.label} ${g.groups} กลุ่ม`).join(', ') },
    accounts: given,
    groups: moved,
    skipped: groups.length - moved,
    queue_id: given[0].queue_id,
  };
}

/**
 * งานที่ยังไม่ได้เริ่ม แต่บัญชีเจ้าของถูกพัก — claim จะข้ามตลอดจนกว่าจะหมดพัก
 * (เคยค้าง 7 วันเพราะโดนพักยาว) ย้ายกลุ่มไปให้บัญชีที่ว่างรับแทน แล้วปิดคิวเดิมทิ้ง
 * บัญชีที่ติดยืนยันตัวตนไม่ย้าย: claim ยังหยิบงานให้ (แค่ลงท้ายคิว) และคนสั่งเลือกบัญชีนี้มาเพื่อไปยืนยันที่เครื่อง
 * (เจ้าของ 9 พ.ย. 2569 — ฝั่งเว็บตอนรับใบจาก Jarvis ก็ไม่สลับแล้ว)
 * คืนค่า: จำนวนงานที่ย้ายสำเร็จ
 */
async function reassignStuckPostJobs({ requestedBy = 'auto-switch', limit = 20 } = {}) {
  await ensurePostRunQueueUserColumn();
  await ensureUsersPostControlColumns();
  await ensureVerificationColumns();
  const { rows: stuck } = await query(
    `SELECT q.id, q.user_id, q.assignment_ids,
            COALESCE(NULLIF(TRIM(u.name), ''), u.env_key, u.id) AS label,
            (u.needs_verification_since IS NOT NULL) AS needs_verify
       FROM post_run_queue q
       JOIN users u ON u.id = q.user_id
      WHERE q.status = 'queued'
        AND COALESCE(q.mode, 'post') = 'post'
        AND u.paused_until IS NOT NULL AND u.paused_until > NOW()
      ORDER BY q.created_at ASC
      LIMIT $1`,
    [limit]
  );
  let moved = 0;
  for (const row of stuck) {
    const assignmentIds = normalizeIdArray(row.assignment_ids);
    if (!assignmentIds.length) continue;
    const { rows: assignments } = await query(
      `SELECT job_ids, group_ids FROM ${ASSIGNMENTS_TABLE} WHERE id = ANY($1::text[])`,
      [assignmentIds]
    );
    const jobIds = [...new Set(assignments.flatMap((a) => normalizeIdArray(a.job_ids)))];
    const groupIds = [...new Set(assignments.flatMap((a) => normalizeIdArray(a.group_ids)))];
    if (!jobIds.length || !groupIds.length) continue;
    const handoff = await handoffRemainingGroups({
      fromUserId: row.user_id,
      jobIds,
      groupIds,
      requestedBy,
      excludeUserIds: [],
    });
    if (!handoff) continue; // ไม่มีบัญชีว่างรับต่อ — ปล่อยค้างไว้ก่อน รอบหน้าค่อยลองใหม่
    await query(
      // handed_off ≠ failed: งานไม่ได้ล้ม แค่ย้ายไปอยู่รอบของบัญชีใหม่ (หน้าเว็บจะไม่นับเป็น "ติดปัญหา")
      `UPDATE post_run_queue
          SET status = 'handed_off', finished_at = NOW(), updated_at = NOW(),
              message = $2, error = $3, stop_code = 'account', stop_reason = $3
        WHERE id = $1 AND status = 'queued'`,
      [
        row.id,
        `สลับไปให้ ${handoff.account.label} โพสต์แทน (${handoff.groups} กลุ่ม)`,
        `บัญชี ${row.label} ${row.needs_verify ? 'ติดยืนยันตัวตน' : 'ถูกพัก'} — ย้ายงานให้บัญชีที่ว่างแล้ว`,
      ]
    );
    moved += 1;
  }
  return moved;
}

async function resumeUser(userId, actor = null) {
  await ensureUsersPostControlColumns();
  const { rows: cur } = await query(`SELECT pause_reason FROM users WHERE id = $1`, [String(userId)]);
  if (isRetiredReason(cur[0]?.pause_reason)) {
    // เลิกใช้โพสต์แล้วกลับมา: อุ่นเครื่อง 2 วันก่อน แล้วโพสต์หยั่ง · นับครั้งใหม่ (fb-limit-pause.js)
    const [upd, log] = returnToPostingStatements('users', 'run_logs', userId, actor);
    const { rows } = await query(upd.sql, upd.params);
    if (rows[0]) await query(log.sql, log.params);
    return rows[0] || null;
  }
  const { rows } = await query(
    `UPDATE users SET paused_until = NULL, pause_reason = NULL, updated_at = NOW()
     WHERE id = $1 RETURNING id, name`,
    [String(userId)]
  );
  return rows[0] || null;
}

/** จำนวนที่บัญชีนี้โพสต์ไปแล้ว "วันนี้" (เวลาไทย) */
/** post_logs.as_page_id = เลขเพจที่โพสต์แถวนี้ในนาม · null = ในนามบัญชีตัวเอง */
async function ensurePostLogsPageColumn() {
  await query(`ALTER TABLE post_logs ADD COLUMN IF NOT EXISTS as_page_id VARCHAR(30)`);
}

/** โพสต์วันนี้ในนามบัญชีตัวเอง (ไม่นับที่ลงในนามเพจ) */
async function countPersonalPostsTodayByUser(userId) {
  await ensurePostLogsPageColumn();
  const { rows } = await query(
    `SELECT COUNT(*)::int AS c FROM post_logs
     WHERE user_id = $1 AND as_page_id IS NULL
       AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date`,
    [String(userId)]
  );
  return Number(rows[0]?.c) || 0;
}

async function countPostsTodayByUser(userId) {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS c FROM post_logs
     WHERE user_id = $1
       AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (NOW() AT TIME ZONE 'Asia/Bangkok')::date`,
    [String(userId)]
  );
  return Number(rows[0]?.c) || 0;
}

/**
 * เพดานโพสต์/วันของบัญชี — คิดที่เดียวใน post-pacing.js (effectiveDailyCapFor):
 * ค่าบัญชี → เพดานระบบ 8 → วอร์มบัญชีใหม่ → กลับมาทีละน้อยหลังโดน Facebook จำกัด → สุ่มรายวัน 3..เพดาน
 * อายุบัญชีนับจากโพสต์สำเร็จครั้งแรก: post_logs (มีลิงก์) หรือ run_logs success
 * (เดิมนับแค่ post_logs ซึ่งเพิ่งเริ่มเก็บได้ — บัญชีที่โพสต์มานานเลยโดนวอร์มเป็นบัญชีใหม่ 5 กลุ่ม/วัน)
 */
async function getAccountAgeDays(userId) {
  const { rows } = await query(
    `SELECT EXTRACT(EPOCH FROM (NOW() - MIN(first_at))) / 86400.0 AS age_days
     FROM (
       SELECT MIN(created_at) AS first_at FROM post_logs WHERE user_id = $1
       UNION ALL
       SELECT MIN(created_at) FROM run_logs WHERE user_id = $1 AND level = 'success'
     ) t`,
    [String(userId)]
  );
  return rows[0]?.age_days == null ? null : Number(rows[0].age_days);
}

async function getEffectiveDailyCap(user, ageDays) {
  return effectiveDailyCapFor(user, ageDays === undefined ? await getAccountAgeDays(user.id) : ageDays);
}

/**
 * สถานะโควต้าโพสต์ของทุกบัญชี (batched 2 queries) — สำหรับ UI ล็อกบัญชีที่เต็ม/พัก ตอนเลือก
 * คืน users เดิม + posted_today, effective_cap, is_full, is_paused
 */
async function getUsersPostingStatus() {
  await ensureUsersPostControlColumns();
  const users = await getUsers();
  const todayRows = await query(
    `SELECT user_id, count(*)::int AS c FROM post_logs
     WHERE user_id IS NOT NULL
       AND (created_at AT TIME ZONE 'Asia/Bangkok')::date = (now() AT TIME ZONE 'Asia/Bangkok')::date
     GROUP BY user_id`
  );
  const ageRows = await query(
    `SELECT user_id, EXTRACT(EPOCH FROM (NOW() - MIN(created_at))) / 86400.0 AS age_days
     FROM post_logs WHERE user_id IS NOT NULL GROUP BY user_id`
  );
  const todayMap = new Map(todayRows.rows.map((r) => [String(r.user_id), Number(r.c)]));
  const ageMap = new Map(ageRows.rows.map((r) => [String(r.user_id), Number(r.age_days)]));
  const now = Date.now();
  return users.map((u) => {
    const cap = effectiveDailyCapFor(u, ageMap.has(String(u.id)) ? ageMap.get(String(u.id)) : null);
    const posted = todayMap.get(String(u.id)) || 0;
    const isPaused = !!(u.paused_until && new Date(u.paused_until).getTime() > now);
    return { ...u, posted_today: posted, effective_cap: cap, is_full: posted >= cap, is_paused: isPaused };
  });
}

/** ตารางจองคู่ job+group ต่อวัน — unique(day, job, group) ให้ DB ตัดสินคนแรกชนะ */
async function ensurePostPlanReservationsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS post_plan_reservations (
      day DATE NOT NULL,
      job_id VARCHAR(50) NOT NULL,
      fb_group_id VARCHAR(100) NOT NULL,
      user_id VARCHAR(50) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (day, job_id, fb_group_id)
    )
  `);
}

/**
 * จองคู่ (job, group) ของวันนี้ให้บัญชีนี้ — คืน true ถ้าว่างหรือเป็นของบัญชีนี้อยู่แล้ว
 * การจองของบัญชีอื่นถือว่าหมดเมื่อบัญชีนั้นไม่มีรอบกำลังวิ่ง และวันนี้ยังไม่มีโพสต์ของงานนี้ในกลุ่มนี้ (ใครโพสต์ก็นับ)
 * 11 ธ.ค. 2569 OPL6910100: รอบแรกจองกลุ่มแล้วถูกตีกลับก่อนกดโพสต์ (พื้นหลังสีเกิน 130 ตัว)
 * สั่งใหม่ด้วยบัญชีอื่น ถูกข้ามว่า "ถูกบัญชีอื่นจองไปแล้ววันนี้" ทั้งที่กลุ่มไม่มีโพสต์ขึ้นเลย
 */
async function reserveDailyPostPair(jobId, fbGroupId, userId) {
  await ensurePostPlanReservationsTable();
  const { rows } = await query(
    `INSERT INTO post_plan_reservations (day, job_id, fb_group_id, user_id)
     VALUES ((NOW() AT TIME ZONE 'Asia/Bangkok')::date, $1, $2, $3)
     ON CONFLICT (day, job_id, fb_group_id) DO UPDATE SET user_id = CASE
       WHEN post_plan_reservations.user_id <> EXCLUDED.user_id
        AND NOT EXISTS (SELECT 1 FROM post_run_queue q
                         WHERE q.user_id = post_plan_reservations.user_id AND q.status = 'running')
        AND NOT EXISTS (SELECT 1 FROM post_logs l
                         WHERE l.job_id = post_plan_reservations.job_id
                           AND l.group_id = post_plan_reservations.fb_group_id
                           AND l.created_at >= (post_plan_reservations.day::timestamp AT TIME ZONE 'Asia/Bangkok'))
       THEN EXCLUDED.user_id
       ELSE post_plan_reservations.user_id END
     RETURNING (user_id = $3) AS mine`,
    [String(jobId), String(fbGroupId), String(userId)]
  );
  return rows.length > 0 && rows[0].mine === true;
}

/**
 * วางแผนโพสต์รายวันของบัญชี — คืนรายการ (job, กลุ่ม) ที่ควรโพสต์วันนี้ ตามลำดับ
 * นโยบาย (อิงข้อมูลจริง: คู่ที่เคยได้เบอร์ yield 15-27% vs คู่ใหม่ 5.6%):
 * 1. budget = เพดาน/วัน - โพสต์ไปแล้ววันนี้
 * 2. ตัดคู่ job+group ที่เพิ่งโพสต์ภายใน POST_REPOST_MIN_GAP_DAYS (default 2 วัน — ทุกบัญชีนับรวมกัน)
 * 3. เรียง: คู่เคยได้เบอร์/คอมเมนต์ก่อน (score = phones*3 + comments) → กันงบ ~20% ให้คู่ที่ไม่เคยลอง → คู่เคยโพสต์แต่เงียบ
 */
/** กลุ่ม (row id) + งาน ทั้งหมดที่บัญชีนี้รับผิดชอบ — ใช้ส่งต่อให้บัญชีอื่นเมื่อบัญชีนี้โพสต์ไม่ได้เลย */
async function groupRowIdsForUser(user, assignmentIds) {
  try {
    const ids = normalizeIdArray(assignmentIds);
    if (!ids.length) return { groups: [], jobs: [] };
    const { rows } = await query(
      `SELECT COALESCE(job_ids::jsonb, '[]'::jsonb) AS job_ids, COALESCE(group_ids::jsonb, '[]'::jsonb) AS group_ids
         FROM ${ASSIGNMENTS_TABLE} WHERE id = ANY($1::text[])`,
      [ids]
    );
    const groups = new Set();
    const jobs = new Set();
    for (const r of rows) {
      for (const g of Array.isArray(r.group_ids) && r.group_ids.length ? r.group_ids : user.group_ids || []) {
        if (g) groups.add(String(g));
      }
      for (const j of Array.isArray(r.job_ids) ? r.job_ids : []) if (j) jobs.add(String(j));
    }
    return { groups: [...groups], jobs: [...jobs] };
  } catch {
    return { groups: [], jobs: [] };
  }
}

async function buildDailyPostPlan(userId, opts = {}) {
  await ensureUsersPostControlColumns();
  await ensurePostPlanReservationsTable();
  const user = await getUserById(String(userId));
  if (!user) throw new Error(`ไม่พบ user ${userId}`);

  const empty = (reason, extra = {}) => ({
    user_id: String(userId),
    budget: 0,
    items: [],
    reason,
    ...extra,
  });

  // pause = circuit breaker (fail จริง) — คงเป็น guard เสมอ (ต่างจาก cap ที่ override ได้)
  if (user.paused_until && new Date(user.paused_until).getTime() > Date.now()) {
    return empty('paused', {
      paused_until: user.paused_until,
      pause_reason: user.pause_reason || null,
      all_groups: await groupRowIdsForUser(user, opts.assignment_ids),
    });
  }

  const ageDays = await getAccountAgeDays(userId);
  const capEffective = await getEffectiveDailyCap(user, ageDays);
  const asPageId = asPageIdOf(user);
  const postedToday = await countPostsTodayByUser(userId);
  const overCap = postedToday >= capEffective;
  // ignoreCap (manual + ยืนยัน): เกิน cap ก็โพสต์ได้อีก 1 ชุด (สูงสุด = cap) แค่ติดธงเตือน ไม่ข้ามบัญชี
  const budget = opts.ignoreCap ? capEffective : Math.max(0, capEffective - postedToday);
  if (budget === 0) {
    return empty('daily_cap_reached', {
      cap: capEffective,
      posted_today: postedToday,
      all_groups: await groupRowIdsForUser(user, opts.assignment_ids),
    });
  }

  const wanted = normalizeIdArray(opts.assignment_ids);
  let assignments = await getAssignmentsByUserId(String(userId));
  if (wanted.length > 0) {
    assignments = assignments.filter((a) => wanted.includes(String(a.id)));
  }
  const groups = await getGroups();
  const groupByRowId = new Map(groups.map((g) => [String(g.id), g]));

  /** ผู้สมัครทั้งหมด: (assignment, job, group) ตามลำดับ assignment เดิม; ซ้ำ job+group ข้ามการ์ดเอาตัวแรก */
  const seen = new Set();
  const candidates = [];
  for (const a of assignments) {
    const jobIds = Array.isArray(a.job_ids) && a.job_ids.length > 0 ? a.job_ids : a.job_id ? [a.job_id] : [];
    const sourceGroupIds =
      Array.isArray(a.group_ids) && a.group_ids.length > 0 ? a.group_ids : user.group_ids || [];
    for (const jid of jobIds) {
      for (const gid of sourceGroupIds) {
        const g = groupByRowId.get(String(gid));
        if (!g || !g.fb_group_id) continue;
        const key = `${jid}::${g.fb_group_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push({
          assignment_id: String(a.id),
          job_id: String(jid),
          group_row_id: String(g.id),
          fb_group_id: String(g.fb_group_id),
          group_name: g.name || null,
          sheet_url: g.sheet_url || null,
        });
      }
    }
  }
  if (candidates.length === 0) {
    return empty('no_candidates', { cap: capEffective, posted_today: postedToday });
  }

  /** สถิติย้อนหลังของทุกคู่ (นับรวมทุกบัญชี — content ซ้ำในกลุ่มเดิมคือซ้ำไม่ว่าใครโพสต์) */
  const jobIds = [...new Set(candidates.map((c) => c.job_id))];
  const { rows: statRows } = await query(
    `SELECT job_id, group_id,
            COUNT(*)::int AS posts,
            COUNT(*) FILTER (WHERE customer_phone IS NOT NULL AND customer_phone <> '')::int AS phones,
            COALESCE(SUM(comment_count), 0)::int AS comments,
            COUNT(*) FILTER (WHERE post_status = 'รออนุมัติ')::int AS pendings,
            MAX(created_at) AS last_posted
     FROM post_logs
     WHERE job_id = ANY($1)
     GROUP BY job_id, group_id`,
    [jobIds]
  );
  const statByKey = new Map(statRows.map((s) => [`${s.job_id}::${s.group_id}`, s]));

  const gapDays = Math.max(0, Number(process.env.POST_REPOST_MIN_GAP_DAYS) || 2);
  const gapMs = gapDays * 86400 * 1000;
  const now = Date.now();

  const tierProven = [];
  const tierExplore = [];
  const tierQuiet = [];
  let cooldownSkipped = 0;
  for (const c of candidates) {
    const s = statByKey.get(`${c.job_id}::${c.fb_group_id}`);
    if (s && s.last_posted && now - new Date(s.last_posted).getTime() < gapMs) {
      cooldownSkipped += 1;
      continue;
    }
    if (!s || Number(s.posts) === 0) {
      tierExplore.push({ ...c, tier: 'explore', score: 0, posts: 0, last_posted: null });
      continue;
    }
    const score = Number(s.phones) * 3 + Number(s.comments);
    // กลุ่มดองโพสต์: โพสต์ ≥2 ครั้งแล้วค้าง "รออนุมัติ" เกิน 70% = แอดมินกลุ่มไม่ค่อยปล่อย
    // → ดันไปท้ายคิว (ไม่ตัดทิ้ง เผื่อแอดมินกลับมาปล่อย) ไม่ให้เปลืองโควต้าวันนี้
    const pendings = Number(s.pendings || 0);
    const pendingProne = Number(s.posts) >= 2 && pendings / Number(s.posts) >= 0.7;
    const item = {
      ...c,
      tier: pendingProne ? 'quiet' : score > 0 ? 'proven' : 'quiet',
      score,
      posts: Number(s.posts),
      phones: Number(s.phones),
      comments: Number(s.comments),
      pendings,
      pending_prone: pendingProne,
      last_posted: s.last_posted,
    };
    (item.tier === 'proven' ? tierProven : tierQuiet).push(item);
  }
  tierProven.sort(
    (a, b) => b.score - a.score || new Date(a.last_posted) - new Date(b.last_posted)
  );
  // quiet: คู่ที่ "ดองโพสต์" ไปท้ายสุดเสมอ แล้วค่อยเรียงตามที่ห่างการโพสต์ล่าสุด
  tierQuiet.sort(
    (a, b) => Number(a.pending_prone || false) - Number(b.pending_prone || false)
      || new Date(a.last_posted) - new Date(b.last_posted)
  );

  const exploreShare = Math.min(1, Math.max(0, Number(process.env.POST_EXPLORE_SHARE) || 0.2));
  const exploreSlots = Math.min(tierExplore.length, Math.ceil(budget * exploreShare));
  const mainSlots = budget - exploreSlots;

  /** pool เรียงตามความสำคัญ: (proven→quiet ตามโควต้าหลัก) → explore ตามโควต้าสำรวจ → ที่เหลือทั้งหมด */
  const head = [
    ...tierProven.slice(0, mainSlots),
    ...tierQuiet.slice(0, Math.max(0, mainSlots - tierProven.length)),
    ...tierExplore.slice(0, exploreSlots),
  ];
  const inHead = new Set(head.map((i) => `${i.job_id}::${i.fb_group_id}`));
  const pool = [
    ...head,
    ...[...tierExplore, ...tierProven, ...tierQuiet].filter(
      (c) => !inHead.has(`${c.job_id}::${c.fb_group_id}`)
    ),
  ];

  /**
   * จองคู่ job+group ของ "วันนี้" ที่ระดับ DB — กันหลายบัญชีที่รันพร้อมกัน (8:00) วางแผนคู่เดียวกัน
   * แล้วโพสต์เนื้อหาเดิมลงกลุ่มเดียวกันวันเดียวกัน. จองซ้ำโดยบัญชีเดิมได้ (กรณี retry หลัง Chrome เด้ง)
   */
  const items = [];
  /** คู่ที่เหลือเพราะ "โควต้าวันนี้เต็ม" (ไม่ใช่เพราะถูกบัญชีอื่นจอง) — ส่งให้บัญชีอื่นโพสต์แทนได้ */
  const capSkipped = [];
  let reservedByOthers = 0;
  for (const c of pool) {
    if (items.length >= budget) {
      capSkipped.push(c);
      continue;
    }
    const ok = await reserveDailyPostPair(c.job_id, c.fb_group_id, userId);
    if (ok) items.push(c);
    else reservedByOthers += 1;
  }

  return {
    reserved_by_others: reservedByOthers,
    cap_skipped: capSkipped,
    user_id: String(userId),
    /** อายุบัญชี (วัน) — worker ใช้เลือกช่วงเว้นระหว่างโพสต์ (บัญชีใหม่เว้นนานกว่า) · null = ยังไม่เคยโพสต์ */
    age_days: ageDays,
    /** ติ๊ก "บัญชีนี้ใช้งานมานานแล้ว" — ไม่วอร์มทั้งเพดานและช่วงเว้น */
    skip_warmup: user.skip_warmup === true,
    cap: capEffective,
    posted_today: postedToday,
    /** บัญชีที่มีเพจ: ลงในนามตัวเองจนครบ cap_personal แล้วสลับเป็นเพจ (cap = ส่วนตัว + เพจ) · ไม่มีเพจ = null */
    as_page_id: asPageId,
    cap_personal: asPageId ? personalDailyCapFor(user, ageDays) : null,
    posted_today_personal: asPageId ? await countPersonalPostsTodayByUser(userId) : null,
    over_cap_override: !!(opts.ignoreCap && overCap), // โพสต์ทั้งที่เกิน cap เพราะผู้ใช้ยืนยัน
    budget,
    candidates: candidates.length,
    cooldown_skipped: cooldownSkipped,
    tiers: { proven: tierProven.length, quiet: tierQuiet.length, explore: tierExplore.length },
    items,
  };
}

/** Facebook ขอยืนยันตัวตน — ข้อความ error ของรอบที่ล็อกอินไม่ผ่านเพราะ checkpoint */
const CHECKPOINT_ERROR_RE = /ยืนยันตัวตน|checkpoint|verify/i;
let verificationColumnsReady = false;
async function ensureVerificationColumns() {
  if (verificationColumnsReady) return;
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS needs_verification_since TIMESTAMPTZ`);
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS needs_verification_note TEXT`);
  verificationColumnsReady = true;
}

/**
 * จำว่าบัญชีไหนติดยืนยันตัวตน: รอบล้มเพราะ checkpoint = ติด · รอบไหนผ่าน (ล็อกอินได้) = หาย
 * ระหว่างติด ระบบไม่ส่งรอบเก็บคอมเมนต์อัตโนมัติให้บัญชีนั้น (เคยล้มซ้ำ 13 ครั้งต่อบัญชีใน 2 วัน · 31 ต.ค. 2569)
 */
async function rememberLoginState(userId, ok, error) {
  if (!userId) return;
  await ensureVerificationColumns();
  if (ok) {
    await query(
      `UPDATE users SET needs_verification_since = NULL, needs_verification_note = NULL
        WHERE id = $1 AND needs_verification_since IS NOT NULL`,
      [String(userId)]
    );
  } else if (CHECKPOINT_ERROR_RE.test(String(error || ''))) {
    await query(
      `UPDATE users SET needs_verification_since = COALESCE(needs_verification_since, NOW()), needs_verification_note = $2
        WHERE id = $1`,
      [String(userId), String(error).split('\n')[0].slice(0, 200)]
    );
  }
}

/**
 * เหตุที่รอบหยุดก่อนโพสต์ครบ เก็บเป็นรหัสตอนจบรอบ (เจ้าของสั่ง 12 พ.ย. 2569: 630 แถวไม่ได้โพสต์และไม่มีเหตุ)
 * รอบล้ม = จากข้อความ error · รอบจบปกติ = บันทึก run_stop ล่าสุดที่ postAll เขียนตอนหยุดกลางทาง
 */
async function recordRunStop(row, error) {
  let code = null;
  let reason = null;
  if (String(error ?? '').trim()) {
    code = stopCodeForText(error);
    reason = stopReasonLine(error);
  } else if (row.run_id) {
    const { rows } = await query(
      `SELECT meta->>'code' AS code, message FROM run_logs
        WHERE run_id = $1 AND meta->>'kind' = 'run_stop'
        ORDER BY created_at DESC LIMIT 1`,
      [String(row.run_id)]
    );
    if (rows[0]) {
      code = rows[0].code || stopCodeForText(rows[0].message);
      reason = stopReasonLine(rows[0].message);
    }
  }
  if (!code) return;
  await query(`UPDATE post_run_queue SET stop_code = $2, stop_reason = $3 WHERE id = $1`, [String(row.id), code, reason]);
}

async function completePostRunJob(id, data = {}) {
  await ensurePostRunQueueTable();
  const ok = !!data.ok;
  const status = ok ? 'completed' : 'failed';
  const { rows } = await query(
    `UPDATE post_run_queue
     SET status = $2,
         run_id = COALESCE($3, run_id),
         message = COALESCE($4, message),
         error = $5,
         finished_at = NOW(),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [String(id || ''), status, data.run_id || null, data.message || null, data.error || null]
  );
  const completed = rows[0] || null;
  if (completed) await recordRunStop(completed, data.error).catch((e) => console.warn('[stop] บันทึกเหตุที่รอบหยุดไม่สำเร็จ:', e.message));
  // อุ่นเครื่องก็ล็อกอินบัญชีจริง — ติดยืนยันตัวตนให้รู้เหมือนรอบโพสต์
  if (completed && ['post', 'warmup', 'groupcheck'].includes(String(completed.mode || 'post'))) {
    await rememberLoginState(completed.user_id, ok, data.error).catch((e) => {
      console.warn('[verify] จำสถานะยืนยันตัวตนไม่สำเร็จ:', e.message);
    });
  }
  if (!ok && completed) {
    await recordPostFailureLesson(completed).catch((e) => {
      console.warn('[learning] record post failure lesson failed:', e.message);
    });
  }
  if (ok && completed && String(completed.mode || 'post') === 'post') {
    // เมื่อเผยแพร่เสร็จ ให้ระบบเริ่มติดตามผลเอง ไม่ต้องรอผู้ใช้กดวัดผล.
    try {
      await query(
        `WITH campaigns AS (
           SELECT DISTINCT cp.campaign_id
             FROM ${CANDIDATE}.campaign_posts cp
             JOIN ${ASSIGNMENTS_TABLE} a ON a.job_ids ? cp.job_ref
            WHERE $1::jsonb ? a.id
         )
         INSERT INTO ${CANDIDATE}.work_queue
           (type, module, connector_key, ref_id, payload, available_at, max_attempts)
         SELECT 'measure', 'orchestrator', 'orchestrator:' || c.campaign_id::text,
                c.campaign_id::text, '{}'::jsonb, now(), 3
           FROM campaigns c
          WHERE NOT EXISTS (
            SELECT 1 FROM ${CANDIDATE}.work_queue w
             WHERE w.ref_id=c.campaign_id::text AND w.type='measure'
               AND w.status IN ('queued','running'))`,
        [JSON.stringify(completed.assignment_ids || [])]
      );
      await query(
        `UPDATE ${CANDIDATE}.recruit_campaigns rc
            SET status='measuring', status_note='กำลังติดตามผลตอบรับอัตโนมัติ', updated_at=now()
          WHERE EXISTS (
            SELECT 1 FROM ${CANDIDATE}.campaign_posts cp
            JOIN ${ASSIGNMENTS_TABLE} a ON a.job_ids ? cp.job_ref
            WHERE cp.campaign_id=rc.id AND $1::jsonb ? a.id
          )`,
        [JSON.stringify(completed.assignment_ids || [])]
      );
    } catch (e) {
      console.warn('[learning] enqueue measurement failed:', e.message);
    }
  }
  return completed;
}

async function getPostRunQueueSummary() {
  await ensurePostRunQueueTable();
  const [countsRes, latestRes] = await Promise.all([
    query(
      `SELECT
         COUNT(*) FILTER (WHERE status='queued')::int AS queued,
         COUNT(*) FILTER (WHERE status='running')::int AS running
       FROM post_run_queue`,
      []
    ),
    query(`SELECT * FROM post_run_queue ORDER BY created_at DESC LIMIT 1`, []),
  ]);
  const c = countsRes.rows[0] || { queued: 0, running: 0 };
  return {
    queued: Number(c.queued) || 0,
    running: Number(c.running) || 0,
    latest: latestRes.rows[0] || null,
  };
}

/** นับงาน running ที่ค้างเกิน maxAgeMinutes (สำหรับมอนิเตอร์) */
async function countStaleRunningPostJobs(maxAgeMinutes) {
  await ensurePostRunQueueTable();
  const m = Math.max(1, Math.floor(Number(maxAgeMinutes) || 180));
  const { rows } = await query(
    `SELECT COUNT(*)::int AS c FROM post_run_queue
     WHERE status = 'running'
       AND started_at < NOW() - ($1::int * INTERVAL '1 minute')`,
    [m]
  );
  return Number(rows[0]?.c) || 0;
}

/**
 * ปิดงาน running ที่ค้างนานเกินไป (worker crash / Chrome ค้าง) — กันคิวไม่ไหล
 * คืนจำนวนแถวที่อัปเดต
 */
async function failStaleRunningPostJobs(maxAgeMinutes) {
  await ensurePostRunQueueTable();
  const m = Math.max(15, Math.floor(Number(maxAgeMinutes) || 180));
  const { rows } = await query(
    `UPDATE post_run_queue
     SET status = 'failed',
         error = COALESCE(NULLIF(TRIM(error), ''), 'stale_running_watchdog'),
         stop_code = COALESCE(stop_code, 'machine'),
         stop_reason = COALESCE(stop_reason, 'รอบโพสต์ใช้เวลานานเกินกำหนด เครื่องหยุดงาน'),
         message = 'watchdog: running exceeded max age — release slot',
         finished_at = NOW(),
         updated_at = NOW()
     WHERE status = 'running'
       AND started_at < NOW() - ($1::int * INTERVAL '1 minute')
     RETURNING id`,
    [m]
  );
  return rows.length;
}

// --- Remote collect worker queue ---
async function ensureCollectRunQueueTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS collect_run_queue (
      id VARCHAR(50) PRIMARY KEY,
      user_id VARCHAR(50) NOT NULL,
      post_log_ids JSONB NOT NULL DEFAULT '[]',
      status VARCHAR(30) NOT NULL DEFAULT 'queued', -- queued | running | completed | failed | cancelled
      run_id VARCHAR(50),
      requested_by VARCHAR(255),
      worker_id VARCHAR(255),
      message TEXT,
      error TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function enqueueCollectRunJob(data = {}) {
  await ensureCollectRunQueueTable();
  const id = generateId();
  const userId = String(data.user_id || '').trim();
  if (!userId) throw new Error('user_id is required');
  const postLogIds = normalizeIdArray(data.post_log_ids);
  if (postLogIds.length === 0) throw new Error('post_log_ids is required');
  await query(
    `INSERT INTO collect_run_queue (id, user_id, post_log_ids, status, requested_by, message)
     VALUES ($1, $2, $3::jsonb, 'queued', $4, $5)`,
    [id, userId, JSON.stringify(postLogIds), data.requested_by || null, data.message || 'collect queued from web']
  );
  const { rows } = await query(`SELECT * FROM collect_run_queue WHERE id = $1`, [id]);
  return rows[0] || null;
}

/**
 * รอบเก็บคอมเมนต์อัตโนมัติของ worker: เข้าคิวเก็บโพสต์ช่วงวันที่ให้ทุกบัญชี
 * ข้ามบัญชีที่มีงานเก็บค้างอยู่ (queued/running) กันคิวพอกเมื่อรอบก่อนยังไม่จบ
 * @returns {Promise<{ queued: Array<{user_id: string, posts: number, queue_id: string|null}>, skipped: Array<{user_id: string, reason: string}> }>}
 */
async function enqueueRecentCollectJobs({ start_date, end_date, requested_by = 'auto-collect' } = {}) {
  await ensureCollectRunQueueTable();
  const users = await getUsers();
  const { rows: busyRows } = await query(
    `SELECT DISTINCT user_id FROM collect_run_queue WHERE status IN ('queued', 'running')`
  );
  const busy = new Set(busyRows.map((r) => String(r.user_id)));
  await ensureVerificationColumns();
  const { rows: blockedRows } = await query(`SELECT id FROM users WHERE needs_verification_since IS NOT NULL`);
  const needsVerification = new Set(blockedRows.map((r) => String(r.id)));
  // บัญชีที่พักเพราะ Facebook จำกัด/เลิกใช้ ไม่เปิด Facebook เก็บคอมเมนต์ (ตรวจระบบ 5 ธ.ค. 2569: 117 รอบใน 14 วัน
  // รอบเก็บคอมเมนต์ตอบคอมเมนต์และคอมเมนต์แคปชันด้วย บัญชีที่ควรพักจึงยังเคลื่อนไหวบน Facebook)
  await ensureUsersPostControlColumns();
  const { rows: pausedRows } = await query(`SELECT id FROM users WHERE paused_until > NOW()`);
  const paused = new Set(pausedRows.map((r) => String(r.id)));
  // รอบล่าสุดของบัญชีล้มเพราะเครื่องเข้าเว็บไม่ได้ (เช่น ใบรับรองไม่ผ่าน) ไม่นานมานี้ → เว้นก่อน ไม่สั่งรอบใหม่ให้ล้มซ้ำทุกรอบ
  const { rows: netRows } = await query(
    `SELECT user_id FROM (
       SELECT DISTINCT ON (user_id) user_id, status, error, COALESCE(finished_at, updated_at, created_at) AS at
         FROM collect_run_queue ORDER BY user_id, created_at DESC
     ) last
     WHERE status = 'failed' AND at > NOW() - make_interval(mins => $1::int) AND error ~ $2`,
    [NETWORK_BACKOFF_MINUTES, NETWORK_ERROR_PG]
  );
  const networkDown = new Set(netRows.map((r) => String(r.user_id)));
  const queued = [];
  const skipped = [];
  for (const u of users) {
    const uid = String(u?.id || '').trim();
    if (!uid) continue;
    if (busy.has(uid)) {
      skipped.push({ user_id: uid, reason: 'busy' });
      continue;
    }
    if (needsVerification.has(uid)) {
      skipped.push({ user_id: uid, reason: 'needs_verification' });
      continue;
    }
    if (paused.has(uid)) {
      skipped.push({ user_id: uid, reason: 'paused' });
      continue;
    }
    if (networkDown.has(uid)) {
      skipped.push({ user_id: uid, reason: 'network_error_backoff' });
      continue;
    }
    try {
      const { rows } = await getPostLogsForCommentCollect({
        start_date,
        end_date,
        user_id: uid,
        limit: 2000,
        include_missing_link: true,
      });
      const ids = (rows || []).map((r) => String(r?.id || '').trim()).filter(Boolean);
      // โพสต์ที่ถึงรอบเม้นดัน (ใบ Jarvis ยังรับคน · วันละครั้ง) — บัญชีที่ไม่มีโพสต์ใหม่ก็เปิดรอบให้ดัน (เจ้าของ 14 ธ.ค. 2569)
      const bumpDue = await postBoost.takePostLogsDueBump({ query }, uid).catch(() => []);
      for (const id of bumpDue) if (!ids.includes(id)) ids.push(id);
      if (ids.length === 0) {
        skipped.push({ user_id: uid, reason: 'no_posts' });
        continue;
      }
      // พ่วงโพสต์เก่าที่ยังรอดำเนินการ/หาไม่เจอ ไปเช็กแท็บในรอบเดียวกัน — ไม่เปิดรอบ Facebook ใหม่ให้บัญชีที่ไม่มีงานเก็บ
      const due = await getPostLogsDueStatusCheck(uid, STATUS_CHECK_PER_USER).catch(() => []);
      for (const id of due) if (!ids.includes(id)) ids.push(id);
      // โพสต์ที่เลยช่วงเก็บปกติ: นับยอดซ้ำ (≤ 14 วันวันละครั้ง · เกินนั้นสัปดาห์ละครั้ง)
      // พ่วงไปกับรอบที่บัญชีนี้มีอยู่แล้ว — บัญชีที่ไม่มีโพสต์ใหม่ (เช่น พักโพสต์) ไม่ถูกเปิด Facebook เพื่อนับยอดอย่างเดียว
      const recount = await takePostLogsDueRecount(uid, start_date).catch(() => []);
      for (const id of recount) if (!ids.includes(id)) ids.push(id);
      // โพสต์ของบัญชีที่ถูกพักในกลุ่มที่บัญชีนี้เป็นสมาชิก — นับยอดแทน (21 ธ.ค. 2569)
      const orphans = await takeOrphanPostLogsDueRecount(uid).catch(() => []);
      for (const id of orphans) if (!ids.includes(id)) ids.push(id);
      const row = await enqueueCollectRunJob({
        user_id: uid,
        post_log_ids: ids,
        requested_by,
        message: `auto collect ${ids.length} posts ${start_date}..${end_date}`,
      });
      queued.push({ user_id: uid, posts: ids.length, queue_id: row?.id || null });
    } catch (e) {
      skipped.push({ user_id: uid, reason: e.message || String(e) });
    }
  }
  return { queued, skipped };
}

/**
 * @param {string|null} workerName ชื่อเครื่อง (WORKER_NAME) — บัญชีที่ผูกเครื่องไว้ ให้เครื่องนั้นเก็บคอมเมนต์เท่านั้น
 *   (เจ้าของ 14 ธ.ค. 2569 ลง Autopost ให้ทุกคน "บัญชีที่ผูกเครื่องใครเครื่องมัน" · เดิมเครื่องไหนก็หยิบได้ = บัญชีเปิดข้ามเครื่อง)
 *   ไม่ส่งชื่อ (worker รุ่นเก่า) = หยิบได้ทุกบัญชีเหมือนเดิม
 */
async function claimNextCollectRunJob(workerId, runId, workerName = null) {
  await ensureCollectRunQueueTable();
  await ensureVerificationColumns();
  await ensureUsersPostControlColumns();
  const wid = String(workerId || '').trim() || 'worker';
  const rid = String(runId || '').trim() || null;
  const wname = String(workerName || '').trim() || null;
  const { rows } = await query(
    `WITH next AS (
       SELECT c.id
       FROM collect_run_queue c
       WHERE c.status = 'queued'
         /** เน็ตเพิ่งเข้า Facebook ไม่ได้ = รอในคิว ลองใหม่ทุก 30 นาที (fb-network-gate.js) */
         AND ${fbNetworkClearSql()}
         /** บัญชีที่กำลังโพสต์อยู่ ข้ามไปก่อน กัน Chrome สองตัวใช้ session เดียวกัน
             (งานโพสต์ที่ค้างเกิน 180 นาทีไม่นับ — ตัวกวาดงานค้างจะปิดให้) */
         AND NOT EXISTS (
           SELECT 1 FROM post_run_queue p
           WHERE p.status = 'running' AND p.user_id = c.user_id
             AND COALESCE(p.started_at, p.created_at) > NOW() - INTERVAL '180 minutes'
         )
         /** บัญชีเดียวกันเก็บคอมเมนต์ได้ทีละรอบ — เคยรัน 2 รอบของ Tyni Aiit พร้อมกัน (Chrome 2 หน้าต่างบัญชีเดียว) 29 ต.ค. 2569
             (รอบที่ค้างเกิน 90 นาทีไม่นับ — ตัวกวาดงานค้างจะปิดให้) */
         AND NOT EXISTS (
           SELECT 1 FROM collect_run_queue o
           WHERE o.status = 'running' AND o.user_id = c.user_id AND o.id <> c.id
             AND COALESCE(o.started_at, o.created_at) > NOW() - INTERVAL '90 minutes'
         )
         /** บัญชีที่ติดยืนยันตัวตน ข้ามไปจนกว่าจะมีคนยืนยันแล้วมีรอบผ่าน (ล็อกอินซ้ำตอนติดเสี่ยงโดนล็อก) */
         AND NOT EXISTS (
           SELECT 1 FROM users u WHERE u.id = c.user_id AND u.needs_verification_since IS NOT NULL
         )
         /** บัญชีที่พักเพราะ Facebook จำกัด/เลิกใช้ ไม่เปิด Facebook จนพ้นพัก (รวมงานที่คนกดสั่งเอง) */
         AND NOT EXISTS (
           SELECT 1 FROM users u WHERE u.id = c.user_id AND u.paused_until > NOW()
         )
         /** บัญชีผูกเครื่องไว้ = เครื่องนั้นเก็บเท่านั้น (เหมือนงานโพสต์) */
         AND ($3::text IS NULL OR NOT EXISTS (
           SELECT 1 FROM users u
            WHERE u.id = c.user_id AND NULLIF(TRIM(u.preferred_worker), '') IS NOT NULL AND u.preferred_worker <> $3::text
         ))
       ORDER BY c.created_at ASC
       LIMIT 1
       FOR UPDATE OF c SKIP LOCKED
     )
     UPDATE collect_run_queue q
     SET status = 'running',
         worker_id = $1,
         run_id = COALESCE(q.run_id, $2),
         started_at = NOW(),
         updated_at = NOW(),
         message = 'worker accepted collect job'
     FROM next
     WHERE q.id = next.id
     RETURNING q.*`,
    [wid, rid, wname]
  );
  if (rows.length === 0) return null;
  return rows[0];
}

async function completeCollectRunJob(id, data = {}) {
  await ensureCollectRunQueueTable();
  const ok = !!data.ok;
  const status = ok ? 'completed' : 'failed';
  const { rows } = await query(
    `UPDATE collect_run_queue
     SET status = $2,
         run_id = COALESCE($3, run_id),
         message = COALESCE($4, message),
         error = $5,
         finished_at = NOW(),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [String(id || ''), status, data.run_id || null, data.message || null, data.error || null]
  );
  if (rows[0]) {
    await rememberLoginState(rows[0].user_id, ok, data.error).catch((e) => {
      console.warn('[verify] จำสถานะยืนยันตัวตนไม่สำเร็จ:', e.message);
    });
  }
  return rows[0] || null;
}

async function getCollectRunQueueSummary(userId) {
  await ensureCollectRunQueueTable();
  const uid = String(userId || '').trim();
  const where = uid ? 'WHERE user_id = $1' : '';
  const params = uid ? [uid] : [];
  const [countsRes, latestRes] = await Promise.all([
    query(
      `SELECT
         COUNT(*) FILTER (WHERE status='queued')::int AS queued,
         COUNT(*) FILTER (WHERE status='running')::int AS running
       FROM collect_run_queue ${where}`,
      params
    ),
    query(`SELECT * FROM collect_run_queue ${where} ORDER BY created_at DESC LIMIT 1`, params),
  ]);
  const c = countsRes.rows[0] || { queued: 0, running: 0 };
  return {
    queued: Number(c.queued) || 0,
    running: Number(c.running) || 0,
    latest: latestRes.rows[0] || null,
  };
}

async function countStaleRunningCollectJobs(maxAgeMinutes) {
  await ensureCollectRunQueueTable();
  const m = Math.max(1, Math.floor(Number(maxAgeMinutes) || 180));
  const { rows } = await query(
    `SELECT COUNT(*)::int AS c FROM collect_run_queue
     WHERE status = 'running'
       AND started_at < NOW() - ($1::int * INTERVAL '1 minute')`,
    [m]
  );
  return Number(rows[0]?.c) || 0;
}

async function failStaleRunningCollectJobs(maxAgeMinutes) {
  await ensureCollectRunQueueTable();
  const m = Math.max(15, Math.floor(Number(maxAgeMinutes) || 180));
  const { rows } = await query(
    `UPDATE collect_run_queue
     SET status = 'failed',
         error = COALESCE(NULLIF(TRIM(error), ''), 'stale_running_watchdog'),
         message = 'watchdog: collect running exceeded max age — release slot',
         finished_at = NOW(),
         updated_at = NOW()
     WHERE status = 'running'
       AND started_at < NOW() - ($1::int * INTERVAL '1 minute')
     RETURNING id`,
    [m]
  );
  return rows.length;
}

// --- Config for Bot ---
async function getDynamicConfig() {
  const [users, groups, jobs, assignments] = await Promise.all([
    getUsers(),
    getGroups(),
    getJobs(),
    getAssignments(),
  ]);
  return { users, groups, jobs, assignments };
}

/** ย้าย group_name เป็น TEXT (ชื่อกลุ่มยาว) — เรียกตอนสตาร์ทเซิร์ฟเวอร์ / initSchema */
async function ensurePostLogsGroupNameText() {
  const SCHEMA = process.env.DB_SCHEMA || 'so_autopost_apiscraper';
  const schemaName = SCHEMA.includes('-') ? `"${SCHEMA}"` : SCHEMA;
  await query(`ALTER TABLE ${schemaName}.post_logs ALTER COLUMN group_name TYPE TEXT`).catch(() => {});
}

/** เพิ่ม users.contact_phone สำหรับ DB เดิมที่ยังไม่มีคอลัมน์ */
async function ensureUsersContactPhoneColumn() {
  const SCHEMA = process.env.DB_SCHEMA || 'so_autopost_apiscraper';
  const schemaName = SCHEMA.includes('-') ? `"${SCHEMA}"` : SCHEMA;
  await query(`ALTER TABLE ${schemaName}.users ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(64)`).catch(() => {});
}

/** เก็บหลายเบอร์ใน customer_phone — ขยายจาก VARCHAR(100) */
async function ensurePostLogsCustomerPhoneWide() {
  const SCHEMA = process.env.DB_SCHEMA || 'so_autopost_apiscraper';
  const schemaName = SCHEMA.includes('-') ? `"${SCHEMA}"` : SCHEMA;
  await query(`ALTER TABLE ${schemaName}.post_logs ALTER COLUMN customer_phone TYPE VARCHAR(2000)`).catch(() => {});
}

async function initSchema() {
  const fs = require('fs');
  const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf-8');
  const schemaName = SCHEMA.includes('-') ? `"${SCHEMA}"` : SCHEMA;
  const client = await getPool().connect();
  try {
    // สร้าง schema ตาม DB_SCHEMA แล้วตั้ง search_path ก่อนรัน schema.sql
    // (schema.sql ไม่ hardcode ชื่อ schema แล้ว → แต่ละ deploy แยก schema กันได้)
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}`);
    await client.query(sql);
  } finally {
    client.release();
  }
  await ensurePostLogsGroupNameText();
  await ensureUsersContactPhoneColumn();
  await ensurePostLogsCustomerPhoneWide().catch(() => {});
  await ensureAssignmentsJobIdsColumn().catch(() => {});
  await ensurePostRunQueueTable().catch(() => {});
  await ensureCollectRunQueueTable().catch(() => {});
}

/** Health check: DB reachable */
async function pingDb() {
  try {
    await query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  saveGroupName,
  query,
  getPool,
  pingDb,
  generateId,
  getJobOwners,
  addJobOwner,
  deleteJobOwner,
  getJobPositions,
  addJobPosition,
  deleteJobPosition,
  getUsers,
  getUserById,
  getUserFbToken,
  createUser,
  updateUser,
  deleteUser,
  getGroups,
  getGroupById,
  getGroupByFbId,
  createGroup,
  upsertGroupByFbId,
  updateGroup,
  deleteGroup,
  getGroupAdders,
  addGroupAdder,
  deleteGroupAdder,
  getAssignmentDoers,
  addAssignmentDoer,
  deleteAssignmentDoer,
  deleteAllGroups,
  getJobs,
  getJobById,
  createJob,
  updateJob,
  deleteJob,
  ensureJobsImageColumn,
  getCampaignContentImage,
  getTemplates,
  getTemplateById,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  getAssignments,
  getAssignmentById,
  getAssignmentsByUserId,
  createAssignment,
  updateAssignment,
  deleteAssignment,
  createRunLog,
  getRunLogs,
  createPostLog,
  getPostLogs,
  getPostLogsForCommentCollect,
  updatePostLogFoundLink,
  getJobOwnApplyTexts,
  clearWrongPostLink,
  updatePostLogContentStatus,
  getPostLogsDueStatusCheck,
  takePostLogsDueRecount,
  takeOrphanPostLogsDueRecount,
  getPostLogsForCollectRun,
  ORPHAN_RECOUNT_DUE_SQL,
  RECOUNT_DUE_SQL,
  releaseOrphanedJobs,
  getFindLinkHints,
  postLinkUsedElsewhere,
  getPostLogsByIdsForUser,
  updatePostLogCollectResult,
  ensurePostLogsEngagementColumns,
  getPostReports,
  getDashboardSummary,
  ensurePostSchedulesTable,
  getSchedules,
  getScheduleById,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  updateScheduleByRunId,
  ensurePostRunQueueTable,
  ensureOperationalFailureLessonsTable,
  recordPostFailureLesson,
  enqueuePostRunJob,
  enqueuePostRunJobsPerUser,
  enqueueDailyPostRunJobs,
  enqueueDailyWarmupJobs,
  enqueueDailyGroupCheckJobs,
  ensureGroupMembershipTable,
  recordGroupMembership,
  saveJoinedGroupsList,
  saveGroupSlug,
  pickGroupsToJoin,
  claimNextPostRunJob,
  touchWorkerHeartbeat,
  completePostRunJob,
  pauseUser,
  pauseUserForFacebookLimit,
  retireAccountsOverStrikeLimit,
  handoffRemainingGroups,
  reassignStuckPostJobs,
  resumeUser,
  countPostsTodayByUser,
  getUsersPostingStatus,
  buildDailyPostPlan,
  reserveDailyPostPair,
  ensurePostRunQueueUserColumn,
  ensureUsersPostControlColumns,
  ensureUsersPreferredWorkerColumn,
  ensurePostPlanReservationsTable,
  getPostRunQueueSummary,
  countStaleRunningPostJobs,
  failStaleRunningPostJobs,
  ensureCollectRunQueueTable,
  enqueueCollectRunJob,
  enqueueRecentCollectJobs,
  claimNextCollectRunJob,
  completeCollectRunJob,
  getCollectRunQueueSummary,
  countStaleRunningCollectJobs,
  failStaleRunningCollectJobs,
  generateRunId,
  getDynamicConfig,
  initSchema,
  ensurePostLogsGroupNameText,
  ensureUsersContactPhoneColumn,
  ensureAssignmentsJobIdsColumn,
};
