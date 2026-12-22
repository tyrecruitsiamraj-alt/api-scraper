import 'server-only';
import { timingSafeEqual } from 'node:crypto';
import { q } from '@/lib/db';

/**
 * คอมเมนต์ใต้โพสต์งานของทุกบัญชี → กล่องรวมแชท SO Hub (บอท bot-lbd บน Cloudflare)
 * บอทมาดึงเองทุก 15 นาที (ตัวตั้งเวลาเดิมของบอท) ส่ง ?after=<เวลาล่าสุดที่บอทเห็น>
 * เจ้าของ 22 ธ.ค. 2569: "พอคนทักมาก็เอาแชทมารวมไว้ที่เดียว · เม้นก็รวมไว้ที่เดียว"
 *
 * แถวหนึ่งคืนเมื่อเจอคอมเมนต์ใหม่ หรือเมื่อเราเพิ่งตอบใต้คอมเมนต์นั้น (บอทจดว่าตอบแล้วในแชท)
 * บอทกันซ้ำด้วย key เอง ส่งซ้ำได้ปลอดภัย
 */

export const SOHUB_PAGE_LIMIT = 200;

/** บอทส่ง key ใน header x-api-key — ตรงกับ SOHUB_PULL_KEY บน Vercel */
export function sohubKeyMatches(req: Request): boolean {
  const expected = process.env.SOHUB_PULL_KEY?.trim();
  if (!expected) return false;
  const given = (req.headers.get('x-api-key') || '').trim();
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type SohubComment = {
  key: string;
  name: string | null;
  text: string | null;
  phone: string | null;
  kind: string | null;
  group: string | null;
  job: string | null;
  request_no: string | null;
  account: string | null;
  post_url: string | null;
  comment_url: string | null;
  profile_url: string | null;
  at: string;
  reply_text: string | null;
  replied_at: string | null;
  /** เวลาที่ใช้เลื่อนตัวชี้ของบอท = ค่าที่ใหม่กว่าระหว่างเจอคอมเมนต์กับตอบ */
  cursor: string;
};

export async function listCommentsForSohub(after: Date, limit = SOHUB_PAGE_LIMIT): Promise<SohubComment[]> {
  const n = Math.max(1, Math.min(SOHUB_PAGE_LIMIT, Math.floor(limit)));
  return q<SohubComment>(
    `SELECT cl.comment_key AS key,
            NULLIF(cl.commenter_name, '') AS name,
            NULLIF(cl.comment_text, '') AS text,
            cl.phone, cl.kind,
            NULLIF(pl.group_name, '') AS "group",
            NULLIF(pl.job_title, '') AS job,
            cl.request_no,
            COALESCE(NULLIF(u.name, ''), NULLIF(pl.poster_name, '')) AS account,
            cl.post_link AS post_url, cl.comment_url, cl.commenter_profile_url AS profile_url,
            to_char(cl.first_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
            CASE WHEN cl.replied_at IS NOT NULL THEN cl.reply_text END AS reply_text,
            to_char(cl.replied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS replied_at,
            to_char(GREATEST(cl.first_seen_at, COALESCE(cl.replied_at, cl.first_seen_at)) AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cursor
       FROM so_autopost_apiscraper.comment_leads cl
       LEFT JOIN so_autopost_apiscraper.post_logs pl ON pl.id = cl.post_log_id
       LEFT JOIN so_autopost_apiscraper.users u ON u.id = cl.user_id
      WHERE cl.kind IS DISTINCT FROM 'abusive'
        AND GREATEST(cl.first_seen_at, COALESCE(cl.replied_at, cl.first_seen_at)) > $1
      ORDER BY GREATEST(cl.first_seen_at, COALESCE(cl.replied_at, cl.first_seen_at)), cl.id
      LIMIT $2`,
    [after.toISOString(), n],
  );
}
