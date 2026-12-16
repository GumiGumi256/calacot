"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2Icon, DownloadIcon, PlusIcon, Share2Icon } from "lucide-react";
import { paymentCommand } from "@/lib/sales/actions";
import { formatDateTime, formatMoney } from "@/lib/format";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldGroup } from "@/components/ui/field";
import { StatusBadge } from "@/components/ui/status-badge";
import { notify } from "@/components/feedback/notify";
import { TextField, ChoiceField, FormMessage } from "./form-controls";
import { ShareDocument } from "./share-document";

type Payment = Record<string, unknown>;

const methods = [
  { value: "bank_transfer", label: "Bank transfer" },
  { value: "mobile_money", label: "Mobile money" },
  { value: "cash", label: "Cash" },
  { value: "other", label: "Other" },
];
const methodLabel = (value: unknown) => methods.find((m) => m.value === value)?.label ?? String(value).replaceAll("_", " ");

/** Runs one payment command at a time, reusing its idempotency key when the same request is retried after a failure. */
function useSubmit() {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const key = useRef("");
  const inFlight = useRef(false);
  function reset() { key.current = ""; setMessage(""); }
  function submit(run: (key: string) => Promise<string | null>) {
    if (inFlight.current) return;
    inFlight.current = true;
    key.current ||= crypto.randomUUID();
    const requestKey = key.current;
    start(async () => {
      try {
        const error = await run(requestKey);
        if (error) setMessage(error); else key.current = "";
      } catch {
        setMessage("Could not save the payment. Please try again.");
      } finally {
        inFlight.current = false;
      }
    });
  }
  return { pending, message, setMessage, reset, submit };
}

export function PaymentForm({ invoiceId, payments, currency, balance, canDownloadReceipts }: {
  invoiceId: string; payments: Payment[]; currency: string; balance: string; canDownloadReceipts: boolean;
}) {
  const [recordOpen, setRecordOpen] = useState(false);
  // null: closed; "": choose a payment in the dialog; an id: apply that payment.
  const [applyId, setApplyId] = useState<string | null>(null);
  const [sharing, setSharing] = useState("");
  const due = Number(balance);
  const eligible = payments.filter((p) => p.status !== "rejected" && Number(p.available) > 0 && Number(p.applied_here) === 0);
  const applied = payments.filter((p) => Number(p.applied_here) > 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-muted/30 p-4">
        <div>
          <p className="text-sm text-muted-foreground">Current amount due</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums">{formatMoney(currency, balance)}</p>
          <p className="mt-2 text-sm text-muted-foreground">Verified payments applied to this invoice, credit notes and tax withheld by the client reduce this balance.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {eligible.length > 0 && due > 0 && (
            <Button type="button" variant="outline" onClick={() => setApplyId(eligible.length === 1 ? String(eligible[0].id) : "")}>
              <CheckCircle2Icon /> Verify and apply ({eligible.length})
            </Button>
          )}
          <Button type="button" onClick={() => setRecordOpen(true)}>
            <PlusIcon /> Record payment
          </Button>
        </div>
      </div>

      {eligible.length > 0 && (
        <section className="space-y-2" aria-labelledby="payments-waiting">
          <h3 id="payments-waiting" className="font-semibold">Waiting to be applied</h3>
          <p className="text-sm text-muted-foreground">Check each payment against your bank or mobile money records, then apply it to this invoice.</p>
          <ul className="divide-y rounded-lg border">
            {eligible.map((p) => (
              <li key={String(p.id)} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="font-medium break-words">{String(p.reference)}</span>
                  <span className="block text-muted-foreground">{methodLabel(p.method)} · {formatDateTime(String(p.received_at))}</span>
                </span>
                <StatusBadge domain="payment" status={String(p.status)} />
                <span className="font-medium tabular-nums">{formatMoney(currency, String(p.available))} available</span>
                <Button type="button" size="sm" variant="outline" disabled={due <= 0} onClick={() => setApplyId(String(p.id))}>
                  {p.status === "confirmed" ? "Apply" : "Verify and apply"}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {applied.length > 0 && (
        <section className="space-y-2" aria-labelledby="payments-applied">
          <h3 id="payments-applied" className="font-semibold">Payments applied to this invoice</h3>
          <p className="text-sm text-muted-foreground">Amounts shown are original allocations; the balance above also reflects credits and refunds.</p>
          <ul className="divide-y rounded-lg border">
            {applied.map((p) => {
              const id = String(p.id);
              const receipt = canDownloadReceipts && p.status === "confirmed" && !!p.receipt_number;
              return (
                <li key={id} className="space-y-3 p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <span className="min-w-0 flex-1">
                      <span className="font-medium break-words">{String(p.reference)}</span>
                      <span className="block text-muted-foreground">{p.receipt_number ? `Receipt ${p.receipt_number} · ` : ""}{formatDateTime(String(p.received_at))}</span>
                    </span>
                    <span className="font-medium tabular-nums">{formatMoney(currency, String(p.applied_here))} applied</span>
                    {receipt && (
                      <div className="flex flex-wrap gap-2">
                        <a className={buttonVariants({ variant: "outline", size: "sm" })} href={`/api/sales/payments/${id}/receipt`}>
                          <DownloadIcon /> Receipt
                        </a>
                        <Button type="button" size="sm" variant="ghost" aria-expanded={sharing === id} onClick={() => setSharing(sharing === id ? "" : id)}>
                          <Share2Icon /> Share
                        </Button>
                      </div>
                    )}
                  </div>
                  {receipt && sharing === id && <ShareDocument kind="receipt" id={id} />}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {eligible.length === 0 && applied.length === 0 && (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No payments recorded for this invoice yet. Record money received to start.</p>
      )}

      <RecordPaymentDialog open={recordOpen} onOpenChange={setRecordOpen} invoiceId={invoiceId} currency={currency} />
      <ApplyPaymentDialog paymentId={applyId} onClose={() => setApplyId(null)} invoiceId={invoiceId} currency={currency} due={due} eligible={eligible} />
    </div>
  );
}

function RecordPaymentDialog({ open, onOpenChange, invoiceId, currency }: {
  open: boolean; onOpenChange: (open: boolean) => void; invoiceId: string; currency: string;
}) {
  const router = useRouter();
  const { pending, message, setMessage, reset, submit } = useSubmit();
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("bank_transfer");
  const [reference, setReference] = useState("");
  const [receivedAt, setReceivedAt] = useState("");

  function change(next: boolean) {
    if (pending) return;
    if (next) { reset(); setAmount(""); setMethod("bank_transfer"); setReference(""); setReceivedAt(""); }
    onOpenChange(next);
  }
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className="sm:max-w-md">
        <form className="grid gap-4" onSubmit={(event) => {
          event.preventDefault();
          if (!receivedAt) { setMessage("Enter the date and time the money was received."); return; }
          submit(async (key) => {
            const result = await paymentCommand({
              command: "submit", invoiceId, amount, method, reference,
              receivedAt: new Date(receivedAt).toISOString(), evidence: "", key,
            });
            if (!result.ok) return result.error;
            onOpenChange(false);
            notify.success("Payment recorded", "It is waiting to be verified and applied to this invoice.");
            router.refresh();
            return null;
          });
        }}>
          <DialogHeader>
            <DialogTitle>Record payment</DialogTitle>
            <DialogDescription>Save the money received. The balance changes only after the payment is verified and applied.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <TextField label={`Amount received (${currency})`} value={amount} onChange={setAmount} required placeholder="For example, 500000" />
            <ChoiceField label="Payment method" value={method} onChange={setMethod} options={methods} />
            <TextField label="Payment reference" value={reference} onChange={setReference} required hint="The bank or mobile money reference, or a cash receipt number." />
            <TextField label="Date and time received" value={receivedAt} type="datetime-local" onChange={setReceivedAt} required />
          </FieldGroup>
          <FormMessage>{message}</FormMessage>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => change(false)}>Cancel</Button>
            <Button type="submit" loading={pending}>{pending ? "Saving…" : "Record payment"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ApplyPaymentDialog({ paymentId, onClose, invoiceId, currency, due, eligible }: {
  paymentId: string | null; onClose: () => void; invoiceId: string; currency: string; due: number; eligible: Payment[];
}) {
  const router = useRouter();
  const { pending, message, setMessage, reset, submit } = useSubmit();
  const [opened, setOpened] = useState<string | null>(null);
  const [chosen, setChosen] = useState("");
  const [amount, setAmount] = useState("");
  const [evidence, setEvidence] = useState("");
  const open = paymentId !== null;
  const fixed = !!paymentId;

  function choose(id: string) {
    const payment = eligible.find((p) => p.id === id);
    setChosen(id);
    setAmount(payment ? String(Math.max(0, Math.min(Number(payment.available), due))) : "");
    setEvidence(""); reset();
  }
  // Start fresh each time the dialog opens (adjusting state during render, not in an effect).
  if (paymentId !== opened) {
    setOpened(paymentId);
    if (paymentId !== null) choose(paymentId);
  }

  const selected = eligible.find((p) => p.id === chosen);
  const candidate = Number(amount);
  const max = selected ? Math.min(Number(selected.available), due) : 0;
  const valid = !!selected && /^\d{1,15}(\.\d{1,2})?$/.test(amount) && candidate > 0 && candidate <= max;
  const verifying = selected?.status === "submitted";

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <form className="grid gap-4" onSubmit={(event) => {
          event.preventDefault();
          if (!selected) { setMessage("Select a payment first."); return; }
          if (!valid) { setMessage(`Enter an amount greater than zero, up to ${formatMoney(currency, String(max))}.`); return; }
          submit(async (key) => {
            const result = await paymentCommand({
              command: "verify", invoiceId, paymentId: chosen, amount,
              method: String(selected.method), reference: String(selected.reference),
              receivedAt: new Date().toISOString(), evidence, key,
            });
            if (!result.ok) return result.error;
            onClose();
            notify.success("Payment applied", "The balance is updated and the client confirmation has been queued.");
            router.refresh();
            return null;
          });
        }}>
          <DialogHeader>
            <DialogTitle>{verifying || !selected ? "Verify and apply payment" : "Apply payment"}</DialogTitle>
            <DialogDescription>Check the payment against your records, then choose how much to apply to this invoice.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {!fixed && (
              <ChoiceField label="Payment" value={chosen} onChange={choose} placeholder="Select a payment" options={eligible.map((p) => ({
                value: String(p.id),
                label: `${p.reference} · ${formatMoney(currency, String(p.available))} available`,
              }))} />
            )}
            {selected && (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-lg border bg-muted/30 p-3 text-sm">
                <dt className="text-muted-foreground">Reference</dt>
                <dd className="break-words">{String(selected.reference)}</dd>
                <dt className="text-muted-foreground">Received</dt>
                <dd>{formatMoney(currency, String(selected.amount))} · {methodLabel(selected.method)} · {formatDateTime(String(selected.received_at))}</dd>
                <dt className="text-muted-foreground">Status</dt>
                <dd><StatusBadge domain="payment" status={String(selected.status)} /></dd>
              </dl>
            )}
            {selected && (
              <TextField label={`Amount to apply (${currency})`} value={amount} onChange={setAmount} required hint={`Up to ${formatMoney(currency, String(max))} can be applied to this invoice.`} />
            )}
            {selected && valid && (
              <p className="text-sm">Balance after applying: <strong className="tabular-nums">{formatMoney(currency, Math.max(0, due - candidate))}</strong></p>
            )}
            {verifying && (
              <TextField label="Verification evidence" value={evidence} onChange={setEvidence} multiline required hint="For example, the bank statement or mobile money transaction you checked." />
            )}
          </FieldGroup>
          <FormMessage>{message}</FormMessage>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={pending} disabled={!selected || due <= 0}>
              {pending ? "Saving…" : verifying ? "Verify and apply" : "Apply payment"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
