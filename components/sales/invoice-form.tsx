"use client";
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { PlusIcon, SendIcon } from "lucide-react";
import { issueDirectInvoice, getInvoicePickers } from "@/lib/sales/actions";
import { totals } from "@/lib/sales/money";
import { formatMoney } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useUnsavedChangesGuard } from "@/components/feedback/use-unsaved-changes";
import { notify } from "@/components/feedback/notify";
import { TextField, ChoiceField } from "./form-controls";
import { ProjectForm } from "./project-form";
import { QuoteLines, customLine, type QuoteLine } from "./quote-lines";
import { Section } from "./quote-form";

type Option = { id: string; name: string };
type ProjectOption = Option & { code: string; status: string; division: string; currency: string };
type ContactOption = Option & { email: string };
export type InvoicePickers = { clients: Option[]; projects: ProjectOption[]; contacts: ContactOption[] };
type FormState = {
  clientId: string;
  projectId: string;
  contactId: string;
  title: string;
  scope: string;
  terms: string;
  notes: string;
  dueOn: string;
  items: QuoteLine[];
};

const statusLabel: Record<string, string> = { planned: "Planned", active: "Active", on_hold: "On hold" };

/**
 * Issue an invoice directly for a client's project, without a quotation. Issuing is final: the invoice is
 * numbered, its PDF frozen and emailed to the chosen contact in one step, so a confirmation precedes it.
 */
export function InvoiceForm({
  invoiceId,
  pickers,
  initial,
  taxRate,
  today,
  defaultDue,
  can,
  owners,
}: {
  /** Generated on the server; a repeated submission returns the invoice already issued. */
  invoiceId: string;
  pickers: InvoicePickers;
  initial: { clientId: string; projectId: string };
  taxRate: string;
  /** Kampala calendar dates (YYYY-MM-DD). */
  today: string;
  defaultDue: string;
  can: { pick: boolean; override: boolean };
  /** Staff for a new project's manager; null when the user cannot create projects. */
  owners: Record<string, unknown>[] | null;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [message, setMessage] = useState("");
  const [data, setData] = useState(pickers);
  const [search, setSearch] = useState("");
  const [projectOpen, setProjectOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [form, setForm] = useState<FormState>(() => ({
    clientId: initial.clientId,
    projectId: initial.projectId,
    contactId: pickers.contacts[0]?.id ?? "",
    title: "",
    scope: "",
    terms: "",
    notes: "",
    dueOn: defaultDue,
    items: [customLine(taxRate)],
  }));
  const snapshot = (value: FormState) => JSON.stringify({ ...value, items: value.items.map(({ _key, ...rest }) => (void _key, rest)) });
  const [baseline] = useState(() => snapshot(form));
  const [issued, setIssued] = useState(false);
  const dirty = !issued && snapshot(form) !== baseline;
  useUnsavedChangesGuard(dirty && !pending);
  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setMessage("");
    setForm((f) => ({ ...f, [key]: value }));
  };

  useEffect(() => {
    let active = true;
    const t = setTimeout(() => {
      void getInvoicePickers(form.clientId || undefined, search)
        .then((r) => {
          if (!active) return;
          setData(r as InvoicePickers);
          // Keep the delivery contact valid for the selected client.
          setForm((f) => (f.contactId && r.contacts.some((c) => c.id === f.contactId) ? f : { ...f, contactId: String(r.contacts[0]?.id ?? "") }));
        })
        .catch(() => {
          if (active) setMessage("Could not load client and project options.");
        });
    }, 300);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [form.clientId, search]);

  const project = data.projects.find((p) => p.id === form.projectId);
  const contact = data.contacts.find((c) => c.id === form.contactId);
  const client = data.clients.find((c) => c.id === form.clientId);
  const currency = project?.currency ?? "UGX";
  let total: string | null = null;
  try {
    total = totals(form.items, taxRate).total;
  } catch {}

  /** The first problem, and the form section to scroll to so it can be fixed. */
  function validate(): [string, string] | null {
    if (!form.clientId) return ["Choose the client to bill.", "invoice-client"];
    if (!project) return ["Choose the project this invoice is for.", "invoice-client"];
    if (!contact) return ["Choose a contact with an email address to receive the invoice.", "invoice-client"];
    if (!form.title.trim()) return ["Give the invoice a title.", "invoice-details"];
    const undescribed = form.items.findIndex((l) => !l.description.trim());
    if (undescribed >= 0) return [`Line ${undescribed + 1} needs a description.`, "invoice-lines"];
    if (!total) return ["Check the line items: use numbers only (e.g. 5750000), a quantity above zero, and a total above zero.", "invoice-lines"];
    if (!form.dueOn || form.dueOn < today) return ["Choose a due date from today onwards.", "invoice-terms"];
    return null;
  }

  function issue() {
    start(async () => {
      const r = await issueDirectInvoice({
        id: invoiceId,
        clientId: form.clientId,
        projectId: form.projectId,
        contactId: form.contactId,
        currency,
        title: form.title,
        scope: form.scope,
        terms: form.terms,
        notes: form.notes,
        dueOn: form.dueOn,
        items: form.items.map((l) => ({
          description: l.description,
          unit: l.unit,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          discountAmount: l.discountAmount,
          taxRate: l.taxRate,
          name: l.name || undefined,
        })),
      });
      if (r.ok) {
        setIssued(true);
        setConfirmOpen(false);
        notify.success(r.value.already ? `Invoice ${r.value.number} was already issued` : `Invoice ${r.value.number} issued`);
        router.push(`/admin/invoices/${r.value.id}`);
        router.refresh();
      } else {
        setConfirmOpen(false);
        setMessage(r.error);
      }
    });
  }

  return (
    <>
      <form
        className="flex flex-col"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const problem = validate();
          if (!problem) return setConfirmOpen(true);
          setMessage(problem[0]);
          document.getElementById(`${problem[1]}-title`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }}
      >
        <Section step={1} id="invoice-client" title="Client and project" description="Who you are billing, the project the work belongs to, and who receives the invoice by email.">
          <TextField label="Search clients" value={search} onChange={setSearch} placeholder="Type a name to narrow the list" />
          <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
            <ChoiceField
              label="Client"
              value={form.clientId}
              onChange={(v) => setForm((f) => ({ ...f, clientId: v, projectId: "", contactId: "" }))}
              options={data.clients.map((c) => ({ value: c.id, label: c.name }))}
            />
            <ChoiceField
              label="Send to"
              value={form.contactId}
              onChange={(v) => update("contactId", v)}
              hint={form.clientId && !data.contacts.length ? "This client has no contact with an email yet. Add one on the client page." : "The invoice PDF is emailed to this person."}
              options={data.contacts.map((c) => ({ value: c.id, label: `${c.name} · ${c.email}` }))}
            />
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">
              <ChoiceField
                label="Project"
                value={form.projectId}
                onChange={(v) => update("projectId", v)}
                hint={
                  project
                    ? `Billed in ${project.currency} · ${project.division}`
                    : form.clientId && !data.projects.length
                      ? "This client has no open project yet."
                      : "Planned, active and on-hold projects of this client."
                }
                options={data.projects.map((p) => ({ value: p.id, label: `${p.name} · ${p.code} · ${statusLabel[p.status] ?? p.status}` }))}
              />
            </div>
            {owners && (
              <Button type="button" variant="outline" disabled={!form.clientId} onClick={() => setProjectOpen(true)}>
                <PlusIcon /> New project
              </Button>
            )}
          </div>
        </Section>

        <Section step={2} id="invoice-details" title="Invoice details" description="What the client sees at the top of the invoice.">
          <TextField label="Invoice title" value={form.title} onChange={(v) => update("title", v)} placeholder="e.g. Site supervision, November" required />
          <TextField label="Description (optional)" value={form.scope} onChange={(v) => update("scope", v)} hint="The work this invoice covers. Shown on the invoice when filled in." multiline />
        </Section>

        <Section step={3} id="invoice-lines" title="Line items" description={project ? `Prices in ${currency}. Tax of ${taxRate}% applies to every line; the server recalculates every total.` : "Choose a project first: it sets the currency and the catalogue you can pick from."}>
          <QuoteLines
            lines={form.items}
            onChange={(items) => update("items", items)}
            division={project?.division ?? ""}
            currency={currency}
            taxRate={taxRate}
            canOverride={can.override}
            canManage={false}
            canPick={can.pick && !!project}
          />
        </Section>

        <Section step={4} id="invoice-terms" title="Payment" last>
          <div className="sm:max-w-xs">
            <TextField label="Due date" type="date" min={today} value={form.dueOn} onChange={(v) => update("dueOn", v)} required />
          </div>
          <TextField label="Terms (optional)" value={form.terms} onChange={(v) => update("terms", v)} hint="Printed on the invoice." multiline />
          <TextField label="Internal note (optional)" value={form.notes} onChange={(v) => update("notes", v)} hint="Shown to staff on the invoice page, not on the invoice." multiline />
        </Section>

        {/* Sticky action bar: the total and the issue action stay reachable on long invoices. */}
        <div className="sticky bottom-0 z-10 -mx-(--card-spacing) mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border bg-card/95 px-(--card-spacing) py-3 backdrop-blur-sm supports-[backdrop-filter]:bg-card/85">
          <div className="flex min-w-0 flex-col">
            <span className="type-caption">{form.items.length} line{form.items.length === 1 ? "" : "s"} · total</span>
            <span className="type-metric-sm">{formatMoney(currency, total)}</span>
          </div>
          {/* Problems show here, beside the action, so they are visible wherever the form is scrolled. */}
          {message && (
            <p role="alert" className="order-last basis-full text-sm text-destructive-text sm:order-none sm:basis-auto sm:max-w-md sm:text-right">
              {message}
            </p>
          )}
          <Button type="submit" loading={pending}>
            <SendIcon /> Review and issue
          </Button>
        </div>
      </form>

      <Dialog open={confirmOpen} onOpenChange={(open) => { if (!pending) setConfirmOpen(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Issue this invoice?</DialogTitle>
            <DialogDescription>
              Issuing numbers the invoice, records it in the accounts and emails the PDF. It can&apos;t be edited afterwards; corrections need a void or credit note.
            </DialogDescription>
          </DialogHeader>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Client</dt>
            <dd className="break-words">{client?.name}</dd>
            <dt className="text-muted-foreground">Project</dt>
            <dd className="break-words">{project?.name}</dd>
            <dt className="text-muted-foreground">Email to</dt>
            <dd className="break-words">{contact?.email}</dd>
            <dt className="text-muted-foreground">Due</dt>
            <dd>{form.dueOn}</dd>
            <dt className="text-muted-foreground">Total</dt>
            <dd className="font-medium tabular-nums">{formatMoney(currency, total)}</dd>
          </dl>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setConfirmOpen(false)}>
              Back to invoice
            </Button>
            <Button type="button" loading={pending} onClick={issue}>
              {pending ? "Issuing…" : "Issue and email"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {owners && (
        /* A sheet, not a nested dialog: a full project form is too long for a modal (docs C5). */
        <Sheet open={projectOpen} onOpenChange={setProjectOpen}>
          <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
            <SheetHeader>
              <SheetTitle>Create project</SheetTitle>
              <SheetDescription>Your invoice stays open behind this panel.</SheetDescription>
            </SheetHeader>
            <div className="px-4 pb-6">
              <ProjectForm
                clients={data.clients}
                owners={owners}
                clientId={form.clientId}
                onCreated={(id) => {
                  void getInvoicePickers(form.clientId, search).then((r) => {
                    setData(r as InvoicePickers);
                    setForm((f) => ({ ...f, projectId: id }));
                    setProjectOpen(false);
                  });
                }}
              />
            </div>
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}
