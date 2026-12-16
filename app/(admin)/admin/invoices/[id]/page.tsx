import Link from "next/link";
import { CreateInvoiceSchedule } from "@/components/sales/invoice-schedule-controls";
import { documentDetail } from "@/lib/sales/reads";
import { TransitionControls } from "@/components/sales/transition-controls";
import { PaymentForm } from "@/components/sales/payment-form";
import { InvoiceWithholding, type Withholding } from "@/components/sales/invoice-withholding";
import { ShareDocument } from "@/components/sales/share-document";
import { Activity, Deliveries } from "@/components/sales/activity";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from "@/components/ui/card";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";
import { PageHeader } from "@/components/layout/page-header";
import { PageContainer } from "@/components/layout/page-container";
import { StatusBadge } from "@/components/ui/status-badge";
import { formatMoney } from "@/lib/format";
import { PaymentReminders } from "@/components/sales/payment-reminders";
import { nextReminderDate, reminderSettings } from "@/lib/sales/reminders";
export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const d = await documentDetail("invoices", id),
    i = d.record;
  const reminders = reminderSettings();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date());
  const owing = i.status === "issued" && Number(i.balance) > 0;
  const dueOn = i.due_on ? String(i.due_on).slice(0, 10) : null;
  const sentReminders = d.deliveries.filter((x) => (x.payload as { template?: string } | null)?.template === "payment-reminder-v1" && !["skipped", "failed", "blocked", "queued", "processing"].includes(String(x.status)));
  return (
    <PageContainer>
      <PageHeader
        title={String(i.number)}
        description={<>{formatMoney(String(i.currency), String(i.total))} · Amount due {formatMoney(String(i.currency), String(i.balance))}</>}
        meta={<StatusBadge domain="invoice" status={String(i.status)} />}
      />
      <Card>
        <CardContent className="flex flex-col gap-4">
          <p>
            {String(i.notes || "")} · Due {String(i.due_on || "—")}
          </p>
          <Link href={`/api/sales/invoices/${id}/pdf`} target="_blank">
            Download immutable invoice PDF
          </Link>
          {i.status === "issued" && d.permissions.includes("payments_read") && <a href={`/api/sales/invoices/${id}/statement`}>Download payment statement</a>}
          {i.status === "issued" && d.permissions.includes("invoices_issue") && <ShareDocument kind="invoice" id={id} />}
          {i.status === "issued" && i.billing_purpose === "direct" && !i.quotation_version_id && d.permissions.includes("invoices_issue") && <CreateInvoiceSchedule sourceInvoiceId={id} today={today} />}
          {!!i.project_id && (
            <Link href={`/admin/projects/${i.project_id}`}>Project</Link>
          )}
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Description</TableHead>
                  <TableHead>Quantity</TableHead>
                  <TableHead>Price</TableHead>
                  <TableHead>Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.items.map((item) => (
                  <TableRow key={String(item.id)}>
                    <TableCell>{String(item.description)}</TableCell>
                    <TableCell>{String(item.quantity)}</TableCell>
                    <TableCell>{String(item.unit_price)}</TableCell>
                    <TableCell>{String(item.total)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <TransitionControls
            entity="invoices"
            id={id}
            status={String(i.status)}
            summary={`${i.number} · ${i.currency} ${i.total}`}
            permissions={d.permissions}
          />
        </CardContent>
      </Card>
      {i.status === "issued" && d.permissions.includes("payments_verify") && (
        <Card>
          <CardHeader>
            <CardTitle>Invoice payments</CardTitle>
            <CardDescription>
              Record money received, then verify and apply it to this invoice.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <PaymentForm invoiceId={id} payments={d.payments} currency={String(i.currency)} balance={String(i.balance)} canDownloadReceipts={d.permissions.includes("payments_read")} />
            <div className="mt-6">
              <InvoiceWithholding invoiceId={id} currency={String(i.currency)} total={String(i.total)} balance={String(i.balance)}
                withholdings={d.withholdings as Withholding[]} canRecord={d.permissions.includes("payments_verify")} canReadAccounting={d.permissions.includes("accounting_read")} />
            </div>
          </CardContent>
        </Card>
      )}
      {i.status === "issued" && (
        <Card>
          <CardHeader>
            <CardTitle>Payment reminders</CardTitle>
            <CardDescription>Emails to the client about the amount still due. Paid, paused or unverified-payment invoices are skipped.</CardDescription>
          </CardHeader>
          <CardContent>
            <PaymentReminders
              invoiceId={id}
              enabled={reminders.enabled}
              offsets={reminders.offsets}
              repeatDays={reminders.repeatDays}
              nextDate={reminders.enabled && owing && dueOn && !d.reminderHold ? nextReminderDate(dueOn, today, reminders) : null}
              dueOn={dueOn}
              hold={d.reminderHold}
              sent={sentReminders.length}
              lastSentAt={sentReminders.length ? String(sentReminders.map((x) => String(x.created_at)).sort().at(-1)) : null}
              canManage={d.permissions.includes("invoices_issue")}
              owing={owing}
            />
          </CardContent>
        </Card>
      )}
      <Deliveries rows={d.deliveries} permissions={d.permissions} />
      <Activity events={d.activity} />
    </PageContainer>
  );
}
