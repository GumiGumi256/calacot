/**
 * Regression: client payment reminders (drizzle-current/0034_payment_reminders.sql, lib/sales/reminders.ts)
 * and staff reminders in the notification bell (lib/admin/staff-reminders.ts), against real PostgreSQL
 * (in-memory PGlite) with the full current migration chain. No env vars or remote databases.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { SQL } from "drizzle-orm";
import { totals } from "../lib/sales/money";
import { directInvoiceSchema } from "../lib/sales/contracts";
import { nextReminderDate, reminderContent, reminderSettings } from "../lib/sales/reminders";
import { staffReminders } from "../lib/admin/staff-reminders";

const client = new PGlite();
const org = "org_reminders", actor = "user_finance";
const clientId = "20000000-0000-4000-8000-000000000001", waitingClientId = "20000000-0000-4000-8000-000000000002";
const contactId = "40000000-0000-4000-8000-000000000001", waitingContactId = "40000000-0000-4000-8000-000000000002";
const projectId = "30000000-0000-4000-8000-000000000001", waitingProjectId = "30000000-0000-4000-8000-000000000002";
const config = { taxRate: "0", from: "billing@example.test", replyTo: "", instructions: "Bank: Example; account 123", brand: { template: "calacot-commercial-v1", logo: "calacot-logo.png", logoSha256: "0".repeat(64), logoBase64: "" } };
const cfg = { offsets: [-3, 0, 7, 14], repeatDays: 30, from: "billing@example.test", replyTo: "" };

const kampala = (offsetDays = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date(Date.now() + offsetDays * 86400000));
const today = kampala();
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** A moment on a Kampala calendar day: hour is Kampala local time (UTC+3). */
const at = (day: string, hour: number) => new Date(Date.parse(`${day}T00:00:00Z`) + (hour - 3) * 3600000).toISOString();

async function migrate() {
  const journal = JSON.parse(await readFile(new URL("../drizzle-current/meta/_journal.json", import.meta.url), "utf8"));
  for (const entry of journal.entries) {
    const migration = await readFile(new URL(`../drizzle-current/${entry.tag}.sql`, import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
  }
}

/** Issues a direct invoice, then moves its due date (also into the past) for the scenario under test. */
async function invoice(dueOn: string, c = clientId, contact = contactId, project = projectId) {
  const input = directInvoiceSchema.parse({
    id: randomUUID(), clientId: c, projectId: project, contactId: contact, currency: "UGX", title: "Works", scope: "", terms: "", notes: "",
    dueOn: kampala(1), items: [{ description: "Supervision", unit: "day", quantity: "2", unitPrice: "100000", discountAmount: "0", taxRate: "0" }],
  });
  const r = await client.query<{ result: { id: string } }>("SELECT sales_invoice_create($1,$2,$3::jsonb,$4::jsonb,$5) AS result",
    [org, actor, JSON.stringify({ ...input, ...totals(input.items, "0") }), JSON.stringify(config), randomUUID()]);
  const id = r.rows[0].result.id;
  await client.exec("ALTER TABLE invoices DISABLE TRIGGER sales_invoice_immutable");
  await client.query("UPDATE invoices SET due_on=$2 WHERE id=$1", [id, dueOn]);
  await client.exec("ALTER TABLE invoices ENABLE TRIGGER sales_invoice_immutable");
  return id;
}
const pass = async (when: string) => (await client.query<{ n: number }>("SELECT sales_queue_payment_reminders($1,$2::jsonb,$3::timestamptz) AS n", [org, JSON.stringify(cfg), when])).rows[0].n;
const reminders = async (id: string) => (await client.query<{ stage: number | null; recipient: string; key: string }>(
  "SELECT (d.payload->>'stage')::int AS stage,d.recipient,o.idempotency_key AS key FROM delivery_intents d JOIN automation_outbox o ON o.payload->>'intentId'=d.id::text WHERE d.entity_id=$1 AND d.payload->>'template'='payment-reminder-v1' ORDER BY d.created_at",
  [id])).rows;
const command = (id: string, cmd: string, reason: string | null = null) =>
  client.query("SELECT sales_invoice_reminder_command($1,$2,$3::uuid,$4,$5,$6::jsonb,$7)", [org, actor, id, cmd, reason, JSON.stringify(cfg), randomUUID()]);
const stage = async (due: string, day: string, offsets = cfg.offsets, repeat = 30) =>
  (await client.query<{ s: number | null }>("SELECT sales_reminder_stage($1::date,$2::date,$3::int[],$4) AS s", [due, day, offsets, repeat])).rows[0].s;

async function main() {
  await migrate();
  await client.exec(`INSERT INTO organizations(id,name,legal_name,email) VALUES ('${org}','Calacot','Calacot Ltd','hello@example.test');
    INSERT INTO clients(id,organization_id,kind,display_name,legal_name) VALUES ('${clientId}','${org}','company','Acme','Acme Holdings Ltd'),('${waitingClientId}','${org}','company','Waiting','Waiting Ltd');
    INSERT INTO client_contacts(id,organization_id,client_id,name,email,is_primary) VALUES ('${contactId}','${org}','${clientId}','Ann','ann@example.test',true),('${waitingContactId}','${org}','${waitingClientId}','Wes','wes@example.test',true);
    INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES
      ('${projectId}','${org}','${clientId}','P-1','Office fit-out','interiors','UGX','active'),('${waitingProjectId}','${org}','${waitingClientId}','P-2','Shop','interiors','UGX','active');
    INSERT INTO staff_memberships(organization_id,clerk_user_id,display_name) VALUES ('${org}','${actor}','Fiona');`);

  // 1. Stage rules: only a stage dated today or up to two days ago counts; repeats after the last stage.
  const d = "2026-06-30";
  assert.equal(await stage(d, "2026-06-26"), null);   // 4 days before: nothing yet
  assert.equal(await stage(d, "2026-06-27"), -3);
  assert.equal(await stage(d, "2026-06-29"), -3);     // missed run caught up within two days
  assert.equal(await stage(d, "2026-06-30"), 0);
  assert.equal(await stage(d, "2026-07-03"), null);   // 3 days late: stage 0 is too old, 7 not yet
  assert.equal(await stage(d, "2026-07-07"), 7);
  assert.equal(await stage(d, "2026-07-14"), 14);
  assert.equal(await stage(d, "2026-08-13"), 44);     // 14 + 30
  assert.equal(await stage(d, "2026-08-15"), 44);
  assert.equal(await stage(d, "2026-08-16"), null);
  assert.equal(await stage(d, "2026-09-12"), 74);
  assert.equal(await stage(d, "2026-08-13", cfg.offsets, 0), null); // no repeats configured
  assert.equal(await stage(d, "2027-06-30"), null);   // a year late lands between repeats: nothing

  // 2. A daily pass queues the stage due for each invoice, once, and skips what must not be reminded.
  const before = await invoice(addDays(today, 3));     // -3
  const dueToday = await invoice(today);                 // 0
  const week = await invoice(addDays(today, -7));        // 7
  const ancient = await invoice(addDays(today, -100));   // 14+30k: 74 was 26 days ago, 104 not yet
  const repeat = await invoice(addDays(today, -44));     // 44
  const paused = await invoice(today);
  const waiting = await invoice(today, waitingClientId, waitingContactId, waitingProjectId);
  const settled = await invoice(today);
  await command(paused, "pause", "Payment plan agreed");
  await assert.rejects(() => command(paused, "pause", "x"), /reminder_reason_required/);
  // The waiting client has a payment recorded but not verified: no reminder until it is.
  await client.query("SELECT sales_payment($1,$2,$3::jsonb,$4)", [org, actor, JSON.stringify({ command: "submit", invoiceId: waiting, amount: "1000.00", method: "bank_transfer", reference: "W-1", receivedAt: new Date().toISOString(), key: randomUUID() }), randomUUID()]);
  // The settled invoice is paid in full.
  const pay = { command: "submit", invoiceId: settled, amount: "200000.00", method: "bank_transfer", reference: "S-1", receivedAt: new Date().toISOString(), key: randomUUID() };
  const paymentId = (await client.query<{ id: string }>("SELECT sales_payment($1,$2,$3::jsonb,$4) AS id", [org, actor, JSON.stringify(pay), randomUUID()])).rows[0].id;
  await client.query("SELECT sales_payment($1,$2,$3::jsonb,$4)", [org, actor, JSON.stringify({ ...pay, command: "verify", paymentId, evidence: "Verified test bank record" }), randomUUID()]);
  assert.equal((await client.query<{ b: string }>("SELECT sales_invoice_balance($1,$2::uuid)::text AS b", [org, settled])).rows[0].b, "0.00");

  // Before 08:00 Kampala nothing is sent, and the day is not used up.
  assert.equal(await pass(at(today, 7)), 0);
  assert.equal(await pass(at(today, 9)), 4);
  assert.equal(await pass(at(today, 15)), 0); // once per day
  assert.deepEqual((await reminders(before)).map((r) => r.stage), [-3]);
  assert.deepEqual((await reminders(dueToday)).map((r) => [r.stage, r.recipient]), [[0, "ann@example.test"]]);
  assert.deepEqual((await reminders(week)).map((r) => r.stage), [7]);
  assert.deepEqual((await reminders(repeat)).map((r) => r.stage), [44]);
  assert.deepEqual(await reminders(ancient), []);
  assert.deepEqual(await reminders(paused), []);
  assert.deepEqual(await reminders(waiting), []);
  assert.deepEqual(await reminders(settled), []);
  assert.equal((await reminders(week))[0].key, `sales/${org}/invoice/${week}/reminder/7/email`);
  assert.equal((await client.query("SELECT 1 FROM audit_logs WHERE action='invoice.reminder_queued' AND entity_id=$1", [week])).rows.length, 1);
  // Reminders are email only: no WhatsApp fan-out.
  assert.equal((await client.query("SELECT 1 FROM delivery_intents WHERE channel='whatsapp' AND payload->>'template'='payment-reminder-v1'")).rows.length, 0);

  // Next day, a stage already sent is not repeated (the -3 invoice's 0 stage is two days away).
  assert.equal(await pass(at(addDays(today, 1), 8)), 0);
  // A stage date two days back is still caught up if the earlier runs were missed: reset the run date.
  await client.query("UPDATE sales_reminder_runs SET last_run_on=$1::date", [addDays(today, -1)]);
  await client.query("DELETE FROM automation_outbox WHERE idempotency_key=$1", [`sales/${org}/invoice/${week}/reminder/7/email`]);
  assert.equal(await pass(at(addDays(today, 2), 10)), 1); // week invoice: stage 7 dated two days back
  // Kampala day boundary: 23:30 UTC is 02:30 the next day in Kampala, before sending hours.
  await client.query("UPDATE sales_reminder_runs SET last_run_on=$1::date", [addDays(today, -1)]);
  assert.equal(await pass(`${today}T23:30:00Z`), 0);
  assert.equal((await client.query<{ d: string }>("SELECT last_run_on::text AS d FROM sales_reminder_runs")).rows[0].d, addDays(today, -1));

  // 3. Send-time checks: the worker asks sales_reminder_blocker again before every send.
  const blocker = async (id: string) => (await client.query<{ b: string | null }>("SELECT sales_reminder_blocker($1,$2::uuid) AS b", [org, id])).rows[0].b;
  assert.equal(await blocker(dueToday), null);
  assert.equal(await blocker(settled), "invoice_settled");
  assert.equal(await blocker(paused), "reminders_paused");
  assert.equal(await blocker(waiting), "payment_awaiting_verification");
  assert.equal(await blocker(randomUUID()), "invoice_not_issued");

  // 4. Staff controls: pause blocks sending; resume; send now; no second send within the hour; audited.
  await assert.rejects(() => command(paused, "send"), /reminders_paused/);
  await command(paused, "resume");
  assert.equal(await blocker(paused), null);
  await command(paused, "send");
  await assert.rejects(() => command(paused, "send"), /reminder_recent/);
  await assert.rejects(() => command(settled, "send"), /invoice_settled/);
  const manual = await reminders(paused);
  assert.equal(manual.length, 1);
  assert.match(manual[0].key, new RegExp(`^sales/${org}/invoice/${paused}/reminder/manual/`));
  assert.deepEqual((await client.query<{ action: string }>("SELECT action FROM audit_logs WHERE entity_id=$1 AND action LIKE 'invoice.reminder_%' ORDER BY created_at", [paused])).rows.map((r) => r.action),
    ["invoice.reminder_pause", "invoice.reminder_resume", "invoice.reminder_send"]);

  // 5. Settings and wording.
  assert.deepEqual(reminderSettings({}), { enabled: false, offsets: [-3, 0, 7, 14], repeatDays: 30 });
  assert.deepEqual(reminderSettings({ PAYMENT_REMINDERS_ENABLED: "true", PAYMENT_REMINDER_DAYS: "14, 0,-3,7,x", PAYMENT_REMINDER_REPEAT_DAYS: "0" }), { enabled: true, offsets: [-3, 0, 7, 14], repeatDays: 0 });
  assert.equal(nextReminderDate("2026-06-30", "2026-06-20", cfg), "2026-06-27");
  assert.equal(nextReminderDate("2026-06-30", "2026-07-01", cfg), "2026-07-07");
  assert.equal(nextReminderDate("2026-06-30", "2026-07-20", cfg), "2026-08-13");
  assert.equal(nextReminderDate("2026-06-30", "2026-07-20", { offsets: cfg.offsets, repeatDays: 0 }), null);
  const base = { number: "CAL-I-2026-000009", client: "Acme Holdings Ltd", project: "Office fit-out", currency: "UGX", total: "200000", balance: "150000", dueOn: "2026-06-30", instructions: "Bank: Example", url: "https://example.test/x" };
  const early = reminderContent({ ...base, daysLate: -3 });
  assert.equal(early.subject, "Reminder: invoice CAL-I-2026-000009 | Calacot");
  assert.match(early.message, /is due on 30 June 2026\. The amount still due is UGX 150,000\./);
  assert.match(reminderContent({ ...base, daysLate: 0 }).message, /is due today/);
  const late = reminderContent({ ...base, daysLate: 1 });
  assert.equal(late.heading, "Payment overdue");
  assert.match(late.message, /is 1 day overdue/);
  assert.match(reminderContent({ ...base, daysLate: 9 }).text, /9 days overdue[\s\S]*How to pay: Bank: Example[\s\S]*https:\/\/example\.test\/x/);

  // 6. Staff reminders in the bell: one item per kind per day, for the viewer's own work.
  const db = drizzle(client);
  const exec = <T extends Record<string, unknown>>(query: SQL) => db.execute(query) as unknown as Promise<{ rows: T[] }>;
  const me = (await client.query<{ id: string }>("SELECT id FROM staff_memberships WHERE clerk_user_id=$1", [actor])).rows[0].id;
  await client.query("INSERT INTO staff_memberships(organization_id,clerk_user_id,display_name) VALUES ($1,'user_other','Other')", [org]);
  const other = (await client.query<{ id: string }>("SELECT id FROM staff_memberships WHERE clerk_user_id='user_other'")).rows[0].id;
  await client.query(`INSERT INTO tasks(organization_id,project_id,title,priority,assignee_id,due_at,status,completed_at) VALUES
    ($1,$2,'Overdue',  'normal',$3,now()-interval '2 days','todo',NULL),
    ($1,$2,'Due later','normal',$3,now()+interval '5 days','todo',NULL),
    ($1,$2,'Done',     'normal',$3,now()-interval '2 days','completed',now()),
    ($1,$2,'Theirs',   'normal',$4,now()-interval '2 days','todo',NULL)`, [org, projectId, me, other]);
  await client.query(`INSERT INTO leads(organization_id,type,full_name,email,phone,service,status,assigned_staff_id,follow_up_on) VALUES
    ($1,'contact','Lead A','a@example.test','+256700000100','tech','contacted',$2,$3::date),
    ($1,'contact','Lead B','b@example.test','+256700000101','tech','closed_won',$2,$3::date)`, [org, me, addDays(today, -1)]);
  const everything = ["projects_read", "leads_read", "quotations_read", "invoices_read"] as const;
  const items = await staffReminders(exec, { organizationId: org, actor, permissions: [...everything] });
  const byId = Object.fromEntries(items.map((i) => [i.id.split(":").slice(0, 2).join(":"), i]));
  assert.equal(byId["reminder:tasks"].id, `reminder:tasks:${today}`);
  assert.equal(byId["reminder:tasks"].description, "1 of your tasks is due today or overdue (1 overdue).");
  assert.equal(byId["reminder:tasks"].href, "/admin/tasks?assignee=mine");
  assert.equal(byId["reminder:leads"].description, "1 lead follow-up is due today or overdue (1 overdue).");
  assert.equal(byId["reminder:leads"].href, `/admin/leads?assignee=${me}`);
  // Invoices that became overdue in the last week appear one by one, with an id that stays the same each day.
  const overdue = items.filter((i) => i.id.startsWith("reminder:invoice-overdue:"));
  assert.deepEqual(overdue.map((i) => i.id).sort(), [`reminder:invoice-overdue:${week}:${addDays(today, -7)}`]);
  assert.match(overdue[0].description, /UGX 200,000 is outstanding/);
  // Permissions decide what is shown; no staff record means no personal reminders.
  assert.deepEqual(await staffReminders(exec, { organizationId: org, actor, permissions: [] }), []);
  assert.deepEqual((await staffReminders(exec, { organizationId: org, actor: "user_unknown", permissions: [...everything] })).filter((i) => !i.id.startsWith("reminder:invoice-overdue")), []);

  console.log("PASS: payment reminders queue each stage once per invoice from 08:00 Kampala, skip paid, paused, unverified-payment and long-past invoices, honour staff pause/resume/send controls, and staff reminders summarise each person's due tasks, follow-ups and newly overdue invoices.");
}

main().catch((error) => { console.error(error); process.exit(1); });
