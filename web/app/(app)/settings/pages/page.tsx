import { ExternalLinkIcon } from 'lucide-react';
import { listFbPages } from '@/lib/fb-pages';
import type { FbPage } from '@/lib/fb-pages';
import { addFbPageAction, renameFbPageAction, setFbPageActiveAction, setFbPageDepartmentAction } from '@/lib/fb-page-actions';
import { groupByBusinessUnit } from '@/lib/business-units';
import { cn } from '@/lib/utils';
import { BusinessUnitSection } from '@/components/BusinessUnitSection';
import { GroupBusinessSelect } from '@/components/GroupBusinessSelect';
import { NoticeDialog } from '@/components/NoticeDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';

export const dynamic = 'force-dynamic';

/**
 * เพจ Facebook ของบริษัท — Jarvis ใช้เป็นตัวเลือกตอนสร้างลิงก์ช่องทาง "Facebook Page"
 * เลิกใช้ = ซ่อนจากตัวเลือกใน Jarvis แถวยังอยู่ (ลิงก์เก่าอ้างชื่อเพจ)
 */
export default async function FbPagesSettingsPage({ searchParams }: { searchParams: Promise<{ notice?: string; ok?: string }> }) {
  const params = await searchParams;
  const pages = await listFbPages();
  const activeCount = pages.filter((p) => p.active).length;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">เพจ Facebook</h2>
        <p className="text-sm text-muted-foreground">
          ใช้อยู่ {activeCount} เพจ · Jarvis ให้เลือกเพจจากรายชื่อนี้ตอนสร้างลิงก์ช่องทาง Facebook Page
        </p>
      </div>

      {params.notice && <NoticeDialog key={params.notice} title={params.ok ? 'เพิ่มเพจแล้ว' : 'บันทึกไม่ได้'} notice={params.notice} />}

      <Card size="sm">
        <CardHeader>
          <CardTitle>เพิ่มเพจ</CardTitle>
        </CardHeader>
        <CardContent>
          <form action={addFbPageAction}>
            <FieldGroup>
              <div className="grid gap-4 sm:grid-cols-[1.4fr_1.2fr_1fr_auto] sm:items-end">
                <Field>
                  <FieldLabel htmlFor="new-page-id">ลิงก์เพจหรือเลขเพจ</FieldLabel>
                  <Input id="new-page-id" name="page" required placeholder="https://www.facebook.com/profile.php?id=…" />
                </Field>
                <Field>
                  <FieldLabel htmlFor="new-page-name">ชื่อเพจ</FieldLabel>
                  <Input id="new-page-name" name="name" required placeholder="ชื่อที่ขึ้นบนหน้าเพจ" />
                </Field>
                <Field>
                  <FieldLabel htmlFor="new-page-department">ธุรกิจ</FieldLabel>
                  <GroupBusinessSelect id="new-page-department" name="department" defaultValue={null} required />
                </Field>
                <Button>เพิ่มเพจ</Button>
              </div>
              <FieldDescription>
                ลิงก์เพจที่เป็นชื่อตัวอักษรใช้ไม่ได้ ให้ใส่เลขเพจแทน ดูได้ที่หน้าเพจ → เกี่ยวกับ → ความโปร่งใสของเพจ
              </FieldDescription>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>

      {groupByBusinessUnit(pages, (p) => p.department).map((bu) => (
        <BusinessUnitSection key={bu.code ?? 'none'} code={bu.code} detail={bu.detail} count={bu.items.length} unit="เพจ" defaultOpen>
          {bu.items.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">ยังไม่มีเพจของ {bu.code ?? 'ก้อนนี้'}</p>
          ) : (
            <ItemGroup className="gap-2 p-3">
              {bu.items.map((page: FbPage) => (
                <Item key={page.page_id} variant="outline" size="sm" className={cn(!page.active && 'opacity-60')}>
                  <ItemContent className="min-w-0">
                    <ItemTitle>
                      {page.name}
                      <Badge variant={page.active ? 'secondary' : 'outline'} className="ml-2">{page.active ? 'ใช้อยู่' : 'เลิกใช้'}</Badge>
                    </ItemTitle>
                    <ItemDescription>
                      <span className="font-mono">{page.page_id}</span>
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="flex-wrap justify-end">
                    <form action={renameFbPageAction} className="w-56">
                      <input type="hidden" name="pageId" value={page.page_id} />
                      <Input
                        name="name"
                        defaultValue={page.name}
                        required
                        placeholder="ชื่อเพจ แล้วกด Enter"
                        aria-label={`แก้ชื่อเพจ ${page.name} แล้วกด Enter`}
                        className="h-8 text-sm"
                      />
                    </form>
                    <form action={setFbPageDepartmentAction} className="w-36">
                      <input type="hidden" name="pageId" value={page.page_id} />
                      <GroupBusinessSelect
                        name="department"
                        defaultValue={page.department}
                        ariaLabel={`ย้ายเพจ ${page.name} ไปธุรกิจอื่น`}
                        submitOnChange
                        required
                      />
                    </form>
                    <Button asChild variant="ghost" size="sm">
                      <a href={`https://www.facebook.com/${page.page_id}`} target="_blank" rel="noreferrer">
                        เปิด
                        <ExternalLinkIcon data-icon="inline-end" />
                      </a>
                    </Button>
                    <form action={setFbPageActiveAction}>
                      <input type="hidden" name="pageId" value={page.page_id} />
                      <input type="hidden" name="active" value={(!page.active).toString()} />
                      <Button variant="outline" size="sm" className="w-24">
                        {page.active ? 'เลิกใช้' : 'ใช้อีกครั้ง'}
                      </Button>
                    </form>
                  </ItemActions>
                </Item>
              ))}
            </ItemGroup>
          )}
        </BusinessUnitSection>
      ))}
    </div>
  );
}
