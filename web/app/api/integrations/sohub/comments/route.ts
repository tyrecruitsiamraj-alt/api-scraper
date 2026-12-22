import { NextResponse } from 'next/server';
import { listCommentsForSohub, sohubKeyMatches, SOHUB_PAGE_LIMIT } from '@/lib/sohub-comments';

export const dynamic = 'force-dynamic';

/**
 * GET /api/integrations/sohub/comments?after=<ISO>&limit=200 · header x-api-key
 * บอท SO Hub ดึงคอมเมนต์ใต้โพสต์งานไปรวมในกล่องแชท (ดู lib/sohub-comments.ts)
 */
export async function GET(req: Request) {
  if (!sohubKeyMatches(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const sp = new URL(req.url).searchParams;
  const after = new Date(sp.get('after') || '');
  if (!Number.isFinite(after.getTime())) {
    return NextResponse.json({ error: 'after ต้องเป็นเวลา ISO' }, { status: 400 });
  }
  const limit = Number(sp.get('limit') || SOHUB_PAGE_LIMIT);
  try {
    const items = await listCommentsForSohub(after, Number.isFinite(limit) ? limit : SOHUB_PAGE_LIMIT);
    return NextResponse.json(
      { items, next: items.length ? items[items.length - 1].cursor : after.toISOString(), more: items.length >= Math.min(limit, SOHUB_PAGE_LIMIT) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message || 'sohub_comments_failed' }, { status: 500 });
  }
}
