'use strict';

/**
 * อัปเดตโค้ดเอง สำหรับเครื่องที่ลงด้วยชุดติดตั้ง (scripts/autopost-kit · ตั้ง WORKER_AUTO_UPDATE=1 ให้เอง)
 * เจ้าของ 14 ธ.ค. 2569: ลง Autopost ให้ทุกคน "ถ้ามีอัปเดตทำไง" — ปุ่มอัปเดตโค้ดทุกเครื่องส่งถึงเฉพาะเครื่องที่เปิด Scrap
 * ทุก 30 นาทีตอนว่าง (ไม่มีงานค้าง):
 * - ตัวโพสต์ (pull: true): โค้ดบน GitHub ใหม่กว่า → ดึงมา (ลง package ใหม่ถ้าเปลี่ยน) → ปิดตัวเอง ตัวคุมเปิดใหม่ด้วยโค้ดใหม่
 * - ตัวเก็บคอมเมนต์ (pull: false): โค้ดบนเครื่องเปลี่ยนจากตอนเปิด → ปิดตัวเอง ตัววนของชุดติดตั้งเปิดใหม่
 * ไม่ตั้ง WORKER_AUTO_UPDATE=1 (RM009 / เครื่อง dev) = ไม่ทำอะไร · ไม่ใช้ git clean (.env / .auth อยู่ครบ)
 */
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function autoUpdateEnabled(env = process.env) {
  return String(env.WORKER_AUTO_UPDATE || '').trim() === '1';
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: REPO_ROOT, windowsHide: true, timeout: 10 * 60_000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')}: ${String(stderr || err.message).trim().slice(0, 300)}`));
      else resolve(String(stdout).trim());
    });
  });
}

function hashFile(p) {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
  } catch {
    return '';
  }
}

const localHead = () => run('git', ['rev-parse', 'HEAD']);
async function remoteHead() {
  const out = await run('git', ['ls-remote', 'origin', 'refs/heads/main']);
  return out.split(/\s+/)[0] || '';
}

async function pullLatest() {
  const lock = path.join(REPO_ROOT, 'autopost', 'package-lock.json');
  const before = hashFile(lock);
  await run('git', ['fetch', 'origin', 'main']);
  await run('git', ['reset', '--hard', 'origin/main']);
  if (hashFile(lock) !== before) {
    const win = process.platform === 'win32';
    await run(win ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund'], { cwd: path.join(REPO_ROOT, 'autopost'), shell: win });
  }
  return localHead();
}

/**
 * @param {{ label: string, isIdle: () => boolean, pull: boolean, everyMs?: number, env?: NodeJS.ProcessEnv, exit?: (code: number) => void }} o
 */
function startAutoUpdate({ label, isIdle, pull, everyMs = 30 * 60_000, env = process.env, exit = (c) => process.exit(c) }) {
  if (!autoUpdateEnabled(env)) return null;
  let startedAt = '';
  localHead().then((h) => { startedAt = h; }).catch(() => {});
  let checking = false;
  console.log(`[${label}] อัปเดตโค้ดเอง: เช็กทุก ${Math.round(everyMs / 60_000)} นาทีตอนว่าง`);
  const timer = setInterval(async () => {
    if (checking || !isIdle()) return;
    checking = true;
    try {
      const local = await localHead();
      if (pull) {
        const remote = await remoteHead();
        if (remote && remote !== local) {
          console.log(`[${label}] มีโค้ดใหม่ ${local.slice(0, 7)} → ${remote.slice(0, 7)} กำลังดึง`);
          const now = await pullLatest();
          console.log(`[${label}] ได้โค้ด ${now.slice(0, 7)} แล้ว ปิดเพื่อเปิดใหม่`);
          exit(0);
        }
      } else if (startedAt && local !== startedAt) {
        console.log(`[${label}] โค้ดบนเครื่องเปลี่ยน ${startedAt.slice(0, 7)} → ${local.slice(0, 7)} ปิดเพื่อเปิดใหม่`);
        exit(0);
      }
    } catch (e) {
      console.warn(`[${label}] เช็กอัปเดตไม่สำเร็จ จะลองรอบหน้า: ${e.message || e}`);
    } finally {
      checking = false;
    }
  }, everyMs);
  timer.unref?.();
  return timer;
}

module.exports = { autoUpdateEnabled, startAutoUpdate, pullLatest };
