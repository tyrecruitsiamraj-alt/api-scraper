import { deleteDeepseekKeyAction, saveDeepseekKeyAction } from '@/lib/actions';
import { deepseekKeyStatus } from '@/lib/ai-settings';
import { listMachineStatus } from '@/lib/repo';
import type { MachineStatusRow } from '@/lib/repo';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

export const dynamic = 'force-dynamic';

function thaiTime(value: string | null): string {
  if (!value) return '-';
  return new Date(value).toLocaleString('th-TH', {
    timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

type Ai = NonNullable<MachineStatusRow['ai']>;

function localText(ai: Ai): string {
  if (ai.local_ok === true) return 'ตอบได้';
  if (ai.local_ok === false) return 'ไม่ตอบใน 30 วินาที';
  return 'ยังไม่ได้ลอง';
}

function deepseekText(ai: Ai): string {
  if (ai.deepseek === 'ok') return `ใช้ได้ (${(ai.deepseek_model ?? '').replace(/^deepseek:/, '')})`;
  if (ai.deepseek === 'error') return `ใช้ไม่ได้${ai.deepseek_error ? ` (${ai.deepseek_error})` : ''}`;
  if (ai.deepseek === 'no_key') return 'ยังไม่วางกุญแจ';
  return 'เครื่องยังไม่อัปเดตโค้ด';
}

function usingText(ai: Ai): string {
  if (!ai.text_model) return 'ไม่มี AI ใช้ได้';
  if (ai.text_model.startsWith('deepseek:')) return 'DeepSeek';
  return `เซิร์ฟเวอร์บริษัท (${ai.text_model})`;
}

export default async function AiSettingsPage(props: { searchParams?: Promise<{ notice?: string }> }) {
  const searchParams = await props.searchParams;
  const notice = typeof searchParams?.notice === 'string' ? searchParams.notice : null;
  const [key, { machines }] = await Promise.all([deepseekKeyStatus(), listMachineStatus()]);
  const scrapers = machines.filter((m) => m.kind === 'scraper' && m.online);

  return (
    <div className="flex flex-col gap-5">
      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>DeepSeek สำรอง</CardTitle>
          <CardDescription>
            เครื่อง Scrap ใช้เซิร์ฟเวอร์ AI บริษัทก่อน ถ้าไม่ตอบใน 30 วินาทีจะใช้ DeepSeek แทน ทั้งแปลงเนื้องาน เขียนประกาศ และอ่านเรซูเม่
          </CardDescription>
          <CardAction>
            <Badge variant="outline">{key.configured ? 'วางกุญแจแล้ว' : 'ยังไม่วางกุญแจ'}</Badge>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <form action={saveDeepseekKeyAction} className="flex flex-col gap-2">
            <Field>
              <FieldLabel htmlFor="deepseek-key">{key.configured ? 'เปลี่ยนกุญแจ' : 'กุญแจ DeepSeek หรือ OpenRouter'}</FieldLabel>
              <Input id="deepseek-key" name="key" type="password" autoComplete="off" required />
              <FieldDescription>
                ใช้กุญแจจาก platform.deepseek.com หรือ openrouter.ai ก็ได้ ระบบลองกุญแจก่อนบันทึก
                {key.updatedAt ? ` · ตั้งล่าสุด ${thaiTime(key.updatedAt)}${key.updatedBy ? ` โดย ${key.updatedBy}` : ''}` : ''}
              </FieldDescription>
            </Field>
            <Button size="sm" className="self-start">บันทึกกุญแจ</Button>
          </form>
          {key.configured && (
            <form action={deleteDeepseekKeyAction}>
              <Button type="submit" variant="outline" size="sm">เอากุญแจออก</Button>
            </form>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>เครื่อง Scrap ตอนนี้</CardTitle>
          <CardDescription>เครื่องส่งสถานะทุกไม่กี่นาที หลังวางกุญแจรอประมาณ 2 นาทีแล้วรีเฟรชหน้านี้</CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>เครื่อง</TableHead>
                <TableHead>งาน AI ใช้</TableHead>
                <TableHead>เซิร์ฟเวอร์ AI บริษัท</TableHead>
                <TableHead>DeepSeek</TableHead>
                <TableHead>อัปเดต</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {scrapers.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="text-muted-foreground">ไม่มีเครื่อง Scrap ออนไลน์</TableCell>
                </TableRow>
              )}
              {scrapers.map((m) => (
                <TableRow key={m.name}>
                  <TableCell className="font-medium">{m.name}</TableCell>
                  <TableCell>{m.ai ? usingText(m.ai) : '-'}</TableCell>
                  <TableCell>{m.ai ? localText(m.ai) : '-'}</TableCell>
                  <TableCell className="whitespace-normal">{m.ai ? deepseekText(m.ai) : '-'}</TableCell>
                  <TableCell>{thaiTime(m.last_seen)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
