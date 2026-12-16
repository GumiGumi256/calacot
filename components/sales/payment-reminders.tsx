"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { BellOffIcon, BellRingIcon, SendIcon } from "lucide-react";
import { invoiceReminderCommand } from "@/lib/sales/actions";
import { formatDate, formatDateTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { notify } from "@/components/feedback/notify";
import { TextField, FormMessage } from "./form-controls";

type Hold = { reason: string; created_at: string; actor: string } | null;

function scheduleText(offsets: number[], repeatDays: number) {
  const parts = offsets.map((o) => (o < 0 ? `${-o} ${o === -1 ? "day" : "days"} before the due date` : o === 0 ? "on the due date" : `${o} ${o === 1 ? "day" : "days"} after it`));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
  return `Emailed ${list}${repeatDays > 0 ? `, then every ${repeatDays} days while unpaid` : ""}.`;
}

export function PaymentReminders({ invoiceId, enabled, offsets, repeatDays, nextDate, dueOn, hold, sent, lastSentAt, canManage, owing }: {
  invoiceId: string; enabled: boolean; offsets: number[]; repeatDays: number; nextDate: string | null; dueOn: string | null;
  hold: Hold; sent: number; lastSentAt: string | null; canManage: boolean; owing: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [dialog, setDialog] = useState<"send" | "pause" | null>(null);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");

  function run(command: "send" | "pause" | "resume") {
    setMessage("");
    start(async () => {
      const result = await invoiceReminderCommand({ invoiceId, command, reason: command === "pause" ? reason : undefined });
      if (!result.ok) {
        if (command === "resume") notify.error("Could not resume reminders", { description: result.error });
        else setMessage(result.error);
        return;
      }
      setDialog(null);
      setReason("");
      notify.success(command === "send" ? "Reminder queued" : command === "pause" ? "Reminders paused" : "Reminders resumed",
        command === "send" ? "The client will receive it by email shortly; see Deliveries for its status." : undefined);
      router.refresh();
    });
  }

  let status: string;
  if (!owing) status = "Nothing is owed on this invoice, so no reminders are sent.";
  else if (!dueOn) status = "This invoice has no due date, so automatic reminders don't apply.";
  else if (hold) status = `Paused by ${hold.actor} on ${formatDateTime(hold.created_at)}: ${hold.reason}`;
  else if (!enabled) status = "Automatic reminders are switched off for the company. You can still send one manually.";
  else status = nextDate ? `On. Next reminder: ${formatDate(nextDate)}.` : "On. No further reminders are scheduled.";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1 text-sm">
          <p className="font-medium">{status}</p>
          {enabled && dueOn && owing && <p className="text-muted-foreground">{scheduleText(offsets, repeatDays)}</p>}
          <p className="text-muted-foreground">
            {sent ? `${sent} ${sent === 1 ? "reminder" : "reminders"} sent so far${lastSentAt ? `, last on ${formatDateTime(lastSentAt)}` : ""}.` : "No reminders sent yet."}
          </p>
        </div>
        {canManage && owing && (
          <div className="flex flex-wrap gap-2">
            {hold ? (
              <Button type="button" variant="outline" loading={pending} onClick={() => run("resume")}><BellRingIcon /> Resume reminders</Button>
            ) : (
              <Button type="button" variant="outline" disabled={pending} onClick={() => { setMessage(""); setDialog("pause"); }}><BellOffIcon /> Pause reminders</Button>
            )}
            {dueOn && !hold && (
              <Button type="button" variant="outline" disabled={pending} onClick={() => { setMessage(""); setDialog("send"); }}><SendIcon /> Send reminder now</Button>
            )}
          </div>
        )}
      </div>

      <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open && !pending) setDialog(null); }}>
        <DialogContent className="sm:max-w-md">
          {dialog === "send" ? (
            <>
              <DialogHeader>
                <DialogTitle>Send a payment reminder now?</DialogTitle>
                <DialogDescription>The client is emailed the amount still due, the due date and the invoice PDF.</DialogDescription>
              </DialogHeader>
              <FormMessage>{message}</FormMessage>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={pending} onClick={() => setDialog(null)}>Cancel</Button>
                <Button type="button" loading={pending} onClick={() => run("send")}>{pending ? "Sending…" : "Send reminder"}</Button>
              </DialogFooter>
            </>
          ) : (
            <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); run("pause"); }}>
              <DialogHeader>
                <DialogTitle>Pause reminders</DialogTitle>
                <DialogDescription>No automatic reminders are sent for this invoice until you resume them.</DialogDescription>
              </DialogHeader>
              <TextField label="Reason" value={reason} onChange={setReason} required placeholder="For example, payment plan agreed until March" />
              <FormMessage>{message}</FormMessage>
              <DialogFooter>
                <Button type="button" variant="outline" disabled={pending} onClick={() => setDialog(null)}>Cancel</Button>
                <Button type="submit" loading={pending}>{pending ? "Saving…" : "Pause reminders"}</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
