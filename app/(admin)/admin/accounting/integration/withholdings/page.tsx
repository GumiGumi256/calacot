import Link from "next/link";
import { randomUUID } from "node:crypto";
import { readWithholdingAccounting } from "@/lib/accounting/withholding";
import type { SearchParams } from "@/lib/accounting/reads";
import { guidanceFor, stageInfo, type IntegrationStage } from "@/lib/accounting/integration-catalog";
import { AccountingNav } from "@/components/accounting/shared";
import { Backfill, ProcessQueue } from "@/components/accounting/integration-forms";
import { PageContainer } from "@/components/layout/page-container";
import { PageHeader } from "@/components/layout/page-header";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { StatusBadge } from "@/components/ui/status-badge";
import { EmptyState } from "@/components/feedback/empty-state";
import { formatDate, formatMoney } from "@/lib/format";

function EventStatus({ id, status, error, journalId, journalNumber, disabled }: {
  id: string | null; status: string | null; error: string | null; journalId: string | null; journalNumber: string | null; disabled: boolean;
}) {
  return <div className="flex flex-col items-start gap-2">
    {id && status ? <><StatusBadge domain="integrationEvent" status={status} /><Link href={`/admin/accounting/integration/${id}`} className="underline">Review event</Link></> : <span>{disabled ? "Not captured — integration disabled" : "Not captured — historical capture needed"}</span>}
    {journalId && <Link href={`/admin/accounting/journals/${journalId}`} className="underline">Journal {journalNumber}</Link>}
    {error && <p className="max-w-xs text-xs text-muted-foreground">{guidanceFor(error).problem}</p>}
  </div>;
}

export default async function Page({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const d = await readWithholdingAccounting(await searchParams);
  const href = (page: number) => `?${new URLSearchParams({ filter: d.filter, page: String(page), ...(d.invoiceId ? { invoiceId: d.invoiceId } : {}) })}`;
  return <PageContainer>
    <PageHeader title="Client withholding reconciliation" description="Track each invoice settlement, certificate, accounting event and cancellation. Recording withholding does not itself post a journal or claim an income-tax credit."
      primaryAction={d.canOperate && d.stage !== "disabled" && <ProcessQueue requestKey={randomUUID()} disabled={d.stage === "isolated_test" && !d.testDatabase} />}
      secondaryActions={<Button variant="outline" nativeButton={false} render={<Link href="/admin/accounting/integration/reconciliation" />}>Source-to-ledger reconciliation</Button>} />
    <AccountingNav current="/admin/accounting/integration" />
    <Card>
      <CardHeader><CardTitle as="h2">Accounting stage: {stageInfo[d.stage as IntegrationStage]?.label ?? d.stage}</CardTitle><CardDescription>{stageInfo[d.stage as IntegrationStage]?.summary}</CardDescription></CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm">The accountant proposes and independently approves the settlement mapping. Cancellation reverses the original entry using its original accounts. Shadow previews are kept outside the general ledger.</p>
        <div className="flex flex-wrap gap-4">
          <Button variant="outline" nativeButton={false} render={<Link href="/admin/accounting/integration" />}>Integration settings and exceptions</Button>
          {d.canManage && <Button variant="outline" nativeButton={false} render={<Link href="/admin/accounting/integration/mappings" />}>Review event mappings</Button>}
          {d.canOperate && d.stage !== "disabled" && <Backfill requestKey={randomUUID()} />}
        </div>
        {d.stage !== "disabled" && <p className="text-sm text-muted-foreground">Historical capture scans all supported business records, including withholding and cancellations. It creates missing events once and posts nothing.</p>}
      </CardContent>
    </Card>
    <Card>
      <CardHeader><CardTitle as="h2">Withholding records</CardTitle><CardDescription>Certificate status is current source evidence. Accounting event snapshots preserve what was captured at the time.</CardDescription></CardHeader>
      <CardContent className="space-y-4">
        <form className="flex flex-wrap items-end gap-4">
          {d.invoiceId && <input type="hidden" name="invoiceId" value={d.invoiceId} />}
          <label className="flex flex-col gap-2 text-sm">Show<NativeSelect name="filter" defaultValue={d.filter}><option value="all">All records</option><option value="attention">Accounting needs attention</option><option value="missing-certificate">Certificates to collect</option></NativeSelect></label>
          <Button type="submit" variant="outline">Apply</Button>
          {d.invoiceId && <Link href="/admin/accounting/integration/withholdings">Show all invoices</Link>}
        </form>
        {!d.rows.length ? <EmptyState kind="no-records" title="No matching withholding records" description="Record tax withheld on the invoice, or choose a different filter." /> : <div className="overflow-x-auto"><Table>
          <TableHeader><TableRow><TableHead>Invoice and client</TableHead><TableHead className="text-right">Withheld</TableHead><TableHead>Certificate</TableHead><TableHead>Settlement accounting</TableHead><TableHead>Cancellation accounting</TableHead></TableRow></TableHeader>
          <TableBody>{d.rows.map(w => <TableRow key={w.id} id={`withholding-${w.id}`}>
            <TableCell><div className="font-medium">{d.canReadInvoices ? <Link href={`/admin/invoices/${w.invoice_id}`} className="underline">{w.invoice_number}</Link> : w.invoice_number}</div><div>{w.client}</div><div className="text-xs text-muted-foreground">Recorded {formatDate(w.created_at)}</div></TableCell>
            <TableCell className="text-right tabular-nums">{formatMoney(w.currency, w.amount)}{w.voided_at && <div className="text-xs text-muted-foreground">Cancelled {formatDate(w.voided_at)}</div>}</TableCell>
            <TableCell><StatusBadge domain="withholding" status={w.voided_at ? "voided" : w.certificate_reference ? "certified" : "pending"} />{w.certificate_reference && <p className="mt-2 text-sm">{w.certificate_reference} · {formatDate(w.certificate_date)}</p>}</TableCell>
            <TableCell><EventStatus id={w.record_event_id} status={w.record_status} error={w.record_error} journalId={w.record_journal_id} journalNumber={w.record_journal_number} disabled={d.stage === "disabled"} /></TableCell>
            <TableCell>{w.voided_at ? <><EventStatus id={w.void_event_id} status={w.void_status} error={w.void_error} journalId={w.void_journal_id} journalNumber={w.void_journal_number} disabled={d.stage === "disabled"} /><p className="mt-2 text-xs text-muted-foreground">{w.void_reason}</p></> : "Not cancelled"}</TableCell>
          </TableRow>)}</TableBody>
        </Table></div>}
        <nav aria-label="Withholding pages" className="flex items-center gap-4">
          <span className="text-sm text-muted-foreground">Page {d.page} · Up to 50 records per page</span>
          {d.page > 1 && <Button variant="outline" nativeButton={false} render={<Link href={href(d.page - 1)} />}>Previous</Button>}
          {d.hasMore && <Button variant="outline" nativeButton={false} render={<Link href={href(d.page + 1)} />}>Next</Button>}
        </nav>
      </CardContent>
    </Card>
  </PageContainer>;
}
