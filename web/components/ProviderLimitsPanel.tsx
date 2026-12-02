'use client';

import { useEffect, useState } from 'react';
import type { AccountLimitRow } from '@/lib/repo';
import { setAccountCapAction } from '@/lib/actions';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';

const PLATFORM: Record<string, string> = {
  jobbkk: 'JobBKK',
  jobthai: 'JobThai',
};

/**
 * เพดานเปิดโปรไฟล์ต่อวัน แยกรายบัญชีค้นหา — ค่าเดียวกับที่ตัวค้นใช้ตัดสิน (connectors.daily_cap)
 * 1 ธ.ค. 2569: LBD ซื้อแพ็กเกจ JobBKK แยกจาก LBA จึงเลิกเพดานรวมทั้งเว็บ
 */
export function ProviderLimitsPanel({ initialAccounts }: { initialAccounts: AccountLimitRow[] }) {
  const [accounts, setAccounts] = useState(initialAccounts);

  useEffect(() => {
    let active = true;
    const tick = async () => {
      try {
        const res = await fetch('/api/provider-limits', { cache: 'no-store' });
        if (!res.ok || !active) return;
        const data = (await res.json()) as { accounts: AccountLimitRow[] };
        setAccounts(data.accounts);
      } catch {
        /* ignore */
      }
    };
    tick();
    const iv = setInterval(tick, 4000);
    return () => {
      active = false;
      clearInterval(iv);
    };
  }, []);

  if (accounts.length === 0) {
    return <p className="text-sm text-muted-foreground">ยังไม่มีบัญชีค้นหาผู้สมัคร</p>;
  }

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {accounts.map((a) => {
        const site = PLATFORM[a.platform] ?? a.platform;
        const pct = a.daily_cap > 0 ? Math.min(100, Math.round((a.used_today / a.daily_cap) * 100)) : 100;
        const full = a.used_today >= a.daily_cap;
        const inputId = `account-cap-${a.id}`;
        return (
          <Card key={a.id}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                {site}
                <Badge variant="outline">{a.department ?? 'ไม่ระบุธุรกิจ'}</Badge>
              </CardTitle>
              <CardDescription>
                {a.label}
                {!a.enabled && ' · ปิดใช้งาน'}
              </CardDescription>
              <CardAction className="text-sm tabular-nums text-muted-foreground">
                วันนี้{' '}
                <span className={cn('font-semibold', full ? 'text-destructive' : 'text-foreground')}>{a.used_today}</span> /{' '}
                {a.daily_cap}
                {full && <span className="block text-xs text-destructive">เต็มแล้ว</span>}
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <Progress value={pct} aria-label={`${site} ${a.department ?? ''} ใช้ไป ${a.used_today} จาก ${a.daily_cap}`} />
              <form action={setAccountCapAction} className="flex items-center gap-2">
                <input type="hidden" name="id" value={a.id} />
                <FieldLabel htmlFor={inputId} className="text-muted-foreground">ปรับเพดาน</FieldLabel>
                <Input
                  key={`${a.id}-${a.daily_cap}-${a.updated_at}`}
                  id={inputId}
                  name="dailyCap"
                  type="number"
                  min={0}
                  max={5000}
                  defaultValue={a.daily_cap}
                  className="w-24"
                />
                <Button variant="secondary" size="sm" type="submit" className="ml-auto">บันทึก</Button>
              </form>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
