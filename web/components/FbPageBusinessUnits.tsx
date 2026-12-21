'use client';

import { useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import { setFbPageDepartmentsAction } from '@/lib/fb-page-actions';
import { BUSINESS_UNITS } from '@/lib/business-units';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldLabel } from '@/components/ui/field';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

const CODES = BUSINESS_UNITS.map((u) => u.code as string);
const label = (codes: string[]) => (codes.length ? codes.join(', ') : 'เลือกธุรกิจ');

/**
 * ช่องเลือกธุรกิจของเพจ แบบ dropdown ติ๊กได้หลายธุรกิจ (เพจหนึ่งใช้กับ LBD และ LBA ได้)
 * ค่าที่เลือกส่งเป็น hidden input ชื่อ department · ไม่มีค่าตั้งต้น ต้องให้คนเลือกเอง
 */
export function FbPageBusinessUnitsDropdown({ id }: { id: string }) {
  const [selected, setSelected] = useState<string[]>([]);
  const toggle = (code: string, on: boolean) =>
    setSelected((prev) => CODES.filter((c) => (c === code ? on : prev.includes(c))));
  return (
    <>
      <Popover>
        <PopoverTrigger asChild>
          <Button id={id} type="button" variant="outline" size="sm" className="w-full justify-between font-normal">
            <span className="truncate">{label(selected)}</span>
            <ChevronDownIcon data-icon="inline-end" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-72" align="start">
          <div className="flex flex-col gap-2">
            {BUSINESS_UNITS.map((u) => {
              const cid = `${id}-${u.code}`;
              return (
                <Field key={u.code} orientation="horizontal">
                  <Checkbox id={cid} checked={selected.includes(u.code)} onCheckedChange={(v) => toggle(u.code, v === true)} />
                  <FieldLabel htmlFor={cid} className="font-normal">{`${u.code} · ${u.detail}`}</FieldLabel>
                </Field>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
      {selected.map((code) => <input key={code} type="hidden" name="department" value={code} />)}
    </>
  );
}

/** ปุ่มบนแถวเพจ: แสดงธุรกิจที่ตั้งไว้ กดแล้วติ๊กแก้ แล้วบันทึก */
export function FbPageBusinessUnitsEditor({ pageId, pageName, value }: { pageId: string; pageName: string; value: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="w-36 justify-between" aria-label={`ธุรกิจที่ใช้เพจ ${pageName}`}>
          <span className="truncate">{label(value)}</span>
          <ChevronDownIcon data-icon="inline-end" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-72" align="end">
        <form action={setFbPageDepartmentsAction} onSubmit={() => setOpen(false)} className="flex flex-col gap-3">
          <input type="hidden" name="pageId" value={pageId} />
          <p className="text-sm font-medium">ธุรกิจไหนใช้เพจนี้</p>
          {BUSINESS_UNITS.map((u) => {
            const cid = `page-${pageId}-${u.code}`;
            return (
              <Field key={u.code} orientation="horizontal">
                <Checkbox id={cid} name="department" value={u.code} defaultChecked={value.includes(u.code)} />
                <FieldLabel htmlFor={cid} className="font-normal">{`${u.code} · ${u.detail}`}</FieldLabel>
              </Field>
            );
          })}
          <Button size="sm" className="self-end">บันทึก</Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}
