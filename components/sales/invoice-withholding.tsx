"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { FileCheck2Icon, PercentIcon } from "lucide-react";
import { invoiceWithholdingCommand } from "@/lib/sales/actions";
import { currencyDecimals, formatDate, formatMoney } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldGroup } from "@/components/ui/field";
import { StatusBadge } from "@/components/ui/status-badge";
import { notify } from "@/components/feedback/notify";
import { TextField, FormMessage } from "./form-controls";

export type Withholding = {
  id: string; amount: string; certificate_reference: string | null; certificate_date: string | null; note: string | null;
  created_at: string; recorded_by: string; voided_at: string | null; void_reason: string | null;
};
type Mode = { kind: "record" } | { kind: "certificate"; item: Withholding } | { kind: "void"; item: Withholding } | null;

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date());
/** The usual 6% of the invoice total, as a starting suggestion only (never more than is still due). */
function suggestion(currency: string, total: string, due: string) {
  const digits = currencyDecimals(currency);
  const value = Math.min(Number(total) * 0.06, Number(due));
  return value > 0 ? value.toFixed(digits) : "";
}

/** Tax the client withheld from this invoice (for example 6% WHT), settled by their withholding certificate. */
export function InvoiceWithholding({ invoiceId, currency, total, balance, withholdings, canRecord, canReadAccounting = false }: {
  invoiceId: string; currency: string; total: string; balance: string; withholdings: Withholding[]; canRecord: boolean; canReadAccounting?: boolean;
}) {
  const [mode, setMode] = useState<Mode>(null);
  const due = Number(balance);
  const active = withholdings.filter((w) => !w.voided_at);
  if (!withholdings.length && !canRecord) return null;
  return (
    <section className="space-y-2" aria-labelledby="withholding-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id="withholding-heading" className="font-semibold">Tax withheld by client</h3>
          <p className="text-sm text-muted-foreground">If the client paid less because they withheld tax (usually 6%), record it here. It settles that part of the invoice.</p>
        </div>
        {canRecord && due > 0 && (
          <Button type="button" variant="outline" onClick={() => setMode({ kind: "record" })}>
            <PercentIcon /> Record tax withheld
          </Button>
        )}
      </div>
      {withholdings.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {withholdings.map((w) => (
            <li key={w.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3 text-sm">
              <span className="min-w-0 flex-1">
                <span className={`font-medium tabular-nums ${w.voided_at ? "line-through text-muted-foreground" : ""}`}>{formatMoney(currency, w.amount)}</span>
                <span className="block text-muted-foreground">
                  {w.certificate_reference ? `Certificate ${w.certificate_reference} · ${formatDate(w.certificate_date)}` : "No certificate yet"} · recorded by {w.recorded_by} on {formatDate(w.created_at)}
                </span>
                {w.voided_at && <span className="block text-muted-foreground">Cancelled {formatDate(w.voided_at)}: {w.void_reason}</span>}
              </span>
              <StatusBadge domain="withholding" status={w.voided_at ? "voided" : w.certificate_reference ? "certified" : "pending"} />
              {canRecord && !w.voided_at && (
                <div className="flex flex-wrap gap-2">
                  {!w.certificate_reference && (
                    <Button type="button" size="sm" variant="outline" onClick={() => setMode({ kind: "certificate", item: w })}>
                      <FileCheck2Icon /> Add certificate
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" onClick={() => setMode({ kind: "void", item: w })}>Cancel entry</Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {active.some((w) => !w.certificate_reference) && (
        <p className="text-sm text-muted-foreground">Ask the client for the certificate so the accountant can review the evidence and any income-tax credit.</p>
      )}
      {withholdings.length > 0 && <p className="text-sm text-muted-foreground">Accounting settlement is reviewed separately from the sales balance. {canReadAccounting && <Link className="underline" href={`/admin/accounting/integration/withholdings?invoiceId=${invoiceId}`}>Review accounting events and certificates</Link>}</p>}
      <WithholdingDialog key={mode ? `${mode.kind}-${"item" in mode ? mode.item.id : ""}` : "closed"} mode={mode} onClose={() => setMode(null)}
        invoiceId={invoiceId} currency={currency} due={due} suggested={suggestion(currency, total, balance)} />
    </section>
  );
}

function WithholdingDialog({ mode, onClose, invoiceId, currency, due, suggested }: {
  mode: Mode; onClose: () => void; invoiceId: string; currency: string; due: number; suggested: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const [amount, setAmount] = useState(suggested);
  const [certificate, setCertificate] = useState("");
  const [certificateDate, setCertificateDate] = useState("");
  const [reason, setReason] = useState("");
  // One id per opened form, so a retry after a network failure cannot record the same entry twice.
  const [recordId] = useState(() => crypto.randomUUID());
  if (!mode) return null;
  const max = Math.max(0, due);
  const title = mode.kind === "record" ? "Record tax withheld" : mode.kind === "certificate" ? "Add withholding certificate" : "Cancel withholding entry";

  function run() {
    setMessage("");
    if (!mode) return;
    if (mode.kind === "record") {
      if (!/^\d{1,15}(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0 || Number(amount) > max) { setMessage(`Enter an amount greater than zero, up to ${formatMoney(currency, max)}.`); return; }
      if (!!certificate.trim() !== !!certificateDate) { setMessage("Enter both the certificate number and its date, or leave both empty."); return; }
    }
    if (mode.kind === "certificate" && (!certificate.trim() || !certificateDate)) { setMessage("Enter the certificate number and its date."); return; }
    if (mode.kind === "void" && reason.trim().length < 3) { setMessage("Give a reason for cancelling this entry."); return; }
    const input = mode.kind === "record"
      ? { command: "record", id: recordId, invoiceId, amount, ...(certificate.trim() ? { certificateReference: certificate.trim(), certificateDate } : {}) }
      : mode.kind === "certificate"
        ? { command: "certificate", id: mode.item.id, certificateReference: certificate.trim(), certificateDate }
        : { command: "void", id: mode.item.id, reason: reason.trim() };
    start(async () => {
      try {
        const result = await invoiceWithholdingCommand(input);
        if (!result.ok) { setMessage(result.error); return; }
        onClose();
        notify.success(mode.kind === "record" ? "Tax withheld recorded" : mode.kind === "certificate" ? "Certificate saved" : "Entry cancelled",
          mode.kind === "void" ? "The amount is due on the invoice again." : "The invoice balance is updated.");
        router.refresh();
      } catch {
        setMessage("Could not save. Please try again.");
      }
    });
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); run(); }}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {mode.kind === "record" && "Enter the amount the client deducted, as shown on their payment advice or certificate. The certificate can be added later."}
              {mode.kind === "certificate" && `For the ${formatMoney(currency, mode.item.amount)} withheld. The certificate cannot be changed once saved.`}
              {mode.kind === "void" && `The ${formatMoney(currency, mode.item.amount)} will be due on the invoice again. Use this only if the entry was a mistake.`}
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {mode.kind === "record" && (
              <TextField label={`Amount withheld (${currency})`} value={amount} onChange={setAmount} required
                hint={`The suggestion is 6% of the invoice total. Up to ${formatMoney(currency, max)} is still due.`} />
            )}
            {mode.kind !== "void" && (
              <>
                <TextField label={mode.kind === "record" ? "Certificate number (optional)" : "Certificate number"} value={certificate} onChange={setCertificate} required={mode.kind === "certificate"} />
                <TextField label={mode.kind === "record" ? "Certificate date (optional)" : "Certificate date"} type="date" max={today()} value={certificateDate} onChange={setCertificateDate} required={mode.kind === "certificate"} />
              </>
            )}
            {mode.kind === "void" && <TextField label="Reason" value={reason} onChange={setReason} multiline required />}
          </FieldGroup>
          <FormMessage>{message}</FormMessage>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Back</Button>
            <Button type="submit" loading={pending} variant={mode.kind === "void" ? "destructive" : "default"}>
              {pending ? "Saving…" : mode.kind === "record" ? "Record tax withheld" : mode.kind === "certificate" ? "Save certificate" : "Cancel entry"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
