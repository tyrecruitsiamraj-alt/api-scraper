'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from './auth';
import { BUSINESS_UNITS } from './business-units';
import { addFbPage, renameFbPage, setFbPageActive, setFbPageDepartments } from './fb-pages';
import { fbPageDepartments, fbPageInput } from '../../src/core/fb-page-id.js';

const PATH = '/settings/pages';
const UNITS = BUSINESS_UNITS.map((u) => u.code as string);

/** ข้อความที่คนแก้เองได้ ขึ้นเป็นกล่องบนหน้า ไม่ throw (production กลายเป็นจอ Application error) */
const back = (notice: string, ok = false): never =>
  redirect(`${PATH}?notice=${encodeURIComponent(notice)}${ok ? '&ok=1' : ''}`);

async function who() {
  const session = await getServerSession(authOptions);
  if (!session) throw new Error('unauthorized');
  return session.user?.email ?? session.user?.name ?? null;
}

const pageIdOf = (formData: FormData) => {
  const id = String(formData.get('pageId') ?? '').trim();
  if (!/^\d{5,25}$/.test(id)) throw new Error('ไม่พบเพจ');
  return id;
};

export async function addFbPageAction(formData: FormData) {
  const by = await who();
  const input = fbPageInput(
    { page: formData.get('page'), name: formData.get('name'), departments: formData.getAll('department') },
    UNITS,
  );
  if (input.error !== undefined) back(input.error);
  const { pageId, name, departments } = input as { pageId: string; name: string; departments: string[] };
  const result = await addFbPage({ pageId, name, departments, by });
  revalidatePath(PATH);
  if (!result.added) {
    const e = result.existing;
    back(e
      ? `เลขเพจ ${pageId} มีอยู่แล้ว ชื่อ "${e.name}" (${e.departments.join(', ')}${e.active ? '' : ' · เลิกใช้อยู่ กด "ใช้อีกครั้ง" ที่แถวนั้น'})`
      : `เลขเพจ ${pageId} มีอยู่แล้ว`);
  }
  back(`เพิ่มเพจ "${name}" (${departments.join(', ')}) แล้ว`, true);
}

export async function renameFbPageAction(formData: FormData) {
  const by = await who();
  const pageId = pageIdOf(formData);
  const name = String(formData.get('name') ?? '').replace(/\s+/g, ' ').trim();
  if (!name) back('ชื่อเพจว่างไม่ได้');
  if (name.length > 200) back('ชื่อเพจยาวเกิน 200 ตัวอักษร');
  await renameFbPage(pageId, name, by);
  revalidatePath(PATH);
}

export async function setFbPageDepartmentsAction(formData: FormData) {
  const by = await who();
  const pageId = pageIdOf(formData);
  const picked = fbPageDepartments(formData.getAll('department'), UNITS);
  if (picked.error !== undefined) back(picked.error);
  await setFbPageDepartments(pageId, picked.departments as string[], by);
  revalidatePath(PATH);
}

export async function setFbPageActiveAction(formData: FormData) {
  const by = await who();
  const pageId = pageIdOf(formData);
  await setFbPageActive(pageId, String(formData.get('active') ?? '') === 'true', by);
  revalidatePath(PATH);
}
