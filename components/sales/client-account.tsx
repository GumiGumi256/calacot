import Link from "next/link";
import { Download } from "lucide-react";
import type { ClientStatement } from "@/lib/sales/statement";
import { formatDate, formatMoney } from "@/lib/format";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const RECENT = 10;
const kindLabel = { invoice: "Invoice", payment: "Payment", credit_note: "Credit note", refund: "Refund", withholding: "Tax withheld", withholding_void: "Withholding cancelled" } as const;
const kindHref = { invoice: "invoices", payment: null, credit_note: null, refund: null, withholding: null, withholding_void: null } as const;

/** Balance, ageing, unpaid invoices and recent activity per currency, plus the statement download. */
export function ClientAccount({ clientId, account }: { clientId: string; account: ClientStatement }) {
  const yearStart = `${account.today.slice(0, 4)}-01-01`;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Account</CardTitle>
        <CardDescription>What this client owes, as of {formatDate(account.today)}. Payments still being verified are not included.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <form method="get" action={`/api/sales/clients/${clientId}/statement`} className="flex flex-wrap items-end gap-3">
          <Field className="w-auto">
            <FieldLabel htmlFor="statement-from">From</FieldLabel>
            <Input id="statement-from" name="from" type="date" max={account.today} defaultValue={yearStart} required />
          </Field>
          <Field className="w-auto">
            <FieldLabel htmlFor="statement-to">To</FieldLabel>
            <Input id="statement-to" name="to" type="date" max={account.today} defaultValue={account.today} required />
          </Field>
          <Button type="submit" variant="outline">
            <Download aria-hidden="true" />
            Download statement
          </Button>
        </form>
        {account.currencies.length === 0 ? (
          <p className="text-muted-foreground text-sm">No issued invoices or payments yet.</p>
        ) : null}
        {account.currencies.map((c) => {
          const recent = c.rows.slice(-RECENT).reverse();
          const closing = Number(c.closing);
          return (
            <section key={c.currency} className="flex flex-col gap-4" aria-label={`${c.currency} account`}>
              <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground text-sm">{closing < 0 ? "In credit" : "Balance due"}</dt>
                  <dd className="text-xl font-semibold tabular-nums">{formatMoney(c.currency, Math.abs(closing))}</dd>
                </div>
                {c.aging ? (
                  <>
                    <div>
                      <dt className="text-muted-foreground text-sm">Overdue</dt>
                      <dd className="tabular-nums">{formatMoney(c.currency, Number(c.aging.days1to30) + Number(c.aging.days31to60) + Number(c.aging.days61to90) + Number(c.aging.over90))}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground text-sm">Over 60 days</dt>
                      <dd className="tabular-nums">{formatMoney(c.currency, Number(c.aging.days61to90) + Number(c.aging.over90))}</dd>
                    </div>
                  </>
                ) : null}
                <div>
                  <dt className="text-muted-foreground text-sm">Not yet applied</dt>
                  <dd className="tabular-nums">{formatMoney(c.currency, c.unapplied)}</dd>
                </div>
              </dl>
              {c.awaitingVerification.count > 0 ? (
                <p className="text-sm">
                  {formatMoney(c.currency, c.awaitingVerification.amount)} from {c.awaitingVerification.count} payment{c.awaitingVerification.count === 1 ? "" : "s"} is waiting to be verified.{" "}
                  <Link href="/admin/payments?status=submitted" className="underline underline-offset-4">Review payments</Link>
                </p>
              ) : null}
              {c.open && c.open.length > 0 ? (
                <div>
                  <h3 className="mb-2 text-sm font-medium">Unpaid invoices</h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Invoice</TableHead>
                        <TableHead>Due</TableHead>
                        <TableHead className="text-right">Total</TableHead>
                        <TableHead className="text-right">Still due</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {c.open.map((o) => (
                        <TableRow key={o.id}>
                          <TableCell><Link href={`/admin/invoices/${o.id}`} className="font-medium underline-offset-4 hover:underline">{o.number}</Link></TableCell>
                          <TableCell>
                            {o.dueOn ? formatDate(o.dueOn) : "No due date"}
                            {o.daysLate > 0 ? <span className="text-destructive"> · {o.daysLate} day{o.daysLate === 1 ? "" : "s"} overdue</span> : null}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{formatMoney(c.currency, o.total)}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatMoney(c.currency, o.balance)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : null}
              {recent.length > 0 ? (
                <div>
                  <h3 className="mb-2 text-sm font-medium">Recent activity</h3>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Date</TableHead>
                        <TableHead>Details</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                        <TableHead className="text-right">Balance</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {recent.map((r) => {
                        const route = kindHref[r.kind];
                        const charge = Number(r.debit) > 0;
                        return (
                          <TableRow key={r.kind + r.id}>
                            <TableCell className="whitespace-nowrap">{formatDate(r.date)}</TableCell>
                            <TableCell>
                              <span className="font-medium">{route ? <Link href={`/admin/${route}/${r.id}`} className="underline-offset-4 hover:underline">{r.reference}</Link> : r.reference}</span>
                              <span className="text-muted-foreground block text-xs">{r.description || kindLabel[r.kind]}</span>
                            </TableCell>
                            <TableCell className="text-right tabular-nums">{charge ? formatMoney(c.currency, r.debit) : formatMoney(c.currency, -Number(r.credit))}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatMoney(c.currency, r.balance)}</TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              ) : null}
            </section>
          );
        })}
      </CardContent>
    </Card>
  );
}
