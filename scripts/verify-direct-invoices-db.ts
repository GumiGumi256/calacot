/**
 * Regression: invoices issued directly for a project, without a quotation (drizzle-current/0032_direct_invoices.sql),
 * against real PostgreSQL (in-memory PGlite) with the full current migration chain. No env vars or remote databases.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { totals } from "../lib/sales/money";
import { directInvoiceSchema } from "../lib/sales/contracts";
import { renderCommercialPdf } from "../lib/sales/pdf";
import { emailContent } from "../lib/sales/email";
import type { DocumentSnapshot } from "../lib/sales/document-model";

const client = new PGlite();

async function migrate() {
  const journal = JSON.parse(await readFile(new URL("../drizzle-current/meta/_journal.json", import.meta.url), "utf8"));
  for (const entry of journal.entries) {
    const migration = await readFile(new URL(`../drizzle-current/${entry.tag}.sql`, import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) if (statement.trim()) await client.exec(statement);
  }
}

const org = "org_direct", otherOrg = "org_other", actor = "user_finance";
const clientId = "20000000-0000-4000-8000-000000000001", otherClientId = "20000000-0000-4000-8000-000000000002";
const contactId = "40000000-0000-4000-8000-000000000001", noEmailContactId = "40000000-0000-4000-8000-000000000002", caraContactId = "40000000-0000-4000-8000-000000000003";
const projectId = "50000000-0000-4000-8000-000000000001", usdProjectId = "50000000-0000-4000-8000-000000000002";
const archivedProjectId = "50000000-0000-4000-8000-000000000003", otherClientProjectId = "50000000-0000-4000-8000-000000000004";
const kampalaToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date());
const plusDays = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date(Date.now() + n * 86400000));

const config = {
  taxRate: "0",
  from: "billing@example.test",
  replyTo: "",
  template: "calacot_invoice_ready",
  language: "en",
  templateApproved: true,
  instructions: "Bank: Example; account 123",
  brand: { template: "calacot-commercial-v1", logo: "calacot-logo.png", logoSha256: "0".repeat(64), logoBase64: "" },
};
const lines = [
  { description: "Site supervision", unit: "day", quantity: "3", unitPrice: "150000", discountAmount: "0", taxRate: "0", name: "Supervision" },
  { description: "Materials handling", unit: "item", quantity: "1.5", unitPrice: "20000.50", discountAmount: "1000", taxRate: "0" },
];
function payload(patch: Record<string, unknown> = {}) {
  const input = directInvoiceSchema.parse({
    id: randomUUID(), clientId, projectId, contactId, currency: "UGX", title: "November site works",
    scope: "", terms: "", notes: "Billed on client request", dueOn: plusDays(14), items: lines, ...patch,
  });
  return { ...input, ...totals(input.items, config.taxRate) };
}
async function create(p: unknown, o = org) {
  const r = await client.query<{ result: { id: string; number: string; already: boolean } }>(
    "SELECT sales_invoice_create($1,$2,$3::jsonb,$4::jsonb,$5) AS result", [o, actor, JSON.stringify(p), JSON.stringify(config), randomUUID()]);
  return r.rows[0].result;
}
async function rejects(p: unknown, code: string, o = org) {
  await assert.rejects(() => create(p, o), (e: Error) => e.message.includes(code), `expected ${code}`);
}

async function main() {
  await migrate();
  await client.exec(`INSERT INTO organizations(id,name,legal_name,email) VALUES ('${org}','Calacot','Calacot Ltd','hello@example.test'),('${otherOrg}','B','B Ltd',NULL);
    INSERT INTO clients(id,organization_id,kind,display_name,legal_name) VALUES ('${clientId}','${org}','company','Acme','Acme Holdings Ltd'),('${otherClientId}','${org}','company','Other','Other Ltd');
    INSERT INTO client_contacts(id,organization_id,client_id,name,email,phone,is_primary,whatsapp_consent_at,whatsapp_consent_source) VALUES ('${contactId}','${org}','${clientId}','Ann','ann@example.test','+256700000001',true,now(),'Signed consent form on file');
    INSERT INTO client_contacts(id,organization_id,client_id,name,phone) VALUES ('${noEmailContactId}','${org}','${clientId}','Bob','+256700000009');
    -- Cara has consent, so she also gets WhatsApp; Dan shares Ann's phone, so he must not get a duplicate.
    INSERT INTO client_contacts(id,organization_id,client_id,name,phone,whatsapp_consent_at,whatsapp_consent_source) VALUES ('${caraContactId}','${org}','${clientId}','Cara','+256700000003',now(),'Asked to be copied, call 1 Dec'),(gen_random_uuid(),'${org}','${clientId}','Dan','+256700000001',now(),'Shares the office phone');
    INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES
      ('${projectId}','${org}','${clientId}','P-1','Office fit-out','interiors','UGX','planned'),
      ('${usdProjectId}','${org}','${clientId}','P-2','Website','tech','USD','active'),
      ('${archivedProjectId}','${org}','${clientId}','P-3','Old','tech','UGX','planned'),
      ('${otherClientProjectId}','${org}','${otherClientId}','P-4','Theirs','tech','UGX','planned');
    UPDATE projects SET archived_at=now() WHERE id='${archivedProjectId}';`);

  // 1. Issue: one transaction numbers, freezes and issues the invoice with no quotation.
  const p = payload();
  const issued = await create(p);
  assert.equal(issued.id, p.id);
  assert.equal(issued.already, false);
  assert.match(issued.number, /^CAL-I-\d{4}-\d{6}$/);
  const inv = (await client.query<Record<string, unknown> & { document_snapshot: DocumentSnapshot }>("SELECT * FROM invoices WHERE id=$1", [p.id])).rows[0];
  assert.equal(inv.status, "issued");
  assert.equal(inv.quotation_version_id, null);
  assert.equal(inv.billing_purpose, "direct");
  assert.equal(inv.project_id, projectId);
  assert.equal(inv.currency, "UGX");
  assert.equal(inv.due_on instanceof Date ? (inv.due_on as Date).toISOString().slice(0, 10) : String(inv.due_on), p.dueOn);
  assert.equal(Number(inv.total), Number(p.total));
  assert.equal(p.total, "479000.75");
  assert.equal(inv.notes, "Billed on client request");
  const items = (await client.query<{ position: number; total: string }>("SELECT position,total::text FROM invoice_items WHERE invoice_id=$1 ORDER BY position", [p.id])).rows;
  assert.deepEqual(items.map((i) => [i.position, i.total]), [[0, "450000.00"], [1, "29000.75"]]);
  const snap = inv.document_snapshot;
  assert.equal(snap.type, "invoice");
  assert.equal(snap.number, issued.number);
  assert.equal(snap.billingPurpose, "direct");
  assert.equal(snap.quotationVersionId, "");
  assert.equal(snap.project, "Office fit-out");
  assert.equal(snap.customer.name, "Acme Holdings Ltd");
  assert.equal(snap.customer.email, "ann@example.test");
  assert.equal(snap.issuer.legalName, "Calacot Ltd");
  assert.deepEqual(snap.schedules, []);
  assert.equal(snap.items.length, 2);
  assert.equal(snap.items[0].name, "Supervision");
  assert.equal(snap.items[1].name, undefined);
  assert.equal(snap.total, "479000.75");

  // 2. Delivery: an email with the frozen document, and a WhatsApp message to the same contact using the
  //    approved invoice template (its quotation slot carries the invoice title).
  const all = (await client.query<{ channel: string; recipient: string; payload: Record<string, unknown> & { template: string; document: DocumentSnapshot } }>(
    "SELECT channel,recipient,payload FROM delivery_intents WHERE organization_id=$1 AND entity_type='invoice' AND entity_id=$2 ORDER BY channel", [org, p.id])).rows;
  assert.deepEqual(all.map((r) => r.channel), ["email", "whatsapp", "whatsapp"]);
  const intents = all.filter((r) => r.channel === "email");
  const whatsapp = all.find((r) => r.channel === "whatsapp" && !r.payload.contactId)!;
  // Other consented contacts get their own copy (Bob has no consent; Dan shares Ann's number).
  const copies = all.filter((r) => r.channel === "whatsapp" && r.payload.contactId);
  assert.deepEqual(copies.map((r) => [r.recipient, r.payload.contactId, r.payload.consentSource, r.payload.invoice]), [["+256700000003", caraContactId, "Asked to be copied, call 1 Dec", issued.number]]);
  assert.equal((await client.query("SELECT 1 FROM automation_outbox WHERE idempotency_key=$1", [`sales/${org}/invoice/${p.id}/whatsapp/contact/${caraContactId}`])).rows.length, 1);
  assert.equal(whatsapp.recipient, "+256700000001");
  assert.equal(whatsapp.payload.template, "calacot_invoice_ready");
  assert.equal(whatsapp.payload.approved, true);
  assert.equal(whatsapp.payload.client, "Acme Holdings Ltd");
  assert.equal(whatsapp.payload.project, "Office fit-out");
  assert.equal(whatsapp.payload.quotation, "November site works");
  assert.equal(whatsapp.payload.invoice, issued.number);
  assert.ok(whatsapp.payload.consentAt && whatsapp.payload.consentSource);
  assert.equal((await client.query<{ c: string }>("SELECT delivery_contact_id AS c FROM invoices WHERE id=$1", [p.id])).rows[0].c, contactId);
  assert.equal(intents[0].channel, "email");
  assert.equal(intents[0].recipient, "ann@example.test");
  assert.equal(intents[0].payload.template, "invoice-v1");
  assert.equal(intents[0].payload.document.number, issued.number);
  assert.equal((await client.query("SELECT 1 FROM automation_outbox WHERE idempotency_key=$1", [`sales/${org}/invoice/${p.id}/email`])).rows.length, 1);

  // 3. Audit and document verification: the invoice.issue audit makes it an embedded verification candidate.
  const audit = (await client.query<{ actor_clerk_user_id: string; changes: Record<string, unknown> }>(
    "SELECT actor_clerk_user_id,changes FROM audit_logs WHERE organization_id=$1 AND entity_type='invoice' AND entity_id=$2 AND action='invoice.issue'", [org, p.id])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_clerk_user_id, actor);
  assert.equal(audit[0].changes.billingPurpose, "direct");
  const candidate = (await client.query<{ record_number: string }>("SELECT * FROM verification_embedded_candidate($1,'invoice',$2)", [org, p.id])).rows;
  assert.equal(candidate.length, 1);
  assert.equal(candidate[0].record_number, issued.number);

  // 4. Accounting: the invoice is capturable as a standard (non-deposit) invoice in the project's division.
  assert.equal((await client.query<{ ok: boolean }>("SELECT accounting_capture($1,'invoice_issued',$2,'backfill','isolated_test') AS ok", [org, p.id])).rows[0].ok, true);
  const event = (await client.query<{ payload: Record<string, string> }>("SELECT payload FROM accounting_integration_events WHERE organization_id=$1 AND source_id=$2 AND event_type='invoice_issued'", [org, p.id])).rows[0];
  assert.equal(event.payload.billingKind, "standard");
  assert.equal(event.payload.division, "interiors");
  assert.equal(event.payload.total, "479000.75");

  // 5. Issued content is immutable, as for quotation invoices.
  await assert.rejects(() => client.query("UPDATE invoices SET total=1 WHERE id=$1", [p.id]), /issued_invoice_immutable/);
  await assert.rejects(() => client.query("UPDATE invoice_items SET description='x' WHERE invoice_id=$1", [p.id]), /final_items_immutable/);

  // 6. Idempotent: the same invoice id returns the invoice already issued; nothing is duplicated.
  const again = await create(p);
  assert.deepEqual(again, { id: p.id, number: issued.number, already: true });
  assert.equal((await client.query("SELECT 1 FROM invoices WHERE organization_id=$1", [org])).rows.length, 1);
  assert.equal((await client.query("SELECT 1 FROM delivery_intents WHERE entity_id=$1", [p.id])).rows.length, 3);
  await rejects({ ...p, projectId: usdProjectId, currency: "USD" }, "invoice_key_conflict");
  await rejects(p, "invoice_key_conflict", otherOrg);
  const changedLines = { ...p, items: [p.items[0]] };
  await rejects({ ...changedLines, ...totals(changedLines.items, config.taxRate) }, "invoice_key_conflict");
  await rejects({ ...p, title: "Another title" }, "invoice_key_conflict");

  await client.query("INSERT INTO staff_memberships(organization_id,clerk_user_id) VALUES($1,$2)", [org, actor]);
  // 6b. A confirmed payment queues the confirmation email and a WhatsApp receipt to the invoice contact.
  const payment = { command: "submit", invoiceId: p.id, amount: "1000.00", method: "bank_transfer", reference: "DIRECT-PAY-1", receivedAt: new Date().toISOString(), key: randomUUID() };
  const paymentId = (await client.query<{ id: string }>("SELECT sales_payment($1,$2,$3::jsonb,$4) AS id", [org, actor, JSON.stringify(payment), randomUUID()])).rows[0].id;
  await client.query("SELECT sales_payment($1,$2,$3::jsonb,$4)", [org, actor, JSON.stringify({ ...payment, command: "verify", paymentId, evidence: "Verified test bank record" }), randomUUID()]);
  const afterPayment = (await client.query<{ channel: string; template: string | null; kind: string | null }>(
    "SELECT channel,payload->>'template' AS template,payload->>'notificationKind' AS kind FROM delivery_intents WHERE entity_id=$1 ORDER BY created_at", [p.id])).rows;
  assert.deepEqual(afterPayment.filter((r) => r.template === "payment-confirmation-v1").map((r) => r.channel), ["email"]);
  const receipts = (await client.query<{ recipient: string }>("SELECT recipient FROM delivery_intents WHERE entity_id=$1 AND channel='whatsapp' AND payload->>'notificationKind'='payment-receipt' ORDER BY recipient", [p.id])).rows;
  assert.deepEqual(receipts.map((r) => r.recipient), ["+256700000001", "+256700000003"]);
  assert.equal(afterPayment.filter((r) => r.kind === "payment-receipt").length, 2);
  // A phone change retargets unsent WhatsApp messages of a direct invoice, as for quotation invoices.
  await client.query("UPDATE client_contacts SET phone='+256700000002' WHERE id=$1", [contactId]);
  assert.deepEqual((await client.query<{ recipient: string }>("SELECT DISTINCT recipient FROM delivery_intents WHERE entity_id=$1 AND channel='whatsapp' ORDER BY recipient", [p.id])).rows.map((r) => r.recipient), ["+256700000002", "+256700000003"]);
  // Changing Cara's phone moves only her copies.
  await client.query("UPDATE client_contacts SET phone='+256700000004' WHERE id=$1", [caraContactId]);
  assert.deepEqual((await client.query<{ recipient: string }>("SELECT DISTINCT recipient FROM delivery_intents WHERE entity_id=$1 AND channel='whatsapp' ORDER BY recipient", [p.id])).rows.map((r) => r.recipient), ["+256700000002", "+256700000004"]);
  await client.query("UPDATE client_contacts SET phone='+256700000001',whatsapp_consent_at=now(),whatsapp_consent_source='Signed consent form on file' WHERE id=$1", [contactId]);
  // Direct invoices issued before 0033 have no delivery contact: it can be set once, and not changed after.
  await client.query("ALTER TABLE invoices DISABLE TRIGGER sales_invoice_immutable");
  await client.query("UPDATE invoices SET delivery_contact_id=NULL WHERE id=$1", [p.id]);
  await client.query("ALTER TABLE invoices ENABLE TRIGGER sales_invoice_immutable");
  await client.query("UPDATE invoices SET delivery_contact_id=$2 WHERE id=$1", [p.id, contactId]);
  // The delivery contact is set once: an issued invoice cannot be moved to another contact.
  await assert.rejects(() => client.query("UPDATE invoices SET delivery_contact_id=$2 WHERE id=$1", [p.id, noEmailContactId]), /issued_invoice_immutable/);

  // 7. Refusals leave nothing behind (the whole call is one transaction).
  const before = (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM invoices")).rows[0].n;
  const counter = async () => (await client.query<{ next_value: number }>("SELECT next_value FROM document_counters WHERE organization_id=$1 AND document_type='invoice'", [org])).rows[0].next_value;
  const counterBefore = await counter();
  await rejects(payload({ projectId: otherClientProjectId }), "invoiceable_project_required");
  await rejects(payload({ projectId: archivedProjectId }), "invoiceable_project_required");
  await rejects(payload({ projectId: usdProjectId }), "invoice_currency_mismatch");
  await rejects(payload({ contactId: noEmailContactId }), "delivery_contact_required");
  await rejects(payload({ dueOn: plusDays(-1) }), "invoice_due_invalid");
  await rejects({ ...payload(), total: "1.00" }, "invalid_totals");
  await rejects({ ...payload(), items: [{ ...payload().items[0], taxRate: "18.00" }] }, "invalid_totals");
  await rejects({ ...payload(), items: [{ ...payload().items[0], total: "1.00" }] }, "invoice_items_math_check");
  await client.exec(`UPDATE clients SET archived_at=now() WHERE id='${otherClientId}'`);
  await rejects(payload({ clientId: otherClientId, projectId: otherClientProjectId }), "client_archived");
  assert.equal((await client.query<{ n: number }>("SELECT count(*)::int AS n FROM invoices")).rows[0].n, before);
  assert.equal(await counter(), counterBefore, "a refused invoice consumes no number");

  // 8. A USD project bills in USD; due today is allowed.
  const usd = payload({ projectId: usdProjectId, currency: "USD", dueOn: kampalaToday(), items: [{ ...lines[0], unitPrice: "250.00" }] });
  await create(usd);
  assert.equal((await client.query<{ currency: string; total: string }>("SELECT currency,total::text FROM invoices WHERE id=$1", [usd.id])).rows[0].currency, "USD");

  // 9. Project lifecycle: a planned project with an issued direct invoice can be started and completed.
  const fresh = "50000000-0000-4000-8000-000000000005";
  await client.exec(`INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES ('${fresh}','${org}','${clientId}','P-5','Fresh','interiors','UGX','on_hold')`);
  await assert.rejects(() => client.query("SELECT project_execution_transition($1,$2,$3,'active','',$4)", [org, actor, fresh, randomUUID()]), /confirmed_quotation_required/);
  await create(payload({ projectId: fresh }));
  await client.query("SELECT project_execution_transition($1,$2,$3,'active','',$4)", [org, actor, fresh, randomUUID()]);
  await client.query("SELECT project_execution_transition($1,$2,$3,'completed','',$4)", [org, actor, fresh, randomUUID()]);
  assert.equal((await client.query<{ status: string }>("SELECT status FROM projects WHERE id=$1", [fresh])).rows[0].status, "completed");
  // The "Start project" action's condition (lib/sales/actions.ts startProject): a planned project starts once it is invoiced.
  const start = (id: string) => client.query(`UPDATE projects SET status='active',updated_at=now() WHERE id=$1::uuid AND organization_id=$2 AND status='planned' AND archived_at IS NULL AND (quotation_version_id IS NOT NULL OR EXISTS(SELECT 1 FROM invoices i WHERE i.organization_id=projects.organization_id AND i.project_id=projects.id AND i.status='issued')) RETURNING id`, [id, org]);
  const planned = "50000000-0000-4000-8000-000000000006";
  await client.exec(`INSERT INTO projects(id,organization_id,client_id,code,name,division,currency,status) VALUES ('${planned}','${org}','${clientId}','P-6','Planned','interiors','UGX','planned')`);
  assert.equal((await start(planned)).rows.length, 0, "no agreement yet");
  await create(payload({ projectId: planned }));
  assert.equal((await start(planned)).rows.length, 1);
  assert.equal((await start(projectId)).rows.length, 1, "the first project was invoiced in section 1");
  // Completed projects take no new invoices.
  await rejects(payload({ projectId: fresh }), "invoiceable_project_required");

  // 10. The frozen snapshot renders: PDF and email use direct-invoice wording.
  const pdf = await renderCommercialPdf({ ...snap, brand: { ...snap.brand, logoBase64: (await readFile(new URL("../public/calacot-logo.png", import.meta.url))).toString("base64") } });
  assert.ok(pdf.subarray(0, 5).toString() === "%PDF-" && pdf.length > 1000);
  const email = await emailContent(snap, "https://example.test/share");
  assert.match(email.text, /Please find attached your invoice for Office fit-out/);
  assert.doesNotMatch(email.text, /agreement is confirmed/);
  assert.doesNotMatch(email.text, / \/ R1/);

  console.log("PASS: direct invoices issue atomically without a quotation (numbered, frozen, audited, verifiable, capturable, emailed once), refuse invalid requests without side effects, and let projects start.");
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => client.close());
