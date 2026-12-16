import "server-only";
import { db } from "@/database/db";
import { staffContext } from "./permissions";
import type { DocumentSnapshot } from "./document-model";
import { invoiceSchedulesQuery } from "./invoice-schedule-query";

export type InvoiceSchedule = {
  id: string; source_id: string; source_number: string; source_status: string;
  client: string; project: string; project_status: string; blocked: boolean;
  email: string | null; currency: string; total: string; notes: string | null; snapshot: DocumentSnapshot;
  next_on: string; due_on: string; every_months: number; due_days: number; paused: boolean; ready: boolean;
  last_invoice_id: string | null; last_invoice_number: string | null;
};

export async function readInvoiceSchedules() {
  const ctx = await staffContext("invoices_read");
  const rows = await db.execute<InvoiceSchedule>(invoiceSchedulesQuery(ctx.organizationId));
  return { schedules: rows.rows, canManage: ctx.permissions.includes("invoices_issue") };
}
