"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { TextField, ChoiceField, FormMessage } from "./form-controls";
import { createInvoiceSchedule, issueScheduledInvoice, pauseInvoiceSchedule } from "@/lib/sales/actions";
import { notify } from "@/components/feedback/notify";

export function CreateInvoiceSchedule({ sourceInvoiceId, today }: { sourceInvoiceId: string; today: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [id, setId] = useState("");
  const [firstOn, setFirstOn] = useState(() => {
    const [year, month, day] = today.split("-").map(Number);
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, month, Math.min(day, lastDay))).toISOString().slice(0, 10);
  });
  const [months, setMonths] = useState("1");
  const [days, setDays] = useState("14");
  const [message, setMessage] = useState("");
  return <>
    <Button variant="outline" onClick={() => { setId(crypto.randomUUID()); setMessage(""); setOpen(true); }}>Make recurring</Button>
    <Dialog open={open} onOpenChange={(value) => { if (!pending) setOpen(value); }}>
      <DialogContent>
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          start(async () => {
            try {
              const r = await createInvoiceSchedule({ id, sourceInvoiceId, firstOn, everyMonths: Number(months), dueDays: Number(days) });
              if (!r.ok) { setMessage(r.error); return; }
              notify.success("Recurring schedule saved", "Staff must review and issue each occurrence.");
              setOpen(false); router.push(`/admin/invoices/recurring#schedule-${r.value}`);
            } catch { setMessage("The result could not be confirmed. Try again with the same details."); }
          });
        }}>
          <DialogHeader><DialogTitle>Make this invoice recurring</DialogTitle><DialogDescription>The same lines and prices will be prepared each time. Staff must confirm each invoice before it is issued and delivery is queued.</DialogDescription></DialogHeader>
          <TextField label="First recurring date" type="date" value={firstOn} onChange={setFirstOn} min={today} required />
          <ChoiceField label="Repeat" value={months} onChange={setMonths} options={[{ value: "1", label: "Monthly" }, { value: "3", label: "Quarterly" }, { value: "12", label: "Yearly" }]} />
          <TextField label="Payment due after issuance (days)" type="number" value={days} onChange={setDays} min="0" max="365" required />
          <FormMessage>{message}</FormMessage>
          <DialogFooter><Button variant="outline" type="button" disabled={pending} onClick={() => setOpen(false)}>Cancel</Button><Button type="submit" loading={pending}>Save schedule</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </>;
}

export function InvoiceScheduleControls({ id, scheduledOn, email, paused, ready, blocked, summary, dueOn }: {
  id: string; scheduledOn: string; email: string | null; paused: boolean; ready: boolean; blocked: boolean; summary: string; dueOn: string;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<"issue" | "pause" | null>(null);
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const choose = (value: "issue" | "pause") => { setMessage(""); setDialog(value); };
  return <div className="flex flex-wrap gap-4">
    {ready && <Button disabled={blocked || !email} onClick={() => choose("issue")}>Review and issue</Button>}
    <Button variant="outline" onClick={() => choose("pause")}>{paused ? "Resume schedule" : "Pause schedule"}</Button>
    <Dialog open={dialog !== null} onOpenChange={(value) => { if (!value && !pending) setDialog(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{dialog === "issue" ? "Issue this recurring invoice?" : paused ? "Resume this schedule?" : "Pause this schedule?"}</DialogTitle>
          <DialogDescription>{dialog === "issue"
            ? `${summary}. Scheduled for ${scheduledOn}; payment due ${dueOn}. Issue now and queue email to ${email}, plus WhatsApp to consented contacts under the current delivery settings.`
            : paused ? "The next unissued occurrence will be available for review. Overdue occurrences are handled individually; none are issued automatically." : "No further occurrences can be issued until you resume this schedule."}</DialogDescription>
        </DialogHeader>
        <FormMessage>{message}</FormMessage>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => setDialog(null)}>Cancel</Button>
          <Button loading={pending} onClick={() => start(async () => {
            try {
              if (dialog === "issue") {
                const r = await issueScheduledInvoice({ id, scheduledOn, email, dueOn });
                if (!r.ok) { setMessage(r.error); return; }
                notify.success(r.value.already ? "Invoice already issued" : "Invoice issued");
                setDialog(null); router.push(`/admin/invoices/${r.value.id}`);
              } else {
                const r = await pauseInvoiceSchedule({ id, paused: !paused });
                if (!r.ok) { setMessage(r.error); return; }
                notify.success(paused ? "Schedule resumed" : "Schedule paused");
                setDialog(null); router.refresh();
              }
            } catch { setMessage("The result could not be confirmed. Retry to check the same occurrence safely."); }
          })}>{dialog === "issue" ? "Issue invoice" : paused ? "Resume schedule" : "Pause schedule"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
