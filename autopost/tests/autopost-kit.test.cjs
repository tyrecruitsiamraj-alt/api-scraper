const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { autoUpdateEnabled, startAutoUpdate } = require('../server/auto-update');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// เจ้าของ 14 ธ.ค. 2569: "ทำตัวติดตั้งแบบง่ายให้หน่อย" + "ถ้ามีอัปเดตทำไง"
test('อัปเดตเองทำเฉพาะเครื่องที่ลงด้วยชุดติดตั้ง (WORKER_AUTO_UPDATE=1) · RM009 / เครื่อง dev ไม่แตะ', () => {
  assert.equal(autoUpdateEnabled({}), false);
  assert.equal(autoUpdateEnabled({ WORKER_AUTO_UPDATE: '0' }), false);
  assert.equal(autoUpdateEnabled({ WORKER_AUTO_UPDATE: '1' }), true);
  let exited = false;
  assert.equal(startAutoUpdate({ label: 't', pull: true, isIdle: () => true, env: {}, exit: () => { exited = true; } }), null);
  assert.equal(exited, false);
  const src = read('autopost/server/auto-update.js');
  assert.doesNotMatch(src, /'clean'/, 'ห้าม git clean — .env / .auth ต้องอยู่');
  assert.match(src, /if \(checking \|\| !isIdle\(\)\) return;/, 'มีงานค้าง = ไม่ปิดตัวเอง');
  assert.match(read('autopost/scripts/post-remote-worker.js'), /startAutoUpdate\(\{ label: 'post-worker', pull: true, isIdle: \(\) => activeJobs === 0 \}\)/);
  assert.match(read('autopost/scripts/collect-remote-worker.js'), /startAutoUpdate\(\{ label: 'collect-worker', pull: false, isIdle: \(\) => activeJobs === 0 && !autoCollectRunning \}\)/);
});

test('ชุดติดตั้ง: ไม่ยกชื่อเครื่อง RM009 ไป · รอบประจำวันตั้งจาก RM009 ที่เดียว · ชื่อเครื่องใหม่ = ชื่อคอม', () => {
  const kit = read('scripts/autopost-kit/make-kit.ps1');
  assert.match(kit, /\$machineOnly = @\('WORKER_NAME', 'WORKER_AUTO_UPDATE', 'AUTO_POST_DAILY_ENABLED', 'AUTO_WARMUP_ENABLED', 'AUTO_GROUPCHECK_ENABLED', 'AUTO_COLLECT_ENABLED'\)/);
  for (const k of ['AUTO_POST_DAILY_ENABLED', 'AUTO_WARMUP_ENABLED', 'AUTO_GROUPCHECK_ENABLED', 'AUTO_COLLECT_ENABLED']) {
    assert.match(kit, new RegExp(`\\$lines\\.Add\\('${k}=0'\\)`));
  }
  assert.match(kit, /'AUTOPOST_CREDENTIAL_KEY', 'APP_ENCRYPTION_KEY'/, 'กุญแจถอดรหัสผ่านต้องไปด้วย');
  const install = read('scripts/autopost-kit/install.ps1');
  assert.match(install, /Where-Object \{ \$_ -notmatch '\^\\s\*\(WORKER_NAME\|WORKER_AUTO_UPDATE\)\\s\*=' \}/);
  assert.match(install, /"WORKER_NAME=\$name", 'WORKER_AUTO_UPDATE=1'/);
  assert.match(install, /\$name = \$env:COMPUTERNAME/);
  assert.match(install, /\$lines = @\(/, "บรรทัดเดียวต้องยังเป็น array");
  // ไฟล์ .ps1 ต้องเป็น UTF-8 มี BOM ไม่งั้นไทยเพี้ยนบน Windows PowerShell 5
  for (const f of ['scripts/autopost-kit/make-kit.ps1', 'scripts/autopost-kit/install.ps1']) {
    assert.equal(fs.readFileSync(path.join(ROOT, f))[0], 0xef, f);
  }
  // .bat / .cmd เป็น ASCII ล้วน และขึ้นบรรทัดแบบ Windows
  for (const f of ['ทำชุดติดตั้ง-Autopost.bat', 'scripts/autopost-kit/ติดตั้ง-Autopost.bat', 'scripts/autopost-kit/start-autopost.cmd', 'scripts/autopost-kit/run-worker.cmd']) {
    const buf = fs.readFileSync(path.join(ROOT, f));
    assert.ok([...buf].every((b) => b < 0x80), `${f} ต้องเป็น ASCII`);
    assert.match(buf.toString(), /\r\n/, f);
  }
  const start = read('scripts/autopost-kit/start-autopost.cmd');
  assert.match(start, /taskkill \/fi "WINDOWTITLE eq SO Autopost\*"/, 'เปิดซ้ำ = ปิดตัวเดิมก่อน ไม่ให้มี 2 ชุด');
});

// เจ้าของ 14 ธ.ค. 2569: "บัญชีที่ผูกเครื่องใครเครื่องมันก็จะเลี้ยงของใครของมันเองใช่ปะ" — งานโพสต์/เลี้ยง/เข้ากลุ่มผูกเครื่องอยู่แล้ว
// แต่งานเก็บคอมเมนต์เครื่องไหนก็หยิบได้ = ลงหลายเครื่องแล้วบัญชีจะถูกเปิดข้ามเครื่อง
test('งานเก็บคอมเมนต์: บัญชีผูกเครื่องไว้ ให้เครื่องนั้นหยิบเท่านั้น · worker รุ่นเก่าไม่ส่งชื่อ = เหมือนเดิม', () => {
  const db = read('autopost/server/db.js');
  const fn = db.slice(db.indexOf('async function claimNextCollectRunJob'), db.indexOf('RETURNING q.*', db.indexOf('async function claimNextCollectRunJob')) + 40);
  assert.match(fn, /AND \(\$3::text IS NULL OR NOT EXISTS \(\n\s+SELECT 1 FROM users u\n\s+WHERE u\.id = c\.user_id AND NULLIF\(TRIM\(u\.preferred_worker\), ''\) IS NOT NULL AND u\.preferred_worker <> \$3::text/);
  assert.match(db, /\[wid, rid, wname\]/);
  assert.match(read('autopost/server/worker-local-api.js'), /claimNextCollectRunJob\(wid, runId, body\?\.worker_name \|\| null\)/);
  assert.match(read('autopost/server/index.js'), /claimNextCollectRunJob\(workerId, runId, String\(req\.body\?\.worker_name \|\| ''\)\.trim\(\) \|\| null\)/);
  const w = read('autopost/scripts/collect-remote-worker.js');
  assert.match(w, /const workerName = String\(process\.env\.WORKER_NAME \|\| os\.hostname\(\)\)\.trim\(\);/);
  assert.match(w, /\{ worker_id: workerId, worker_name: workerName \}/);
  // งานโพสต์ / เลี้ยงบัญชี / เข้ากลุ่ม ใช้คิวเดียวกัน ผูกเครื่องทุกโหมด
  assert.match(db, /ELSE \(u\.preferred_worker IS NULL OR TRIM\(u\.preferred_worker\) = '' OR u\.preferred_worker = \$3\)/);
});
