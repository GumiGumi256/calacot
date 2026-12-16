/**
 * Regression: tax withheld by clients (drizzle-current/0035_invoice_withholdings.sql) against real PostgreSQL
 * (in-memory PGlite) with the full current migration chain: it settles the invoice, stops reminders, limits
 * later payments and credit notes, can only gain a certificate or be voided, and shows on the client statement.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { totals } from "../lib/sales/money";
import { directInvoiceSchema } from "../lib/sales/contracts";
import { balanceExpression } from "../lib/sales/queries";
import { readClientStatement, type StatementExec } from "../lib/sales/statement";

const client = new PGlite();
const orm = drizzle(client);
const exec: StatementExec = async (query) => ({ rows: (await orm.execute(query)).rows as never[] });
const org = "org_wht", otherOrg = "org_other", actor = "user_finance";
const clientId = "20000000-0000-4000-8000-000000000001", contactId = "40000000-0000-4000-8000-000000000001", projectId = "30000000-0000-4000-8000-000000000001";
const config = { taxRate: "0", from: "billing@example.test", replyTo: "", instructions: "", brand: { template: "calacot-commercial-v1", logo: "calacot-logo.png", logoSha256: "0".repeat(64), logoBase64: "" } };
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date());
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

async function migrate() {
  const journal = JSON.parse(await readFile(new URL("../drizzle-current/meta/_journal.json", import.meta.url), "utf8"));
  for (const entry of journal.entries) {
    const migration = await readFile(new URL(`../drizzle-current/${entry.tag}.sql`, import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
  }
}
/** Issues a direct invoice of 200,000 (2 × 100,000), due yesterday. */
async function invoice() {
  const input = directInvoiceSchema.parse({
    id: randomUUID(), clientId, projectId, contactId, currency: "UGX", title: "Works", scope: "", terms: "", notes: "",
    dueOn: addDays(today, 1), items: [{ description: "Supervision", unit: "day", quantity: "2", unitPrice: "100000", discountAmount: "0", taxRate: "0" }],
  });
  const id = (await client.query<{ result: { id: string } }>("SELECT sales_invoice_create($1,$2,$3::jsonb,$4::jsonb,$5) AS result",
    [org, actor, JSON.stringify({ ...input, ...totals(input.items, "0") }), JSON.stringify(config), randomUUID()])).rows[0].result.id;
  await client.exec("ALTER TABLE invoices DISABLE TRIGGER sales_invoice_immutable");
  await client.query("UPDATE invoices SET due_on=$2 WHERE id=$1", [id, addDays(today, -1)]);
  await client.exec("ALTER TABLE invoices ENABLE TRIGGER sales_invoice_immutable");
  return id;
}
/** Records and verifies a bank payment, applying `apply` of it to the invoice. */
async function pay(invoiceId: string, amount: string, apply = amount) {
  const base = { invoiceId, amount, method: "bank_transfer", reference: `REF-${randomUUID().slice(0, 8)}`, receivedAt: new Date().toISOString(), key: randomUUID() };
  const paymentId = (await client.query<{ id: string }>("SELECT sales_payment($1,$2,$3::jsonb,$4) AS id", [org, actor, JSON.stringify({ ...base, command: "submit" }), randomUUID()])).rows[0].id;
  await client.query("SELECT sales_payment($1,$2,$3::jsonb,$4)", [org, actor, JSON.stringify({ ...base, amount: apply, command: "verify", paymentId, evidence: "Checked bank statement" }), randomUUID()]);
  return paymentId;
}
const withholding = (p: Record<string, unknown>, o = org, who = actor) =>
  client.query<{ id: string }>("SELECT sales_invoice_withholding($1,$2,$3::jsonb,$4) AS id", [o, who, JSON.stringify(p), randomUUID()]).then((r) => r.rows[0].id);
const balance = async (id: string) => Number((await client.query<{ b: string }>("SELECT sales_invoice_balance($1,$2) AS b", [org, id])).rows[0].b);
const appBalance = async (id: string) => {
  const q = new PgDialect().sqlToQuery(sql`SELECT (${balanceExpression})::text AS b FROM invoices i WHERE i.id=${id}::uuid`);
  return Number((await client.query<{ b: string }>(q.sql, q.params)).rows[0].b);
};
const blocker = async (id: string) => (await client.query<{ b: string | null }>("SELECT sales_reminder_blocker($1,$2) AS b", [org, id])).rows[0].b;
async function refused(run: () => Promise<unknown>, code: string) {
  await assert.rejects(run, (error: Error) => error.message.includes(code), `expected ${code}`);
}

async function main() {
  await migrate();
  await client.exec(`INSERT INTO organizations(id,name,legal_name,email) VALUES ('${org}','Calacot','Calacot Ltd','hello@example.test'),('${otherOrg}','Other','Other Ltd','o@example.test');
    INSERT INTO clients(id,organization_id,kind,display_name,legal_name) VALUES ('${clientId}','${org}','company','Acme','Acme Holdings Ltd');
    INSERT INTO client_contacts(id,organization_id,client_id,name,email,is_primary) VALUES ('${contactId}','${org}','${clientId}','Ann','ann@example.test',true);
    INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES ('${projectId}','${org}','${clientId}','P-1','Office fit-out','interiors','UGX','active');
    INSERT INTO staff_memberships(organization_id,clerk_user_id,display_name) VALUES ('${org}','${actor}','Fiona'),('${otherOrg}','user_elsewhere','Elsewhere');`);

  // 1. Client pays 94% net; the 6% withheld settles the rest.
  const a = await invoice();
  await pay(a, "188000.00");
  assert.equal(await balance(a), 12000);
  assert.equal(await blocker(a), null);                                   // still owed: reminders would run
  const wid = randomUUID();
  await refused(() => withholding({ command: "record", id: randomUUID(), invoiceId: a, amount: "12000.01" }), "withholding_exceeds_balance");
  await refused(() => withholding({ command: "record", id: randomUUID(), invoiceId: a, amount: "12000", certificateReference: "WHT-1", certificateDate: addDays(today, 1) }), "withholding_certificate_invalid");
  assert.equal(await withholding({ command: "record", id: wid, invoiceId: a, amount: "12000" }), wid);
  assert.equal(await withholding({ command: "record", id: wid, invoiceId: a, amount: "12000" }), wid);   // retried request: no second entry
  assert.equal((await client.query("SELECT 1 FROM invoice_withholdings WHERE invoice_id=$1", [a])).rows.length, 1);
  assert.equal(await balance(a), 0);
  assert.equal(await appBalance(a), 0);                                   // the app's balanceExpression agrees
  assert.equal(await blocker(a), "invoice_settled");                      // reminders stop
  await refused(() => pay(a, "5000.00"), "allocation_exceeds_balance");  // cash cannot over-settle it
  await refused(() => client.query("SELECT sales_invoice_command($1,$2,$3,'void',$4::jsonb,$5)", [org, actor, a, JSON.stringify({ reason: "Mistake" }), randomUUID()]), "allocated_invoice_requires_credit_process");

  // 2. Certificate: added once; the same one again is accepted, a different one is refused.
  await refused(() => withholding({ command: "certificate", id: wid, certificateReference: "", certificateDate: today }), "withholding_certificate_invalid");
  await withholding({ command: "certificate", id: wid, certificateReference: "URA-WHT-001", certificateDate: today });
  await withholding({ command: "certificate", id: wid, certificateReference: "URA-WHT-001", certificateDate: today });
  await refused(() => withholding({ command: "certificate", id: wid, certificateReference: "URA-WHT-002", certificateDate: today }), "withholding_certificate_recorded");

  // 3. Entries are never edited or deleted directly.
  await refused(() => client.query("UPDATE invoice_withholdings SET amount=1 WHERE id=$1", [wid]), "withholding_immutable");
  await refused(() => client.query("DELETE FROM invoice_withholdings WHERE id=$1", [wid]), "withholding_immutable");

  // 4. Tenant and staff scope.
  await refused(() => withholding({ command: "record", id: randomUUID(), invoiceId: a, amount: "1" }, otherOrg, "user_elsewhere"), "invoice_unavailable");
  await refused(() => withholding({ command: "void", id: wid, reason: "Not ours" }, otherOrg, "user_elsewhere"), "record_unavailable");
  await refused(() => withholding({ command: "record", id: randomUUID(), invoiceId: a, amount: "1" }, org, "user_unknown"), "staff_mirror_required_for_ledger");

  // 5. Statement: withheld tax is a credit; the account reconciles.
  const settled = await readClientStatement(exec, org, clientId, { from: `${today.slice(0, 4)}-01-01`, to: today }, today);
  const ugx = settled!.currencies[0];
  assert.equal(Number(ugx.closing), 0);
  const row = ugx.rows.find((r) => r.kind === "withholding")!;
  assert.equal(row.reference, "URA-WHT-001");
  assert.equal(Number(row.credit), 12000);
  assert.equal(ugx.open?.length, 0);

  // 6. Voiding needs a reason, restores the balance (and reminders), and shows on the statement.
  await refused(() => withholding({ command: "void", id: wid, reason: "" }), "withholding_reason_required");
  await withholding({ command: "void", id: wid, reason: "Client paid the tax to us instead" });
  await refused(() => withholding({ command: "void", id: wid, reason: "Again" }), "withholding_voided");
  assert.equal(await balance(a), 12000);
  assert.equal(await appBalance(a), 12000);
  // Owed again, so no longer "settled"; the 5,000 recorded in step 1 (whose application was refused) still awaits verification.
  assert.equal(await blocker(a), "payment_awaiting_verification");
  const reopened = await readClientStatement(exec, org, clientId, { from: `${today.slice(0, 4)}-01-01`, to: today }, today);
  assert.equal(Number(reopened!.currencies[0].closing), 12000);
  assert.deepEqual(reopened!.currencies[0].rows.filter((r) => r.kind.startsWith("withholding")).map((r) => [r.kind, Number(r.debit), Number(r.credit)]), [["withholding", 0, 12000], ["withholding_void", 12000, 0]]);

  // 7. Credit notes are limited to what is left after withholding.
  const b = await invoice();
  await withholding({ command: "record", id: randomUUID(), invoiceId: b, amount: "12000", certificateReference: "URA-WHT-003", certificateDate: today });
  const credit = (amount: string) => client.query("SELECT sales_invoice_command($1,$2,$3,'credit',$4::jsonb,$5)", [org, actor, b, JSON.stringify({ reason: "Scope reduced", amount }), randomUUID()]);
  await refused(() => credit("188000.01"), "credit_requires_unallocated_balance");
  await credit("188000.00");
  assert.equal(await balance(b), 0);

  // 8. Every command is audited on the invoice.
  const actions = (await client.query<{ action: string }>("SELECT action FROM audit_logs WHERE organization_id=$1 AND entity_id=$2 AND action LIKE 'invoice.withholding%' ORDER BY created_at", [org, a])).rows.map((r) => r.action);
  assert.deepEqual(actions, ["invoice.withholding_recorded", "invoice.withholding_certificate", "invoice.withholding_void"]);  // the repeated identical certificate is a no-op

  console.log("PASS: tax withheld by a client settles that part of the invoice (database and app balances agree), stops reminders, cannot be exceeded by later payments or credit notes, blocks voiding the invoice, gains its certificate once, is voided only with a reason, is tenant-scoped and audited, and shows on the client statement.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
