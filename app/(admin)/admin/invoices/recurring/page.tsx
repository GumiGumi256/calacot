import Link from "next/link";
import { readInvoiceSchedules } from "@/lib/sales/invoice-schedules";
import { InvoiceScheduleControls } from "@/components/sales/invoice-schedule-controls";
import { PageContainer } from "@/components/layout/page-container";
import { PageHeader } from "@/components/layout/page-header";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { formatMoney } from "@/lib/format";

export default async function Page() {
  const { schedules, canManage } = await readInvoiceSchedules();
  return <PageContainer>
    <PageHeader title="Recurring invoices" description="Review each occurrence before issuing. Schedules never issue or send invoices automatically." secondaryActions={<Link href="/admin/invoices">All invoices</Link>} />
    {!schedules.length && <Card><CardHeader><CardTitle>No recurring schedules</CardTitle><CardDescription>Open an issued direct invoice and choose Make recurring to reuse its lines and prices.</CardDescription></CardHeader><CardContent><Link href="/admin/invoices">Choose an invoice</Link></CardContent></Card>}
    {schedules.map((s) => <Card key={s.id} id={`schedule-${s.id}`}>
      <CardHeader>
        <CardTitle as="h2">{s.snapshot.title}</CardTitle>
        <CardDescription>{s.client} · {s.project} · {s.every_months === 1 ? "Monthly" : s.every_months === 3 ? "Quarterly" : "Yearly"} · {s.paused ? "Paused" : s.ready ? "Ready for review" : "Upcoming"}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p>Scheduled for {s.next_on}. Payment due {s.due_days} days after issuance. {formatMoney(s.currency, s.total)}.</p>
        <p>Email: {s.email || "Missing — update the client contact before issuing."}</p>
        {s.blocked && <p role="status">Issuance blocked: check the source invoice, client and project status and currency.</p>}
        <div className="overflow-x-auto"><Table>
          <TableHeader><TableRow><TableHead>Description</TableHead><TableHead className="text-right">Quantity</TableHead><TableHead className="text-right">Unit price</TableHead><TableHead className="text-right">Discount</TableHead><TableHead className="text-right">Tax</TableHead><TableHead className="text-right">Total</TableHead></TableRow></TableHeader>
          <TableBody>{s.snapshot.items.map((item) => <TableRow key={item.position}><TableCell>{item.description} ({item.unit})</TableCell><TableCell className="text-right tabular-nums">{item.quantity}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(s.currency, item.unitPrice)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(s.currency, item.discountAmount)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(s.currency, item.taxAmount)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(s.currency, item.total)}</TableCell></TableRow>)}</TableBody>
        </Table></div>
        {s.snapshot.scope && <p className="whitespace-pre-wrap">Scope: {s.snapshot.scope}</p>}
        {s.snapshot.terms && <p className="whitespace-pre-wrap">Terms: {s.snapshot.terms}</p>}
        {s.notes && <p className="whitespace-pre-wrap">Notes: {s.notes}</p>}
        <div className="flex flex-wrap gap-4"><Link href={`/admin/invoices/${s.source_id}`}>Source {s.source_number}</Link>{s.last_invoice_id && <Link href={`/admin/invoices/${s.last_invoice_id}`}>Last issued: {s.last_invoice_number}</Link>}</div>
        {canManage && <InvoiceScheduleControls id={s.id} scheduledOn={s.next_on} email={s.email} paused={s.paused} ready={s.ready} blocked={s.blocked} summary={`${s.snapshot.title} — ${s.client} — ${formatMoney(s.currency, s.total)}`} dueOn={s.due_on} />}
      </CardContent>
    </Card>)}
  </PageContainer>;
}
