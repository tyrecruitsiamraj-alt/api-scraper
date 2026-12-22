import { getServerSession } from 'next-auth';
import { NextResponse } from 'next/server';
import { authOptions } from '@/lib/auth';
import { batchCandidateIds } from '@/lib/resume-uploads';
import { resumeZipResponse } from '@/lib/resume-zip';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** PDF เรซูเม่ของทุกคนที่บันทึกจากรอบอัปโหลดนี้ รวมเป็น zip */
export async function GET(req: Request, props: { params: Promise<{ batchId: string }> }) {
  const { batchId } = await props.params;
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!/^[0-9a-f-]{36}$/i.test(batchId)) return NextResponse.json({ error: 'invalid id' }, { status: 400 });

  const ids = await batchCandidateIds(batchId);
  if (!ids.length) return NextResponse.json({ error: 'รอบนี้ยังไม่มีผู้สมัครที่บันทึกแล้ว' }, { status: 404 });
  return resumeZipResponse(ids, new URL(req.url).searchParams.get('template'));
}
