import 'server-only';
import { q } from './db';

/**
 * รายชื่อเพจ Facebook ของบริษัท (ตั้งค่า → เพจ Facebook · เจ้าของสั่งผ่านห้อง Jarvis 21 ธ.ค. 2569)
 * Jarvis อ่านตารางนี้ตรง (แบบเดียวกับตาราง groups) ให้พนักงานเลือกเพจตอนสร้างลิงก์ช่องทาง "Facebook Page"
 * เลิกใช้ = active false ซ่อนจากรายชื่อ ห้ามลบแถว เพราะลิงก์เก่าใน Jarvis อ้างชื่อเพจอยู่
 */

const AP_SCHEMA = process.env.AUTOPOST_SCHEMA || 'so_autopost_apiscraper';
if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(AP_SCHEMA)) throw new Error(`AUTOPOST_SCHEMA ไม่ถูกต้อง: ${AP_SCHEMA}`);
const PAGES = `"${AP_SCHEMA}".fb_pages`;

export type FbPage = {
  page_id: string;
  name: string;
  /** ธุรกิจที่ใช้เพจนี้ (LBD/LBA/LM) — เพจหนึ่งใช้ได้หลายธุรกิจ */
  departments: string[];
  active: boolean;
  updated_at: string;
};

let ensured = false;
async function ensureTable() {
  if (ensured) return;
  // ตารางใหม่ ไม่แตะตารางเดิม · สร้างบนฐานจริงไว้ก่อนขึ้นเว็บแล้ว ตรงนี้กันเครื่องที่ยังไม่มี
  await q(`
    CREATE TABLE IF NOT EXISTS ${PAGES} (
      page_id     varchar(30) PRIMARY KEY CHECK (page_id ~ '^[0-9]{5,25}$'),
      name        text NOT NULL CHECK (btrim(name) <> ''),
      departments text[] NOT NULL CHECK (cardinality(departments) > 0),
      active      boolean NOT NULL DEFAULT true,
      added_by    text,
      updated_by  text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now()
    )`);
  ensured = true;
}

/** ทุกเพจ ใช้อยู่ก่อน แล้วเรียงชื่อ */
export async function listFbPages(): Promise<FbPage[]> {
  await ensureTable();
  return q<FbPage>(
    `SELECT page_id, name, departments, active, updated_at::text
       FROM ${PAGES}
      ORDER BY active DESC, name`,
  );
}

/** เพิ่มเพจ · เลขเพจซ้ำ = ไม่เพิ่ม คืนเพจเดิมให้บอกคน */
export async function addFbPage(input: { pageId: string; name: string; departments: string[]; by: string | null }) {
  await ensureTable();
  const added = await q<{ page_id: string }>(
    `INSERT INTO ${PAGES} (page_id, name, departments, added_by, updated_by)
     VALUES ($1, $2, $3::text[], $4, $4)
     ON CONFLICT (page_id) DO NOTHING
     RETURNING page_id`,
    [input.pageId, input.name, input.departments, input.by],
  );
  if (added.length) return { added: true as const };
  const [existing] = await q<FbPage>(`SELECT page_id, name, departments, active, updated_at::text FROM ${PAGES} WHERE page_id = $1`, [input.pageId]);
  return { added: false as const, existing };
}

export async function renameFbPage(pageId: string, name: string, by: string | null) {
  await ensureTable();
  await q(`UPDATE ${PAGES} SET name = $2, updated_by = $3, updated_at = now() WHERE page_id = $1`, [pageId, name, by]);
}

export async function setFbPageDepartments(pageId: string, departments: string[], by: string | null) {
  await ensureTable();
  await q(`UPDATE ${PAGES} SET departments = $2::text[], updated_by = $3, updated_at = now() WHERE page_id = $1`, [pageId, departments, by]);
}

export async function setFbPageActive(pageId: string, active: boolean, by: string | null) {
  await ensureTable();
  await q(`UPDATE ${PAGES} SET active = $2, updated_by = $3, updated_at = now() WHERE page_id = $1`, [pageId, active, by]);
}
