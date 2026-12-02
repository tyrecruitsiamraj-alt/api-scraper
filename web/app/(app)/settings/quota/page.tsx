import { facebookQuotaSummary, listAccountLimits } from '@/lib/repo';
import { facebookLimitStats } from '@/lib/fb-limit-stats';
import { FbLimitStatsCard } from '@/components/FbLimitStatsCard';
import { ProviderLimitsPanel } from '@/components/ProviderLimitsPanel';
import { FacebookQuotaPanel } from '@/components/FacebookQuotaPanel';

export const dynamic = 'force-dynamic';

/** โควต้าการใช้งาน — แยกออกมาจากหน้าบัญชี (เจ้าของสั่ง 4 พ.ย. 2569) */
export default async function SettingsQuotaPage() {
  const [accounts, fbQuota, limitStats] = await Promise.all([listAccountLimits(), facebookQuotaSummary(), facebookLimitStats(30)]);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold">โควต้าการใช้งาน</h2>
        <p className="text-sm text-muted-foreground">จำนวนเปิดโปรไฟล์ผู้สมัครต่อวันของแต่ละบัญชีค้นหา และจำนวนโพสต์ของแต่ละบัญชี Facebook</p>
      </div>
      <ProviderLimitsPanel initialAccounts={accounts} />
      <FacebookQuotaPanel initialFb={fbQuota} />
      <FbLimitStatsCard stats={limitStats} />
    </div>
  );
}
