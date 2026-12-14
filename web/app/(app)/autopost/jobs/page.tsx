import Link from 'next/link';
import { ChevronDownIcon, ChevronRightIcon, ExternalLinkIcon } from 'lucide-react';
import { Suspense } from 'react';
import { listJarvisPostOrderSummaries, listJarvisPostOrders, listPostAssignments } from '@/lib/repo';
import { listAccountsNeedingVerification, listManualJoinGroups, listPostTasks } from '@/lib/post-tasks';
import type { AccountNeedingVerification, ManualJoinGroup, PostTask } from '@/lib/post-tasks';
import { clearAccountVerificationAction, postAssignmentNowAction, runFacebookPreflightAction } from '@/lib/actions';
import { AutopostNav } from '@/components/AutopostNav';
import { AutoRefresh } from '@/components/AutoRefresh';
import { MachineStatus } from '@/components/MachineStatus';
import { ConfirmAndSubmit, PendingOrderCard } from '@/components/post/jarvis-forms';
import { countsLine, GroupStrip, taskStageBadge, thaiTime } from '@/components/post/post-ui';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const QUEUE_LABEL: Record<string, string> = {
  queued: 'รอคิว',
  running: 'กำลังโพสต์',
  completed: 'โพสต์เสร็จ',
  failed: 'ไม่สำเร็จ',
  cancelled: 'ยกเลิก',
};

function TaskRow({ task }: { task: PostTask }) {
  const meta = [task.account, task.worker ? `เครื่อง ${task.worker}` : null, `สั่งเมื่อ ${thaiTime(task.created_at)}`]
    .filter(Boolean)
    .join(' · ');
  return (
    <Item variant="outline" asChild>
      <Link href={`/autopost/runs/${task.id}`}>
        <ItemContent className="gap-2">
          <ItemTitle className="flex-wrap">
            {task.title}
            {task.is_repost && <Badge variant="outline">โพสต์ซ้ำ</Badge>}
          </ItemTitle>
          <ItemDescription>{meta}</ItemDescription>
          <p className="text-sm">{countsLine(task)}</p>
          <GroupStrip groups={task.groups} />
        </ItemContent>
        <ItemActions>
          {taskStageBadge(task)}
          <ChevronRightIcon className="text-muted-foreground" />
        </ItemActions>
      </Link>
    </Item>
  );
}

function TaskList({ tasks, empty }: { tasks: PostTask[]; empty: string }) {
  if (!tasks.length) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>{empty}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <ItemGroup className="gap-3">
      {tasks.map((t) => (
        <TaskRow key={t.id} task={t} />
      ))}
    </ItemGroup>
  );
}

/**
 * หน้านี้เคยขึ้น 504: เดิมรวม await ทุกก้อนไว้ก่อน render ทำให้ Vercel ไม่ได้ byte แรกทัน 30 วิ
 * (ยิง DB หลายสิบรอบจากสิงคโปร์มาไทย) ตอนนี้แต่ละส่วนโหลดเองใน Suspense — โครงหน้าขึ้นทันที
 * แล้วแต่ละก้อนไหลตามเมื่อพร้อม ก้อนไหนช้าก็เห็น "กำลังโหลด" แทนที่จะพังทั้งหน้า
 */
export default async function AutopostJobsPage(props: { searchParams?: Promise<{ notice?: string }> }) {
  const searchParams = await props.searchParams;
  const notice = typeof searchParams?.notice === 'string' ? searchParams.notice : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">งานโพสต์</h1>
        <p className="text-sm text-muted-foreground">
          สั่งโพสต์จาก Jarvis แล้วดูแต่ละรอบว่าถึงกลุ่มไหน สำเร็จหรือไม่ กดที่งานเพื่อดูผลรายกลุ่ม
        </p>
      </div>

      <AutopostNav />

      <Suspense fallback={<p className="text-sm text-muted-foreground">กำลังโหลดสถานะเครื่อง…</p>}>
        <MachineStatus kind="autopost" back="/autopost/jobs" />
      </Suspense>

      <Suspense fallback={null}>
        <VerificationLoader />
      </Suspense>

      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      <Suspense fallback={null}>
        <PendingOrdersSection />
      </Suspense>

      <Suspense fallback={<SectionLoading title="งานโพสต์ (รายรอบ)" />}>
        <TasksSection />
      </Suspense>

      <Suspense fallback={<SectionLoading title="กลุ่มที่ต้องจัดการเอง" />}>
        <ManualJoinLoader />
      </Suspense>

      <Suspense fallback={null}>
        <LegacyAssignmentsSection />
      </Suspense>
    </div>
  );
}

/** โครงว่างระหว่างรอข้อมูลก้อนนั้น — คนเห็นว่ากำลังโหลดอะไรอยู่ ไม่ใช่หน้าค้าง */
function SectionLoading({ title }: { title: string }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">{title}</h2>
      <Empty className="border">
        <EmptyHeader>
          <EmptyDescription>กำลังโหลด…</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </section>
  );
}

/** บัญชีที่ Facebook ขอยืนยันตัวตน (โหลดแยก) */
async function VerificationLoader() {
  const needVerify = await listAccountsNeedingVerification();
  if (!needVerify.length) return null;
  return <VerificationSection accounts={needVerify} />;
}

/** คำสั่งจาก Jarvis ที่ยังรอโพสต์ — สรุปก่อน แล้วโหลดรายละเอียดเฉพาะใบ pending */
async function PendingOrdersSection() {
  const summaries = await listJarvisPostOrderSummaries();
  const pendingNos = summaries.filter((o) => o.jarvis_status === 'pending').map((o) => o.request_no);
  if (!pendingNos.length) return null;
  const orders = await listJarvisPostOrders({ requestNos: pendingNos, skipSync: true });
  const pendingOrders = orders.filter((o) => o.jarvis_status === 'pending');
  if (!pendingOrders.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        คำสั่งจาก Jarvis รอโพสต์
        <Badge variant="secondary">{pendingOrders.length}</Badge>
      </h2>
      {pendingOrders.map((order) => (
        <PendingOrderCard key={order.request_no} order={order} />
      ))}
    </section>
  );
}

/** งานโพสต์รายรอบ + ตัวรีเฟรชอัตโนมัติ (รู้จำนวนงานที่กำลังวิ่งจากก้อนนี้) */
async function TasksSection() {
  const loaded = await listPostTasks();
  if (loaded === null) {
    return (
      <section className="flex flex-col gap-3">
        <AutoRefresh seconds={15} />
        <h2 className="text-base font-semibold">งานโพสต์ (รายรอบ)</h2>
        <Alert variant="destructive">
          <AlertDescription>โหลดงานโพสต์ไม่ได้ ระบบจะลองใหม่เองใน 15 วินาที หรือกดรีเฟรช</AlertDescription>
        </Alert>
      </section>
    );
  }
  const tasks = loaded;
  const live = tasks.filter((t) => t.status === 'queued' || t.status === 'running');
  const problem = tasks.filter(
    (t) => !live.includes(t) && (t.stage.state === 'failed' || t.counts.failed > 0 || t.counts.not_member > 0),
  );
  const done = tasks.filter((t) => !live.includes(t) && !problem.includes(t));
  const defaultTab = live.length ? 'live' : problem.length ? 'problem' : 'done';
  return (
    <section className="flex flex-col gap-3">
      {/* รีเฟรชถี่เฉพาะตอนมีงานวิ่ง — ถี่เกินไปทำให้หน้าโหลดทับกันจนช้า */}
      <AutoRefresh seconds={live.length > 0 ? 15 : 60} />
      <h2 className="text-base font-semibold">งานโพสต์ (รายรอบ)</h2>
      <Tabs defaultValue={defaultTab}>
        <TabsList>
          <TabsTrigger value="live">กำลังทำ {live.length}</TabsTrigger>
          <TabsTrigger value="problem">ติดปัญหา {problem.length}</TabsTrigger>
          <TabsTrigger value="done">เสร็จแล้ว {done.length}</TabsTrigger>
          <TabsTrigger value="all">ทั้งหมด {tasks.length}</TabsTrigger>
        </TabsList>
        <TabsContent value="live" className="mt-3">
          <TaskList tasks={live} empty="ไม่มีงานที่กำลังโพสต์" />
        </TabsContent>
        <TabsContent value="problem" className="mt-3">
          <TaskList tasks={problem} empty="ไม่มีงานที่ติดปัญหา" />
        </TabsContent>
        <TabsContent value="done" className="mt-3">
          <TaskList tasks={done} empty="ยังไม่มีงานที่เสร็จ" />
        </TabsContent>
        <TabsContent value="all" className="mt-3">
          <TaskList tasks={tasks} empty="ยังไม่มีงานโพสต์" />
        </TabsContent>
      </Tabs>
    </section>
  );
}

/** กลุ่มที่ต้องจัดการเอง (โหลดแยก — query ก้อนใหญ่สุดของหน้านี้) */
async function ManualJoinLoader() {
  const groups = await listManualJoinGroups();
  return <ManualJoinSection groups={groups} />;
}

/** งานโพสต์ที่ผูกไว้ในระบบเดิม (โหลดแยก ย่อเก็บไว้) */
async function LegacyAssignmentsSection() {
  const assignments = await listPostAssignments();
  const legacy = assignments.filter((row) => !row.id.startsWith('jv-'));
  if (!legacy.length) return null;
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" className="-ml-2">
          งานโพสต์ที่ผูกไว้ในระบบเดิม ({legacy.length})
          <ChevronDownIcon data-icon="inline-end" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-3 flex flex-col gap-3">
        {legacy.map((row) => {
          const busy = row.last_queue_status === 'queued' || row.last_queue_status === 'running';
          const blocker = !row.account_id
            ? 'ยังไม่ผูกบัญชี Facebook'
            : row.group_count <= 0
              ? 'ยังไม่เลือกกลุ่ม'
              : row.paused
                ? 'บัญชีถูกพักชั่วคราว'
                : !row.worker_online
                  ? `เครื่อง ${row.preferred_worker ?? '-'} ออฟไลน์`
                  : busy
                    ? 'มีงานโพสต์รอคิวอยู่แล้ว'
                    : null;
          return (
            <Card key={row.id}>
              <CardHeader>
                <CardTitle>{row.job_titles}</CardTitle>
                <CardDescription>
                  {row.account_label ?? 'ไม่มีบัญชี'} · {row.group_count} กลุ่ม · {row.has_image ? 'caption + รูป' : 'caption อย่างเดียว'}
                </CardDescription>
                <CardAction>
                  <Badge variant="outline">
                    {row.last_queue_status
                      ? `${QUEUE_LABEL[row.last_queue_status] ?? row.last_queue_status} · ${thaiTime(row.last_queue_at)}`
                      : 'ยังไม่เคยโพสต์'}
                  </Badge>
                </CardAction>
              </CardHeader>
              {(row.caption_preview || blocker) && (
                <CardContent className="flex flex-col gap-3">
                  {row.caption_preview && (
                    <p className="line-clamp-3 text-sm whitespace-pre-line text-muted-foreground">{row.caption_preview}</p>
                  )}
                  {blocker && (
                    <Alert>
                      <AlertDescription>โพสต์ไม่ได้ตอนนี้: {blocker}</AlertDescription>
                    </Alert>
                  )}
                </CardContent>
              )}
              <CardFooter className="flex flex-wrap gap-4">
                <form action={postAssignmentNowAction}>
                  <input type="hidden" name="assignmentId" value={row.id} />
                  <ConfirmAndSubmit id={`assignment-confirm-${row.id}`} label="โพสต์ตอนนี้" disabled={Boolean(blocker)} />
                </form>
                {row.account_id && (
                  <form action={runFacebookPreflightAction}>
                    <input type="hidden" name="fbAccountId" value={row.account_id} />
                    <Button variant="outline" size="sm" disabled={!row.worker_online}>ทดสอบแบบไม่โพสต์จริง</Button>
                  </form>
                )}
              </CardFooter>
            </Card>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** บัญชีที่ Facebook ขอยืนยันตัวตน — ระบบหยุดเก็บคอมเมนต์ให้จนกว่าจะยืนยันผ่าน */
function VerificationSection({ accounts }: { accounts: AccountNeedingVerification[] }) {
  return (
    <Alert>
      <AlertDescription className="flex flex-col gap-3">
        <span>
          Facebook ขอยืนยันตัวตน {accounts.length} บัญชี ระบบหยุดเก็บคอมเมนต์ของบัญชีเหล่านี้ไว้ก่อน ยืนยันได้โดยสั่งโพสต์บัญชีนั้น 1 ใบ แล้วยืนยันในหน้าต่าง Chrome ที่เครื่องภายใน 5 นาที
        </span>
        <ItemGroup className="gap-2">
          {accounts.map((a) => (
            <Item key={a.id} variant="outline" size="sm">
              <ItemContent>
                <ItemTitle>{a.name ?? a.id}</ItemTitle>
                <ItemDescription>ติดตั้งแต่ {thaiTime(a.since)}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <form action={clearAccountVerificationAction}>
                  <input type="hidden" name="userId" value={a.id} />
                  <Button variant="outline" size="sm">ยืนยันแล้ว</Button>
                </form>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      </AlertDescription>
    </Alert>
  );
}

const JOIN_STATE_LABEL: Record<ManualJoinGroup['state'], string> = {
  questions: 'ต้องตอบคำถามก่อนเข้า',
  pending: 'ขอเข้ากลุ่มแล้ว รอแอดมินรับ',
  limit: 'ยังไม่ได้เข้ากลุ่ม',
  unknown: 'ไม่เจอช่องโพสต์',
  admin_paused: 'แอดมินพักกลุ่ม',
  unavailable: 'บัญชีนี้เปิดกลุ่มไม่ได้',
  rejected: 'Facebook ไม่รับโพสต์',
  failed: 'โพสต์ไม่สำเร็จ',
  post_pending: 'โพสต์รอแอดมินอนุมัติ',
  unconfirmed: 'โพสต์แล้วไม่เจอในกลุ่ม',
};

/** ปุ่มลิงก์เมื่อที่ต้องไปไม่ใช่หน้ากลุ่ม */
const FIX_LINK_LABEL: Partial<Record<ManualJoinGroup['state'], string>> = {
  post_pending: 'เปิดโพสต์',
  unconfirmed: 'เปิดเนื้อหาของคุณ',
};

/** ทุกกลุ่มที่ยังไม่ขึ้นในกลุ่ม — ให้คนล็อกอินบัญชีนั้นแล้วกดลิงก์ไปแก้เอง */
function ManualJoinSection({ groups }: { groups: ManualJoinGroup[] }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        กลุ่มที่ต้องจัดการเอง
        <Badge variant="secondary">{groups.length}</Badge>
      </h2>
      <Card>
        <CardHeader>
          <CardDescription>
            ล็อกอินบัญชีตามแถว แล้วกดลิงก์ไปแก้ แถวหายเองเมื่อโพสต์ครั้งถัดไปขึ้นในกลุ่ม
          </CardDescription>
        </CardHeader>
        <CardContent>
          {groups.length === 0 ? (
            <Empty className="border py-8">
              <EmptyHeader>
                <EmptyDescription>ไม่มีกลุ่มที่ต้องจัดการเองใน 30 วันล่าสุด</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>กลุ่ม</TableHead>
                  <TableHead>บัญชี</TableHead>
                  <TableHead>เกิดอะไรขึ้น</TableHead>
                  <TableHead className="hidden md:table-cell">ใบ</TableHead>
                  <TableHead className="hidden md:table-cell">เจอเมื่อ</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {groups.map((g) => (
                  <TableRow key={`${g.user_id}-${g.group_id}`}>
                    <TableCell className="max-w-72 whitespace-normal">
                      <a
                        href={`https://www.facebook.com/groups/${g.group_id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium underline-offset-4 hover:underline"
                      >
                        {g.group_name || `กลุ่ม ${g.group_id}`}
                        <ExternalLinkIcon className="size-3.5" />
                      </a>
                    </TableCell>
                    <TableCell>{g.account ?? 'บัญชีถูกลบแล้ว'}</TableCell>
                    <TableCell className="max-w-96 whitespace-normal">
                      <div className="flex flex-col items-start gap-1.5">
                        <Badge variant="outline">{JOIN_STATE_LABEL[g.state]}</Badge>
                        {g.detail && <span className="text-xs text-muted-foreground">{g.detail}</span>}
                        {FIX_LINK_LABEL[g.state] && (
                          <Button variant="outline" size="sm" asChild>
                            <a href={g.url} target="_blank" rel="noreferrer">
                              {FIX_LINK_LABEL[g.state]}
                              <ExternalLinkIcon data-icon="inline-end" />
                            </a>
                          </Button>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="hidden md:table-cell text-muted-foreground">{g.request_no ?? '-'}</TableCell>
                    <TableCell className="hidden md:table-cell text-muted-foreground">{thaiTime(g.seen_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
