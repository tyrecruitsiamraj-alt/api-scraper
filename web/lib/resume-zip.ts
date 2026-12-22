import 'server-only';
import { getAssetBytes, getCandidate } from '@/lib/repo';
import { buildResumeHtml, htmlToPdf, resumeFileName } from '@/lib/resumePdf';
import { getResumeTemplate } from '@/lib/resume-templates';
import { createZipWriter } from '../../src/core/zip.js';

export function zipContentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7E]+/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * PDF เรซูเม่ (แบบเดียวกับปุ่มดาวน์โหลด PDF ของแต่ละคน) ของผู้สมัครตามลำดับ ids รวมเป็น zip
 * ส่งเป็นสายทีละใบ: เริ่มโหลดทันที และไม่ติดเพดานขนาดคำตอบของ Vercel (4.5 MB) เมื่อคนเยอะ
 * numbered = ใส่ลำดับหน้าชื่อไฟล์ (01_ชื่อ.pdf) ให้เปิดในเครื่องแล้วเรียงเหมือนบนจอ
 * ใบที่ทำ PDF ไม่ได้ ไม่หายเงียบ: จดชื่อไว้ในไฟล์ "ทำ PDF ไม่ได้.txt" ท้าย zip
 */
export function streamResumeZip(ids: string[], templateId: string | null, { numbered = false } = {}): ReadableStream<Uint8Array> {
  const width = Math.max(2, String(ids.length).length);
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const template = await getResumeTemplate(templateId);
        const zip = createZipWriter();
        const used = new Set<string>();
        const failed: string[] = [];
        let n = 0;
        for (const id of ids) {
          const c = await getCandidate(id);
          if (!c) continue;
          n += 1;
          try {
            const profile = (c.assets ?? []).find((a: any) => a.kind === 'profile' && a.download_status === 'success');
            let profileDataUrl: string | null = null;
            if (profile?.id) {
              const asset = await getAssetBytes(profile.id);
              if (asset?.content) profileDataUrl = `data:${asset.mime || 'image/jpeg'};base64,${Buffer.from(asset.content).toString('base64')}`;
            }
            const pdf = await htmlToPdf(buildResumeHtml(c, profileDataUrl, template.settings));
            const prefix = numbered ? `${String(n).padStart(width, '0')}_` : '';
            // ชื่อซ้ำกันในรอบเดียว ต่อท้ายเลขกันไฟล์ทับ
            let name = prefix + resumeFileName(c.full_name);
            for (let k = 2; used.has(name); k += 1) name = prefix + resumeFileName(`${c.full_name} (${k})`);
            used.add(name);
            controller.enqueue(new Uint8Array(zip.add(name, pdf)));
          } catch (e) {
            console.error('resume zip: pdf failed', id, e);
            failed.push(`${numbered ? `${n}. ` : ''}${c.full_name || '(ไม่มีชื่อ)'}`);
          }
        }
        if (failed.length) {
          const note = `ทำ PDF ไม่ได้ ${failed.length} คน ให้เปิดหน้าคนนั้นแล้วกดดาวน์โหลด PDF ทีละคน\n\n${failed.join('\n')}\n`;
          controller.enqueue(new Uint8Array(zip.add('ทำ PDF ไม่ได้.txt', Buffer.from(note, 'utf8'))));
        }
        controller.enqueue(new Uint8Array(zip.finish()));
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
  });
}

export function resumeZipResponse(ids: string[], templateId: string | null, opts: { numbered?: boolean } = {}) {
  return new Response(streamResumeZip(ids, templateId, opts), {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': zipContentDisposition(`เรซูเม่ ${ids.length} คน.zip`),
      'Cache-Control': 'private, no-store',
    },
  });
}
