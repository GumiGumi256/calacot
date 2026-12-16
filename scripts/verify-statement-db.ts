/**
 * Regression: client statement of account (lib/sales/statement.ts, lib/sales/statement-pdf.tsx) against real
 * PostgreSQL (in-memory PGlite) with the full current migration chain. No env vars or remote databases.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { totals } from "../lib/sales/money";
import { directInvoiceSchema } from "../lib/sales/contracts";
import { balanceExpression } from "../lib/sales/queries";
import { readClientStatement, statementPeriod, type StatementExec } from "../lib/sales/statement";
import { renderStatementPdf } from "../lib/sales/statement-pdf";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const client = new PGlite();
const orm = drizzle(client);
const exec: StatementExec = async (query) => ({ rows: (await orm.execute(query)).rows as never[] });
const org = "org_statement", actor = "user_finance";
const clientId = "20000000-0000-4000-8000-000000000001", otherClientId = "20000000-0000-4000-8000-000000000002";
const contactId = "40000000-0000-4000-8000-000000000001", otherContactId = "40000000-0000-4000-8000-000000000002";
const ugxProject = "30000000-0000-4000-8000-000000000001", usdProject = "30000000-0000-4000-8000-000000000002", otherProject = "30000000-0000-4000-8000-000000000003";
const config = { taxRate: "0", from: "billing@example.test", replyTo: "", instructions: "", brand: { template: "calacot-commercial-v1", logo: "calacot-logo.png", logoSha256: "0".repeat(64), logoBase64: "" } };
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date());
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const year = today.slice(0, 4);
/** Noon in Kampala on a calendar day. */
const noon = (day: string) => `${day}T09:00:00Z`;
let staffId = "";
let receipt = 0;

async function migrate() {
  const journal = JSON.parse(await readFile(new URL("../drizzle-current/meta/_journal.json", import.meta.url), "utf8"));
  for (const entry of journal.entries) {
    const migration = await readFile(new URL(`../drizzle-current/${entry.tag}.sql`, import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
  }
}

/** Issues a direct invoice (2 × 100,000), then dates it and sets its due date for the scenario. */
async function invoice(issuedOn: string, dueOn: string, { currency = "UGX", project = ugxProject, c = clientId, contact = contactId } = {}) {
  const input = directInvoiceSchema.parse({
    id: randomUUID(), clientId: c, projectId: project, contactId: contact, currency, title: "Works", scope: "", terms: "", notes: "",
    dueOn: addDays(today, 1), items: [{ description: "Supervision", unit: "day", quantity: "2", unitPrice: "100000", discountAmount: "0", taxRate: "0" }],
  });
  const r = await client.query<{ result: { id: string } }>("SELECT sales_invoice_create($1,$2,$3::jsonb,$4::jsonb,$5) AS result",
    [org, actor, JSON.stringify({ ...input, ...totals(input.items, "0") }), JSON.stringify(config), randomUUID()]);
  const id = r.rows[0].result.id;
  await client.exec("ALTER TABLE invoices DISABLE TRIGGER sales_invoice_immutable");
  await client.query("UPDATE invoices SET issued_at=$2,due_on=$3 WHERE id=$1", [id, noon(issuedOn), dueOn]);
  await client.exec("ALTER TABLE invoices ENABLE TRIGGER sales_invoice_immutable");
  return id;
}
async function payment(day: string, amount: string, status: "confirmed" | "submitted" = "confirmed", currency = "UGX", c = clientId) {
  const id = randomUUID();
  receipt += 1;
  await client.query(`INSERT INTO payments(id,organization_id,client_id,amount,currency,method,status,reference,idempotency_key,receipt_number,received_at,confirmed_at,confirmed_by_id)
    VALUES ($1,$2,$3,$4,$5,'bank_transfer',$6,'BANK-REF',$7,$8,$9,$10,$11)`,
    [id, org, c, amount, currency, status, randomUUID(), status === "confirmed" ? `RCPT-${receipt}` : null, noon(day), status === "confirmed" ? noon(day) : null, status === "confirmed" ? staffId : null]);
  return id;
}
const allocate = (paymentId: string, invoiceId: string, amount: string) =>
  client.query("INSERT INTO payment_allocations(organization_id,payment_id,client_id,currency,invoice_id,amount) VALUES ($1,$2,$3,'UGX',$4,$5)", [org, paymentId, clientId, invoiceId, amount]);
const money = (v: string) => Number(v).toFixed(2);

async function main() {
  await migrate();
  await client.exec(`INSERT INTO organizations(id,name,legal_name,email,phone,tax_identifier,billing_address) VALUES ('${org}','Calacot','Calacot Ltd','hello@example.test','+256700000000','1000000000','Plot 1, Kampala');
    INSERT INTO clients(id,organization_id,kind,display_name,legal_name,tax_identifier,billing_address) VALUES
      ('${clientId}','${org}','company','Acme','Acme Holdings Ltd','2000000000','{"line1":"Plot 9","city":"Kampala","country":"Uganda"}'),
      ('${otherClientId}','${org}','company','Other','Other Ltd',NULL,NULL);
    INSERT INTO client_contacts(id,organization_id,client_id,name,email,is_primary) VALUES ('${contactId}','${org}','${clientId}','Ann','ann@example.test',true),('${otherContactId}','${org}','${otherClientId}','Olu','olu@example.test',true);
    INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES
      ('${ugxProject}','${org}','${clientId}','P-1','Office fit-out','interiors','UGX','active'),
      ('${usdProject}','${org}','${clientId}','P-2','Export works','interiors','USD','active'),
      ('${otherProject}','${org}','${otherClientId}','P-3','Shop','interiors','UGX','active');
    INSERT INTO staff_memberships(organization_id,clerk_user_id,display_name) VALUES ('${org}','${actor}','Fiona');`);
  staffId = (await client.query<{ id: string }>("SELECT id FROM staff_memberships WHERE clerk_user_id=$1", [actor])).rows[0].id;

  // 1. Period rules.
  assert.deepEqual(statementPeriod({}, today), { from: `${year}-01-01`, to: today });
  assert.deepEqual(statementPeriod({ from: "2026-02-30", to: "nonsense" }, today), { from: `${year}-01-01`, to: today });
  assert.deepEqual(statementPeriod({ from: "2026-05-01", to: addDays(today, 10) }, today), { from: "2026-05-01", to: today });
  assert.deepEqual(statementPeriod({ from: today, to: "2026-01-05" }, today), { from: "2026-01-05", to: "2026-01-05" });

  // 2. History, cut by a period starting on 1 March:
  //    before: invoice A 200,000 (10 Jan), payment 150,000 applied to A (20 Jan)        -> opening 50,000
  //    within: invoice B 200,000 (5 Mar, 40 days overdue), payment 300,000 (10 Mar) of which 50,000 to A
  //            and 100,000 to B, credit note 20,000 on B (12 Mar), refund 50,000 of the unapplied money (15 Mar).
  const a = await invoice("2026-01-10", "2026-02-10");
  await allocate(await payment("2026-01-20", "150000.00"), a, "150000.00");
  const b = await invoice("2026-03-05", addDays(today, -40));
  const big = await payment("2026-03-10", "300000.00");
  await allocate(big, a, "50000.00");
  await allocate(big, b, "100000.00");
  await client.query(`INSERT INTO credit_notes(organization_id,invoice_id,client_id,number,status,reason,currency,subtotal,total,issued_at)
    VALUES ($1,$2,$3,'CN-1','issued','Snag discount','UGX',20000,20000,$4)`, [org, b, clientId, noon("2026-03-12")]);
  await client.query(`INSERT INTO payment_refunds(organization_id,payment_id,client_id,currency,amount,status,reason,reference,idempotency_key,completed_at,processed_by_id)
    VALUES ($1,$2,$3,'UGX',50000,'completed','Overpaid','REFUND-1',$4,$5,$6)`, [org, big, clientId, randomUUID(), noon("2026-03-15"), staffId]);
  //    left out: a payment awaiting verification, and another client's invoice.
  await payment(addDays(today, -1), "70000.00", "submitted");
  await invoice("2026-03-06", addDays(today, -5), { project: otherProject, c: otherClientId, contact: otherContactId });
  //    USD: one invoice, not yet due.
  await invoice("2026-02-01", addDays(today, 5), { currency: "USD", project: usdProject });

  const s = await readClientStatement(exec, org, clientId, { from: "2026-03-01", to: today }, today);
  assert.ok(s);
  assert.equal(s.client.name, "Acme");
  assert.equal(s.client.address, "Plot 9, Kampala, Uganda");
  assert.equal(s.issuer.legalName, "Calacot Ltd");
  assert.deepEqual(s.currencies.map((c) => c.currency), ["UGX", "USD"]);
  const ugx = s.currencies[0], usd = s.currencies[1];
  assert.equal(money(ugx.opening), "50000.00");
  assert.equal(money(ugx.invoiced), "250000.00");   // invoice B + refund
  assert.equal(money(ugx.received), "320000.00");   // payment + credit note
  assert.equal(money(ugx.closing), "-20000.00");    // in credit
  assert.deepEqual(ugx.rows.map((r) => [r.kind, r.date, money(r.balance)]), [
    ["invoice", "2026-03-05", "250000.00"],
    ["payment", "2026-03-10", "-50000.00"],
    ["credit_note", "2026-03-12", "-70000.00"],
    ["refund", "2026-03-15", "-20000.00"],
  ]);
  assert.match(ugx.rows[0].description, /^Invoice · Office fit-out · due /);
  assert.equal(ugx.rows[1].description, "Payment received · Bank transfer · BANK-REF");
  assert.equal(ugx.rows[2].description, `Credit note · for ${(await client.query<{ number: string }>("SELECT number FROM invoices WHERE id=$1", [b])).rows[0].number}`);
  assert.equal(money(ugx.unapplied), "100000.00");
  assert.deepEqual({ count: ugx.awaitingVerification.count, amount: money(ugx.awaitingVerification.amount) }, { count: 1, amount: "70000.00" });
  assert.deepEqual(ugx.open?.map((o) => [o.id, money(o.balance), o.daysLate]), [[b, "80000.00", 40]]);
  assert.deepEqual(Object.fromEntries(Object.entries(ugx.aging!).map(([k, v]) => [k, money(v)])), { current: "0.00", days1to30: "0.00", days31to60: "80000.00", days61to90: "0.00", over90: "0.00" });
  assert.equal(money(usd.opening), "200000.00");
  assert.equal(usd.rows.length, 0);
  assert.equal(money(usd.closing), "200000.00");
  assert.equal(money(usd.aging!.current), "200000.00");

  // 3. Invariant: per currency, closing balance = unpaid invoice balances - money received and not yet applied.
  const invariant = await client.query<{ currency: string; owed: string }>(`SELECT i.currency,sum(${balanceSql()})::text AS owed FROM invoices i WHERE i.organization_id=$1 AND i.client_id=$2 GROUP BY i.currency ORDER BY i.currency`, [org, clientId]);
  for (const c of s.currencies) {
    const owed = Number(invariant.rows.find((r) => r.currency === c.currency)?.owed ?? 0);
    assert.equal(money(String(owed - Number(c.unapplied))), money(c.closing), `${c.currency} closing balance reconciles`);
  }

  // 4. A period that ends before today: balance at that date, no ageing (it describes today).
  const march = await readClientStatement(exec, org, clientId, { from: "2026-03-01", to: "2026-03-11" }, today);
  assert.equal(money(march!.currencies[0].closing), "-50000.00");
  assert.equal(march!.currencies[0].rows.length, 2);
  assert.equal(march!.currencies[0].aging, null);
  assert.equal(march!.currencies[0].open, null);

  // 5. Tenant scope: another organization or an unknown client sees nothing.
  assert.equal(await readClientStatement(exec, "org_other", clientId, { from: "2026-01-01", to: today }, today), null);
  assert.equal(await readClientStatement(exec, org, randomUUID(), { from: "2026-01-01", to: today }, today), null);

  // 6. The PDF renders.
  const pdf = await renderStatementPdf(s, "Bank: Example Bank; account 123; Calacot Ltd; UGX");
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  if (process.env.STATEMENT_PDF_OUT) await (await import("node:fs/promises")).writeFile(process.env.STATEMENT_PDF_OUT, pdf);
  const { PDFDocument } = await import("pdf-lib");
  assert.ok((await PDFDocument.load(pdf)).getPageCount() >= 1);

  console.log("PASS: client statements carry an opening balance, a running balance per currency and the closing balance; count payments in full (applied or not), credit notes and refunds; leave out unverified payments, other clients and other organizations; reconcile with invoice balances less unapplied money; age unpaid invoices; and render as a PDF.");
}

/** balanceExpression is written for the alias `i`; render it to SQL text for this raw query. */
function balanceSql() {
  const { sql: text, params } = new PgDialect().sqlToQuery(sql`${balanceExpression}`);
  assert.equal(params.length, 0);
  return text;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
