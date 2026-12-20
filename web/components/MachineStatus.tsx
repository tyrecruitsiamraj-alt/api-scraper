import { listMachineStatus } from '@/lib/repo';
import type { MachineStatusRow } from '@/lib/repo';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { updateWorkersCodeAction } from '@/lib/actions';
import { workerLabel } from '@/lib/worker-label';

/** เครื่อง Scrap: แปลงเนื้องาน/อ่านไฟล์แนบใช้ได้ไหม บอกเป็นคำ */
function AiStatus({ ai }: { ai: NonNullable<MachineStatusRow['ai']> }) {
  const ocr = !ai.ocr_model
    ? 'ใช้ไม่ได้ ไม่มีโมเดลในบริษัท (ไฟล์รออ่าน)'
    : ai.pdf_tool
      ? 'ใช้ได้'
      : 'อ่านได้แค่รูปกับ PDF ที่มีตัวหนังสือ PDF สแกนยังอ่านไม่ได้';
  const text = !ai.text_model
    ? 'ใช้ไม่ได้ ค้นด้วยชื่อตำแหน่งในใบขอแทน'
    : ai.text_model.startsWith('deepseek:')
      ? `ใช้ DeepSeek แทน เซิร์ฟเวอร์ AI บริษัทไม่ตอบ (${ai.text_model.slice('deepseek:'.length)})`
      : `ใช้ได้ (${ai.text_model})`;
  return (
    <span className="text-muted-foreground">
      แปลงเนื้องาน {text} · อ่านไฟล์แนบ {ocr}
    </span>
  );
}

function silentFor(lastSeen: string): string {
  const min = Math.max(1, Math.round((Date.now() - new Date(lastSeen).getTime()) / 60000));
  if (min < 60) return `${min} นาที`;
  if (min < 1440) return `${Math.round(min / 60)} ชั่วโมง`;
  return `${Math.round(min / 1440)} วัน`;
}

/** แถบสถานะเครื่อง: ออนไลน์ไหม กำลังทำกี่งาน รอคิวกี่งาน โค้ดรุ่นไหน — ให้ดูเองได้โดยไม่ต้องถามใคร */
export async function MachineStatus({ kind, back }: { kind?: 'autopost' | 'scraper'; back: string }) {
  const { machines, retired } = await listMachineStatus();
  const rows = kind ? machines.filter((m) => m.kind === kind) : machines;
  // โค้ดล่าสุด = commit ที่เว็บนี้ build (Vercel ใส่ให้ / RM009 ใส่ผ่าน scripts/web-host.mjs) · ไม่มีค่า = ไม่บอกว่าเก่า
  const latest = (process.env.VERCEL_GIT_COMMIT_SHA || process.env.APP_BUILD_SHA || '').trim();
  const canUpdate = machines.some((m) => m.kind === 'scraper' && m.online);
  const hidden = (kind ? retired.filter((r) => r.kind === kind) : retired).length;
  return (
    <Card size="sm">
      <CardContent className="flex flex-col gap-2">
        {rows.length === 0 && <p className="text-sm text-muted-foreground">ยังไม่มีเครื่องที่ส่งสัญญาณเข้ามาใน 7 วัน</p>}
        {rows.map((m) => (
          <div key={`${m.kind}-${m.name}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="font-medium" title={m.name}>{workerLabel(m.name, m.kind)}</span>
            {m.online ? (
              <Badge variant="outline" className="border-success/30 bg-success/10 text-success">
                <span className="size-2 rounded-full bg-success" aria-hidden="true" />
                ออนไลน์
              </Badge>
            ) : (
              <Badge variant="outline" className="text-muted-foreground">
                <span className="size-2 rounded-full bg-muted-foreground/50" aria-hidden="true" />
                ออฟไลน์ · เงียบมา {silentFor(m.last_seen)}
              </Badge>
            )}
            {m.kind === 'autopost' && (
              <span className="text-muted-foreground">
                กำลังโพสต์ {m.running} · รอคิว {m.queued}
              </span>
            )}
            {m.build_sha && (
              <span className="text-xs text-muted-foreground">
                <span className="font-mono">โค้ด {m.build_sha.slice(0, 7)}</span>
                {latest && !latest.startsWith(m.build_sha.slice(0, 7)) && ' · ยังไม่อัปเดต'}
              </span>
            )}
            {m.online && m.kind === 'scraper' && m.ai && <AiStatus ai={m.ai} />}
            {!m.online && <span className="text-muted-foreground">เปิดสวิตช์บนเครื่องนั้น</span>}
          </div>
        ))}
        {hidden > 0 && <p className="text-xs text-muted-foreground">ไม่แสดงเครื่องที่เงียบเกิน 7 วัน {hidden} เครื่อง</p>}
        {canUpdate && (
          <form action={updateWorkersCodeAction}>
            <input type="hidden" name="back" value={back} />
            <Button type="submit" variant="outline" size="sm">อัปเดตโค้ดทุกเครื่อง</Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
