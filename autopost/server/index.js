/**
 * AUTO-POST Web Admin Server
 * Express backend with PostgreSQL
 */
require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
/** พเธญเธฃ์เธ•เธ—เธต่ listen จเธฃเธดง (กเธฃเธ“เธต 3000 เธ–เธนกใช้แเธฅ้เธงจเธฐไป 3001/3002...) */
let serverListenPort = PORT;

// Middleware
app.use(express.json());
/** กัน CDN/เบราว์เซอร์แคช GET /api/* — รายการ Groups/Jobs ต้องสดหลังเพิ่ม/แก้ไข */
app.use((req, res, next) => {
  if (String(req.path || '').startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});

/**
 * ประตูเข้า (Access gate) — ปิดรูรั่วที่ AUTO-POST UI เปิดโล่งบน Vercel (ใครรู้ URL ก็สั่งโพสต์/เห็นบัญชีได้)
 * เปิดใช้เมื่อ AUTOPOST_ACCESS_TOKEN ถูกตั้ง (ไม่ตั้ง = เปิดเหมือนเดิม กันของเก่าพัง)
 * ผ่านได้เมื่อ: header x-autopost-token, cookie ap_access, หรือ ?access_token= (จะ set cookie แล้ว redirect ทิ้ง query)
 * ยกเว้น: health check, /api/worker/* (มี POST_WORKER_TOKEN เอง), POST /api/run-logs จากบอท (worker token หรือเครื่องเดียวกัน)
 * ตรวจระบบ 5 ธ.ค. 2569: เดิมยกเว้น /api/run-logs ทุก method คนนอกอ่านบันทึกโพสต์ทั้งตารางและเขียนบันทึกปลอมลงฐานได้
 * console (Next.js/Azure AD) ฝัง iframe src ด้วย ?access_token=<token> จาก env ฝั่ง server → เฉพาะคนล็อกอินแล้วเข้าถึง
 */
const AUTOPOST_ACCESS_TOKEN = String(process.env.AUTOPOST_ACCESS_TOKEN || '').trim();
const ACCESS_COOKIE = 'ap_access';
const ACCESS_GATE_EXEMPT = /^\/api\/(health|fb-session-health|worker\/)/;

function parseCookies(req) {
  const raw = String(req.headers.cookie || '');
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

app.use((req, res, next) => {
  if (!AUTOPOST_ACCESS_TOKEN) return next(); // ไม่ตั้ง token = ไม่เปิดประตู (โหมดเดิม/ dev)
  const p = req.path || '';
  if (ACCESS_GATE_EXEMPT.test(p)) return next();
  // Worker (Playwright) ส่งลิงก์โพสต์กลับมาที่นี่เมื่อเขียน DB ตรงไม่ได้ — ใช้ POST_WORKER_TOKEN แทน access token
  if (req.method === 'POST' && p === '/api/post-logs' && isValidPostWorkerToken(req)) return next();
  // บอทส่ง log กลับ (ตอนเขียนฐานตรงไม่ได้): ต้องมี worker token หรือยิงจากเครื่องเดียวกัน (RUN_LOG_API_URL ค่าเริ่ม localhost)
  if (req.method === 'POST' && p === '/api/run-logs' && (isValidPostWorkerToken(req) || isLoopbackRequest(req))) return next();
  // ตัวเก็บคอมเมนต์ส่งยอดไลก์/คอมเมนต์/แชร์กลับมาที่นี่ด้วย worker token (handler ตรวจ token ซ้ำอีกชั้น)
  if (req.method === 'PATCH' && /^\/api\/post-logs\/[^/]+\/(collect-result|found-link|content-status)$/.test(p) && isValidPostWorkerToken(req)) return next();

  // ?access_token= ถูกต้อง → ตั้ง cookie แล้ว redirect ทิ้ง query (กัน token ค้างใน URL/แชร์ลิงก์)
  const qToken = String(req.query.access_token || '').trim();
  if (qToken && qToken === AUTOPOST_ACCESS_TOKEN) {
    res.setHeader(
      'Set-Cookie',
      `${ACCESS_COOKIE}=${encodeURIComponent(AUTOPOST_ACCESS_TOKEN)}; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=604800`
    );
    const clean = (req.path || '/') + '';
    return res.redirect(302, clean);
  }

  const headerToken = String(req.get('x-autopost-token') || '').trim();
  const cookieToken = String(parseCookies(req)[ACCESS_COOKIE] || '').trim();
  if (headerToken === AUTOPOST_ACCESS_TOKEN || cookieToken === AUTOPOST_ACCESS_TOKEN) {
    return next();
  }

  if (p.startsWith('/api')) {
    return res.status(401).json({ error: 'ต้องมีสิทธิ์เข้าถึง (เปิดผ่านคอนโซล SO Recruitment)' });
  }
  res
    .status(401)
    .type('html')
    .send(
      '<!doctype html><meta charset="utf-8"><title>AUTO-POST</title>' +
        '<div style="font-family:system-ui;display:flex;min-height:100vh;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;text-align:center;padding:24px">' +
        '<div><p style="font-weight:600">AUTO-POST</p><p>เข้าถึงได้เฉพาะผ่านคอนโซล SO Recruitment (ต้องล็อกอิน)</p></div></div>'
    );
});

/** ลงทะเบียนก่อน require db — ใช้ยืนยันว่าโปรเซสรันไฟล์นี้จริง (ถ้า URL นี้ยัง 404 = ไม่ใช่ server/index.js ชุดนี้บนพอร์ตนั้น) */
const SERVER_BUILD_MARK = 'fb-session-20260407d';
app.get('/api/fb-session-health', (req, res) => {
  res.json({
    ok: true,
    build: SERVER_BUILD_MARK,
    cwd: process.cwd(),
    server_entry: path.resolve(__filename),
    post_paths: ['/api/fb-session-check', '/api/user/facebook-check-session'],
  });
});

const { spawn } = require('child_process');
const db = require('./db');
const { sendAlert } = require('./alert');
const logger = require('./logger');
const leadCollectBot = require('./leadCollectBot');
const facebookSessionCheck = require('./facebookSessionCheck');

const PROJECT_ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');

/** Facebook session warm-up (ปุ่มเช็ค Session ใน Users) — ใช้ handler เดียวกันหลาย path กันพลาด proxy / เซิร์ฟเวอร์เก่า */
async function handleFacebookSessionCheckPost(req, res) {
  try {
    const userId = String(req.body?.user_id ?? req.body?.userId ?? '').trim();
    if (!userId) {
      return res.status(400).json({ error: 'ต้องส่ง user_id ใน JSON body' });
    }
    const { status } = await facebookSessionCheck.startCheckSession(userId, { projectRoot: PROJECT_ROOT });
    res.status(202).json({
      ok: true,
      message:
        'กำลังเปิด Google Chrome — ล็อกอินหรือยืนยันตัวตนถ้ามี แล้วรอจนโหลด Facebook สำเร็จ (session บันทึกอัตโนมัติ)',
      status,
    });
  } catch (err) {
    const code = err.statusCode && Number(err.statusCode) >= 400 && Number(err.statusCode) < 600 ? err.statusCode : 500;
    res.status(code).json({ error: err.message || String(err) });
  }
}

app.post('/api/fb-session-check', handleFacebookSessionCheckPost);

/** เธ•เธฃเธงจเธง่เธฒเน€ซเธดเธฃ์ฟเน€เธงเธญเธฃ์แเธฅเธฐ PostgreSQL พเธฃ้เธญเธก (ใช้กเธฑบ PM2 / monitoring) */
app.get('/api/health', async (req, res) => {
  const dbOk = await db.pingDb();
  const body = {
    ok: dbOk,
    uptime_ms: Math.round(process.uptime() * 1000),
    db: dbOk ? 'ok' : 'error',
    listen_port: serverListenPort,
    version: pkg.version || '1.0.0',
  };
  if (!dbOk) {
    return res.status(503).json(body);
  }
  res.json(body);
});

// --- API: Group adders (ผเธน้เน€พเธด่เธก Group - dropdown) เธ•้เธญงเธญเธขเธน่ก่เธญน /api/groups/:id ---
app.get('/api/group-adders', async (req, res) => {
  try {
    res.json(await db.getGroupAdders());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/group-adders', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const row = await db.addGroupAdder(name);
    res.status(201).json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/group-adders', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const ok = await db.deleteGroupAdder(name);
    if (!ok) return res.status(404).json({ error: 'Name not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Assignment doers (ผเธน้เธ—เธณ Assignment - dropdown) ---
app.get('/api/assignment-doers', async (req, res) => {
  try {
    res.json(await db.getAssignmentDoers());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/assignment-doers', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const row = await db.addAssignmentDoer(name);
    res.status(201).json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/assignment-doers', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const ok = await db.deleteAssignmentDoer(name);
    if (!ok) return res.status(404).json({ error: 'Name not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function parseArrayField(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') return val.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function normalizeIncomingJobBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const o = { ...body };
  if (o.province === undefined && o.Province !== undefined) o.province = o.Province;
  if (o.province_note === undefined && o.provinceNote !== undefined) o.province_note = o.provinceNote;
  return o;
}

async function ensureGroupColumns() {
  try {
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS job_type VARCHAR(100)`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS job_positions JSONB DEFAULT '[]'`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS added_by VARCHAR(255)`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS province_note VARCHAR(255)`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS sheet_url TEXT`);
    await db.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS blacklist_groups JSONB DEFAULT '[]'`);
  } catch (err) {
    console.error('ensureGroupColumns error:', err.message);
  }
}
ensureGroupColumns();

async function ensureJobColumns() {
  try {
    await db.query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS job_position VARCHAR(255)`);
    await db.query(`ALTER TABLE templates ADD COLUMN IF NOT EXISTS job_position VARCHAR(255)`);
    await db.query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS province VARCHAR(255)`);
    await db.query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS province_note VARCHAR(255)`);
  } catch (err) {
    console.error('ensureJobColumns error:', err.message);
  }
}
ensureJobColumns();
db.ensurePostSchedulesTable().catch((err) => {
  logger.error('ensurePostSchedulesTable', { message: err.message });
});

// --- API: Users ---
app.get('/api/users', async (req, res) => {
  try {
    // แนบสถานะโควต้า (posted_today/effective_cap/is_full/is_paused) เพื่อให้ UI ล็อกบัญชีที่เต็ม/พัก
    // ตอนเลือก. ถ้าคำนวณพลาด (คอลัมน์/ตารางไม่พร้อม) fallback รายชื่อบัญชีปกติ
    const users = await db.getUsersPostingStatus().catch(() => db.getUsers());
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.group_ids !== undefined) body.group_ids = parseArrayField(body.group_ids);
    if (body.blacklist_groups !== undefined) body.blacklist_groups = parseArrayField(body.blacklist_groups);
    if (body.fb_access_token === '') body.fb_access_token = null;
    const newUser = await db.createUser(body);
    res.status(201).json(newUser);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/facebook-check-session', handleFacebookSessionCheckPost);

app.get('/api/users/:id', async (req, res) => {
  try {
    const user = await db.getUserById(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/users/:id', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.group_ids !== undefined) body.group_ids = parseArrayField(body.group_ids);
    if (body.blacklist_groups !== undefined) body.blacklist_groups = parseArrayField(body.blacklist_groups);
    if (body.fb_access_token === '') body.fb_access_token = null;
    const user = await db.updateUser(req.params.id, body);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    const ok = await db.deleteUser(req.params.id);
    if (!ok) return res.status(404).json({ error: 'User not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** เปิด Chrome (headed) ล็อกอิน Facebook และบันทึก session ลง .auth — ใช้ก่อนรันโพสต์จริง */
app.post('/api/users/:id/check-session', async (req, res) => {
  try {
    const { status } = await facebookSessionCheck.startCheckSession(req.params.id, { projectRoot: PROJECT_ROOT });
    res.status(202).json({
      ok: true,
      message:
        'กำลังเปิด Google Chrome — ล็อกอินหรือยืนยันตัวตนถ้ามี แล้วรอจนโหลด Facebook สำเร็จ (session บันทึกอัตโนมัติ)',
      status,
    });
  } catch (err) {
    const code = err.statusCode && Number(err.statusCode) >= 400 && Number(err.statusCode) < 600 ? err.statusCode : 500;
    res.status(code).json({ error: err.message || String(err) });
  }
});

app.get('/api/users/:id/session-snapshot', async (req, res) => {
  try {
    const user = await db.getUserById(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const has_saved_session = facebookSessionCheck.hasFacebookSavedSessionForUser(PROJECT_ROOT, user);
    const check = facebookSessionCheck.getCheckSessionStatus(req.params.id);
    res.json({
      has_saved_session,
      check_session_running: check.running,
      message: check.message,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Facebook - เธ”เธถงชเธท่เธญกเธฅเธธ่เธกจเธฒก Group ID (ใช้ token เธ•เธฒเธก User) ---
app.post('/api/facebook/group-name', async (req, res) => {
  const { fb_group_id: fbGroupId, user_id: userId } = req.body || {};
  const gid = (fbGroupId || '').trim();
  if (!gid) {
    return res.status(400).json({ error: 'กรุณาระบุ fb_group_id' });
  }
  if (!userId) {
    return res.status(400).json({ error: 'กรุณาเลือก User (บัญชีที่เข้ากลุ่มนี้ได้)' });
  }
  const token = await db.getUserFbToken(userId);
  if (!token) {
    return res.status(503).json({
      error: 'User นี้ยังไม่มี FB Access Token\n\nไปแก้ไข User แล้วกรอก "FB Access Token" หรือกำหนด USER_{env_key}_FB_ACCESS_TOKEN ใน .env',
    });
  }
  try {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(gid)}?fields=name&access_token=${encodeURIComponent(token)}`;
    const resp = await fetch(url);
    const data = await resp.json();
    if (data.error) {
      return res.status(400).json({
        error: data.error.message || 'Facebook API error',
        code: data.error.code,
      });
    }
    res.json({ name: data.name || '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Groups ---
app.get('/api/groups', async (req, res) => {
  try {
    res.json(await db.getGroups());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/groups', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.blacklist_groups !== undefined) body.blacklist_groups = parseArrayField(body.blacklist_groups);
    const newGroup = await db.createGroup(body);
    res.status(201).json(newGroup);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/groups/:id', async (req, res) => {
  try {
    const group = await db.getGroupById(req.params.id);
    if (!group) return res.status(404).json({ error: 'Group not found' });
    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/groups/:id', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.blacklist_groups !== undefined) body.blacklist_groups = parseArrayField(body.blacklist_groups);
    const group = await db.updateGroup(req.params.id, body);
    if (!group) return res.status(404).json({ error: 'Group not found' });
    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/groups/:id', async (req, res) => {
  try {
    const ok = await db.deleteGroup(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Group not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Jobs ---
app.get('/api/jobs', async (req, res) => {
  try {
    res.json(await db.getJobs());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Job Owners ---
app.get('/api/job-owners', async (req, res) => {
  try {
    res.json(await db.getJobOwners());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/job-owners', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const owner = await db.addJobOwner(name);
    res.status(201).json(owner);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/job-owners', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const ok = await db.deleteJobOwner(name);
    if (!ok) return res.status(404).json({ error: 'Owner not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Job Positions ---
app.get('/api/job-positions', async (req, res) => {
  try {
    res.json(await db.getJobPositions());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/job-positions', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const pos = await db.addJobPosition(name);
    res.status(201).json(pos);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/job-positions', async (req, res) => {
  try {
    const name = req.body?.name;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const ok = await db.deleteJobPosition(name);
    if (!ok) return res.status(404).json({ error: 'Position not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/jobs', async (req, res) => {
  try {
    const newJob = await db.createJob({ ...normalizeIncomingJobBody(req.body), status: 'pending' });
    res.status(201).json(newJob);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/jobs/:id', async (req, res) => {
  try {
    const job = await db.getJobById(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/jobs/:id', async (req, res) => {
  try {
    const job = await db.updateJob(req.params.id, normalizeIncomingJobBody(req.body));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/jobs/:id', async (req, res) => {
  try {
    const ok = await db.deleteJob(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Job not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Templates ---
app.get('/api/templates', async (req, res) => {
  try {
    res.json(await db.getTemplates());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/templates', async (req, res) => {
  try {
    const newTemplate = await db.createTemplate(req.body);
    res.status(201).json(newTemplate);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/templates/:id', async (req, res) => {
  try {
    const tpl = await db.getTemplateById(req.params.id);
    if (!tpl) return res.status(404).json({ error: 'Template not found' });
    res.json(tpl);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/templates/:id', async (req, res) => {
  try {
    const tpl = await db.updateTemplate(req.params.id, req.body);
    if (!tpl) return res.status(404).json({ error: 'Template not found' });
    res.json(tpl);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/templates/:id', async (req, res) => {
  try {
    const ok = await db.deleteTemplate(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Template not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/templates/:id/create-job', async (req, res) => {
  try {
    const tpl = await db.getTemplateById(req.params.id);
    if (!tpl) return res.status(404).json({ error: 'Template not found' });
    const newJob = await db.createJob({
      title: tpl.title,
      job_position: tpl.job_position || null,
      owner: tpl.owner,
      company: tpl.company,
      caption: tpl.caption,
      apply_link: tpl.apply_link || '',
      comment_reply: tpl.comment_reply || '',
      status: 'pending',
    });
    res.status(201).json(newJob);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Assignments ---
app.get('/api/assignments', async (req, res) => {
  try {
    res.json(await db.getAssignments());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/assignments', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.job_ids !== undefined) body.job_ids = parseArrayField(body.job_ids);
    if (body.group_ids !== undefined) body.group_ids = parseArrayField(body.group_ids);
    if (Array.isArray(body.job_ids) && body.job_ids.length > 0 && body.job_id == null) {
      body.job_id = body.job_ids[0];
    }
    const newAssignment = await db.createAssignment(body);
    res.status(201).json(newAssignment);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/assignments/:id', async (req, res) => {
  try {
    const a = await db.getAssignmentById(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assignment not found' });
    res.json(a);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/assignments/:id', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.job_ids !== undefined) body.job_ids = parseArrayField(body.job_ids);
    if (body.group_ids !== undefined) body.group_ids = parseArrayField(body.group_ids);
    if (Array.isArray(body.job_ids) && body.job_ids.length > 0 && body.job_id == null) {
      body.job_id = body.job_ids[0];
    }
    const a = await db.updateAssignment(req.params.id, body);
    if (!a) return res.status(404).json({ error: 'Assignment not found' });
    res.json(a);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/assignments/:id', async (req, res) => {
  try {
    const ok = await db.deleteAssignment(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Assignment not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Run Logs ---
app.post('/api/run-logs', async (req, res) => {
  try {
    const { run_id, level, message, assignment_id, user_id, job_id, group_id, meta } = req.body || {};
    if (!run_id || !message) {
      return res.status(400).json({ error: 'run_id และ message จำเป็น' });
    }
    await db.createRunLog({ run_id, level, message, assignment_id, user_id, job_id, group_id, meta });
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/run-logs', async (req, res) => {
  try {
    const run_id = req.query.run_id;
    const limit = parseInt(req.query.limit, 10) || 200;
    const logs = await db.getRunLogs({ run_id, limit });
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Post Logs (เธฃเธนปแบบ Log File) ---
app.post('/api/post-logs', async (req, res) => {
  try {
    const body = req.body || {};
    const data = {
      run_id: body.run_id,
      assignment_id: body.assignment_id,
      user_id: body.user_id,
      job_id: body.job_id,
      group_id: body.group_id,
      poster_name: body.poster_name,
      owner: body.owner,
      job_title: body.job_title,
      company: body.company,
      group_name: body.group_name,
      member_count: body.member_count || '0',
      post_link: body.post_link,
      post_status: body.post_status,
      comment_count: body.comment_count ?? 0,
      customer_phone: body.customer_phone,
      as_page_id: body.as_page_id,
    };
    if (!data.run_id || !data.poster_name || !data.job_title) {
      return res.status(400).json({ error: 'run_id, poster_name, job_title จำเป็น' });
    }
    await db.createPostLog(data);
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/post-logs', async (req, res) => {
  try {
    const run_id = req.query.run_id;
    const limit = parseInt(req.query.limit, 10) || 500;
    const logs = await db.getPostLogs({ run_id, limit });
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** เธฃเธฒเธขกเธฒเธฃโพเธชเธ•์เธชเธณเธซเธฃเธฑบเน€ก็บ Comment: ช่เธงงเธงเธฑนเธ—เธต่ (ไเธ—เธข) + user_id เธ•้เธญงเธ•เธฃงกเธฑบบเธฑนเธ—เธถกเธ•เธญนโพเธชเธ•์ */
app.get('/api/post-logs/for-comment-collect', async (req, res) => {
  try {
    const date = req.query.date;
    const start_date = req.query.start_date;
    const end_date = req.query.end_date;
    const user_id = req.query.user_id;
    const limit = parseInt(req.query.limit, 10) || 500;
    const { rows, stats } = await db.getPostLogsForCommentCollect({ date, start_date, end_date, user_id, limit });
    res.json({ rows, stats });
  } catch (err) {
    const msg = err.message || String(err);
    const bad = /รูปแบบวันที่|วันที่เริ่ม|ต้องระบุ user_id/.test(msg);
    res.status(bad ? 400 : 500).json({ error: msg });
  }
});

/** เธฃเธฒเธขงเธฒนกเธฒเธฃโพเธชเธ•์ (เธ•เธฒเธกเธงเธฑน / เน€จ้เธฒขเธญงงเธฒน / บเธฑญชเธต FB / กเธฅเธธ่เธก / เธฅเธดงก์) - JSON { total, rows } เธซเธฃเธทเธญ format=csv */
app.get('/api/reports/posts', async (req, res) => {
  try {
    const format = String(req.query.format || 'json').toLowerCase();
    const start_date = req.query.start_date || null;
    const end_date = req.query.end_date || null;
    const owner = req.query.owner || null;
    const department = req.query.department || null;
    const doer = req.query.doer || null;
    const limit = parseInt(req.query.limit, 10) || 8000;
    const { total, rows, daily_breakdown, owner_breakdown } = await db.getPostReports({
      start_date,
      end_date,
      owner,
      department,
      doer,
      limit,
    });
    if (format === 'csv') {
      const esc = (v) => {
        const s = String(v ?? '');
        if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
        return s;
      };
      const sep = ',';
      const headers = [
        'วันที่เวลา',
        'ชื่องาน',
        'เจ้าของงาน',
        'แผนก',
        'ผู้ทำ_Assignment',
        'ชื่อบัญชี_Facebook',
        'อีเมล_Facebook',
        'หน่วยงาน',
        'ชื่อกลุ่ม',
        'สมาชิกกลุ่ม',
        'ลิงก์โพสต์',
        'สถานะ',
        'Comment',
        'เบอร์ลูกค้า',
        'Run_ID',
      ];
      const lines = [headers.join(sep)];
      for (const r of rows) {
        const dt = r.created_at
          ? new Date(r.created_at).toLocaleString('th-TH', {
              day: '2-digit',
              month: '2-digit',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            })
          : '';
        const doer = String(r.assignment_doer || '').trim();
        const dept = String(r.assignment_department || '').trim();
        lines.push(
          [
            esc(dt),
            esc(r.job_title),
            esc(r.owner),
            esc(dept),
            esc(doer),
            esc(r.fb_account_name || ''),
            esc(r.fb_account_email || ''),
            esc(r.company),
            esc(r.group_name),
            esc(r.member_count),
            esc(r.post_link),
            esc(r.post_status),
            esc(r.comment_count),
            esc(r.customer_phone),
            esc(r.run_id),
          ].join(sep)
        );
      }
      const fname = `post-report-${new Date().toISOString().slice(0, 10)}.csv`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      res.send(`\uFEFF${lines.join('\n')}`);
      return;
    }
    res.json({ total, rows, daily_breakdown, owner_breakdown });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Dashboard ---
app.get('/api/dashboard/summary', async (req, res) => {
  try {
    const { start_date, end_date, owner } = req.query || {};
    const summary = await db.getDashboardSummary({ start_date, end_date, owner });
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Schedules ---
app.get('/api/schedules', async (req, res) => {
  try {
    res.json(await db.getSchedules());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/schedules', async (req, res) => {
  try {
    const body = { ...req.body };
    body.assignment_ids = parseArrayField(body.assignment_ids);
    if (!body.name || !String(body.name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    if (!body.scheduled_for) {
      return res.status(400).json({ error: 'scheduled_for is required' });
    }
    const row = await db.createSchedule(body);
    res.status(201).json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/schedules/:id', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.assignment_ids !== undefined) {
      body.assignment_ids = parseArrayField(body.assignment_ids);
    }
    const row = await db.updateSchedule(req.params.id, body);
    if (!row) return res.status(404).json({ error: 'Schedule not found' });
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/schedules/:id', async (req, res) => {
  try {
    const ok = await db.deleteSchedule(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Schedule not found' });
    res.status(204).send();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- API: Run Post Bot ---
let postProcess = null; // backward-compatible pointer to latest active process
const postRunners = new Map(); // key=user_id, value={ user_id, process, status, run_id }
const queuedAssignmentIdsByUser = new Map(); // key=user_id, value=Set<assignment_id>
/** คิวใน DB + รอ worker — บน Vercel ใช้ VERCEL=1; บนเครื่องตัวเองให้ Chrome เด้งทันทีได้โดยไม่ตั้ง POST_REMOTE_WORKER และไม่ตั้ง VERCEL (อย่าใช้ !!VERCEL เดิม เพราะค่าอย่าง "0" ก็ truthy) */
const USE_REMOTE_POST_WORKER =
  process.env.POST_REMOTE_WORKER === '1' || process.env.VERCEL === '1';
const POST_WORKER_TOKEN = String(process.env.POST_WORKER_TOKEN || '').trim();
let runStatus = {
  running: false,
  paused: false,
  run_id: null,
  started_at: null,
  finished_at: null,
  exit_code: null,
  error: null,
  message: 'ยังไม่เคยเริ่มโพสต์',
};

function queueAssignmentsForUser(userId, assignmentIds = []) {
  const key = String(userId || '__all__');
  const set = queuedAssignmentIdsByUser.get(key) || new Set();
  for (const id of assignmentIds.map((x) => String(x).trim()).filter(Boolean)) set.add(id);
  queuedAssignmentIdsByUser.set(key, set);
  return Array.from(set);
}

function getActiveRunners() {
  return Array.from(postRunners.values()).filter((r) => !!r?.process);
}

function getSingleActiveRunnerOrThrow() {
  const active = getActiveRunners();
  if (active.length === 0) return null;
  if (active.length > 1) {
    const err = new Error('มีงานโพสต์หลายบัญชีพร้อมกัน กรุณาหยุดจากหน้า Assignments รายบัญชี');
    err.statusCode = 409;
    throw err;
  }
  return active[0];
}

function getRunnerByUserIdOrThrow(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return getSingleActiveRunnerOrThrow();
  const runner = postRunners.get(uid);
  if (!runner || !runner.process) {
    const err = new Error('ไม่พบบัญชีที่กำลังโพสต์ตาม user_id นี้');
    err.statusCode = 404;
    throw err;
  }
  return runner;
}

function startPostRunForUser(userId, assignmentIds = []) {
  const key = String(userId || '__all__');
  const existing = postRunners.get(key);
  if (existing?.process) {
    const err = new Error('บัญชีนี้กำลังรันโพสต์อยู่แล้ว');
    err.statusCode = 409;
    err.payload = { running: true, status: existing.status };
    throw err;
  }
  const runId = db.generateRunId();
  const env = { ...process.env, FORCE_COLOR: '1', RUN_ID: runId };
  if (Array.isArray(assignmentIds) && assignmentIds.length > 0) {
    env.ASSIGNMENT_IDS = assignmentIds.join(',');
  }
  env.RUN_LOG_API_URL = `http://localhost:${serverListenPort}`;
  const status = {
    running: true,
    paused: false,
    run_id: runId,
    started_at: new Date().toISOString(),
    finished_at: null,
    exit_code: null,
    error: null,
    message: 'กำลังดำเนินการโพสต์...',
  };
  runStatus = status;
  const isWin = process.platform === 'win32';
  let child = null;
  if (isWin) {
    const cmdArgs = ['npx', 'playwright', 'test', 'postAll', '--headed', '--project=GoogleChrome'];
    child = spawn('cmd.exe', ['/d', '/c', ...cmdArgs], {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
      env,
      shell: false,
      windowsHide: false,
    });
    logger.info('post_bot.spawn', { shell: 'cmd', args: cmdArgs.join(' '), run_id: runId, user_id: key });
  } else {
    const pwArgs = ['playwright', 'test', 'postAll', '--headed', '--project=GoogleChrome'];
    child = spawn('npx', pwArgs, {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
      env,
      shell: false,
      windowsHide: false,
    });
    logger.info('post_bot.spawn', { shell: 'npx', args: pwArgs.join(' '), run_id: runId, user_id: key });
  }
  postProcess = child;
  const runner = { user_id: key, process: child, status, run_id: runId };
  postRunners.set(key, runner);
  child.on('close', (code) => {
    const finishedRunId = runId;
    runner.process = null;
    runner.status = {
      ...runner.status,
      running: false,
      paused: false,
      finished_at: new Date().toISOString(),
      exit_code: typeof code === 'number' ? code : null,
      message: code === 0 ? 'ดำเนินการเสร็จสิ้นแล้ว' : `สิ้นสุดการทำงาน (exit code: ${code})`,
    };
    runStatus = runner.status;
    const anyActive = getActiveRunners();
    postProcess = anyActive.length > 0 ? anyActive[anyActive.length - 1].process : null;
    logger.info('post_bot.close', { exit_code: code, run_id: finishedRunId, user_id: key });
    db.updateScheduleByRunId?.(finishedRunId, code === 0 ? 'completed' : 'failed', code === 0 ? null : `exit code: ${code}`)
      .catch((e) => logger.error('updateScheduleByRunId(close)', { message: e.message }));
    const q = queuedAssignmentIdsByUser.get(key);
    if (q && q.size > 0) {
      const ids = Array.from(q);
      queuedAssignmentIdsByUser.delete(key);
      setTimeout(() => {
        try {
          startPostRunForUser(key, ids);
        } catch (e) {
          logger.error('post_bot.start_queued_failed', { message: e?.message || String(e), user_id: key });
        }
      }, 100);
    }
  });
  child.on('error', (err) => {
    const finishedRunId = runId;
    runner.process = null;
    runner.status = {
      ...runner.status,
      running: false,
      paused: false,
      finished_at: new Date().toISOString(),
      error: err.message || String(err),
      message: 'เกิดข้อผิดพลาดระหว่างรันโพสต์',
    };
    runStatus = runner.status;
    const anyActive = getActiveRunners();
    postProcess = anyActive.length > 0 ? anyActive[anyActive.length - 1].process : null;
    logger.error('post_bot.spawn_error', { message: err.message || String(err), run_id: finishedRunId, user_id: key });
    db.updateScheduleByRunId?.(finishedRunId, 'failed', err.message || String(err))
      .catch((e) => logger.error('updateScheduleByRunId(error)', { message: e.message }));
  });
  return { runId, status: runner.status };
}

/**
 * เริ่มโพสต์จากตาราง / run-now — โหมด Vercel/คิว = enqueue; โหมด local = spawn Playwright เหมือน POST /api/run/post
 */
async function startPostRun(assignmentIds = []) {
  const ids = Array.isArray(assignmentIds) ? assignmentIds.map(String).filter(Boolean) : [];
  if (USE_REMOTE_POST_WORKER) {
    /** แตกคิว 1 งาน/บัญชี เหมือน /api/run/post — schedule ก็ขนานข้ามบัญชีได้ */
    const out = await db.enqueuePostRunJobsPerUser({
      assignment_ids: ids,
      requested_by: 'schedule',
      message: ids.length > 0 ? `queued from schedule (${ids.length} assignments)` : 'queued from schedule (all assignments)',
    });
    const runId = out.created[0]?.id || db.generateRunId();
    runStatus = {
      ...runStatus,
      running: false,
      paused: false,
      started_at: new Date().toISOString(),
      finished_at: null,
      message: 'รับคิวโพสต์แล้ว (ตาราง / run-now) รอ Worker',
    };
    return { runId, status: runStatus };
  }
  if (ids.length === 0) {
    if (getActiveRunners().length > 0) {
      const err = new Error('กำลังรัน Post อยู่แล้ว');
      err.statusCode = 409;
      throw err;
    }
    return startPostRunForUser('__all__', []);
  }
  const rows = await Promise.all(ids.map((id) => db.getAssignmentById(id)));
  const missing = rows.findIndex((r) => !r);
  if (missing >= 0) {
    throw new Error(`ไม่พบ Assignment: ${ids[missing]}`);
  }
  const byUser = new Map();
  rows.forEach((r, i) => {
    const key = String(r.user_id || '').trim();
    if (!byUser.has(key)) byUser.set(key, []);
    byUser.get(key).push(ids[i]);
  });
  let firstRunId = null;
  for (const [userId, userIds] of byUser.entries()) {
    const existing = postRunners.get(userId);
    if (existing?.process) {
      queueAssignmentsForUser(userId, userIds);
      continue;
    }
    const out = startPostRunForUser(userId, userIds);
    if (!firstRunId) firstRunId = out.runId;
  }
  if (!firstRunId) {
    const err = new Error('บัญชีที่เกี่ยวข้องกำลังโพสต์อยู่ — งานถูกใส่คิวแล้ว');
    err.statusCode = 409;
    throw err;
  }
  return { runId: firstRunId };
}

function runPwsh(command) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell', ['-NoProfile', '-Command', command], { windowsHide: true });
    let stderr = '';
    ps.stderr.on('data', (d) => { stderr += String(d || ''); });
    ps.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(stderr.trim() || `powershell exit code ${code}`));
    });
    ps.on('error', reject);
  });
}

async function suspendProcess(pid) {
  if (!pid) throw new Error('ไม่พบ process id');
  if (process.platform === 'win32') {
    await runPwsh(`Suspend-Process -Id ${Number(pid)} -ErrorAction Stop`);
    return;
  }
  process.kill(pid, 'SIGSTOP');
}

async function resumeProcess(pid) {
  if (!pid) throw new Error('ไม่พบ process id');
  if (process.platform === 'win32') {
    await runPwsh(`Resume-Process -Id ${Number(pid)} -ErrorAction Stop`);
    return;
  }
  process.kill(pid, 'SIGCONT');
}

app.post('/api/run/post', async (req, res) => {
  try {
    const assignmentIds = req.body?.assignment_ids;
    if (USE_REMOTE_POST_WORKER) {
      const ids = Array.isArray(assignmentIds) ? assignmentIds : [];
      let out;
      try {
        /** แตกคิว 1 งาน/บัญชี — ทุกบัญชีโพสต์ขนานกันได้ (worker เปิด Chrome คนละตัว) */
        out = await db.enqueuePostRunJobsPerUser({
          assignment_ids: ids,
          requested_by: req.ip || 'web',
          message: ids.length > 0 ? `queued from web (${ids.length} assignments)` : 'queued from web (all assignments)',
        });
        runStatus = {
          ...runStatus,
          running: false,
          paused: false,
          started_at: new Date().toISOString(),
          finished_at: null,
          message: `รับคิวโพสต์แล้ว ${out.created.length} บัญชี รอเครื่อง Worker รับงาน...`,
        };
      } catch (enqueueErr) {
        logger.error('api.run.post.enqueue', { message: enqueueErr.message || String(enqueueErr) });
        return res.status(500).json({
          error: enqueueErr.message || 'บันทึกคิวโพสต์ไม่สำเร็จ (ตรวจสอบ DATABASE_URL / ฐานข้อมูล)',
        });
      }
      return res.json({
        ok: true,
        queued: true,
        worker_queue: true,
        queued_users: out.created.length,
        skipped_users: out.skipped,
        message: `รับคิวโพสต์แล้ว ${out.created.length} บัญชี (รอ Worker บนเครื่องคุณรับงาน)`,
        status: runStatus,
      });
    }
    const ids = Array.isArray(assignmentIds) ? assignmentIds.map(String).filter(Boolean) : [];
    if (ids.length === 0) {
      // fallback เดิม: รันทั้งหมดครั้งเดียว
      if (getActiveRunners().length > 0) {
        return res.status(409).json({ error: 'กำลังรัน Post อยู่แล้ว', running: true, status: runStatus });
      }
      startPostRunForUser('__all__', []);
      return res.json({
        ok: true,
        queued: false,
        worker_queue: false,
        message: 'กำลังเปิด Browser สำหรับโพสต์ - กรุณา Login Facebook',
        status: runStatus,
      });
    }

    const rows = await Promise.all(ids.map((id) => db.getAssignmentById(id)));
    const missing = rows.findIndex((r) => !r);
    if (missing >= 0) return res.status(404).json({ error: `ไม่พบ Assignment: ${ids[missing]}` });

    const byUser = new Map();
    rows.forEach((r, i) => {
      const key = String(r.user_id || '').trim();
      if (!byUser.has(key)) byUser.set(key, []);
      byUser.get(key).push(ids[i]);
    });

    let started = 0;
    let queued = 0;
    for (const [userId, userIds] of byUser.entries()) {
      const existing = postRunners.get(userId);
      if (existing?.process) {
        queueAssignmentsForUser(userId, userIds);
        queued += userIds.length;
      } else {
        startPostRunForUser(userId, userIds);
        started += userIds.length;
      }
    }
    const msg =
      queued > 0 && started > 0
        ? `เริ่มโพสต์ทันที ${started} รายการ และเข้าคิว ${queued} รายการ (บัญชีที่กำลังโพสต์อยู่)`
        : queued > 0
          ? `เข้าคิว ${queued} รายการ (บัญชีนี้กำลังโพสต์อยู่)`
          : `กำลังเปิด Browser สำหรับโพสต์ ${started} รายการ`;
    res.json({
      ok: true,
      queued: queued > 0,
      worker_queue: false,
      message: msg,
      status: runStatus,
    });
  } catch (err) {
    if (err.statusCode === 409) {
      return res.status(409).json({ error: err.message, ...(err.payload || {}) });
    }
    postProcess = null;
    runStatus = {
      ...runStatus,
      running: false,
      finished_at: new Date().toISOString(),
      error: err.message || String(err),
      message: 'เริ่มโพสต์ไม่สำเร็จ',
    };
    logger.error('api.run.post', { message: err.message || String(err) });
    return res.status(500).json({ error: err.message || String(err) });
  }
});

app.post('/api/run/post/pause', async (req, res) => {
  try {
    const runner = getRunnerByUserIdOrThrow(req.body?.user_id || req.query?.user_id);
    if (!runner) return res.status(400).json({ error: 'ไม่มีงานโพสต์ที่กำลังรัน' });
    if (runner.status.paused) return res.json({ ok: true, status: runner.status });
    await suspendProcess(runner.process.pid);
    runner.status = { ...runner.status, paused: true, message: 'หยุดงานโพสต์ชั่วคราว (Pause)' };
    runStatus = runner.status;
    res.json({ ok: true, status: runStatus });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post('/api/run/post/resume', async (req, res) => {
  try {
    const runner = getRunnerByUserIdOrThrow(req.body?.user_id || req.query?.user_id);
    if (!runner) return res.status(400).json({ error: 'ไม่มีงานโพสต์ที่กำลังรัน' });
    if (!runner.status.paused) return res.json({ ok: true, status: runner.status });
    await resumeProcess(runner.process.pid);
    runner.status = { ...runner.status, paused: false, message: 'กลับมาทำงานโพสต์ต่อแล้ว (Resume)' };
    runStatus = runner.status;
    res.json({ ok: true, status: runStatus });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post('/api/run/post/cancel', async (req, res) => {
  try {
    const runner = getRunnerByUserIdOrThrow(req.body?.user_id || req.query?.user_id);
    if (!runner) return res.status(400).json({ error: 'ไม่มีงานโพสต์ที่กำลังรัน' });
    if (runner.status.paused) {
      await resumeProcess(runner.process.pid).catch(() => {});
    }
    runner.process.kill();
    runner.status = {
      ...runner.status,
      running: false,
      paused: false,
      finished_at: new Date().toISOString(),
      message: 'ยกเลิกงานโพสต์แล้ว',
    };
    runStatus = runner.status;
    res.json({ ok: true, status: runStatus });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.get('/api/run/status', async (req, res) => {
  if (USE_REMOTE_POST_WORKER) {
    const q = await db.getPostRunQueueSummary().catch(() => ({ queued: 0, running: 0, latest: null }));
    const latest = q.latest || {};
    const running = Number(q.running || 0) > 0;
    const queued = Number(q.queued || 0);
    return res.json({
      ...runStatus,
      running,
      paused: false,
      queued_count: queued,
      queue_latest: latest,
      message: running
        ? (latest.message || 'Worker กำลังโพสต์งาน...')
        : queued > 0
          ? `มีคิวรอ ${queued} งาน (รอ Worker บนเครื่องคุณ)`
          : (latest.message || 'ยังไม่เคยเริ่มโพสต์'),
      recent_logs: [],
      user_runs: [],
    });
  }
  const active = getActiveRunners();
  const base = {
    ...runStatus,
    running: active.length > 0,
    paused: active.some((r) => !!r.status?.paused),
  };
  try {
    const users = await db.getUsers().catch(() => []);
    const userNameById = new Map((Array.isArray(users) ? users : []).map((u) => [String(u.id), u.poster_name || u.name || u.id]));
    const allRunners = Array.from(postRunners.values())
      .filter((r) => !!r?.run_id)
      .sort((a, b) => new Date(b?.status?.started_at || 0).getTime() - new Date(a?.status?.started_at || 0).getTime())
      .slice(0, 8);
    const logsByRunId = new Map();
    await Promise.all(
      allRunners.map(async (r) => {
        try {
          const logs = await db.getRunLogs({ run_id: r.run_id, limit: 80 });
          logsByRunId.set(r.run_id, [...logs].reverse());
        } catch {
          logsByRunId.set(r.run_id, []);
        }
      })
    );
    const recent_logs = [];
    const user_runs = allRunners.map((r) => {
      const uid = String(r.user_id || '').trim();
      const queued = queuedAssignmentIdsByUser.get(uid);
      const queuedCount = queued ? queued.size : 0;
      const logs = logsByRunId.get(r.run_id) || [];
      recent_logs.push(...logs);
      const running = !!r.process;
      const paused = !!r.status?.paused;
      const message =
        queuedCount > 0
          ? `${r.status?.message || ''} · คิวรอต่ออีก ${queuedCount} งาน`
          : (r.status?.message || logs[0]?.message || base.message || '');
      return {
        user_id: uid || null,
        user_name: uid ? (userNameById.get(uid) || uid) : 'ไม่ระบุบัญชี',
        recent_logs: logs.slice(0, 12),
        message,
        running,
        paused,
        queued_count: queuedCount,
        run_id: r.run_id,
      };
    });
    recent_logs.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
    return res.json({ ...base, recent_logs: recent_logs.slice(0, 120), user_runs });
  } catch {
    return res.json({ ...base, recent_logs: [], user_runs: [] });
  }
});


app.patch('/api/post-logs/:id/collect-result', async (req, res) => {
  try {
    const token = req.get('x-collect-token');
    const workerAuthed = USE_REMOTE_POST_WORKER && isValidPostWorkerToken(req);
    if (!leadCollectBot.isCollectPatchTokenValid(token) && !workerAuthed) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { comment_count, customer_phone, reactions, shares } = req.body || {};
    await leadCollectBot.updatePostLogFromCollect(req.params.id, comment_count, customer_phone, reactions, shares);
    if (leadCollectBot.isCollectPatchTokenValid(token)) {
      await leadCollectBot.onCollectPatchDone(token);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/** ตัวเก็บคอมเมนต์หาลิงก์โพสต์ที่ตอนโพสต์หาไม่เจอ (เช่นรอแอดมินอนุมัติ) แล้วส่งกลับมาบันทึก */
app.patch('/api/post-logs/:id/found-link', async (req, res) => {
  try {
    const token = req.get('x-collect-token');
    const workerAuthed = USE_REMOTE_POST_WORKER && isValidPostWorkerToken(req);
    if (!leadCollectBot.isCollectPatchTokenValid(token) && !workerAuthed) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { post_link, post_status } = req.body || {};
    const updated = await db.updatePostLogFoundLink(req.params.id, post_link, post_status);
    res.json({ ok: true, updated });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** ตัวเก็บคอมเมนต์เช็กแท็บ "เนื้อหาของคุณ" ในกลุ่มแล้วส่งผลกลับมา (เผยแพร่แล้ว/รอดำเนินการ/ปฏิเสธแล้ว/ลบออกแล้ว หรือว่าง = ไม่เจอ) */
app.patch('/api/post-logs/:id/content-status', async (req, res) => {
  try {
    const token = req.get('x-collect-token');
    const workerAuthed = USE_REMOTE_POST_WORKER && isValidPostWorkerToken(req);
    if (!leadCollectBot.isCollectPatchTokenValid(token) && !workerAuthed) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const { post_status, post_link } = req.body || {};
    const out = await db.updatePostLogContentStatus(req.params.id, post_status, post_link);
    res.json({ ok: true, ...out });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** CSV สดระหว่างเก็บ Comment — รีเฟรชใน Excel: ข้อมูล → รีเฟรชทั้งหมด / Power Query ตั้งช่วงรีเฟรช */
app.get('/api/run/collect-export/live.csv', async (req, res) => {
  try {
    const runId = String(req.query.run_id || '').trim();
    if (!runId) return res.status(400).type('text/plain').send('run_id required');
    const body = await leadCollectBot.getLiveCsvBody(runId);
    if (body == null) return res.status(404).type('text/plain').send('unknown or expired run_id');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(body);
  } catch (e) {
    res.status(500).type('text/plain').send(e.message || String(e));
  }
});

app.get('/api/run/collect-status', async (req, res) => {
  if (USE_REMOTE_POST_WORKER) {
    const user_id = req.query.user_id ? String(req.query.user_id) : '';
    const q = await db.getCollectRunQueueSummary(user_id || undefined).catch(() => ({ queued: 0, running: 0, latest: null }));
    const latest = q.latest || {};
    const running = Number(q.running || 0) > 0;
    const queued = Number(q.queued || 0);
    return res.json({
      running,
      paused: false,
      run_id: latest.run_id || null,
      started_at: latest.started_at || latest.created_at || null,
      finished_at: latest.finished_at || null,
      exit_code: null,
      error: latest.error || null,
      queued_count: queued,
      queue_latest: latest,
      message: running
        ? (latest.message || 'Worker กำลังเก็บ Comment...')
        : queued > 0
          ? `มีคิวเก็บ Comment รอ ${queued} งาน (รอ Worker บนเครื่องคุณ)`
          : (latest.message || 'ยังไม่เคยเริ่มเก็บ Comment'),
      recent_logs: [],
      runs: [],
    });
  }
  const user_id = req.query.user_id ? String(req.query.user_id) : '';
  const base = leadCollectBot.getCollectRunStatus(user_id || undefined);
  const runs = Array.isArray(base?.runs) ? base.runs : [base];
  const byRunId = new Map();
  await Promise.all(
    runs
      .filter((r) => r && r.run_id)
      .map(async (r) => {
        try {
          const logs = await db.getRunLogs({ run_id: r.run_id, limit: 40 });
          byRunId.set(r.run_id, [...logs].reverse());
        } catch {
          byRunId.set(r.run_id, []);
        }
      })
  );
  const runsWithLogs = runs.map((r) => ({ ...r, recent_logs: r?.run_id ? (byRunId.get(r.run_id) || []) : [] }));
  if (Array.isArray(base?.runs)) {
    return res.json({ ...base, runs: runsWithLogs });
  }
  res.json(runsWithLogs[0] || base);
});

function requirePostWorkerToken(req, res) {
  if (!USE_REMOTE_POST_WORKER) return true;
  if (!POST_WORKER_TOKEN) {
    res.status(503).json({ error: 'POST_WORKER_TOKEN not configured on server' });
    return false;
  }
  if (!isValidPostWorkerToken(req)) {
    res.status(403).json({ error: 'Forbidden worker token' });
    return false;
  }
  return true;
}

/** ยิงมาจากเครื่องเดียวกัน — ดูจาก socket จริง ไม่เชื่อ header (X-Forwarded-For ปลอมได้) */
function isLoopbackRequest(req) {
  const a = String(req.socket?.remoteAddress || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function isValidPostWorkerToken(req) {
  const token = String(req.get('x-worker-token') || '').trim();
  return !!token && token === POST_WORKER_TOKEN;
}

app.post('/api/worker/post/claim', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const workerId = String(req.body?.worker_id || req.get('x-worker-id') || '').trim() || 'worker';
    /** ชื่อเครื่องแบบนิ่ง (ไม่มี pid) — ใช้เทียบ users.preferred_worker (pin บัญชี→เครื่อง) */
    const workerName = String(req.body?.worker_name || req.get('x-worker-name') || '').trim() || null;
    const capabilities = Array.isArray(req.body?.capabilities)
      ? req.body.capabilities.map((item) => String(item).trim()).filter(Boolean)
      : [];
    const buildSha = String(req.body?.build_sha || '').trim();
    const sourceSha = String(req.body?.source_sha || '').trim();
    // heartbeat: worker โพลทุก ~5 วิ → แตะ last_seen ให้เว็บเห็นว่าเครื่องยังมีชีวิต (fail-soft ใน db)
    /** session Facebook ที่มีบนเครื่องนี้ (ชื่อไฟล์ .auth/facebook-<key>.json) — ให้หน้าเว็บ/Jarvis รู้ว่าบัญชีไหนใช้เครื่องไหนได้ */
    const fbSessions = Array.isArray(req.body?.fb_sessions)
      ? req.body.fb_sessions.map((item) => String(item).trim()).filter(Boolean).slice(0, 200)
      : undefined;
    await db.touchWorkerHeartbeat(workerName || workerId, {
      worker_id: workerId,
      build_sha: buildSha,
      source_sha: sourceSha,
      capabilities,
      ...(fbSessions ? { fb_sessions: fbSessions } : {}),
    });
    // A Web/server deploy must not invalidate an already compatible Windows/Mac
    // worker. Pin a SHA only for a deliberate incident rollback via the
    // environment; capability is the normal release contract.
    const requiredBuildSha = String(process.env.REQUIRED_WORKER_BUILD_SHA || '').trim();
    if (requiredBuildSha && buildSha !== requiredBuildSha) {
      return res.json({ ok: true, job: null, upgrade_required: true, required_build_sha: requiredBuildSha });
    }
    const runId = db.generateRunId();
    const job = await db.claimNextPostRunJob(workerId, runId, workerName, capabilities, buildSha);
    if (!job) return res.json({ ok: true, job: null });
    return res.json({ ok: true, job });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
});

app.post('/api/worker/post/complete', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const id = String(req.body?.job_id || '').trim();
    if (!id) return res.status(400).json({ error: 'job_id required' });
    const row = await db.completePostRunJob(id, {
      ok: !!req.body?.ok,
      run_id: req.body?.run_id || null,
      message: req.body?.message || null,
      error: req.body?.error || null,
    });
    if (!row) return res.status(404).json({ error: 'job not found' });
    runStatus = {
      ...runStatus,
      run_id: row.run_id || runStatus.run_id,
      running: false,
      paused: false,
      finished_at: new Date().toISOString(),
      message: row.status === 'completed' ? 'โพสต์งานเสร็จแล้ว (ผ่าน Worker)' : 'โพสต์งานล้มเหลว (ผ่าน Worker)',
      error: row.error || null,
    };
    // แจ้งเตือนทันทีที่โพสต์ fail (fail-soft — ไม่มี ALERT_WEBHOOK_URL = เงียบ)
    if (row.status === 'failed') {
      sendAlert(`❌ ${{ warmup: 'อุ่นเครื่องบัญชี Facebook ไม่สำเร็จ', groupcheck: 'เช็กกลุ่มของบัญชี Facebook ไม่สำเร็จ' }[String(row.mode || 'post')] || 'โพสต์ Facebook ไม่สำเร็จ'} (คิว ${row.id})\nบัญชี: ${row.user_id || '-'}\nสาเหตุ: ${row.error || 'ไม่ทราบ'}`)
        .catch(() => {});
    }
    return res.json({ ok: true, job: row });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
});

/** มอนิเตอร์คิวโพสต์ (worker / worker:watch) */
app.get('/api/worker/post/queue-status', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const summary = await db.getPostRunQueueSummary();
    const staleAfter = Math.min(
      24 * 60,
      Math.max(15, Number(req.query.stale_after_minutes) || Number(process.env.POST_RUN_STALE_MINUTES) || 600)
    );
    const stale_running = await db.countStaleRunningPostJobs(staleAfter);
    res.json({
      ok: true,
      stale_after_minutes: staleAfter,
      stale_running,
      queued: summary.queued,
      running: summary.running,
      latest: summary.latest,
    });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

/**
 * รอบโพสต์อัตโนมัติประจำวัน — worker บนเครื่องจริงเรียกตอน 8:00 (Vercel ไม่มี process ค้างไว้ยิงเอง)
 * idempotent ต่อวัน: บัญชีที่มีงาน auto-daily ของวันนี้แล้วจะไม่ถูกเข้าคิวซ้ำ
 */
/** อุ่นเครื่องบัญชีใหม่วันละรอบ — เครื่องที่รับงาน warmup เรียกเอง (เครื่องที่ไม่มี DATABASE_URL) */
app.post('/api/worker/post/enqueue-warmup', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const rows = await db.enqueueDailyWarmupJobs();
    res.json({ ok: true, created: rows.map((r) => ({ id: r.id, user_id: r.user_id })) });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

app.post('/api/worker/post/enqueue-daily', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const out = await db.enqueueDailyPostRunJobs();
    if (out.created.length > 0) {
      logger.info('post_queue.enqueue_daily', {
        created: out.created.length,
        skipped: out.skipped.length,
      });
    }
    res.json({
      ok: true,
      created: out.created.map((r) => ({ id: r.id, user_id: r.user_id })),
      skipped: out.skipped,
    });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

/** circuit breaker: postAll แจ้งพักบัญชีเมื่อโพสต์ fail ติดกัน (เผื่อเครื่องรันไม่มี DATABASE_URL ตรง) */
app.post('/api/worker/post/pause-user', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const userId = String(req.body?.user_id || '').trim();
    if (!userId) return res.status(400).json({ error: 'user_id required' });
    // kind=fb_limited: Facebook จำกัดบัญชี — ให้เซิร์ฟเวอร์นับครั้งที่โดนแล้วพักตามขั้น (โดนซ้ำพักนานขึ้น)
    const row = req.body?.kind === 'fb_limited'
      ? await db.pauseUserForFacebookLimit(userId, Number(req.body?.hours) || 24, { until: req.body?.until || null })
      : await db.pauseUser(userId, Number(req.body?.hours) || 24, req.body?.reason || null);
    if (!row) return res.status(404).json({ error: 'user not found' });
    logger.warn('post_user.paused', { user_id: userId, until: row.paused_until, reason: row.pause_reason });
    res.json({ ok: true, user: row });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

/**
 * บัญชีโพสต์ต่อไม่ได้กลางรอบ — worker ส่งกลุ่มที่เหลือมาให้เซิร์ฟเวอร์หาบัญชีอื่นโพสต์แทน
 * ไม่มีบัญชีว่าง = ตอบ ok:true, handoff:null (worker บันทึกบันทึกรอบไว้ให้คนเห็น)
 */
app.post('/api/worker/post/handoff', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const fromUserId = String(req.body?.from_user_id || '').trim();
    if (!fromUserId) return res.status(400).json({ error: 'from_user_id required' });
    const handoff = await db.handoffRemainingGroups({
      fromUserId,
      jobIds: req.body?.job_ids,
      groupIds: req.body?.group_ids,
      requestedBy: req.body?.requested_by || 'handoff',
      excludeUserIds: Array.isArray(req.body?.exclude_user_ids) ? req.body.exclude_user_ids : [],
    });
    if (handoff) logger.warn('post_user.handoff', { from: fromUserId, to: handoff.account.id, groups: handoff.groups });
    res.json({ ok: true, handoff });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

/** ปลดพักบัญชี (จากหน้าเว็บ/มือ) */
app.post('/api/users/:id/resume-posting', async (req, res) => {
  try {
    const row = await db.resumeUser(req.params.id, req.body?.requested_by || null);
    if (!row) return res.status(404).json({ error: 'user not found' });
    res.json({ ok: true, user: row });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

/** ล้างงาน running ค้าง (worker เรียกเป็นระยะ — ใช้ได้บน Vercel เพราะถูกเรียกจากเครื่อง worker) */
/**
 * worker ส่งสัญญาณ "ยังอยู่" ตอนช่องรับงานเต็ม (ไม่ได้ถามหางานใหม่) — เดิม last_seen อัปเดตแค่ตอน claim
 * พอรัน 3 งานพร้อมกันครบ เครื่องจึงดูเหมือนดับหลัง 2 นาที แล้วงานที่ 4 สั่งไม่ได้ (28 ต.ค. 2569)
 */
app.post('/api/worker/post/heartbeat', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const workerId = String(req.body?.worker_id || '').trim() || 'worker';
    const workerName = String(req.body?.worker_name || '').trim() || null;
    const capabilities = Array.isArray(req.body?.capabilities)
      ? req.body.capabilities.map((item) => String(item).trim()).filter(Boolean)
      : [];
    const fbSessions = Array.isArray(req.body?.fb_sessions)
      ? req.body.fb_sessions.map((item) => String(item).trim()).filter(Boolean).slice(0, 200)
      : undefined;
    await db.touchWorkerHeartbeat(workerName || workerId, {
      worker_id: workerId,
      build_sha: String(req.body?.build_sha || '').trim(),
      source_sha: String(req.body?.source_sha || '').trim(),
      capabilities,
      active_jobs: Number(req.body?.active_jobs) || 0,
      concurrency: Number(req.body?.concurrency) || 0,
      ...(fbSessions ? { fb_sessions: fbSessions } : {}),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

/** worker เพิ่งเปิดขึ้นมา: ปิดงานค้างของ process เก่าบนเครื่องเดียวกัน (kind = post | collect) */
app.post('/api/worker/release-orphans', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const kind = String(req.body?.kind || '') === 'collect' ? 'collect' : 'post';
    const ids = await db.releaseOrphanedJobs(kind, req.body?.worker_id);
    if (ids.length) logger.warn('worker.release_orphans', { kind, worker_id: req.body?.worker_id, ids });
    res.json({ ok: true, released: ids });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

app.post('/api/worker/post/sweep-stale', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const maxAge = Math.min(
      24 * 60,
      Math.max(15, Number(req.body?.max_age_minutes) || Number(process.env.POST_RUN_STALE_MINUTES) || 600)
    );
    const n = await db.failStaleRunningPostJobs(maxAge);
    if (n > 0) {
      logger.warn('post_queue.sweep_stale', { failed_stale_count: n, max_age_minutes: maxAge });
    }
    res.json({ ok: true, failed_stale_count: n, max_age_minutes: maxAge });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

/** รอบเก็บคอมเมนต์อัตโนมัติ (worker:collect) — ใช้ worker token เพราะ /api/users และ /api/run/collect-comments ต้องล็อกอินคอนโซล */
app.post('/api/worker/collect/enqueue-recent', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const start_date = String(req.body?.start_date || '').trim();
    const end_date = String(req.body?.end_date || start_date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start_date) || !/^\d{4}-\d{2}-\d{2}$/.test(end_date)) {
      return res.status(400).json({ error: 'start_date / end_date ต้องเป็น YYYY-MM-DD' });
    }
    const out = await db.enqueueRecentCollectJobs({ start_date, end_date });
    if (out.queued.length > 0) {
      logger.info('collect_queue.enqueue_recent', { start_date, end_date, users: out.queued.length });
    }
    res.json({ ok: true, ...out });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

app.post('/api/worker/collect/claim', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const workerId = String(req.body?.worker_id || req.get('x-worker-id') || '').trim() || 'worker';
    const runId = `collect_${db.generateRunId()}`;
    const job = await db.claimNextCollectRunJob(workerId, runId, String(req.body?.worker_name || '').trim() || null);
    if (!job) return res.json({ ok: true, job: null });
    const user_id = String(job.user_id || '').trim();
    const post_log_ids = Array.isArray(job.post_log_ids) ? job.post_log_ids.map(String).filter(Boolean) : [];
    const rows = await db.getPostLogsForCollectRun(post_log_ids, user_id);
    // แถวที่ยังไม่มีลิงก์ส่งไปด้วยถ้ารู้กลุ่ม ให้ worker ไปหาลิงก์ในหน้า "โพสต์ของฉัน" ของกลุ่มนั้น
    const posts = rows
      .filter((r) => (r.post_link && String(r.post_link).trim()) || (r.group_id && String(r.group_id).trim()))
      .map((r) => ({
        post_log_id: String(r.id),
        post_link: String(r.post_link || '').trim(),
        post_status: String(r.post_status || '').trim(),
        group_id: String(r.group_id || '').trim(),
        job_id: String(r.job_id || ''),
        job_title: String(r.job_title || ''),
        owner: String(r.owner || ''),
        company: String(r.company || ''),
        poster_name: String(r.poster_name || ''),
        group_name: String(r.group_name || ''),
        posted_date_bangkok: r.created_at
          ? new Date(r.created_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' })
          : '',
        created_at: r.created_at ? new Date(r.created_at).toISOString() : '',
        // โพสต์ของบัญชีที่ถูกพัก ส่งมาให้นับยอดแทนอย่างเดียว
        ...(r.count_only ? { count_only: true } : {}),
      }));
    // โพสต์ที่ยังไม่มีลิงก์: แนบข้อความประกาศ + ลิงก์ที่แถวอื่นใช้แล้วในกลุ่มนั้น ให้ worker เลือกโพสต์ให้ถูกตัว

    // ใบสั่งจาก Jarvis: แนบลิงก์สมัครของงานไว้ตรวจว่าโพสต์ที่เปิดเป็นของงานนี้จริง (17 พ.ย. 2569)
    const jarvisIds = posts.filter((p) => p.job_id.startsWith('jv-')).map((p) => p.job_id);
    if (jarvisIds.length) {
      const own = await db.getJobOwnApplyTexts(jarvisIds).catch(() => ({}));
      for (const p of posts) if (own[p.job_id]) p.own_apply_text = own[p.job_id];
    }
    const missing = posts.filter((p) => !p.post_link);
    if (missing.length) {
      const hints = await db
        .getFindLinkHints(missing.map((p) => p.group_id), missing.map((p) => p.job_id))
        .catch(() => ({ captions: {}, knownLinks: {} }));
      for (const p of missing) {
        p.caption = hints.captions[p.job_id] || '';
        // รูปอย่างเดียว: ไม่มีข้อความให้เทียบ (8 ธ.ค. 2569) — ตัวหาลิงก์ไม่ใช้ชื่องาน หยิบเฉพาะโพสต์เดียวที่เหลือ
        p.image_only = Boolean(hints.imageOnly?.[p.job_id]);
        p.known_links = hints.knownLinks[p.group_id] || [];
      }
    }
    if (posts.length === 0) {
      await db.completeCollectRunJob(job.id, {
        ok: false,
        run_id: runId,
        message: 'collect job has no valid post links',
        error: 'no_post_links',
      });
      return res.json({ ok: true, job: null });
    }
    return res.json({
      ok: true,
      job: {
        id: job.id,
        run_id: runId,
        user_id,
        post_log_ids,
        posts,
      },
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
});

app.post('/api/worker/collect/complete', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const id = String(req.body?.job_id || '').trim();
    if (!id) return res.status(400).json({ error: 'job_id required' });
    const row = await db.completeCollectRunJob(id, {
      ok: !!req.body?.ok,
      run_id: req.body?.run_id || null,
      message: req.body?.message || null,
      error: req.body?.error || null,
    });
    if (!row) return res.status(404).json({ error: 'job not found' });
    return res.json({ ok: true, job: row });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
});

app.get('/api/worker/collect/queue-status', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const summary = await db.getCollectRunQueueSummary();
    const staleAfter = Math.min(
      24 * 60,
      Math.max(15, Number(req.query.stale_after_minutes) || Number(process.env.COLLECT_RUN_STALE_MINUTES) || 180)
    );
    const stale_running = await db.countStaleRunningCollectJobs(staleAfter);
    res.json({
      ok: true,
      stale_after_minutes: staleAfter,
      stale_running,
      queued: summary.queued,
      running: summary.running,
      latest: summary.latest,
    });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

app.post('/api/worker/collect/sweep-stale', async (req, res) => {
  try {
    if (!requirePostWorkerToken(req, res)) return;
    const maxAge = Math.min(
      24 * 60,
      Math.max(15, Number(req.body?.max_age_minutes) || Number(process.env.COLLECT_RUN_STALE_MINUTES) || 180)
    );
    const n = await db.failStaleRunningCollectJobs(maxAge);
    if (n > 0) {
      logger.warn('collect_queue.sweep_stale', { failed_stale_count: n, max_age_minutes: maxAge });
    }
    res.json({ ok: true, failed_stale_count: n, max_age_minutes: maxAge });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

app.post('/api/run/collect-comments/pause', async (req, res) => {
  try {
    if (USE_REMOTE_POST_WORKER) return res.status(400).json({ error: 'โหมดคิว worker ยังไม่รองรับ pause ผ่าน API นี้' });
    const user_id = String(req.body?.user_id || '').trim();
    if (!user_id) return res.status(400).json({ error: 'กรุณาระบุ user_id' });
    const status = await leadCollectBot.pauseCollectRun(user_id);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post('/api/run/collect-comments/resume', async (req, res) => {
  try {
    if (USE_REMOTE_POST_WORKER) return res.status(400).json({ error: 'โหมดคิว worker ยังไม่รองรับ resume ผ่าน API นี้' });
    const user_id = String(req.body?.user_id || '').trim();
    if (!user_id) return res.status(400).json({ error: 'กรุณาระบุ user_id' });
    const status = await leadCollectBot.resumeCollectRun(user_id);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post('/api/run/collect-comments/cancel', async (req, res) => {
  try {
    if (USE_REMOTE_POST_WORKER) return res.status(400).json({ error: 'โหมดคิว worker ยังไม่รองรับ cancel ผ่าน API นี้' });
    const user_id = String(req.body?.user_id || '').trim();
    if (!user_id) return res.status(400).json({ error: 'กรุณาระบุ user_id' });
    const status = await leadCollectBot.cancelCollectRun(user_id);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err.message || String(err) });
  }
});

app.post('/api/run/collect-comments', async (req, res) => {
  try {
    if (USE_REMOTE_POST_WORKER) {
      const runs = Array.isArray(req.body?.runs) ? req.body.runs : null;
      const jobs = runs && runs.length > 0
        ? runs.map((x) => ({
            user_id: String(x?.user_id || '').trim(),
            post_log_ids: Array.isArray(x?.post_log_ids) ? x.post_log_ids : [],
          }))
        : [{
            user_id: String(req.body?.user_id || '').trim(),
            post_log_ids: Array.isArray(req.body?.post_log_ids) ? req.body.post_log_ids : [],
          }];
      const started = [];
      const errors = [];
      for (const j of jobs) {
        try {
          const row = await db.enqueueCollectRunJob({
            user_id: j.user_id,
            post_log_ids: j.post_log_ids,
            requested_by: req.ip || 'web',
            message: `queued collect ${Array.isArray(j.post_log_ids) ? j.post_log_ids.length : 0} posts`,
          });
          started.push({ user_id: j.user_id, queued: true, queue_id: row?.id || null });
        } catch (err) {
          errors.push({ user_id: j.user_id, error: err.message || String(err), statusCode: err.statusCode || 500 });
        }
      }
      const status = await db.getCollectRunQueueSummary().catch(() => ({ queued: 0, running: 0, latest: null }));
      return res.status(started.length > 0 ? 200 : 400).json({
        ok: started.length > 0,
        queued: true,
        worker_queue: true,
        started,
        errors,
        status: {
          running: Number(status.running || 0) > 0,
          queued_count: Number(status.queued || 0),
          queue_latest: status.latest || null,
          message: Number(status.running || 0) > 0 ? 'Worker กำลังเก็บ Comment...' : 'รับคิวเก็บ Comment แล้ว',
        },
      });
    }
    const runs = Array.isArray(req.body?.runs) ? req.body.runs : null;
    if (runs && runs.length > 0) {
      const started = [];
      const errors = [];
      for (const item of runs) {
        const user_id = item?.user_id;
        const post_log_ids = item?.post_log_ids;
        try {
          const out = await leadCollectBot.startCollectCommentsRun(user_id, post_log_ids, {
            projectRoot: PROJECT_ROOT,
            listenPort: serverListenPort,
          });
          started.push({ user_id, run_id: out.runId, status: out.status });
        } catch (err) {
          errors.push({ user_id, error: err.message || String(err), statusCode: err.statusCode || 500 });
        }
      }
      const status = leadCollectBot.getCollectRunStatus();
      return res.status(started.length > 0 ? 200 : 400).json({ ok: started.length > 0, started, errors, status });
    }

    const user_id = req.body?.user_id;
    const post_log_ids = req.body?.post_log_ids;
    const out = await leadCollectBot.startCollectCommentsRun(user_id, post_log_ids, {
      projectRoot: PROJECT_ROOT,
      listenPort: serverListenPort,
    });
    res.json({ ok: true, run_id: out.runId, status: out.status });
  } catch (err) {
    if (err.statusCode === 409 || err.statusCode === 400) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/schedules/:id/run-now', async (req, res) => {
  try {
    const schedule = await db.getScheduleById(req.params.id);
    if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
    const assignmentIds = Array.isArray(schedule.assignment_ids) ? schedule.assignment_ids : [];
    const started = await startPostRun(assignmentIds);
    await db.updateSchedule(schedule.id, {
      status: 'running',
      last_run_id: started.runId,
      last_error: null,
    });
    res.json({ ok: true, run_id: started.runId });
  } catch (err) {
    if (err.statusCode === 409) {
      return res.status(409).json({ error: err.message, ...(err.payload || {}) });
    }
    res.status(500).json({ error: err.message });
  }
});

// scheduler worker: เธ•เธฃเธงจงเธฒนเธ—เธธก 15 เธงเธดนเธฒเธ—เธต
setInterval(async () => {
  try {
    if (postProcess) return;
    const schedules = await db.getSchedules();
    const now = Date.now();
    const due = schedules.find((s) => s.status === 'pending' && new Date(s.scheduled_for).getTime() <= now);
    if (!due) return;
    try {
      const assignmentIds = Array.isArray(due.assignment_ids) ? due.assignment_ids : [];
      const started = await startPostRun(assignmentIds);
      await db.updateSchedule(due.id, { status: 'running', last_run_id: started.runId, last_error: null });
    } catch (err) {
      await db.updateSchedule(due.id, { status: 'failed', last_error: err.message || String(err) });
    }
  } catch (err) {
    logger.error('schedule_worker', { message: err.message });
  }
}, 15000);

// --- API: Config (for Bot) ---
app.get('/api/config', async (req, res) => {
  try {
    const config = await db.getDynamicConfig();
    res.json(config);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Serve admin UI (static + SPA fallback) ---
app.use(express.static(path.join(__dirname, '../public')));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

// API เธ—เธต่ไเธก่เธกเธต route เธ•เธฃงกเธฑน โ’ JSON 404
app.use((req, res, next) => {
  const url = req.originalUrl || req.url || '';
  if (url.startsWith('/api')) {
    logger.warn('api.not_found', { method: req.method, path: url });
    return res.status(404).json({
      error: 'API not found',
      path: url,
      hint:
        'ถ้าเป็น /api/fb-session-health — โปรเซสนี้ไม่ใช่ server/index.js ชุดล่าสุด หรือรัน npm start จากโฟลเดอร์ผิด ให้หยุดโปรเซสบนพอร์ตนี้แล้วรัน npm start จากโฟลเดอร์ AUTO-POST ที่แก้ไขใน Cursor',
    });
  }
  next();
});

// API: เธช่ง JSON เน€เธชเธกเธญเน€เธกเธท่เธญ error (กเธฑนเน€บเธฃเธฒเธง์เน€ซเธญเธฃ์ไเธ”้ HTML จเธฒก default handler ขเธญง Express) - เธ•้เธญงเธญเธขเธน่เธ—้เธฒเธขเธชเธธเธ”
app.use((err, req, res, next) => {
  const url = req.originalUrl || req.url || '';
  if (url.startsWith('/api')) {
    logger.error('api.unhandled', { path: url, message: err.message });
    const status = err.statusCode || err.status || 500;
    return res.status(status).json({ error: err.message || 'Internal server error' });
  }
  next(err);
});

function startServer(port) {
  const server = app.listen(port, () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      serverListenPort = addr.port;
    }
    logger.info('server.listen', { url: `http://localhost:${serverListenPort}`, port: serverListenPort });
    console.log(
      `[AUTO-POST] ${SERVER_BUILD_MARK} | ${path.resolve(__filename)} | http://localhost:${serverListenPort}/api/fb-session-health`
    );
    if (USE_REMOTE_POST_WORKER) {
      console.log(
        '[AUTO-POST] โหมดโพสต์: เข้าคิวใน DB — เปิด Chrome ด้วยคำสั่ง npm run worker:post บนเครื่องที่ตั้ง WORKER_API_BASE + POST_WORKER_TOKEN'
      );
    } else {
      console.log('[AUTO-POST] โหมดโพสต์: กดโพสต์ใน Assignments จะเปิด Chrome บนเครื่องนี้ (กระบวนการเดียวกับ npm start)');
    }
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.warn('server.port_in_use', { port, try_next: port + 1 });
      console.warn(
        `\n[AUTO-POST] พอร์ต ${port} ถูกใช้อยู่แล้ว → จะลองพอร์ต ${port + 1}\n` +
          `[AUTO-POST] เปิด Admin ที่ http://localhost:${port + 1} (ไม่ใช่ ${port}) ถ้าสำเร็จ\n`
      );
      startServer(port + 1);
    } else {
      throw err;
    }
  });
}

if (process.env.VERCEL) {
  // Vercel Serverless Function mode: export app instead of opening local port.
  module.exports = app;
} else {
  startServer(PORT);
  (async () => {
    await db.ensurePostLogsGroupNameText().catch(() => {});
    await db.ensureUsersContactPhoneColumn().catch(() => {});
    await db.ensureAssignmentsJobIdsColumn().catch((e) =>
      logger.warn('db.assignments_bootstrap', { message: e?.message || String(e) })
    );
  })();
}
