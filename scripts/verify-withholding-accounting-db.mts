// Real PostgreSQL semantics in an isolated PGlite database. No environment files or external services.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { chartSeedPayload } from "../lib/accounting/chart";
import { directInvoiceSchema } from "../lib/sales/contracts";
import { totals } from "../lib/sales/money";
import { withholdingAccountingQuery } from "../lib/accounting/withholding-query";

const pg = new PGlite();
const orm = drizzle(pg);
const org = "org_wht_accounting", other = "org_other";
const clientId = randomUUID(), projectId = randomUUID(), usdProjectId = randomUUID(), contactId = randomUUID();
const fin = "fin", accountant = "acct";
const key = () => randomUUID();
const q = async <T = Record<string, unknown>,>(text: string, args: unknown[] = []) => (await pg.query<T>(text, args)).rows;
const value = async <T = Record<string, unknown>,>(expr: string, args: unknown[] = []) => (await q<{ result: T }>(`SELECT ${expr} AS result`, args))[0].result;
const cfg = { taxRate: "0", from: "billing@example.test", replyTo: "", instructions: "", brand: { template: "calacot-commercial-v1", logo: "calacot-logo.png", logoSha256: "0".repeat(64), logoBase64: "" } };
let today: string, year: number;
const migrate = async (tag: string) => { for (const s of (await readFile(`drizzle-current/${tag}.sql`, "utf8")).split("--> statement-breakpoint")) if (s.trim()) await pg.exec(s); };
const record = async (invoiceId: string, amount = "12000") => {
  const id = key();
  await value("sales_invoice_withholding($1,$2,$3::jsonb,$4)", [org, fin, JSON.stringify({ command: "record", id, invoiceId, amount }), key()]);
  return id;
};
const command = (id: string, p: Record<string, unknown>) => value("sales_invoice_withholding($1,$2,$3::jsonb,$4)", [org, fin, JSON.stringify({ id, ...p }), key()]);
const processQueue = async () => { for (let n = 0; n < 3; n++) await value("accounting_integration_process($1,$2,100,'fixture',$3)", [org, fin, key()]); };
const event = (id: string, type = "withholding_recorded") => q<{ id: string; status: string; last_error_code: string; journal_id: string; payload: Record<string, unknown>; depends_on: string[] }>("SELECT id,status,last_error_code,journal_id,payload,depends_on FROM accounting_integration_events WHERE organization_id=$1 AND event_key=$2", [org, `${type}:${id}`]).then(r => r[0]);
const eventCommand = (id: string, cmd = "retry", p: Record<string, unknown> = {}) => value("accounting_integration_event_command($1,$2,$3,$4,$5::jsonb,$6,$7)", [org, fin, id, cmd, JSON.stringify(p), key(), key()]);
const backfill = () => value<{ created: number }>("accounting_integration_backfill($1,$2,$3,$4)", [org, fin, key(), key()]);
const journals = () => value<number>("(SELECT count(*)::int FROM accounting_journals)");
const balance = (code: string) => value<string>(`(SELECT coalesce(sum(l.functional_debit-l.functional_credit),0)::text FROM accounting_journal_lines l JOIN accounting_journals j ON j.organization_id=l.organization_id AND j.id=l.journal_id JOIN accounting_accounts a ON a.organization_id=l.organization_id AND a.id=l.account_id WHERE l.organization_id=$1 AND j.status='posted' AND a.code=$2)`, [org, code]).then(Number);
const salesBalance = (id: string) => value<string>("sales_invoice_balance($1,$2)::text", [org, id]).then(Number);
const reconciliation = async (mode: string, date = today) => Object.fromEntries((await q<{ check_key: string; currency: string; operational: string; ledger: string; unposted: string; status: string }>("SELECT check_key,currency,operational::text,ledger::text,unposted::text,status FROM accounting_integration_reconciliation($1,$2,$3)", [org, date, mode])).map(r => [`${r.check_key}:${r.currency}`, r]));
async function source(currency = "UGX") {
  const input = directInvoiceSchema.parse({ id: key(), clientId, projectId: currency === "USD" ? usdProjectId : projectId, contactId, currency, title: "Synthetic support", scope: "", terms: "", notes: "", dueOn: today,
    items: [{ description: "Support", unit: "month", quantity: "2", unitPrice: "100000", discountAmount: "0", taxRate: "0" }] });
  return (await value<{ id: string }>("sales_invoice_create($1,$2,$3::jsonb,$4::jsonb,$5)", [org, fin, JSON.stringify({ ...input, ...totals(input.items, "0") }), JSON.stringify(cfg), key()])).id;
}
async function settings(stage: string) {
  const p = await value<{ id: string }>("accounting_integration_settings_propose($1,$2,$3::jsonb,$4)", [org, fin, JSON.stringify({ key: key(), stage, controlAccounts: { receivables: "1200", unallocatedReceipts: "2140" }, note: `Synthetic ${stage} verification` }), key()]);
  await value("accounting_integration_settings_decide($1,$2,$3,'approve','Independent review',$4,$5)", [org, accountant, p.id, key(), key()]);
}
const line = (side: string, code: string, amount = "amount") => ({ side, account: { code }, amount });
async function proposeMapping(type: string, lines: unknown[]) {
  return (await value<{ id: string }>("accounting_mapping_propose($1,$2,$3::jsonb,$4)", [org, fin, JSON.stringify({ key: key(), eventType: type, conditions: {}, treatment: "journal", definition: { lines }, effectiveFrom: `${year - 1}-01-01`, description: `Synthetic ${type}` }), key()])).id;
}
const approveMapping = (id: string, actor = accountant, tenant = org) => value("accounting_mapping_decide($1,$2,$3,'approve','Independent mapping review',$4,$5)", [tenant, actor, id, key(), key()]);
async function main() {
  const journal = JSON.parse(await readFile("drizzle-current/meta/_journal.json", "utf8"));
  for (const e of journal.entries.filter((e: { idx: number }) => e.idx < 37)) await migrate(e.tag);
  today = await value<string>("finance_kampala_today()::text"); year = Number(today.slice(0, 4));
  await pg.query("INSERT INTO organizations(id,name,legal_name) VALUES ($1,'Calacot','Calacot Ltd'),($2,'Other','Other Ltd')", [org, other]);
  await pg.query("INSERT INTO staff_memberships(organization_id,clerk_user_id,display_name,status) VALUES ($1,'fin','Finance','active'),($1,'acct','Accountant','active'),($2,'other','Other','active')", [org, other]);
  await pg.query("INSERT INTO clients(id,organization_id,kind,display_name) VALUES ($1,$2,'company','Acme')", [clientId, org]);
  await pg.query("INSERT INTO client_contacts(id,organization_id,client_id,name,email) VALUES ($1,$2,$3,'Ann','ann@example.test')", [contactId, org, clientId]);
  await pg.query("INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES ($1,$3,$4,'P-1','Support','tech','UGX','active'),($2,$3,$4,'P-2','USD Support','tech','USD','active')", [projectId, usdProjectId, org, clientId]);
  const invoiceId = await source();
  const paymentId = await value<string>("sales_payment($1,$2,$3::jsonb,$4)", [org, fin, JSON.stringify({ command: "submit", invoiceId, amount: "188000", method: "bank_transfer", reference: "SYNTHETIC-1", receivedAt: new Date().toISOString(), key: key() }), key()]);
  await value("sales_payment($1,$2,$3::jsonb,$4)", [org, fin, JSON.stringify({ command: "verify", invoiceId, paymentId, amount: "188000", evidence: "Synthetic bank evidence" }), key()]);
  const w = await record(invoiceId);
  const invoiceBefore = await value<object>("(SELECT to_jsonb(i) FROM invoices i WHERE id=$1)", [invoiceId]);
  const withholdingBefore = await value<object>("(SELECT to_jsonb(w) FROM invoice_withholdings w WHERE id=$1)", [w]);
  await migrate("0037_withholding_accounting");
  assert.deepEqual(await value<object>("(SELECT to_jsonb(i) FROM invoices i WHERE id=$1)", [invoiceId]), invoiceBefore);
  assert.deepEqual(await value<object>("(SELECT to_jsonb(w) FROM invoice_withholdings w WHERE id=$1)", [w]), withholdingBefore);
  assert.equal(await value<number>("(SELECT count(*)::int FROM accounting_integration_events)"), 0, "migration is inert and disabled capture stays disabled");
  assert.equal(await journals(), 0);
  assert.equal(await salesBalance(invoiceId), 0);

  await value("accounting_chart_seed($1,$2,$3::jsonb,$4,$5)", [org, fin, JSON.stringify(chartSeedPayload()), key(), key()]);
  await value("accounting_chart_approve($1,$2,$3,$4)", [org, accountant, key(), key()]);
  const policy = await value<{ id: string }>("accounting_policy_propose($1,$2,$3::jsonb,$4)", [org, fin, JSON.stringify({ key: key(), functionalCurrency: "UGX", fiscalYearStartMonth: 1, manualPostingEnabled: false, note: "Synthetic withholding policy" }), key()]);
  await value("accounting_policy_decide($1,$2,$3,'approve','Reviewed',$4,$5)", [org, accountant, policy.id, key(), key()]);
  await value("accounting_period_generate_year($1,$2,$3,$4,$5)", [org, fin, year, key(), key()]);
  await value("accounting_period_generate_year($1,$2,$3,$4,$5)", [org, fin, year - 1, key(), key()]);
  await settings("shadow");
  for (const [type, lines] of [
    ["invoice_issued", [line("debit", "1200", "total"), line("credit", "4600", "total")]],
    ["payment_confirmed", [line("debit", "1140"), line("credit", "2140")]],
    ["payment_allocated", [line("debit", "2140"), line("credit", "1200")]],
  ] as [string, unknown[]][]) await approveMapping(await proposeMapping(type, lines));
  assert.equal((await backfill()).created, 4, "historical withholding is captured alongside invoice, receipt and allocation");
  await processQueue();
  assert.equal((await event(w)).last_error_code, "mapping_missing");
  let r = await reconciliation("shadow");
  assert.deepEqual([r["receivables:UGX"].operational, r["receivables:UGX"].ledger, r["receivables:UGX"].unposted, r["receivables:UGX"].status], ["0.00", "12000.00", "-12000.00", "explained"]);
  assert.equal(r["withholdingSettlements:UGX"].status, "explained");
  const mappingId = await proposeMapping("withholding_recorded", [line("debit", "1280"), line("credit", "1200")]);
  await assert.rejects(approveMapping(mappingId, fin), /accounting_self_approval_denied/);
  await assert.rejects(approveMapping(mappingId, "other", other), /mapping_unavailable/);
  await approveMapping(mappingId);
  await eventCommand((await event(w)).id);
  await processQueue();
  assert.equal((await event(w)).status, "shadowed");
  r = await reconciliation("shadow");
  assert.equal(r["receivables:UGX"]?.status ?? "matched", "matched");
  assert.equal(r["withholdingSettlements:UGX"].status, "matched");
  assert.equal(await journals(), 0, "shadow processing never posts");
  const count = await value<number>("(SELECT count(*)::int FROM accounting_integration_events)");
  await command(w, { command: "certificate", certificateReference: "SYNTHETIC-WHT-1", certificateDate: today });
  await command(w, { command: "certificate", certificateReference: "SYNTHETIC-WHT-1", certificateDate: today });
  assert.equal(await value<number>("(SELECT count(*)::int FROM accounting_integration_events)"), count, "certificate arrival and retry create no financial event");
  assert.equal((await event(w)).payload.certificateReference, null, "capture snapshot is immutable");
  const register = (await orm.execute(withholdingAccountingQuery(org, "all", invoiceId, 1))).rows;
  assert.equal(register[0].certificate_reference, "SYNTHETIC-WHT-1", "register shows current evidence");
  assert.equal(register[0].record_status, "shadowed");
  assert.equal((await orm.execute(withholdingAccountingQuery(other, "all", null, 1))).rows.length, 0);
  assert.equal((await orm.execute(withholdingAccountingQuery(org, "missing-certificate", null, 1))).rows.length, 0);
  assert.equal((await backfill()).created, 0, "backfill and repeated capture are idempotent");
  await assert.rejects(value("accounting_capture($1,'withholding_recorded',$2,'backfill','shadow')", [other, w]), /source_unavailable/);
  await assert.rejects(pg.query("UPDATE accounting_integration_events SET amount=1 WHERE event_key=$1", [`withholding_recorded:${w}`]), /integration_event_immutable/);

  // Shadow cancellation swaps the exact preview lines, and all fixture work can roll back together.
  await pg.exec("BEGIN");
  const shadowInvoice = await source(), shadowWht = await record(shadowInvoice, "5000");
  await processQueue();
  const shadowOriginal = await event(shadowWht);
  const originalLines = await q<{ account_code: string; debit: string; credit: string }>("SELECT account_code,debit::text,credit::text FROM accounting_shadow_lines WHERE event_id=$1 ORDER BY line_number", [shadowOriginal.id]);
  await command(shadowWht, { command: "void", reason: "Synthetic shadow correction" });
  await processQueue();
  const shadowReversal = await event(shadowWht, "withholding_voided");
  assert.equal(shadowReversal.status, "shadowed");
  assert.deepEqual(await q("SELECT account_code,debit::text,credit::text FROM accounting_shadow_lines WHERE event_id=$1 ORDER BY line_number", [shadowReversal.id]), originalLines.map(l => ({ account_code: l.account_code, debit: l.credit, credit: l.debit })));
  assert.equal(await journals(), 0);
  await pg.exec("ROLLBACK");

  // Only this disposable database is marked for real posting tests. Production activation remains blocked.
  await pg.exec("SET calacot.accounting_test_database='on'");
  await settings("isolated_test");
  await processQueue();
  assert.equal((await event(w)).status, "posted");
  assert.deepEqual([await balance("1280"), await balance("1200"), await balance("4600"), await balance("1140")], [12000, 0, -200000, 188000]);
  const originalJournal = (await event(w)).journal_id;
  assert.equal((await orm.execute(withholdingAccountingQuery(org, "all", invoiceId, 1))).rows[0].record_journal_id, originalJournal);
  const journalCount = await journals(); await processQueue(); await backfill(); await processQueue();
  assert.equal(await journals(), journalCount, "retries do not post twice");
  await approveMapping(await proposeMapping("withholding_recorded", [line("debit", "1260"), line("credit", "1200")]));
  await command(w, { command: "void", reason: "Synthetic correction" });
  await processQueue();
  const reversal = await event(w, "withholding_voided");
  assert.equal(reversal.status, "posted");
  const reversing = (await q<{ reverses_journal_id: string }>("SELECT reverses_journal_id FROM accounting_journals WHERE id=$1", [reversal.journal_id]))[0];
  assert.equal(reversing.reverses_journal_id, originalJournal);
  assert.deepEqual([await balance("1280"), await balance("1200"), await balance("4600"), await balance("1140")], [0, 12000, -200000, 188000], "cancellation restores receivables without changing cash or revenue");
  assert.equal(await balance("1260"), 0, "a changed mapping cannot redirect the reversal away from its original account");
  await approveMapping(await proposeMapping("withholding_recorded", [line("debit", "1280"), line("credit", "1200")]));
  assert.equal(await salesBalance(invoiceId), 12000);
  r = await reconciliation("ledger");
  assert.equal(r["receivables:UGX"].status, "matched");
  assert.equal(r["withholdingSettlements:UGX"]?.status ?? "matched", "matched");
  assert.equal(await value<number>("(SELECT count(*)::int FROM withholding_tax_records)"), 0, "no income-tax credit claims or dormant tax records are created");
  await assert.rejects(value("accounting_journal_reverse($1,$2,$3,$4::jsonb,$5)", [org, fin, originalJournal, JSON.stringify({ key: key(), entryDate: today, reason: "Bypass source correction" }), key()]), /system_journal_reversal_denied|already_reversed/);

  // Historical record/cancellation pair: disabled capture, later explicit backfill, no net settlement.
  await settings("disabled");
  const old = await record(invoiceId, "3000");
  await command(old, { command: "void", reason: "Historical correction" });
  assert.equal(await event(old), undefined);
  await settings("isolated_test");
  assert.equal((await backfill()).created, 2);
  await processQueue();
  assert.equal((await event(old)).status, "posted");
  assert.equal((await event(old, "withholding_voided")).status, "posted");
  assert.deepEqual([await balance("1280"), await balance("1200")], [0, 12000]);

  // Closed period, forward re-dating, and a cancellation cannot precede the re-dated settlement.
  const period = (await q<{ id: string; version: number }>("SELECT id,version FROM accounting_periods WHERE organization_id=$1 AND $2::date BETWEEN start_date AND end_date", [org, today]))[0];
  await value("accounting_period_command($1,$2,$3,'close',$4,'Synthetic closed period',$5,$6)", [org, accountant, period.id, period.version, key(), key()]);
  const late = await record(invoiceId, "5000");
  await processQueue();
  assert.equal((await event(late)).last_error_code, "period_closed");
  const nextMonth = new Date(Date.UTC(year, Number(today.slice(5, 7)), 1)).toISOString().slice(0, 10);
  if (Number(nextMonth.slice(0, 4)) !== year) await value("accounting_period_generate_year($1,$2,$3,$4,$5)", [org, fin, year + 1, key(), key()]);
  await eventCommand((await event(late)).id, "redate", { postingDate: nextMonth, reason: "Move to next open period" });
  await processQueue();
  assert.equal((await event(late)).status, "posted");
  r = await reconciliation("ledger");
  assert.equal(r["withholdingSettlements:UGX"].status, "explained", "future-dated journal explains today's unposted settlement");
  await command(late, { command: "void", reason: "Correct re-dated settlement" });
  await processQueue();
  const redateVoid = await event(late, "withholding_voided");
  assert.equal(redateVoid.last_error_code, "period_closed");
  const current = (await q<{ version: number }>("SELECT version FROM accounting_periods WHERE id=$1", [period.id]))[0];
  await value("accounting_period_command($1,$2,$3,'reopen',$4,'Synthetic independent reopen',$5,$6)", [org, accountant, period.id, current.version, key(), key()]);
  await eventCommand(redateVoid.id); await processQueue();
  assert.equal((await event(late, "withholding_voided")).last_error_code, "reversal_date_before_original");
  await eventCommand(redateVoid.id, "redate", { postingDate: nextMonth, reason: "Reverse on original journal date" });
  await processQueue();
  assert.equal((await event(late, "withholding_voided")).status, "posted");
  assert.equal((await reconciliation("ledger", nextMonth))["receivables:UGX"].status, "matched");

  const usdInvoice = await source("USD"), usdWht = await record(usdInvoice, "1000");
  await processQueue();
  assert.equal((await event(usdInvoice, "invoice_issued")).last_error_code, "fx_policy_unapproved");
  assert.equal((await event(usdWht)).status, "blocked");
  assert.equal(await salesBalance(usdInvoice), 199000);
  assert.equal((await reconciliation("ledger"))["withholdingSettlements:USD"].status, "explained");
  assert.equal((await orm.execute(withholdingAccountingQuery(org, "attention", usdInvoice, 1))).rows.length, 1);
  assert.equal((await orm.execute(withholdingAccountingQuery(org, "missing-certificate", usdInvoice, 1))).rows.length, 1);
  // The actual registration trigger is transactional: rolled-back business data leaves no event.
  const beforeRollback = await value<number>("(SELECT count(*)::int FROM accounting_integration_events)");
  await pg.exec("BEGIN");
  const rolledBack = await record(invoiceId, "1000");
  assert.ok(await event(rolledBack));
  await pg.exec("ROLLBACK");
  assert.equal(await event(rolledBack), undefined);
  assert.equal(await value<number>("(SELECT count(*)::int FROM accounting_integration_events)"), beforeRollback);

  // Historical as-of reporting includes a withholding up to, but not after, its actual cancellation date.
  const at = (offset: number) => new Date(Date.parse(`${today}T12:00:00Z`) + offset * 86400000).toISOString();
  const historicInvoice = key(), historicWht = key();
  await pg.query(`INSERT INTO invoices(id,organization_id,client_id,project_id,number,status,customer_snapshot,issuer_snapshot,currency,subtotal,discount_amount,tax_amount,total,issued_at)
    VALUES ($1,$2,$3,$4,'CAL-I-HISTORICAL-FIXTURE','draft','{}','{}','UGX',200000,0,0,200000,$5)`, [historicInvoice, org, clientId, projectId, at(-3)]);
  await pg.query("UPDATE invoices SET status='issued' WHERE id=$1", [historicInvoice]);
  await pg.query(`INSERT INTO invoice_withholdings(id,organization_id,invoice_id,client_id,currency,amount,recorded_by_id,created_at)
    SELECT $1,$2,$3,$4,'UGX',5000,id,$5 FROM staff_memberships WHERE organization_id=$2 AND clerk_user_id='fin'`, [historicWht, org, historicInvoice, clientId, at(-2)]);
  await processQueue();
  await command(historicWht, { command: "void", reason: "Later historical correction" });
  await processQueue();
  const historical = await reconciliation("ledger", at(-1).slice(0, 10));
  assert.equal(historical["withholdingSettlements:UGX"].operational, "5000.00");
  assert.equal(historical["withholdingSettlements:UGX"].status, "matched");
  assert.equal(historical["receivables:UGX"].operational, "195000.00");
  assert.equal(historical["receivables:UGX"].status, "matched");
  assert.equal((await reconciliation("ledger"))["withholdingSettlements:UGX"]?.operational ?? "0.00", "0.00");
  await pg.query("UPDATE staff_memberships SET status='suspended' WHERE organization_id=$1 AND clerk_user_id=$2", [org, fin]);
  await assert.rejects(backfill(), /staff_mirror_required/);
  assert.equal(await value<number>("(SELECT count(*)::int FROM accounting_integration_capture_failures WHERE resolved_at IS NULL)"), 0);
  console.log("PASS: migration preservation, inert activation, historical capture, approved settlement mappings, shadow/ledger reconciliation, certificate-only evidence, exact reversals, retries, tenant isolation, currency and period guards, forward re-dating, source links and suspended-staff refusal.");
}
try { await main(); } finally { await pg.close(); }
