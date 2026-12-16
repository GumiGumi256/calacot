import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/database/db";
import { accountingContext, type SearchParams } from "./reads";
import { withholdingAccountingQuery, withholdingFilters, type WithholdingFilter } from "./withholding-query";

export type WithholdingAccountingRow = {
  id: string; invoice_id: string; invoice_number: string; client: string; currency: string; amount: string;
  created_at: string; voided_at: string | null; void_reason: string | null; certificate_reference: string | null; certificate_date: string | null;
  record_event_id: string | null; record_status: string | null; record_error: string | null; record_journal_id: string | null; record_journal_number: string | null;
  void_event_id: string | null; void_status: string | null; void_error: string | null; void_journal_id: string | null; void_journal_number: string | null;
};

export async function readWithholdingAccounting(raw: SearchParams) {
  const ctx = await accountingContext();
  const filter: WithholdingFilter = withholdingFilters.includes(raw.filter as WithholdingFilter) ? raw.filter as WithholdingFilter : "all";
  const invoiceId = z.uuid().safeParse(raw.invoiceId).success ? raw.invoiceId as string : null;
  const page = typeof raw.page === "string" && /^\d{1,5}$/.test(raw.page) ? Math.max(1, Number(raw.page)) : 1;
  const [rows, stage] = await Promise.all([
    db.execute<WithholdingAccountingRow>(withholdingAccountingQuery(ctx.organizationId, filter, invoiceId, page)),
    db.execute<{ stage: string; test_database: boolean }>(sql`SELECT accounting_integration_stage(${ctx.organizationId}) AS stage,accounting_integration_test_database() AS test_database`),
  ]);
  return { rows: rows.rows.slice(0, 50), hasMore: rows.rows.length > 50, page, filter, invoiceId, stage: stage.rows[0].stage,
    testDatabase: stage.rows[0].test_database, canOperate: ctx.can("accounting_integration_operate"), canManage: ctx.can("accounting_manage"), canReadInvoices: ctx.can("invoices_read") };
}
