import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

// 15 ธ.ค. 2569: เจ้าของสั่งตั้งโควต้าโพสต์รายบัญชีจากหน้าจอ (เดิมตั้งได้แค่ทุกบัญชีพร้อมกัน)
test('edit dialog for a Facebook account has a per-account daily cap field', () => {
  const dialog = read('../web/components/ConnectorEditButton.tsx');
  assert.match(dialog, /name="dailyCap"/);
  assert.match(dialog, /max=\{dailyCapMax\}/);
  assert.match(dialog, /defaultValue=\{dailyCap \?\? undefined\}/);
  const page = read('../web/app/(app)/settings/connectors/page.tsx');
  // ค่าเริ่มในช่องต้องเป็นค่าที่ตั้งไว้ ไม่ใช่ค่าที่โพสต์ได้จริงวันนี้ (daily_cap ถูกลดตามช่วงเลี้ยง/หลังพัก)
  assert.match(page, /dailyCap=\{c\.daily_cap_setting \?\? null\}/);
});

test('saving the edit dialog writes daily_cap only for that account and only within 1..ceiling', () => {
  const actions = read('../web/lib/actions.ts');
  const reader = actions.slice(actions.indexOf('function readDailyCap'), actions.indexOf('export async function editConnectorAction'));
  assert.match(reader, /n >= 1 && n <= dailyCapCeiling\(\) \? n : undefined/);
  const edit = actions.slice(actions.indexOf('export async function editConnectorAction'), actions.indexOf('export async function returnToPostingAction'));
  assert.match(edit, /dailyCap: readDailyCap\(formData\.get\('dailyCap'\)\)/);
  const repo = read('../web/lib/repo.ts');
  const fn = repo.slice(repo.indexOf('export async function updateFacebookAccount'), repo.indexOf('if (c.department !== undefined)', repo.indexOf('export async function updateFacebookAccount')));
  assert.match(fn, /UPDATE \$\{AP\}\.users SET daily_cap=\$2, updated_at=now\(\) WHERE id=\$1/);
});
