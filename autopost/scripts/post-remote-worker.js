/* eslint-disable no-console */
require('dotenv').config();
const { execFileSync, spawn } = require('child_process');

/**
 * ที่อยู่เต็มของ cmd.exe — เรียกแค่ 'cmd.exe' ต้องพึ่ง PATH ถ้า PATH ของหน้าต่างไม่มีโฟลเดอร์ System32 ของ Windows
 * จะได้ "spawn cmd.exe ENOENT" แล้วงานล้มทันที (เกิดบน RM009 28 ต.ค. 2569)
 */
function windowsCmd() {
  const comspec = String(process.env.ComSpec || process.env.COMSPEC || '').trim();
  if (comspec) return comspec;
  return require('path').join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'cmd.exe');
}

const os = require('os');
const path = require('path');

/** ฆ่าโปรเซสลูกทั้งต้นไม้ (Windows: npx/playwright ใต้ cmd) */
function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], {
        windowsHide: true,
        stdio: 'ignore',
        detached: true,
      }).unref();
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }
  } catch (e) {
    console.error('[post-worker] killProcessTree:', e.message || e);
  }
}

const API_BASE = String(process.env.WORKER_API_BASE || '').replace(/\/$/, '');
const TOKEN = String(process.env.POST_WORKER_TOKEN || '').trim();
const INTERVAL_MS = Math.max(2000, Number(process.env.WORKER_POLL_MS) || 5000);
/**
 * งานโพสต์พร้อมกัน = จำนวน Chrome/Playwright ที่เปิดคู่กัน (บัญชีละ 1 งานโดยทั่วไป)
 * POC เครื่องเดียวใช้ค่าเริ่มต้น 2 / เพดาน 8 เพื่อลด Chrome ชนกันและ session หลุด
 * เพิ่มได้ด้วย WORKER_CONCURRENCY เมื่อวัด RAM/ความเสถียรแล้ว
 * บัญชีเดียวแต่เจอ session เพี้ยน: ตั้ง WORKER_CONCURRENCY=1
 */
const CONCURRENCY_MAX = Math.min(32, Math.max(1, Number(process.env.WORKER_CONCURRENCY_MAX) || 8));
const CONCURRENCY = Math.min(
  CONCURRENCY_MAX,
  Math.max(1, Number(process.env.WORKER_CONCURRENCY) || 2)
);
const PROJECT_ROOT = process.cwd();

if (!API_BASE) {
  console.error('[post-worker] missing WORKER_API_BASE (example: https://soworkautopost.vercel.app)');
  process.exit(1);
}
if (!TOKEN) {
  console.error('[post-worker] missing POST_WORKER_TOKEN');
  process.exit(1);
}

const workerId = `${os.hostname()}-${process.pid}`;
/** ชื่อเครื่องแบบนิ่ง (ไม่มี pid) สำหรับ pin บัญชี→เครื่อง — ตั้ง WORKER_NAME ใน .env ให้จำง่ายได้ */
const workerName = String(process.env.WORKER_NAME || os.hostname()).trim();
const workerSourceSha = (() => {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: PROJECT_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
})();
const workerBuildSha = String(process.env.WORKER_BUILD_SHA || '').trim() || workerSourceSha;
// Server จะส่งเฉพาะงานที่อยู่ใน capability นี้เท่านั้น. จึงเปิด Worker
// แบบ `WORKER_CAPABILITIES=preflight` ได้อย่างปลอดภัยเพื่อทดสอบ session/group
// โดยไม่ claim งาน post จริง. ค่า default รักษาพฤติกรรม production เดิม.
// warmup = อุ่นเครื่องบัญชีใหม่ (เลื่อนฟีด/ดูกลุ่ม/กดถูกใจ ไม่โพสต์) — เจ้าของเคาะ 9 พ.ย. 2569
// groupcheck = เช็กกลุ่มที่บัญชีเข้าร่วมแล้ว + กดเข้าร่วมกลุ่มที่ยังไม่เข้า วันละไม่กี่กลุ่ม (ไม่โพสต์) — เจ้าของ 19 พ.ย. 2569
const WORKER_CAPABILITIES = [...new Set(
  String(process.env.WORKER_CAPABILITIES || 'post,preflight,warmup,groupcheck')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => ['post', 'preflight', 'warmup', 'groupcheck'].includes(item))
)];
if (WORKER_CAPABILITIES.length === 0) {
  console.error('[post-worker] WORKER_CAPABILITIES ต้องมี post หรือ preflight อย่างน้อยหนึ่งรายการ');
  process.exit(1);
}
let activeJobs = 0;
let claiming = false;

// เครื่องที่มี DATABASE_URL คุยกับฐานตรง ไม่โพลเว็บ so-autopost ทุก 5 วิ (Vercel ปิดทั้งทีม 6 พ.ย. 2569 เพราะการโพลนี้)
const { shouldUseLocalWorkerApi, createLocalWorkerApi } = require('../server/worker-local-api');
const localApi = shouldUseLocalWorkerApi()
  ? createLocalWorkerApi({
    db: require('../server/db'),
    workerId,
    workerName: typeof workerName === 'string' ? workerName : null,
    sendAlert: require('../server/alert').sendAlert,
  })
  : null;
console.log(`[post-worker] ${localApi ? 'คุยกับฐานข้อมูลตรง (ไม่ผ่านเว็บ)' : `คุยผ่านเว็บ ${API_BASE}`}`);

async function callApi(pathname, body) {
  if (localApi) {
    const data = await localApi(pathname, body);
    markAlive();
    return data;
  }
  const res = await fetch(`${API_BASE}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-worker-token': TOKEN,
      'x-worker-id': workerId,
      'x-worker-name': workerName,
    },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${pathname} ${res.status}`);
  markAlive();
  return data;
}

/** ตัวเฝ้าบนแผงสวิตช์ดูเวลาไฟล์นี้ — คุยกับเซิร์ฟเวอร์ไม่ได้เกิน 10 นาที = ปิดเปิดใหม่ (ตั้ง WORKER_ALIVE_DIR ใน launcher) */
function markAlive() {
  const dir = process.env.WORKER_ALIVE_DIR;
  if (!dir) return;
  try {
    require('fs').writeFileSync(require('path').join(dir, 'alive-post.txt'), new Date().toISOString());
  } catch {
    // ตัวเฝ้าเห็นว่าเงียบเอง
  }
}

/**
 * งานโพสต์หนึ่งงานนานได้ — default 25 นาที.
 * ลดจาก 8 ชม. เพราะงานที่ค้าง (login checkpoint/session เพี้ยน) จะจับ lock บัญชีไว้นานเกิน
 * บล็อกงานอื่นของบัญชีเดียวกันทั้งคิว. โพสต์จริง (login+human delay+หลายกลุ่ม) ปกติ <15 นาที
 * ต่อบัญชี; เผื่อไว้ 25. งานหลายกลุ่ม/บัญชีช้าเป็นพิเศษ ปรับขึ้นด้วย WORKER_POST_JOB_MAX_MS (ms)
 */
const JOB_MAX_MS = Math.min(
  12 * 60 * 60 * 1000,
  Math.max(5 * 60 * 1000, Number(process.env.WORKER_POST_JOB_MAX_MS) || 25 * 60 * 1000)
);

/**
 * เวลาจำกัดของงานนี้: คิดตามจำนวนกลุ่ม (ดู server/post-job-timeout.js)
 * อ่าน DB ไม่ได้ / งาน preflight = ใช้ค่าเดิม JOB_MAX_MS
 */
async function resolveJobTimeoutMs(job) {
  if (String(job.mode || 'post') !== 'post' || !process.env.DATABASE_URL) return JOB_MAX_MS;
  try {
    const { postJobTimeoutMs, countJobGroups } = require('../server/post-job-timeout');
    const groups = await countJobGroups(job, require('../server/db'));
    return postJobTimeoutMs(groups);
  } catch (e) {
    console.warn(`[post-worker] คิดเวลาจำกัดตามจำนวนกลุ่มไม่ได้ (${e.message || e}) — ใช้ ${Math.round(JOB_MAX_MS / 60000)} นาที`);
    return JOB_MAX_MS;
  }
}

async function runPlaywrightForJob(job) {
  const timeoutMs = await resolveJobTimeoutMs(job);
  console.log(`[post-worker] job ${job.id} เวลาจำกัด ${Math.round(timeoutMs / 60000)} นาที`);
  return new Promise((resolve, reject) => {
    const assignmentIds = Array.isArray(job.assignment_ids) ? job.assignment_ids.map(String).filter(Boolean) : [];
    const env = { ...process.env, FORCE_COLOR: '1', RUN_ID: String(job.run_id || ''), RUN_LOG_API_URL: API_BASE };
    if (assignmentIds.length > 0) env.ASSIGNMENT_IDS = assignmentIds.join(',');
    const mode = String(job.mode || 'post');
    if (mode === 'preflight') env.PREFLIGHT_USER_ID = String(job.user_id || '');
    if (mode === 'warmup') env.WARMUP_USER_ID = String(job.user_id || '');
    if (mode === 'groupcheck') env.GROUPCHECK_USER_ID = String(job.user_id || '');
    // โปรไฟล์ Chrome ถาวรของบัญชีนี้ (tests/humanBrowser.fixture.ts) — งานไม่มีบัญชี = Chrome ใหม่แบบเดิม
    if (job.user_id) env.FB_PROFILE_ID = String(job.user_id);
    else delete env.FB_PROFILE_ID;
    // ทุกงานนับเพดานต่อวัน (เจ้าของ 8 พ.ย. 2569) — เดิมงานที่ไม่ใช่รอบ 8:00 ตั้ง IGNORE_DAILY_CAP=1
    // ใบจาก Jarvis ทุกใบจึงโพสต์ได้เต็มเพดานใหม่ บางบัญชีโพสต์ 25 กลุ่ม/วัน แล้ว Facebook จำกัดบัญชี
    delete env.IGNORE_DAILY_CAP;
    const testName = { preflight: 'facebookPreflight', warmup: 'facebookWarmup', groupcheck: 'facebookGroupCheck' }[mode] || 'postAll';
    const args = ['playwright', 'test', testName, '--headed', '--project=GoogleChrome'];
    const isWin = process.platform === 'win32';
    let outputTail = '';
    const rememberOutput = (chunk, stream) => {
      const text = String(chunk || '');
      if (stream === 'stderr') process.stderr.write(text);
      else process.stdout.write(text);
      // Keep only a bounded, ANSI-free diagnostic tail. Playwright does not
      // print stored passwords, but scrub common secret assignments before
      // this text can be persisted in post_run_queue.error.
      outputTail = `${outputTail}${text}`
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/((?:password|token|secret|api[_-]?key)\s*[=:]\s*)\S+/gi, '$1[redacted]')
        .slice(-12000);
    };
    const child = isWin
      ? spawn(windowsCmd(), ['/d', '/c', 'npx', ...args], {
          cwd: PROJECT_ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
          shell: false,
          windowsHide: false,
        })
      : spawn('npx', args, {
          cwd: PROJECT_ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
          shell: false,
          windowsHide: false,
        });
    child.stdout?.on('data', (chunk) => rememberOutput(chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => rememberOutput(chunk, 'stderr'));

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      console.error(`[post-worker] job ${job.id} timeout ${timeoutMs}ms — killing Chrome/playwright`);
      killProcessTree(child);
      reject(new Error(`WORKER_POST_JOB_MAX_MS exceeded (${timeoutMs}ms) — killed to free slot`));
    }, timeoutMs);

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else {
        const { describeWorkerFailure } = require('../server/worker-diagnostic');
        reject(new Error(describeWorkerFailure(code, outputTail)));
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function processJob(job) {
  activeJobs += 1;
  console.log(
    `[post-worker] picked job ${job.id} run_id=${job.run_id || '-'} assignments=${(job.assignment_ids || []).length} active=${activeJobs}/${CONCURRENCY}`
  );
  try {
    try {
      await runPlaywrightForJob(job);
      await callApi('/api/worker/post/complete', {
        job_id: job.id,
        run_id: job.run_id,
        ok: true,
        message: { preflight: 'Facebook preflight completed (no post)', warmup: 'อุ่นเครื่องบัญชีเสร็จ (ไม่โพสต์)', groupcheck: 'เช็กกลุ่มของบัญชีเสร็จ (ไม่โพสต์)' }[String(job.mode || 'post')] || 'Worker run completed',
      });
      console.log(`[post-worker] job ${job.id} completed`);
    } catch (e) {
      await callApi('/api/worker/post/complete', {
        job_id: job.id,
        run_id: job.run_id,
        ok: false,
        message: 'Worker run failed',
        error: e.message || String(e),
      });
      console.error(`[post-worker] job ${job.id} failed: ${e.message || e}`);
    }
  } catch (e) {
    console.error(`[post-worker] process job error: ${e.message || e}`);
  } finally {
    activeJobs = Math.max(0, activeJobs - 1);
  }
}

/** บัญชี Facebook ที่มี session บนเครื่องนี้: .auth/facebook-<key>.json (key = env_key/id แบบที่ facebookLogin ใช้) */
function listFacebookSessionKeys() {
  try {
    const fs = require('fs');
    return fs
      .readdirSync(path.join(PROJECT_ROOT, '.auth'))
      .map((name) => (name.match(/^facebook-(.+)\.json$/) || [])[1])
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** ตอนเปิดเครื่อง/เปิดสวิตช์ใหม่: ปิดงานค้างของ process เก่าบนเครื่องนี้ก่อนรับงานใหม่ */
let startupReleased = false;
async function releaseOrphansOnce() {
  try {
    const out = await callApi('/api/worker/release-orphans', { kind: 'post', worker_id: workerId });
    const ids = Array.isArray(out?.released) ? out.released : [];
    if (ids.length) console.warn(`[post-worker] ปิดงานที่ค้างจากรอบก่อนเครื่องเริ่มใหม่ ${ids.length} งาน: ${ids.join(', ')}`);
  } catch (e) {
    console.error(`[post-worker] release-orphans: ${e.message || e}`);
  } finally {
    startupReleased = true;
  }
}

async function tick() {
  if (!startupReleased) return;
  if (claiming) return;
  if (activeJobs >= CONCURRENCY) return;
  claiming = true;
  try {
    while (activeJobs < CONCURRENCY) {
      const claimed = await callApi('/api/worker/post/claim', {
        worker_id: workerId,
        worker_name: workerName,
        build_sha: workerBuildSha,
        source_sha: workerSourceSha,
        capabilities: WORKER_CAPABILITIES,
        fb_sessions: listFacebookSessionKeys(),
      });
      const job = claimed?.job || null;
      if (!job) break;
      processJob(job).catch((e) => {
        console.error(`[post-worker] unhandled process job error: ${e.message || e}`);
      });
    }
  } catch (e) {
    console.error(`[post-worker] tick error: ${e.message || e}`);
  } finally {
    claiming = false;
  }
}

console.log('[post-worker] started');
console.log(`[post-worker] api=${API_BASE}`);
console.log(`[post-worker] worker_id=${workerId} worker_name=${workerName} (pin บัญชีที่หน้า "บัญชี Facebook" ด้วยชื่อนี้)`);
console.log(`[post-worker] build_sha=${workerBuildSha}`);
console.log(`[post-worker] capabilities=${WORKER_CAPABILITIES.join(',')}`);
console.log(`[post-worker] concurrency=${CONCURRENCY} (max cap ${CONCURRENCY_MAX})`);
if (CONCURRENCY >= 20) {
  console.warn(
    '[post-worker] เตือน: Chrome หลายตัวกิน RAM มาก — ถ้าเครื่องค้างให้ลด WORKER_CONCURRENCY หรือแบ่งรันหลายเครื่อง worker'
  );
}
console.log(`[post-worker] job max duration ${Math.round(JOB_MAX_MS / 60000)} min ขั้นต่ำ + ~6 นาทีต่อกลุ่ม (WORKER_POST_JOB_MAX_MS / WORKER_POST_JOB_MS_PER_GROUP)`);

/** ล้างงาน running ค้างใน DB (worker crash / ไม่เรียก complete) */
const SWEEP_MS = Math.max(60_000, Number(process.env.WORKER_SWEEP_INTERVAL_MS) || 120_000);
async function sweepStale() {
  try {
    const maxMin = Math.min(24 * 60, Math.max(15, Number(process.env.POST_RUN_STALE_MINUTES) || 600));
    const out = await callApi('/api/worker/post/sweep-stale', { max_age_minutes: maxMin });
    if (out.failed_stale_count > 0) {
      console.warn(`[post-worker] sweep-stale: ปิดงานค้าง ${out.failed_stale_count} รายการ (running > ${maxMin} min)`);
    }
  } catch (e) {
    console.error(`[post-worker] sweep-stale: ${e.message || e}`);
  }
}
setInterval(sweepStale, SWEEP_MS);
sweepStale();

/** รายงานว่ายังมีงานรันอยู่ — กันคิดว่า worker ค้างเงียบๆ */
const HEARTBEAT_MS = Math.max(30_000, Number(process.env.WORKER_HEARTBEAT_MS) || 60_000);
setInterval(() => {
  if (activeJobs <= 0) return;
  console.log(`[post-worker] heartbeat activeJobs=${activeJobs}/${CONCURRENCY} (ยังโพสต์อยู่)`);
}, HEARTBEAT_MS);

/**
 * ช่องรับงานเต็ม tick() จะไม่ claim → server ไม่ได้ข่าวจากเครื่อง ส่งสัญญาณแยกทุก 20 วิ
 * (หน้าเว็บ/Jarvis ถือว่าเครื่องดับถ้าเงียบเกิน 2 นาที แล้วงานใหม่สั่งไม่ได้)
 */
const ALIVE_MS = Math.max(10_000, Number(process.env.WORKER_ALIVE_MS) || 20_000);
setInterval(() => {
  if (activeJobs < CONCURRENCY) return; // ยังว่าง: tick() claim ทุก 5 วิ เป็นสัญญาณอยู่แล้ว
  callApi('/api/worker/post/heartbeat', {
    worker_id: workerId,
    worker_name: workerName,
    build_sha: workerBuildSha,
    source_sha: workerSourceSha,
    capabilities: WORKER_CAPABILITIES,
    fb_sessions: listFacebookSessionKeys(),
    active_jobs: activeJobs,
    concurrency: CONCURRENCY,
  }).catch((e) => console.error(`[post-worker] heartbeat: ${e.message || e}`));
}, ALIVE_MS);

/**
 * รอบโพสต์อัตโนมัติประจำวัน (รวมเสาร์-อาทิตย์) — worker เป็นคนยิงเพราะ server บน Vercel
 * ไม่มี process ค้างไว้ทำตามเวลา. server ฝั่ง enqueue idempotent ต่อวัน (รีสตาร์ท worker ไม่ enqueue ซ้ำ)
 */
const AUTO_POST_DAILY_ENABLED = WORKER_CAPABILITIES.includes('post')
  && String(process.env.AUTO_POST_DAILY_ENABLED ?? '1').trim() !== '0';
const AUTO_POST_HOUR = Math.min(23, Math.max(0, Number(process.env.AUTO_POST_HOUR) || 8));
const AUTO_POST_MINUTE = Math.min(59, Math.max(0, Number(process.env.AUTO_POST_MINUTE) || 0));
const AUTO_POST_TZ = process.env.AUTO_POST_TZ || 'Asia/Bangkok';
let lastAutoEnqueueDate = '';

function bangkokNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AUTO_POST_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value || '00';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

async function autoEnqueueDaily() {
  if (!AUTO_POST_DAILY_ENABLED) return;
  const now = bangkokNow();
  if (now.date === lastAutoEnqueueDate) return;
  if (now.minutes < AUTO_POST_HOUR * 60 + AUTO_POST_MINUTE) return;
  try {
    const out = await callApi('/api/worker/post/enqueue-daily', {});
    lastAutoEnqueueDate = now.date;
    const created = Array.isArray(out.created) ? out.created.length : 0;
    const skipped = Array.isArray(out.skipped) ? out.skipped.length : 0;
    console.log(
      `[post-worker] รอบอัตโนมัติ ${now.date} ${String(AUTO_POST_HOUR).padStart(2, '0')}:${String(AUTO_POST_MINUTE).padStart(2, '0')} — เข้าคิว ${created} บัญชี (ข้าม ${skipped}: เข้าคิวแล้ว/ไม่มีงาน)`
    );
  } catch (e) {
    /** ไม่ตั้ง lastAutoEnqueueDate — รอบถัดไปลองใหม่จนกว่าจะสำเร็จ (ฝั่ง server กันซ้ำให้แล้ว) */
    console.error(`[post-worker] enqueue-daily ล้มเหลว จะลองใหม่: ${e.message || e}`);
  }
}
setInterval(autoEnqueueDaily, 60_000);
autoEnqueueDaily();
if (AUTO_POST_DAILY_ENABLED) {
  console.log(
    `[post-worker] รอบโพสต์อัตโนมัติทุกวันเวลา ${String(AUTO_POST_HOUR).padStart(2, '0')}:${String(AUTO_POST_MINUTE).padStart(2, '0')} (${AUTO_POST_TZ}) — ปิดด้วย AUTO_POST_DAILY_ENABLED=0`
  );
}

/**
 * อุ่นเครื่องบัญชีใหม่วันละรอบ (เจ้าของเคาะ 9 พ.ย. 2569) — แยกจากรอบโพสต์ 8:00
 * เครื่อง Windows ปิดรอบโพสต์ 8:00 ไว้ (AUTO_POST_DAILY_ENABLED=0) ถ้าผูกกันไว้ อุ่นเครื่องจะไม่เคยเข้าคิว
 * เครื่องที่รับงาน warmup เรียกเองวันละครั้งหลัง 08:00 · ฝั่งเซิร์ฟเวอร์กันซ้ำต่อวัน · ปิดด้วย AUTO_WARMUP_ENABLED=0
 */
const AUTO_WARMUP_ENABLED = WORKER_CAPABILITIES.includes('warmup')
  && String(process.env.AUTO_WARMUP_ENABLED ?? '1').trim() !== '0';
let lastWarmupEnqueueDate = '';

async function autoEnqueueWarmup() {
  if (!AUTO_WARMUP_ENABLED) return;
  const now = bangkokNow();
  if (now.date === lastWarmupEnqueueDate || now.minutes < 8 * 60) return;
  try {
    const out = await callApi('/api/worker/post/enqueue-warmup', {});
    lastWarmupEnqueueDate = now.date;
    const n = Array.isArray(out.created) ? out.created.length : 0;
    console.log(`[post-worker] อุ่นเครื่องบัญชีใหม่ ${now.date} — เข้าคิว ${n} บัญชี (เวลาสุ่ม 09:00–17:00)`);
  } catch (e) {
    console.error(`[post-worker] เข้าคิวอุ่นเครื่องไม่สำเร็จ จะลองใหม่: ${e.message || e}`);
  }
}
setInterval(autoEnqueueWarmup, 60_000);
autoEnqueueWarmup();

/**
 * เช็กกลุ่มของบัญชีวันละรอบ (เจ้าของ 19 พ.ย. 2569) — อ่านหน้า "กลุ่มของคุณ" แล้วกดเข้าร่วมกลุ่มที่ยังไม่เข้าไม่กี่กลุ่ม
 * รอบนี้เขียนฐานตรง จึงทำเฉพาะเครื่องที่มี DATABASE_URL · ปิดด้วย AUTO_GROUPCHECK_ENABLED=0
 */
const AUTO_GROUPCHECK_ENABLED = Boolean(localApi) && WORKER_CAPABILITIES.includes('groupcheck')
  && String(process.env.AUTO_GROUPCHECK_ENABLED ?? '1').trim() !== '0';
let lastGroupCheckEnqueueDate = '';

async function autoEnqueueGroupCheck() {
  if (!AUTO_GROUPCHECK_ENABLED) return;
  const now = bangkokNow();
  if (now.date === lastGroupCheckEnqueueDate || now.minutes < 8 * 60) return;
  try {
    const out = await callApi('/api/worker/post/enqueue-groupcheck', {});
    lastGroupCheckEnqueueDate = now.date;
    const n = Array.isArray(out.created) ? out.created.length : 0;
    console.log(`[post-worker] เช็กกลุ่มของบัญชี ${now.date} — เข้าคิว ${n} บัญชี (เวลาสุ่ม 09:00–17:00)`);
  } catch (e) {
    console.error(`[post-worker] เข้าคิวเช็กกลุ่มไม่สำเร็จ จะลองใหม่: ${e.message || e}`);
  }
}
setInterval(autoEnqueueGroupCheck, 60_000);
autoEnqueueGroupCheck();

// เครื่องที่ลงด้วยชุดติดตั้ง (WORKER_AUTO_UPDATE=1): ว่างแล้วมีโค้ดใหม่ = ดึงมาแล้วเปิดตัวเองใหม่ (autopost/server/auto-update.js)
require('../server/auto-update').startAutoUpdate({ label: 'post-worker', pull: true, isIdle: () => activeJobs === 0 });

setInterval(tick, INTERVAL_MS);
releaseOrphansOnce().then(() => tick());
