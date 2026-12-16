/** Self-contained PGlite integration tests. No environment files, services or customer data. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { directInvoiceSchema } from "../lib/sales/contracts";
import { totals } from "../lib/sales/money";
import { staffReminders } from "../lib/admin/staff-reminders";
import { invoiceSchedulesQuery } from "../lib/sales/invoice-schedule-query";

const pg = new PGlite();
const orm = drizzle(pg);
const exec = async <T extends Record<string, unknown>>(q: Parameters<typeof orm.execute>[0]) => ({ rows: (await orm.execute(q)).rows as T[] });
const org = "org_schedules", otherOrg = "org_elsewhere", actor = "user_finance";
const clientId = randomUUID(), contactId = randomUUID(), projectId = randomUUID();
const cfg = { taxRate: "0", from: "billing@example.test", replyTo: "", instructions: "Bank transfer", brand: { template: "calacot-commercial-v1", logo: "calacot-logo.png", logoSha256: "0".repeat(64), logoBase64: "" } };
const scalar = async <T>(q: string, args: unknown[] = []) => (await pg.query<{ value: T }>(q, args)).rows[0].value;
let today: string, tomorrow: string;
const refused = (fn: () => Promise<unknown>, code: string) => assert.rejects(fn, (e: Error) => e.message.includes(code), code);
async function apply(tag: string) {
  for (const s of (await readFile(`drizzle-current/${tag}.sql`, "utf8")).split("--> statement-breakpoint")) if (s.trim()) await pg.exec(s);
}
async function source() {
  const input = directInvoiceSchema.parse({ id: randomUUID(), clientId, projectId, contactId, currency: "UGX", title: "Monthly support", scope: "Support services", terms: "Pay by bank transfer", notes: "Approved retainer", dueOn: tomorrow,
    items: [{ description: "Support", unit: "month", quantity: "2", unitPrice: "100000", discountAmount: "10000", taxRate: "0" }] });
  return scalar<{ id: string }>("SELECT sales_invoice_create($1,$2,$3::jsonb,$4::jsonb,$5) AS value", [org, actor, JSON.stringify({ ...input, ...totals(input.items, "0") }), JSON.stringify(cfg), randomUUID()]).then(r => r.id);
}
const create = (p: Record<string, unknown>, tenant = org) => scalar<string>("SELECT sales_invoice_schedule_create($1,$2,$3::jsonb,$4) AS value", [tenant, actor, JSON.stringify(p), randomUUID()]);
const issue = async (id: string, day = today, email = "ann@example.test", tenant = org, config = cfg, reviewedDue?: string) => {
  const due = reviewedDue ?? await scalar<string>("SELECT ((now() AT TIME ZONE 'Africa/Kampala')::date+due_days)::text AS value FROM invoice_schedules WHERE id=$1", [id]);
  return scalar<{ id: string; already: boolean }>("SELECT sales_invoice_schedule_issue($1,$2,$3,$4,$5,$6,$7::jsonb,$8) AS value", [tenant, actor, id, day, email, due, JSON.stringify(config), randomUUID()]);
};
const pause = (id: string, paused: boolean, tenant = org) => pg.query("SELECT sales_invoice_schedule_pause($1,$2,$3,$4,$5)", [tenant, actor, id, paused, randomUUID()]);
const count = (table: string) => scalar<number>(`SELECT count(*)::int AS value FROM ${table}`);
async function main() {
  today = await scalar<string>("SELECT (now() AT TIME ZONE 'Africa/Kampala')::date::text AS value");
  tomorrow = await scalar<string>("SELECT ((now() AT TIME ZONE 'Africa/Kampala')::date+1)::text AS value");
  const journal = JSON.parse(await readFile("drizzle-current/meta/_journal.json", "utf8"));
  for (const e of journal.entries.filter((e: { idx: number }) => e.idx < 36)) await apply(e.tag);
  await pg.query("INSERT INTO organizations(id,name,legal_name,email) VALUES ($1,'Calacot','Calacot Ltd','hello@example.test'),($2,'Other','Other Ltd','other@example.test')", [org, otherOrg]);
  await pg.query("INSERT INTO clients(id,organization_id,kind,display_name,legal_name) VALUES ($1,$2,'company','Acme','Acme Ltd')", [clientId, org]);
  await pg.query("INSERT INTO client_contacts(id,organization_id,client_id,name,email,is_primary) VALUES ($1,$2,$3,'Ann','ann@example.test',true)", [contactId, org, clientId]);
  await pg.query("INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES ($1,$2,$3,'P-1','Support','tech','UGX','active')", [projectId, org, clientId]);
  await pg.query("INSERT INTO staff_memberships(organization_id,clerk_user_id,display_name) VALUES ($1,$2,'Finance')", [org, actor]);
  const src = await source();
  const original = await scalar<object>("SELECT row_to_json(i) AS value FROM invoices i WHERE id=$1", [src]);
  const before = await count("invoices"), intentsBefore = await count("delivery_intents");
  await apply("0036_invoice_schedules");
  assert.deepEqual(await scalar<object>("SELECT row_to_json(i) AS value FROM invoices i WHERE id=$1", [src]), original, "migration preserves the existing invoice");
  const id = randomUUID(), p = { id, sourceInvoiceId: src, firstOn: today, everyMonths: 1, dueDays: 14 };
  assert.equal(await create(p), id);
  assert.equal(await create(p), id, "creation replay");
  assert.equal(await count("invoices"), before, "preparing does not issue");
  assert.equal(await count("delivery_intents"), intentsBefore, "preparing does not send");
  const prepared = (await orm.execute(invoiceSchedulesQuery(org))).rows;
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].ready, true);
  assert.equal(prepared[0].blocked, false);
  assert.equal(prepared[0].email, "ann@example.test");
  assert.equal(prepared[0].notes, "Approved retainer");
  assert.equal((await orm.execute(invoiceSchedulesQuery(otherOrg))).rows.length, 0);
  await refused(() => create({ ...p, dueDays: 30 }), "schedule_conflict");
  await refused(() => create({ ...p, id: randomUUID() }), "schedule_exists");
  await refused(() => create({ ...p, id: randomUUID() }, otherOrg), "schedule_source_invalid");
  await refused(() => create({ ...p, id: randomUUID(), everyMonths: 2 }), "schedule_invalid");
  await refused(() => issue(id, today, "ann@example.test", otherOrg), "schedule_unavailable");
  await refused(() => pause(id, true, otherOrg), "schedule_unavailable");
  await refused(() => issue(id, tomorrow), "schedule_not_due");
  await refused(() => issue(id, today, "old@example.test"), "schedule_contact_changed");
  await refused(() => issue(id, today, "ann@example.test", org, cfg, today), "schedule_review_changed");
  await pause(id, true);
  await refused(() => issue(id), "schedule_paused");
  await pause(id, false);
  await refused(() => issue(id, today, "ann@example.test", org, { ...cfg, taxRate: "6" }), "invalid_totals");
  assert.equal(await count("invoices"), before, "failed issue rolls back invoice and number allocation");
  assert.equal(await count("invoice_schedule_occurrences"), 0);
  await pg.query("UPDATE projects SET status='completed',completed_at=now() WHERE id=$1", [projectId]);
  assert.equal((await orm.execute(invoiceSchedulesQuery(org))).rows[0].blocked, true);
  await refused(() => issue(id), "invoiceable_project_required");
  await pg.query("UPDATE projects SET status='active',completed_at=NULL,currency='USD' WHERE id=$1", [projectId]);
  await refused(() => issue(id), "invoice_currency_mismatch");
  await pg.query("UPDATE projects SET currency='UGX' WHERE id=$1", [projectId]);
  await pg.query("UPDATE clients SET archived_at=now() WHERE id=$1", [clientId]);
  await refused(() => issue(id), "client_archived");
  await pg.query("UPDATE clients SET archived_at=NULL WHERE id=$1", [clientId]);
  const feed = await staffReminders(exec, { organizationId: org, actor, permissions: ["invoices_read", "invoices_issue"] });
  assert.equal(feed.filter(x => x.id.startsWith("reminder:recurring-invoices:")).length, 1);
  assert.equal(feed.find(x => x.id.startsWith("reminder:recurring-invoices:"))?.href, "/admin/invoices/recurring");
  assert.deepEqual(await staffReminders(exec, { organizationId: org, actor, permissions: [] }), []);
  assert.equal((await staffReminders(exec, { organizationId: otherOrg, actor, permissions: ["invoices_read", "invoices_issue"] })).length, 0);
  const [a, b] = await Promise.all([issue(id), issue(id)]);
  assert.equal(a.id, b.id, "repeated confirmations resolve to the same invoice");
  assert.equal(await count("invoices"), before + 1);
  assert.equal(await count("invoice_schedule_occurrences"), 1);
  assert.equal((await orm.execute(invoiceSchedulesQuery(org))).rows[0].last_invoice_id, a.id);
  assert.equal(await count("delivery_intents"), intentsBefore + 2, "one email and one WhatsApp intent, under existing delivery policy");
  const issued = await scalar<Record<string, unknown>>("SELECT row_to_json(i) AS value FROM invoices i WHERE id=$1", [a.id]);
  assert.equal(issued.status, "issued");
  assert.equal(Number(issued.total), 190000);
  assert.equal(issued.delivery_contact_id, contactId);
  assert.equal(issued.notes, "Approved retainer");
  const snapshot = issued.document_snapshot as { items: unknown[]; title: string; terms: string };
  assert.equal(snapshot.title, "Monthly support");
  assert.equal(snapshot.terms, "Pay by bank transfer");
  assert.equal(snapshot.items.length, 1);
  assert.equal(await scalar<string>("SELECT due_on::text AS value FROM invoices WHERE id=$1", [a.id]), await scalar<string>("SELECT ((now() AT TIME ZONE 'Africa/Kampala')::date+14)::text AS value"));
  const next = await scalar<string>("SELECT next_on::text AS value FROM invoice_schedules WHERE id=$1", [id]);
  assert.ok(next > today);
  await refused(() => issue(id, next), "schedule_not_due");
  await pause(id, true);
  assert.equal((await issue(id)).id, a.id, "lost-response replay works even if the schedule was subsequently paused");
  await refused(() => pg.query("DELETE FROM invoice_schedule_occurrences WHERE schedule_id=$1", [id]), "schedule_occurrence_immutable");
  assert.equal((await staffReminders(exec, { organizationId: org, actor, permissions: ["invoices_read", "invoices_issue"] })).filter(x => x.id.startsWith("reminder:recurring-invoices:")).length, 0);

  // Anchoring to the first date avoids Jan 31 -> Feb 28 -> Mar 28 drift. Historic schedules are fixture data only.
  const calendarSrc = await source(), calendarId = randomUUID();
  await pg.query("INSERT INTO invoice_schedules(id,organization_id,source_invoice_id,first_on,every_months,due_days,next_on,created_by) VALUES ($1,$2,$3,'2024-01-31',1,0,'2024-01-31',$4)", [calendarId, org, calendarSrc, actor]);
  await issue(calendarId, "2024-01-31");
  assert.equal(await scalar<string>("SELECT next_on::text AS value FROM invoice_schedules WHERE id=$1", [calendarId]), "2024-02-29");
  await issue(calendarId, "2024-02-29");
  assert.equal(await scalar<string>("SELECT next_on::text AS value FROM invoice_schedules WHERE id=$1", [calendarId]), "2024-03-31");
  assert.equal(await scalar<number>("SELECT count(*)::int AS value FROM invoice_schedule_occurrences WHERE schedule_id=$1", [calendarId]), 2, "backlog advances one confirmed occurrence at a time");
  const annualSrc = await source(), annualId = randomUUID();
  await pg.query("INSERT INTO invoice_schedules(id,organization_id,source_invoice_id,first_on,every_months,due_days,next_on,created_by) VALUES ($1,$2,$3,'2024-02-29',12,0,'2024-02-29',$4)", [annualId, org, annualSrc, actor]);
  await issue(annualId, "2024-02-29");
  assert.equal(await scalar<string>("SELECT next_on::text AS value FROM invoice_schedules WHERE id=$1", [annualId]), "2025-02-28");
  const futureSrc = await source();
  const futureId = await create({ ...p, id: randomUUID(), sourceInvoiceId: futureSrc, firstOn: tomorrow, everyMonths: 3 });
  await refused(() => issue(futureId, tomorrow), "schedule_not_due");
  await pg.query("SELECT sales_invoice_command($1,$2,$3,'void',$4::jsonb,$5)", [org, actor, futureSrc, JSON.stringify({ reason: "Retainer ended" }), randomUUID()]);
  // Reject a void source even when a fixture occurrence is overdue.
  await pg.query("UPDATE invoice_schedules SET first_on=$2,next_on=$2 WHERE id=$1", [futureId, today]);
  await refused(() => issue(futureId), "schedule_source_invalid");
  assert.ok(await scalar<number>("SELECT count(*)::int AS value FROM audit_logs WHERE action LIKE 'invoice_schedule.%'") >= 9);
  console.log("PASS: additive migration preserves invoices; prepared schedules send nothing; tenant boundaries, pause/resume, stale reviews, tax/project/client guards, atomic issuance and replay, notifications, month-end/leap-year dates and per-occurrence backlog confirmation.");
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => pg.close());
