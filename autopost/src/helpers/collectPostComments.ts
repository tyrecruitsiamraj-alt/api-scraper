import type { Page } from '@playwright/test';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const postEngagement = require('../../server/post-engagement') as {
  commentSummaryCount: (text: unknown) => number;
  commentTotal: (captured: number, summary: number) => number;
};

/** รอโดยไม่ throw เมื่อแท็บ/Browser ถูกปิดระหว่างเก็บ Comment (กันหยุดทั้งงาน 142 โพสต์) */
/** คอมเมนต์ 1 รายการที่อ่านจากหน้าโพสต์ (aria ใช้หาคอมเมนต์เดิมตอนตอบกลับ) */
export type ScrapedComment = { aria: string; name: string; text: string; commentUrl: string | null; profileUrl: string | null };

export async function safePageWait(page: Page, ms: number): Promise<void> {
  if (page.isClosed()) return;
  try {
    await page.waitForTimeout(ms);
  } catch {
    /* Target closed */
  }
}

/** ดึงเบอร์ไทยจากข้อความ (รูปแบบหลากหลาย) */
export function extractPhonesFromText(text: string): string[] {
  const raw = String(text || '');
  const found = new Set<string>();
  const patterns: RegExp[] = [
    /0[689]\d[\s.-]?\d{3}[\s.-]?\d{4}/g,
    /0[689]\d{8}/g,
    /\+66[\s.-]?[689]\d[\s.-]?\d{3}[\s.-]?\d{4}/g,
    /66[\s.-]?[689]\d[\s.-]?\d{3}[\s.-]?\d{4}/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    const r = new RegExp(re.source, re.flags);
    while ((m = r.exec(raw)) !== null) {
      let d = m[0].replace(/\D/g, '');
      if (d.startsWith('66') && d.length >= 11) d = '0' + d.slice(2);
      if (d.length === 9 && d.startsWith('9')) d = '0' + d;
      if (d.length >= 9 && d.length <= 10 && d.startsWith('0')) found.add(d);
    }
  }
  return [...found];
}

/** แปลงเบอร์เป็นตัวเลขล้วนรูปแบบไทย 0XXXXXXXXX เพื่อใช้เทียบซ้ำ */
export function normalizeThaiPhoneDigits(phone: string): string | null {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('66') && d.length >= 11) d = '0' + d.slice(2);
  if (d.length === 9 && d.startsWith('9')) d = '0' + d;
  if (d.length < 9 || d.length > 10) return null;
  if (!d.startsWith('0')) return null;
  return d;
}

export function buildExcludedPhoneSet(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  const text = String(raw || '');
  // 1) Extract phone-like patterns from full text first, so "+66 8x xxxx xxxx" survives spaces.
  extractPhonesFromText(text)
    .map((x) => normalizeThaiPhoneDigits(x))
    .filter((x): x is string => !!x)
    .forEach((x) => out.add(x));
  // 2) Fallback token split for tightly formatted values.
  text
    .split(/[\s,;|]+/)
    .map((x) => normalizeThaiPhoneDigits(x))
    .filter((x): x is string => !!x)
    .forEach((x) => out.add(x));
  return out;
}

export function filterPhonesForCollect(
  phones: string[],
  opts: { excluded: Set<string>; seenToday: Set<string> }
): string[] {
  const kept: string[] = [];
  for (const p of phones) {
    const n = normalizeThaiPhoneDigits(p);
    if (!n) continue;
    if (opts.excluded.has(n)) continue;
    if (opts.seenToday.has(n)) continue;
    opts.seenToday.add(n);
    kept.push(n);
  }
  return kept;
}

type PhoneHit = {
  postLogId: string;
  jobId: string;
  createdAtMs: number;
  phone: string;
};

/**
 * ถ้าเบอร์ซ้ำในชุดที่เลือกเก็บ ให้คงไว้เฉพาะ "โพสต์ล่าสุด"
 * เพื่อตัดซ้ำข้ามงาน/ข้ามโพสต์ในรอบเดียวกัน
 */
export function keepLatestPhonePerSelection(hits: PhoneHit[]): Map<string, string[]> {
  const winnerByPhone = new Map<string, PhoneHit>();
  for (const h of hits) {
    const phone = normalizeThaiPhoneDigits(h.phone);
    if (!phone) continue;
    const cur = winnerByPhone.get(phone);
    if (!cur) {
      winnerByPhone.set(phone, { ...h, phone });
      continue;
    }
    // เลือกโพสต์ที่ใหม่กว่า; ถ้าเวลาเท่ากันให้ preference งานเดียวกันก่อน
    if (h.createdAtMs > cur.createdAtMs || (h.createdAtMs === cur.createdAtMs && h.jobId && h.jobId === cur.jobId)) {
      winnerByPhone.set(phone, { ...h, phone });
    }
  }
  const out = new Map<string, string[]>();
  for (const [phone, owner] of winnerByPhone.entries()) {
    const arr = out.get(owner.postLogId) || [];
    arr.push(phone);
    out.set(owner.postLogId, arr);
  }
  return out;
}

/** คลิก See more / ดูเพิ่มเติม ในโพสต์และในคอมเมนต์ — กันตัด caption/คอมเมนต์ทิ้ง */
async function expandTruncatedFacebookContent(page: Page) {
  const nameRe = /See more|See More|ดูเพิ่มเติม|แสดงเพิ่มเติม|แสดงต่อ|Read more|View more text/i;
  for (let i = 0; i < 10; i++) {
    if (page.isClosed()) return;
    const btn = page.getByRole('button', { name: nameRe }).first();
    if (await btn.isVisible({ timeout: 450 }).catch(() => false)) {
      await btn.click({ timeout: 2500 }).catch(() => {});
      await safePageWait(page, 450);
    } else {
      break;
    }
  }
}

function normalizedPhoneSetFromText(text: string): Set<string> {
  const s = new Set<string>();
  for (const p of extractPhonesFromText(text)) {
    const n = normalizeThaiPhoneDigits(p);
    if (n) s.add(n);
  }
  return s;
}

/**
 * เปิดลิงก์โพสต์ ขยาย/เลื่อน comment แล้วรวมข้อความจาก article
 */
/**
 * อ่านจำนวน reactions (ไลก์รวมทุกแบบ) + shares ของโพสต์ — best-effort.
 * FB เปลี่ยน markup บ่อย จึงจับจากหลายทาง (aria-label + ข้อความ) และคืน 0 ถ้าไม่เจอ
 * (ไม่ throw — การเก็บคอมเมนต์/เบอร์เดิมต้องไม่พังเพราะอ่านตัวเลขนี้ไม่ได้).
 */
async function readReactionsAndShares(page: Page): Promise<{ reactions: number; shares: number; labels: string[] }> {
  try {
    return await page.evaluate(() => {
      const thaiNum = (s: string): number => {
        const m = String(s).match(/([\d.,]+)\s*([KMกพลพันหมื่นแสนล้าน]*)/i);
        if (!m) return 0;
        let n = parseFloat(m[1].replace(/,/g, '')) || 0;
        const u = (m[2] || '').toLowerCase();
        if (u.includes('k') || u.includes('พัน')) n *= 1e3;
        else if (u.includes('m') || u.includes('ล้าน')) n *= 1e6;
        else if (u.includes('หมื่น')) n *= 1e4;
        else if (u.includes('แสน')) n *= 1e5;
        return Math.round(n);
      };
      const COMMENT_SCOPE =
        '[aria-label^="ความคิดเห็นจาก"], [aria-label^="ความคิดเห็นโดย"], [aria-label^="Comment by" i], [aria-label^="Comment from" i]';
      // อ่านเฉพาะในโพสต์ (ไม่เอาไลก์ของคอมเมนต์ หรือของโพสต์อื่นบนหน้า)
      // ลิงก์โพสต์เปิดเป็นหน้าต่างซ้อนบนฟีดกลุ่ม — กล่องโพสต์แรกของหน้าอาจเป็นโพสต์อื่นในฟีดด้านหลัง
      // จึงอ่านในหน้าต่างโพสต์ก่อน (dialog ที่มีช่องเขียนความคิดเห็น) ถ้าไม่มีค่อยใช้กล่องโพสต์แรก
      const postDialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((d) =>
        d.querySelector('[aria-label*="ความคิดเห็น"], [aria-label*="comment" i]')
      ) as HTMLElement | undefined;
      const root =
        postDialog ||
        (document.querySelector('[role="article"]') as HTMLElement | null) ||
        document.body;
      const REACT_WORD = /ความรู้สึก|ถูกใจ|รักเลย|ห่วงใย|ฮ่า|ว้าว|เศร้า|โกรธ|reaction|likes?\b|love|care|haha|wow|sad|angry/i;
      const labels: string[] = [];
      const counts: number[] = [];
      const byType = new Map<string, number>();
      root.querySelectorAll('[aria-label]').forEach((el) => {
        if (el.closest(COMMENT_SCOPE)) return;
        const lab = (el.getAttribute('aria-label') || '').trim();
        if (!REACT_WORD.test(lab)) return;
        // เก็บรูปแบบไว้ไล่ปัญหา (ตัวเลขกับคำของหน้าเว็บเก็บไว้ ชื่อคนปิดเป็น ·)
        if (labels.length < 12) {
          labels.push(lab.split(/\s+/).slice(0, 12).map((w) => (/\d|ความรู้สึก|ถูกใจ|คน|อื่น|ทั้งหมด|reaction|like|other|and|และ|:/i.test(w) ? w : '·')).join(' '));
        }
        // ปุ่ม "ถูกใจ" เฉย ๆ ไม่มีตัวเลข — นับเฉพาะป้ายที่มีจำนวน
        // Facebook แยกจำนวนตามชนิด เช่น "ถูกใจ: 3 คน", "รักเลย: 3 คน" → ต้องรวมทุกชนิด (ชนิดละครั้ง)
        const typed = lab.match(/^([^:]{1,20}):\s*([\d.,]+\s*[KMพันหมื่นแสนล้าน]*)\s*(?:คน|people|person)?$/i);
        if (typed) byType.set(typed[1].trim().toLowerCase(), thaiNum(typed[2]));
        else if (/\d/.test(lab)) counts.push(thaiNum(lab));
      });
      if (byType.size) counts.push([...byType.values()].reduce((sum, n) => sum + n, 0));
      // ข้อความสรุปใต้โพสต์ เช่น "ความรู้สึกทั้งหมด:\n6" / "All reactions:\n6"
      const rootText = root.innerText || '';
      const summary = rootText.match(/(?:ความรู้สึกทั้งหมด|All reactions)\s*:?\s*([\d.,]+\s*[KMพันหมื่นแสนล้าน]*)/i);
      if (summary) counts.push(thaiNum(summary[1]));
      const reactions = counts.length ? Math.max(...counts) : 0;
      // shares: "N shares" / "แชร์ N ครั้ง" / "N การแชร์" (ไม่นับ "ครั้ง" ลอย ๆ)
      const sm =
        rootText.match(/([\d.,]+\s*[KMพัน]*)\s*(?:shares?|การแชร์)/i) || rootText.match(/แชร์\s*([\d.,]+\s*[KMพัน]*)\s*ครั้ง/i);
      const shares = sm ? thaiNum(sm[1]) : 0;
      return { reactions: reactions || 0, shares: shares || 0, labels };
    });
  } catch {
    return { reactions: 0, shares: 0, labels: [] };
  }
}

export async function scrapeCommentsAndPhones(
  page: Page,
  postUrl: string,
  opts?: { excludeAuthorNames?: string[] }
): Promise<{
  phones: string[];
  commentCount: number;
  postBodyPhones: string[];
  reactions: number;
  shares: number;
  comments: ScrapedComment[];
  diag: { articles: number; labels: string[]; summary: string | null; commentLinks: number };
}> {
  if (page.isClosed()) {
    throw new Error('Target page, context or browser has been closed');
  }
  try {
    await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  } catch (e) {
    if (page.isClosed()) {
      throw new Error('Target page, context or browser has been closed');
    }
    throw e;
  }
  if (page.isClosed()) {
    throw new Error('Target page, context or browser has been closed');
  }
  await safePageWait(page, 2000);
  const firstArticle = page.locator('[role="article"]').first();
  await firstArticle.waitFor({ state: 'visible', timeout: 45_000 }).catch(() => {});
  await expandTruncatedFacebookContent(page);

  for (let round = 0; round < 20; round++) {
    if (page.isClosed()) break;
    const moreRe = new RegExp(
      [
        'View more comments',
        'more comments',
        'See more comments',
        'Previous comments',
        'View previous comments',
        'ความคิดเห็นเพิ่ม',
        'ความคิดเห็นเพิ่มเติม',
        'แสดงความคิดเห็น',
        'ดูความคิดเห็น',
        'ความคิดเห็นก่อนหน้า',
        'ดูเพิ่มเติม',
        'See more',
      ].join('|'),
      'i'
    );
    const moreSelectors = [
      page.getByRole('button', { name: /View more comments|more comments|See more|Previous comments/i }),
      page.getByRole('link', { name: moreRe }),
      page.getByText(moreRe).first(),
    ];
    let clicked = false;
    for (const loc of moreSelectors) {
      const el = loc.first();
      if (await el.isVisible({ timeout: 600 }).catch(() => false)) {
        await el.click({ timeout: 2500 }).catch(() => {});
        clicked = true;
        await safePageWait(page, 1200);
        break;
      }
    }
    if (page.isClosed()) break;
    await page.mouse.wheel(0, 900).catch(() => {});
    await safePageWait(page, 400);
    if (!clicked && round > 8) break;
  }

  if (page.isClosed()) {
    throw new Error('Target page, context or browser has been closed');
  }

  const articles = page.locator('[role="article"]');
  const n = await articles.count();
  const maxN = Math.min(Math.max(n, 0), 200);
  const postBodyText = maxN > 0 ? await articles.nth(0).innerText().catch(() => '') : '';
  const excludedNames = new Set(
    (Array.isArray(opts?.excludeAuthorNames) ? opts.excludeAuthorNames : [])
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean)
  );

  type CollectDiag = { articles: number; labels: string[]; summary: string | null; commentLinks: number };
  type EvalOut = { commentBlocks: string[]; captionExclusionText: string; comments: ScrapedComment[]; diag: CollectDiag };
  const evaluated = await page
    .evaluate((names) => {
      const excluded = new Set((Array.isArray(names) ? names : []).map((x) => String(x || '').trim().toLowerCase()));
      const out: string[] = [];
      const seen = new Set<string>();

      const insideCommentThread = (el: Element | null) =>
        !!el?.closest(
          '[aria-label*="Comment by" i], [aria-label*="Comment from" i], [aria-label*="ความคิดเห็นโดย" i], [aria-label*="ความคิดเห็นของ" i], [aria-label*="ความคิดเห็นจาก" i], [aria-label*="การตอบกลับจาก" i], [aria-label*="Commenter" i]'
        );

      const pushBlock = (raw: string) => {
        const text = String(raw || '').trim();
        if (text.length < 2) return;
        const first = text.split('\n').map((s) => s.trim()).find(Boolean) || '';
        if (first && excluded.has(first.toLowerCase())) return;
        const key = text.slice(0, 240);
        if (seen.has(key)) return;
        seen.add(key);
        out.push(text);
      };

      // อ่านเฉพาะในหน้าต่างโพสต์ (ถ้ามี) ไม่ให้ไปเก็บคอมเมนต์ของโพสต์อื่นในฟีดด้านหลัง
      const postDialog = Array.from(document.querySelectorAll('[role="dialog"]')).find((d) =>
        d.querySelector('[aria-label*="ความคิดเห็น"], [aria-label*="comment" i]')
      );
      const scope: ParentNode = postDialog || document;
      const rootArticle = scope.querySelector('[role="article"]');
      let captionExclusionText = '';
      if (rootArticle) {
        const storyMsgs = Array.from(rootArticle.querySelectorAll('[data-ad-preview="message"], [data-testid="post_message"]')).filter(
          (el) => !insideCommentThread(el)
        );
        captionExclusionText = storyMsgs.map((el) => (el as HTMLElement).innerText).join('\n');
        // เผื่อ selector เฉพาะไม่เจอ: ใช้สำเนา rootArticle แล้วตัดส่วนคอมเมนต์ออกก่อนอ่านข้อความ
        if (!captionExclusionText.trim()) {
          try {
            const clone = rootArticle.cloneNode(true) as HTMLElement;
            const dropSel = [
              '[aria-label*="Comment by" i]',
              '[aria-label*="ความคิดเห็นโดย" i]',
              '[aria-label*="ความคิดเห็นของ" i]',
              '[aria-label*="ความคิดเห็นจาก" i]',
              '[aria-label*="การตอบกลับจาก" i]',
              '[aria-label*="Commenter" i]',
              '[role="article"] [role="article"]',
              '[data-testid*="UFI2Comment" i]',
              '[data-testid*="comment" i]',
            ].join(',');
            clone.querySelectorAll(dropSel).forEach((n) => n.remove());
            captionExclusionText = (clone as HTMLElement).innerText || '';
          } catch {
            /* ignore */
          }
        }
      }

      // ต.ค. 2026 Facebook ใช้ "ความคิดเห็นจาก <ชื่อ> เมื่อ 3 วันที่แล้ว" (เดิม "ความคิดเห็นโดย")
      const primarySelectors = [
        '[aria-label*="Comment by" i]',
        '[aria-label*="Comment from" i]',
        '[aria-label*="Reply from" i]',
        '[aria-label*="ความคิดเห็นจาก" i]',
        '[aria-label*="การตอบกลับจาก" i]',
        '[aria-label*="ความคิดเห็นโดย" i]',
        '[aria-label*="ความคิดเห็นของ" i]',
        '[aria-label*="Commenter" i]',
      ];
      const comments: Array<{ aria: string; name: string; text: string; commentUrl: string | null; profileUrl: string | null }> = [];
      const seenAria = new Set<string>();
      // "ความคิดเห็นโดย สมชาย ใจดี เมื่อ 2 ชั่วโมงที่แล้ว" / "Comment by Somchai 2 hours ago" → ชื่อ
      const nameFromAria = (aria: string) =>
        aria
          .replace(/^(Comment by|Comment from|Reply by|Reply from|ความคิดเห็นจาก|ความคิดเห็นโดย|ความคิดเห็นของ|การตอบกลับจาก|การตอบกลับโดย|ตอบกลับจาก|ตอบกลับโดย)\s*/i, '')
          .replace(/\s+(เมื่อ|เมื่อวาน|[0-9]+\s*(วินาที|นาที|ชั่วโมง|ชม\.|วัน|สัปดาห์|เดือน|ปี)|a\s+|an\s+|[0-9]+\s*(second|minute|hour|day|week|month|year)s?).*$/i, '')
          .trim();
      // "·" และวันเวลาเต็ม "วันอังคารที่ 15 ธันวาคม 2026 เวลา 08:13 น." ไม่ใช่ข้อความคอมเมนต์ (เห็นตั้งแต่ 8 ธ.ค. 2569)
      const DATE_LINE =
        /^(·|•|วัน\S*ที่\s*\d{1,2}\s+\S+\s+\d{4}\s+เวลา\s+\d{1,2}[:.]\d{2}\s*น\.?|(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+\w+\s+\d{1,2},?\s+\d{4},?\s+at\s+\d{1,2}:\d{2}\s*(AM|PM)?)$/i;
      const ACTION_LINE = /^(ถูกใจ|ตอบกลับ|แชร์|แก้ไขแล้ว|Like|Reply|Share|Edited|ผู้เขียน|Author|Top fan|แฟนตัวยง|[0-9]+\s*(วินาที|นาที|ชม\.|ชั่วโมง|วัน|สัปดาห์|ส\.|ว\.|น\.)|[0-9]+\s*[smhdwy]|[0-9]+)$/i;
      // selector แบบ *= จับรายการแจ้งเตือนด้วย เช่น "ทำเครื่องหมายว่าอ่านแล้ว, X ตอบกลับความคิดเห็นของเขา..."
      // จึงรับเฉพาะ aria ที่ขึ้นต้นด้วยคำของคอมเมนต์ และไม่อยู่ในแผงแจ้งเตือน/เมนูด้านบน
      const COMMENT_ARIA = /^(Comment by|Comment from|Reply by|Reply from|Commenter|ความคิดเห็นจาก|ความคิดเห็นโดย|ความคิดเห็นของ|การตอบกลับจาก|การตอบกลับโดย|ตอบกลับจาก|ตอบกลับโดย)/i;
      const inNotifications = (el: Element) =>
        !!el.closest('[role="navigation"], [role="banner"], [aria-label*="การแจ้งเตือน"], [aria-label*="Notifications" i]');
      for (const sel of primarySelectors) {
        try {
          scope.querySelectorAll(sel).forEach((el) => {
            const html = el as HTMLElement;
            if (!COMMENT_ARIA.test((html.getAttribute('aria-label') || '').trim()) || inNotifications(html)) return;
            pushBlock(html.innerText);
            const aria = html.getAttribute('aria-label') || '';
            if (!aria || seenAria.has(aria)) return;
            seenAria.add(aria);
            const lines = String(html.innerText || '').split('\n').map((x) => x.trim()).filter(Boolean);
            const name = nameFromAria(aria) || lines[0] || '';
            if (!name || excluded.has(name.toLowerCase())) return;
            const textLines = lines.filter((line, i) => !(i === 0 && line === name) && !ACTION_LINE.test(line) && !DATE_LINE.test(line));
            const commentLink = html.querySelector('a[href*="comment_id="]') as HTMLAnchorElement | null;
            const profileLink = Array.from(html.querySelectorAll('a[href]')).find((a) => {
              const href = (a as HTMLAnchorElement).href;
              return /facebook\.com\//.test(href) && !/comment_id=|\/hashtag\//.test(href);
            }) as HTMLAnchorElement | undefined;
            comments.push({
              aria,
              name,
              text: textLines.join('\n').slice(0, 2000),
              commentUrl: commentLink ? commentLink.href : null,
              profileUrl: profileLink ? profileLink.href.split('?')[0] : null,
            });
          });
        } catch {
          /* ignore */
        }
      }

      // ข้อมูลสำหรับไล่ปัญหาเมื่อหาคอมเมนต์ไม่เจอ: รูปแบบ aria-label (ปิดชื่อคนด้วย ·) + ยอดสรุปใต้โพสต์
      // คำของหน้าเว็บที่ไม่ใช่ชื่อคน (ดูแบบ "มีคำนี้อยู่ในคำ" เพราะภาษาไทยไม่เว้นวรรค เช่น "แสดงความคิดเห็น")
      const UI_PART = /ความคิดเห็น|ตอบกลับ|แสดง|เขียน|ถูกใจ|แชร์|ดู|เพิ่มเติม|ก่อนหน้า|ทั้งหมด|โดย|จาก|ของ|เมื่อ|ที่แล้ว|นาที|ชั่วโมง|ชม\.|วัน|สัปดาห์|comment|repl|like|share|view|more|previous|write|by|from|ago|minute|hour|day|week|^[0-9]+$/i;
      const maskLabel = (label: string) =>
        label.split(/\s+/).filter(Boolean).slice(0, 12).map((w) => (UI_PART.test(w.replace(/[,:"]/g, '')) ? w : '·')).join(' ');
      const labels = new Set<string>();
      document
        .querySelectorAll('[role="article"][aria-label], [aria-label*="ความคิดเห็น"], [aria-label*="comment" i], [aria-label*="ตอบกลับ"], [aria-label*="reply" i]')
        .forEach((el) => {
          if (labels.size >= 30) return;
          const lab = (el.getAttribute('aria-label') || '').trim();
          if (lab) labels.add(`${el.getAttribute('role') || el.tagName.toLowerCase()}: ${maskLabel(lab)}`);
        });
      // ยอด "N ความคิดเห็น" ใต้โพสต์: อ่านทั้งบรรทัดในหน้าต่างโพสต์ (กล่องโพสต์แรกในหน้าต่างมักว่าง lines=0)
      // เดิม `ความคิดเห็น\b` ไม่เคยตรงกับภาษาไทย — 231 รอบใน 5 วันอ่านยอดนี้ไม่ได้เลย (24 พ.ย. 2569)
      const summaryRoot = (postDialog as HTMLElement | undefined) || (rootArticle as HTMLElement | null);
      const SUMMARY_LINE =
        /^(?:[\d][\d,.]*\s*(?:K|M|พัน|หมื่น)?\s*(?:comments?|ความคิดเห็น)|ความคิดเห็น\s*[\d][\d,.]*\s*(?:K|M|พัน|หมื่น)?\s*รายการ)$/i;
      const summaryLine =
        String(summaryRoot?.innerText || '')
          .split('\n')
          .map((l) => l.trim())
          .find((l) => SUMMARY_LINE.test(l)) || null;
      // โครงกล่อง article แต่ละกล่อง: aria (ปิดชื่อ) · จำนวนบรรทัด · มีลิงก์คอมเมนต์ไหม
      const articleShapes = Array.from(document.querySelectorAll('[role="article"]'))
        .slice(0, 12)
        .map((el) => {
          const lines = String((el as HTMLElement).innerText || '').split('\n').filter((x) => x.trim()).length;
          const hasCommentLink = !!el.querySelector('a[href*="comment_id="]');
          return `${maskLabel(el.getAttribute('aria-label') || '-')} | lines=${lines} | commentLink=${hasCommentLink}`;
        });
      const diag = {
        articles: document.querySelectorAll('[role="article"]').length,
        labels: [...labels, ...articleShapes.map((a) => `article: ${a}`)],
        summary: summaryLine,
        commentLinks: document.querySelectorAll('a[href*="comment_id="]').length,
      };

      return { commentBlocks: out, captionExclusionText, comments, diag };
    }, [...excludedNames])
    .catch((): EvalOut => ({ commentBlocks: [], captionExclusionText: '', comments: [], diag: { articles: 0, labels: [], summary: null, commentLinks: 0 } }));

  const commentBlocks = Array.isArray(evaluated?.commentBlocks) ? evaluated.commentBlocks : [];
  // หาคอมเมนต์ไม่เจอ = ไม่มีเบอร์จากคอมเมนต์ (เดิมเดาจากกล่องอื่นบนหน้า ได้เบอร์/ยอดคอมเมนต์ผิด)
  const commentBlob = commentBlocks.join('\n');

  const postBodyPhones = extractPhonesFromText(postBodyText);
  const captionExclusionPhones = normalizedPhoneSetFromText(String(evaluated?.captionExclusionText || ''));
  const postBodyPhoneSet = normalizedPhoneSetFromText(postBodyText);
  for (const p of postBodyPhones) {
    const n0 = normalizeThaiPhoneDigits(p);
    if (n0) postBodyPhoneSet.add(n0);
  }
  const excludeFromComments = new Set<string>([...captionExclusionPhones, ...postBodyPhoneSet]);

  const phonesRaw = extractPhonesFromText(commentBlob);
  const phonesDedup: string[] = [];
  const seenNorm = new Set<string>();
  for (const p of phonesRaw) {
    const norm = normalizeThaiPhoneDigits(p);
    if (!norm || excludeFromComments.has(norm) || seenNorm.has(norm)) continue;
    seenNorm.add(norm);
    phonesDedup.push(norm);
  }
  const phones = phonesDedup;

  // นับจากคอมเมนต์ที่จับได้ ถ้าจับไม่ได้ใช้ยอด "N ความคิดเห็น" ใต้โพสต์ ไม่งั้น 0 (ไม่เดาจากจำนวนกล่องบนหน้า)
  const diag = evaluated?.diag ?? { articles: n, labels: [], summary: null, commentLinks: 0 };
  const summaryCount = postEngagement.commentSummaryCount(diag.summary);
  const comments = Array.isArray(evaluated?.comments) ? evaluated.comments : [];
  // นับคอมเมนต์จากรายคนที่ไม่ซ้ำ (กล่องเดียวกันมีหลายชั้นที่ติด aria เดียวกัน เดิมนับซ้ำเป็น 2)
  // แล้วใช้ค่าที่มากกว่ากับยอดใต้โพสต์ — การตอบกลับที่ยังพับอยู่ Facebook นับรวม แต่จับรายคนไม่ได้
  const captured = comments.length > 0 ? comments.length : commentBlocks.length;
  const commentCount = postEngagement.commentTotal(captured, summaryCount);
  const { reactions, shares, labels: reactionLabels } = await readReactionsAndShares(page);
  if (reactionLabels.length) diag.labels = [...diag.labels, ...reactionLabels.map((l) => `react: ${l}`)];
  return { phones, commentCount, postBodyPhones, reactions, shares, comments, diag };
}

/**
 * ตอบใต้คอมเมนต์หนึ่ง (หาด้วย aria-label เดิมของคอมเมนต์) — คืน null เมื่อสำเร็จ หรือข้อความ error
 * ต้องอยู่บนหน้าโพสต์ที่ scrapeCommentsAndPhones เปิดไว้แล้ว
 */
export async function replyToComment(page: Page, aria: string, text: string): Promise<string | null> {
  try {
    const comment = page.locator(`[aria-label="${aria.replace(/"/g, '\\"')}"]`).first();
    if (!(await comment.isVisible({ timeout: 3000 }).catch(() => false))) return 'ไม่เจอคอมเมนต์บนหน้าโพสต์';
    // ปุ่ม "ตอบกลับ" อยู่ในแถวปุ่มใต้ข้อความ — ไล่ขึ้นไปหากล่องที่มีปุ่มนี้
    const container = comment.locator(
      'xpath=ancestor-or-self::*[.//*[@role="button" and (normalize-space()="ตอบกลับ" or normalize-space()="Reply")]][1]'
    );
    const replyBtn = container.getByRole('button', { name: /^(ตอบกลับ|Reply)$/ }).first();
    if (!(await replyBtn.isVisible({ timeout: 3000 }).catch(() => false))) return 'ไม่เจอปุ่มตอบกลับ';
    await replyBtn.scrollIntoViewIfNeeded().catch(() => {});
    await replyBtn.click({ timeout: 5000 });
    await safePageWait(page, 1200);
    // กดตอบกลับแล้ว Facebook โฟกัสช่องพิมพ์ตอบให้ ถ้าไม่โฟกัสก็ใช้ช่องพิมพ์อันล่าสุดบนหน้า
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('contenteditable') === 'true');
    const target = focused
      ? page.locator('[contenteditable="true"]:focus').first()
      : page.locator('div[contenteditable="true"][role="textbox"]').last();
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      await target.pressSequentially(lines[i], { delay: 35 });
      if (i < lines.length - 1) await page.keyboard.press('Shift+Enter');
    }
    await safePageWait(page, 500);
    await page.keyboard.press('Enter');
    await safePageWait(page, 2500);
    return null;
  } catch (e) {
    return String((e as Error).message || e).slice(0, 200);
  }
}
