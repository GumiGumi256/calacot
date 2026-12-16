import { sql } from "drizzle-orm";

export const withholdingFilters = ["all", "attention", "missing-certificate"] as const;
export type WithholdingFilter = (typeof withholdingFilters)[number];

/** Current source evidence and immutable accounting events are read separately, scoped to one organization. */
export function withholdingAccountingQuery(org: string, filter: WithholdingFilter, invoiceId: string | null, page: number) {
  return sql`
    SELECT w.id::text,w.invoice_id::text,i.number AS invoice_number,c.display_name AS client,w.currency,w.amount::text,
      w.created_at::text,w.voided_at::text,w.void_reason,w.certificate_reference,w.certificate_date::text,
      recorded.id::text AS record_event_id,recorded.status AS record_status,recorded.last_error_code AS record_error,
      recorded.journal_id::text AS record_journal_id,rj.number AS record_journal_number,
      reversed.id::text AS void_event_id,reversed.status AS void_status,reversed.last_error_code AS void_error,
      reversed.journal_id::text AS void_journal_id,vj.number AS void_journal_number
    FROM invoice_withholdings w JOIN invoices i ON i.organization_id=w.organization_id AND i.id=w.invoice_id
    JOIN clients c ON c.organization_id=w.organization_id AND c.id=w.client_id
    LEFT JOIN accounting_integration_events recorded ON recorded.organization_id=w.organization_id AND recorded.event_key='withholding_recorded:'||w.id
    LEFT JOIN accounting_integration_events reversed ON reversed.organization_id=w.organization_id AND reversed.event_key='withholding_voided:'||w.id
    LEFT JOIN accounting_journals rj ON rj.organization_id=recorded.organization_id AND rj.id=recorded.journal_id
    LEFT JOIN accounting_journals vj ON vj.organization_id=reversed.organization_id AND vj.id=reversed.journal_id
    WHERE w.organization_id=${org}
      ${invoiceId ? sql`AND w.invoice_id=${invoiceId}::uuid` : sql``}
      ${filter === "missing-certificate" ? sql`AND w.voided_at IS NULL AND w.certificate_reference IS NULL` : sql``}
      ${filter === "attention" ? sql`AND (recorded.id IS NULL OR recorded.status IN ('pending','blocked','failed') OR (w.voided_at IS NOT NULL AND (reversed.id IS NULL OR reversed.status IN ('pending','blocked','failed'))))` : sql``}
    ORDER BY w.created_at DESC,w.id DESC LIMIT 51 OFFSET ${(page - 1) * 50}
  `;
}
