import { sql } from "drizzle-orm";
import { pgTable, uuid, text, date, integer, boolean, unique, index, check, primaryKey } from "drizzle-orm/pg-core";
import { organizations } from "./organization";
import { invoices } from "./invoices";
import { instant, timestamps, scopedForeignKey } from "./common";

export const invoiceSchedules = pgTable("invoice_schedules", {
  id: uuid("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organizations.id),
  sourceInvoiceId: uuid("source_invoice_id").notNull(),
  firstOn: date("first_on").notNull(),
  everyMonths: integer("every_months").notNull(),
  dueDays: integer("due_days").notNull(),
  occurrence: integer("occurrence").notNull().default(0),
  nextOn: date("next_on").notNull(),
  paused: boolean("paused").notNull().default(false),
  createdBy: text("created_by").notNull(),
  ...timestamps(),
}, (t) => [
  unique("invoice_schedules_org_id_uq").on(t.organizationId, t.id),
  unique("invoice_schedules_source_uq").on(t.organizationId, t.sourceInvoiceId),
  scopedForeignKey("invoice_schedules_source_fk", t.organizationId, t.sourceInvoiceId, invoices.organizationId, invoices.id),
  index("invoice_schedules_due_idx").on(t.organizationId, t.nextOn).where(sql`NOT ${t.paused}`),
  check("invoice_schedules_months_check", sql`${t.everyMonths} IN (1,3,12)`),
  check("invoice_schedules_due_days_check", sql`${t.dueDays} BETWEEN 0 AND 365`),
  check("invoice_schedules_occurrence_check", sql`${t.occurrence} >= 0`),
  check("invoice_schedules_actor_check", sql`length(trim(${t.createdBy})) > 0`),
  check("invoice_schedules_next_check", sql`${t.nextOn} = (${t.firstOn} + make_interval(months => ${t.occurrence} * ${t.everyMonths}))::date`),
]);

export const invoiceScheduleOccurrences = pgTable("invoice_schedule_occurrences", {
  organizationId: text("organization_id").notNull(),
  scheduleId: uuid("schedule_id").notNull(),
  scheduledOn: date("scheduled_on").notNull(),
  invoiceId: uuid("invoice_id").notNull(),
  confirmedBy: text("confirmed_by").notNull(),
  createdAt: instant("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.organizationId, t.scheduleId, t.scheduledOn] }),
  unique("invoice_schedule_occurrences_invoice_uq").on(t.organizationId, t.invoiceId),
  scopedForeignKey("invoice_schedule_occurrences_schedule_fk", t.organizationId, t.scheduleId, invoiceSchedules.organizationId, invoiceSchedules.id),
  scopedForeignKey("invoice_schedule_occurrences_invoice_fk", t.organizationId, t.invoiceId, invoices.organizationId, invoices.id),
  check("invoice_schedule_occurrences_actor_check", sql`length(trim(${t.confirmedBy})) > 0`),
]);
