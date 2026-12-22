import { getServerSession } from 'next-auth';
import { NextResponse } from 'next/server';
import { authOptions } from '@/lib/auth';
import { listCandidateJobMatches } from '@/lib/repo';
import { resumeZipResponse } from '@/lib/resume-zip';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * PDF เรซูเม่ของทุกคนในหน้าผู้สมัครของใบงานนี้ รวมเป็น zip เรียงตามหน้าจอ (ผ่านเกณฑ์ก่อน คะแนนมากก่อน)
 * เจ้าของ 22 ธ.ค. 2569 "ทำปุ่มโหลด Resume ทั้งหมดทีเดียว"
 */
export async function GET(req: Request, props: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await props.params;
  const session = await getServerSession(authOptions);
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (!/^[0-9a-f-]{36}$/i.test(taskId)) return NextResponse.json({ error: 'invalid id' }, { status: 400 });

  const rows = await listCandidateJobMatches(taskId);
  if (!rows.length) return NextResponse.json({ error: 'งานนี้ยังไม่มีผู้สมัคร' }, { status: 404 });
  return resumeZipResponse(rows.map((r) => r.id), new URL(req.url).searchParams.get('template'), { numbered: true });
}
