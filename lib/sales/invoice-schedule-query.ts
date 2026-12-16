import { sql } from "drizzle-orm";

/** Shared with the isolated PostgreSQL tests; always scoped to the freshly authorized organization. */
export function invoiceSchedulesQuery(organizationId: string) {
  return sql`
    SELECT s.id::text,i.id::text AS source_id,i.number AS source_number,i.status AS source_status,
      c.display_name AS client,p.name AS project,p.status AS project_status,
      (c.archived_at IS NOT NULL OR p.archived_at IS NOT NULL OR p.status NOT IN ('planned','active','on_hold') OR p.currency<>i.currency OR i.status<>'issued') AS blocked,
      cc.email,i.currency,i.total::text,i.notes,i.document_snapshot AS snapshot,
      s.next_on::text,((now() AT TIME ZONE 'Africa/Kampala')::date+s.due_days)::text AS due_on,
      s.every_months,s.due_days,s.paused,(NOT s.paused AND s.next_on <= (now() AT TIME ZONE 'Africa/Kampala')::date) AS ready,
      latest.invoice_id::text AS last_invoice_id,li.number AS last_invoice_number
    FROM invoice_schedules s JOIN invoices i ON i.organization_id=s.organization_id AND i.id=s.source_invoice_id
    JOIN clients c ON c.organization_id=i.organization_id AND c.id=i.client_id
    JOIN projects p ON p.organization_id=i.organization_id AND p.id=i.project_id
    LEFT JOIN client_contacts cc ON cc.organization_id=i.organization_id AND cc.id=i.delivery_contact_id AND cc.client_id=i.client_id
    LEFT JOIN LATERAL (SELECT o.invoice_id FROM invoice_schedule_occurrences o WHERE o.organization_id=s.organization_id AND o.schedule_id=s.id ORDER BY o.scheduled_on DESC LIMIT 1) latest ON true
    LEFT JOIN invoices li ON li.organization_id=s.organization_id AND li.id=latest.invoice_id
    WHERE s.organization_id=${organizationId} ORDER BY s.paused,s.next_on,s.id
  `;
}
