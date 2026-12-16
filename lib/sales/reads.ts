import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { notFound } from "next/navigation";
import { db } from "@/database/db";
import { staffContext } from "./permissions";
import { adminCache } from "@/lib/cache-tags";
import { listQueries, balanceExpression } from "./queries";
import type { Entity, ListRow, QueryState } from "./contracts";
import { readClientStatement, statementPeriod } from "./statement";
export async function readList(entity: Entity, query: QueryState) {
  const ctx = await staffContext(
    entity === "deliveries" ? "notifications_manage" : `${entity}_read`,
  );
  return { ...(await cachedList(ctx.organizationId, entity, query)), permissions: ctx.permissions };
}
/** Cached per organization, entity and query (all part of the key); expired on writes. */
async function cachedList(org: string, entity: Entity, query: QueryState) {
  "use cache: remote";
  adminCache(org);
  const queries = listQueries(org, entity, query);
  const [count, summary] = await Promise.all([
    db.execute<{ count: number }>(queries.count),
    db.execute<{ currency: string; total: string; due: string }>(
      queries.summary,
    ),
  ]);
  const total = count.rows[0]?.count ?? 0;
  const page = Math.min(query.page, Math.max(1, Math.ceil(total / query.size)));
  const rows = await db.execute<ListRow>(queries.rows(page));
  return {
    rows: rows.rows.map((r) => ({
      ...r,
      created: new Date(r.created).toISOString(),
    })),
    total,
    query: { ...query, page },
    summary: summary.rows,
  };
}
export async function clientDetail(id: string) {
  const ctx = await staffContext("clients_read");
  if (!z.uuid().safeParse(id).success) notFound();
  const data = await cachedClientDetail(ctx.organizationId, id);
  if (!data) notFound();
  return { ...data, permissions: ctx.permissions, organizationId: ctx.organizationId };
}
async function cachedClientDetail(org: string, id: string) {
  "use cache: remote";
  adminCache(org);
  const c = await db.execute(
    sql`SELECT * FROM clients WHERE id=${id}::uuid AND organization_id=${org}`,
  );
  if (!c.rows.length) return null;
  const [contacts, projects, quotes, invoices, activity] = await Promise.all([
    db.execute(
      sql`SELECT * FROM client_contacts WHERE client_id=${id}::uuid AND organization_id=${org} ORDER BY is_primary DESC,created_at LIMIT 20`,
    ),
    db.execute(
      sql`SELECT id,name,status FROM projects WHERE client_id=${id}::uuid AND organization_id=${org} ORDER BY created_at DESC LIMIT 50`,
    ),
    db.execute(
      sql`SELECT id,title,number FROM quotations WHERE client_id=${id}::uuid AND organization_id=${org} ORDER BY created_at DESC LIMIT 50`,
    ),
    db.execute(
      sql`SELECT i.id,i.number,i.currency,i.status,(${balanceExpression})::text AS balance FROM invoices i WHERE i.client_id=${id}::uuid AND i.organization_id=${org} ORDER BY i.created_at DESC LIMIT 50`,
    ),
    db.execute(
      sql`SELECT action,created_at,changes FROM audit_logs WHERE organization_id=${org} AND entity_type='client' AND entity_id=${id} ORDER BY created_at DESC LIMIT 50`,
    ),
  ]);
  const balances = await db.execute(
    sql`SELECT i.currency,sum(${balanceExpression})::text AS balance FROM invoices i WHERE i.client_id=${id}::uuid AND i.organization_id=${org} GROUP BY i.currency`,
  );
  return {
    client: c.rows[0],
    contacts: contacts.rows,
    projects: projects.rows,
    quotes: quotes.rows,
    invoices: invoices.rows,
    activity: activity.rows,
    balances: balances.rows,
  };
}
export async function documentDetail(
  entity: "quotations" | "invoices",
  id: string,
) {
  const ctx = await staffContext(`${entity}_read`);
  if (!z.uuid().safeParse(id).success) notFound();
  const data = await cachedDocumentDetail(ctx.organizationId, entity, id);
  if (!data) notFound();
  return { ...data, permissions: ctx.permissions };
}
async function cachedDocumentDetail(org: string, entity: "quotations" | "invoices", id: string) {
  "use cache: remote";
  adminCache(org);
  const record = await db.execute(
    entity === "quotations"
      ? sql`SELECT * FROM quotations WHERE id=${id}::uuid AND organization_id=${org}`
      : sql`SELECT i.*,(${balanceExpression})::text AS balance FROM invoices i WHERE i.id=${id}::uuid AND i.organization_id=${org}`,
  );
  if (!record.rows.length) return null;
  const versions =
    entity === "quotations"
      ? await db.execute(
          sql`SELECT * FROM quotation_versions WHERE quotation_id=${id}::uuid AND organization_id=${org} ORDER BY version DESC`,
        )
      : { rows: [] };
  const current = entity === "quotations" ? versions.rows[0] : record.rows[0];
  const vid = String(current.id);
  const context = await db.execute<{client: string; project: string; recipient: string}>(
    sql`SELECT c.display_name AS client,coalesce(p.name,'Unlinked historical project') AS project,coalesce(cc.email,'') AS recipient FROM clients c LEFT JOIN projects p ON p.id=${record.rows[0].project_id ?? null}::uuid AND p.organization_id=c.organization_id AND p.client_id=c.id LEFT JOIN client_contacts cc ON cc.id=${entity === "quotations" ? current.delivery_contact_id ?? null : null}::uuid AND cc.organization_id=c.organization_id AND cc.client_id=c.id WHERE c.organization_id=${org} AND c.id=${record.rows[0].client_id}::uuid`,
  );
  const [items, schedules, deliveries, activity] = await Promise.all([
    db.execute(
      entity === "quotations"
        ? sql`SELECT * FROM quotation_items WHERE quotation_version_id=${vid}::uuid AND organization_id=${org} ORDER BY position`
        : sql`SELECT * FROM invoice_items WHERE invoice_id=${id}::uuid AND organization_id=${org} ORDER BY position`,
    ),
    entity === "quotations"
      ? db.execute(
          sql`SELECT * FROM quotation_payment_schedules WHERE quotation_version_id=${vid}::uuid AND organization_id=${org} ORDER BY position`,
        )
      : Promise.resolve({ rows: [] }),
    db.execute(
      sql`SELECT d.*,coalesce((SELECT jsonb_agg(jsonb_build_object('attempt',a.attempt,'state',a.state,'code',a.code,'at',a.created_at) ORDER BY a.created_at) FROM delivery_attempts a WHERE a.organization_id=d.organization_id AND a.intent_id=d.id),'[]') AS attempts,(d.channel='whatsapp' AND EXISTS(SELECT 1 FROM whatsapp_messages w WHERE w.id=d.id AND w.wamid IS NULL AND w.status IN ('queued','failed'))) AS whatsapp_unsent FROM delivery_intents d WHERE d.organization_id=${org} AND (d.entity_id=${id}::uuid OR d.entity_id IN (SELECT id FROM quotation_versions WHERE quotation_id=${id}::uuid AND organization_id=${org})) ORDER BY d.created_at DESC LIMIT 50`,
    ),
    db.execute(
      sql`SELECT action,created_at,changes FROM audit_logs WHERE organization_id=${org} AND entity_type=${entity === "quotations" ? "quotation" : "invoice"} AND entity_id=${id} ORDER BY created_at DESC LIMIT 50`,
    ),
  ]);
  const payments =
    entity === "invoices"
      ? await db.execute(
          sql`SELECT p.id,p.amount,p.currency,p.status,p.reference,p.method,p.received_at::text,p.receipt_number,
            coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.payment_id=p.id AND a.organization_id=p.organization_id),0)::text AS allocated,
            (p.amount-coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.payment_id=p.id AND a.organization_id=p.organization_id),0)-coalesce((SELECT sum(f.amount) FROM payment_refunds f WHERE f.payment_id=p.id AND f.organization_id=p.organization_id AND f.status='completed'),0))::text AS available,
            coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.payment_id=p.id AND a.organization_id=p.organization_id AND a.invoice_id=${id}::uuid),0)::text AS applied_here
            FROM payments p WHERE p.organization_id=${org} AND p.client_id=${record.rows[0].client_id}::uuid AND p.currency=${record.rows[0].currency} ORDER BY p.created_at DESC LIMIT 50`,
        )
      : { rows: [] };
  // Pause on automatic payment reminders (drizzle-current/0034_payment_reminders.sql).
  const reminderHold =
    entity === "invoices"
      ? (await db.execute<{ reason: string; created_at: string; actor: string }>(
          sql`SELECT h.reason,h.created_at::text AS created_at,coalesce(nullif(trim(s.display_name),''),'A staff member') AS actor FROM invoice_reminder_holds h LEFT JOIN staff_memberships s ON s.organization_id=h.organization_id AND s.clerk_user_id=h.actor_clerk_user_id WHERE h.organization_id=${org} AND h.invoice_id=${id}::uuid`,
        )).rows[0] ?? null
      : null;
  // Tax withheld by the client (drizzle-current/0035_invoice_withholdings.sql), including cancelled entries.
  const withholdings =
    entity === "invoices"
      ? (await db.execute<{ id: string; amount: string; certificate_reference: string | null; certificate_date: string | null; note: string | null; created_at: string; recorded_by: string; voided_at: string | null; void_reason: string | null }>(
          sql`SELECT w.id,w.amount::text,w.certificate_reference,w.certificate_date::text,w.note,w.created_at::text,coalesce(nullif(trim(s.display_name),''),'A staff member') AS recorded_by,w.voided_at::text,w.void_reason
            FROM invoice_withholdings w LEFT JOIN staff_memberships s ON s.organization_id=w.organization_id AND s.id=w.recorded_by_id
            WHERE w.organization_id=${org} AND w.invoice_id=${id}::uuid ORDER BY w.created_at`,
        )).rows
      : [];
  return {
    reminderHold,
    withholdings,
    record: record.rows[0],
    context: context.rows[0],
    current,
    versions: versions.rows,
    items: items.rows,
    schedules: schedules.rows,
    deliveries: deliveries.rows,
    activity: activity.rows,
    payments: payments.rows,
  };
}
export async function pickers(clientId?: string, search = "") {
  const ctx = await staffContext("quotations_read");
  if (clientId && !z.uuid().safeParse(clientId).success)
    return { clients: [], projects: [], contacts: [], owners: [] };
  return cachedPickers(ctx.organizationId, clientId ?? "", search);
}
/** Options for a direct invoice: any open project of the client, with or without a quotation. */
export async function invoicePickers(clientId?: string, search = "") {
  const ctx = await staffContext("invoices_issue");
  if (clientId && !z.uuid().safeParse(clientId).success)
    return { clients: [], projects: [], contacts: [] };
  return cachedInvoicePickers(ctx.organizationId, clientId ?? "", search);
}
async function cachedInvoicePickers(org: string, clientId: string, search: string) {
  "use cache: remote";
  adminCache(org);
  const [clients, projects, contacts] = await Promise.all([
    db.execute<{ id: string; name: string }>(
      sql`SELECT id,display_name AS name FROM clients WHERE organization_id=${org} AND archived_at IS NULL AND display_name ILIKE ${"%" + search.replace(/[\\%_]/g, "\\$&") + "%"} ORDER BY display_name,id LIMIT 50`,
    ),
    clientId
      ? db.execute<{ id: string; name: string; code: string; status: string; division: string; currency: string }>(
          sql`SELECT id,name,code,status,division,currency FROM projects WHERE organization_id=${org} AND client_id=${clientId}::uuid AND status IN ('planned','active','on_hold') AND archived_at IS NULL ORDER BY name,id LIMIT 100`,
        )
      : Promise.resolve({ rows: [] }),
    clientId
      ? db.execute<{ id: string; name: string; email: string }>(
          sql`SELECT id,name,email FROM client_contacts WHERE organization_id=${org} AND client_id=${clientId}::uuid AND email IS NOT NULL ORDER BY is_primary DESC,name LIMIT 20`,
        )
      : Promise.resolve({ rows: [] }),
  ]);
  return { clients: clients.rows, projects: projects.rows, contacts: contacts.rows };
}
async function cachedPickers(org: string, clientId: string, search: string) {
  "use cache: remote";
  adminCache(org);
  const [clients, projects, contacts, owners] = await Promise.all([
    db.execute(
      sql`SELECT id,display_name AS name FROM clients WHERE organization_id=${org} AND archived_at IS NULL AND display_name ILIKE ${"%" + search.replace(/[\\%_]/g, "\\$&") + "%"} ORDER BY display_name,id LIMIT 50`,
    ),
    clientId
      ? db.execute(
          sql`SELECT id,name,division,currency FROM projects WHERE organization_id=${org} AND client_id=${clientId}::uuid AND status='planned' AND quotation_version_id IS NULL AND archived_at IS NULL ORDER BY name,id LIMIT 50`,
        )
      : Promise.resolve({ rows: [] }),
    clientId
      ? db.execute(
          sql`SELECT id,name,email FROM client_contacts WHERE organization_id=${org} AND client_id=${clientId}::uuid AND email IS NOT NULL ORDER BY is_primary DESC,name LIMIT 20`,
        )
      : Promise.resolve({ rows: [] }),
    db.execute(
      sql`SELECT id,coalesce(display_name,clerk_user_id) AS name FROM staff_memberships WHERE organization_id=${org} AND status='active' ORDER BY display_name,id LIMIT 50`,
    ),
  ]);
  return {
    clients: clients.rows,
    projects: projects.rows,
    contacts: contacts.rows,
    owners: owners.rows,
  };
}

/** The account summary on the client page: the last 12 months of activity, with balances and ageing as of today. */
export async function cachedClientAccount(org: string, clientId: string, today: string) {
  "use cache: remote";
  adminCache(org);
  const from = new Date(`${today}T00:00:00Z`);
  from.setUTCFullYear(from.getUTCFullYear() - 1);
  return readClientStatement((query) => db.execute(query), org, clientId, statementPeriod({ from: from.toISOString().slice(0, 10), to: today }, today), today);
}
