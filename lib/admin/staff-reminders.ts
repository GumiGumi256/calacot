import { sql, type SQL } from "drizzle-orm";
import type { Permission } from "@/lib/sales/permissions";
import { balanceExpression } from "@/lib/sales/queries";

/** Runs a query; the app passes db.execute, tests pass an in-memory PostgreSQL. */
type Exec = <T extends Record<string, unknown>>(query: SQL) => Promise<{ rows: T[] }>;
type FeedItem = { id: string; at: string; title: string; description: string; href: string };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Reminders for work that has become due, rather than for something that just happened. Each kind is one
 * item per Kampala day ("3 of your tasks are due or overdue"), so a backlog cannot crowd out other activity
 * and the reminder comes back each morning while the work is still open. Its time is the start of that
 * day in Kampala; the push worker wakes at 08:00 Kampala to deliver it (lib/admin/push-worker.ts).
 * Overdue invoices are listed one by one, on the day after their due date, as they need individual action.
 */
export async function staffReminders(exec: Exec, ctx: { organizationId: string; actor?: string; permissions: readonly Permission[] }): Promise<FeedItem[]> {
  const day = (await exec<{ today: string; at: string }>(sql`
    SELECT (now() AT TIME ZONE 'Africa/Kampala')::date::text AS today,
      (((now() AT TIME ZONE 'Africa/Kampala')::date)::timestamp AT TIME ZONE 'Africa/Kampala')::text AS at`)).rows[0];
  const me = ctx.actor
    ? (await exec<{ id: string }>(sql`SELECT id::text FROM staff_memberships WHERE organization_id=${ctx.organizationId} AND clerk_user_id=${ctx.actor} LIMIT 1`)).rows[0]?.id ?? null
    : null;
  const items: Promise<FeedItem[]>[] = [];
  if (ctx.permissions.includes("invoices_read") && ctx.permissions.includes("invoices_issue")) {
    items.push(exec<{ due: number }>(sql`
      SELECT count(*)::int AS due FROM invoice_schedules
      WHERE organization_id=${ctx.organizationId} AND NOT paused AND next_on<=${day.today}::date
    `).then(r => {
      const due = r.rows[0]?.due ?? 0;
      return due ? [{ id: `reminder:recurring-invoices:${day.today}`, at: day.at, title: "Recurring invoices ready for review",
        description: `${plural(due, "schedule needs", "schedules need")} staff confirmation before an invoice is issued.`, href: "/admin/invoices/recurring" }] : [];
    }));
  }
  if (me && ctx.permissions.includes("projects_read")) {
    items.push(exec<{ due: number; overdue: number }>(sql`
      SELECT count(*)::int AS due, count(*) FILTER (WHERE (t.due_at AT TIME ZONE 'Africa/Kampala')::date < ${day.today}::date)::int AS overdue
      FROM tasks t WHERE t.organization_id=${ctx.organizationId} AND t.assignee_id=${me}::uuid
        AND t.status NOT IN ('completed','cancelled') AND (t.due_at AT TIME ZONE 'Africa/Kampala')::date <= ${day.today}::date
    `).then(r => {
      const { due, overdue } = r.rows[0] ?? { due: 0, overdue: 0 };
      if (!due) return [];
      return [{ id: `reminder:tasks:${day.today}`, at: day.at, title: overdue ? "Tasks overdue" : "Tasks due today",
        description: `${plural(due, "of your tasks is", "of your tasks are")} due today or overdue${overdue ? ` (${overdue} overdue)` : ""}.`, href: "/admin/tasks?assignee=mine" }];
    }));
  }
  if (me && ctx.permissions.includes("leads_read")) {
    items.push(exec<{ due: number; overdue: number }>(sql`
      SELECT count(*)::int AS due, count(*) FILTER (WHERE follow_up_on < ${day.today}::date)::int AS overdue
      FROM leads WHERE organization_id=${ctx.organizationId} AND assigned_staff_id=${me}::uuid
        AND follow_up_on <= ${day.today}::date AND status NOT IN ('closed_won','closed_lost')
    `).then(r => {
      const { due, overdue } = r.rows[0] ?? { due: 0, overdue: 0 };
      if (!due) return [];
      return [{ id: `reminder:leads:${day.today}`, at: day.at, title: "Lead follow-ups due",
        description: `${plural(due, "lead follow-up is", "lead follow-ups are")} due today or overdue${overdue ? ` (${overdue} overdue)` : ""}.`, href: `/admin/leads?assignee=${me}` }];
    }));
  }
  if (ctx.permissions.includes("quotations_read")) {
    items.push(exec<{ expiring: number }>(sql`
      SELECT count(*)::int AS expiring FROM quotation_versions v
      WHERE v.organization_id=${ctx.organizationId} AND v.status='sent' AND v.valid_until >= now() AND v.valid_until < now() + interval '7 days'
    `).then(r => {
      const expiring = r.rows[0]?.expiring ?? 0;
      if (!expiring) return [];
      return [{ id: `reminder:quotations:${day.today}`, at: day.at, title: "Quotations expiring soon",
        description: `${plural(expiring, "sent quotation expires", "sent quotations expire")} within 7 days without a decision.`, href: "/admin/quotations?status=sent&sort=due&desc=false" }];
    }));
  }
  if (ctx.permissions.includes("invoices_read")) {
    items.push(exec<{ id: string; number: string; due_on: string; at: string; client: string; currency: string; balance: string }>(sql`
      SELECT i.id::text, i.number, i.due_on::text AS due_on, c.display_name AS client, i.currency, (${balanceExpression})::text AS balance,
        (((i.due_on + 1)::timestamp) AT TIME ZONE 'Africa/Kampala')::text AS at
      FROM invoices i JOIN clients c ON c.id=i.client_id AND c.organization_id=i.organization_id
      WHERE i.organization_id=${ctx.organizationId} AND i.status='issued' AND i.due_on < ${day.today}::date AND i.due_on >= ${day.today}::date - 7
        AND (${balanceExpression}) > 0
      ORDER BY i.due_on DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `reminder:invoice-overdue:${row.id}:${row.due_on}`, at: row.at, title: "Invoice overdue",
      description: `${row.number} for ${row.client} was due ${row.due_on}; ${row.currency} ${Number(row.balance).toLocaleString("en-US")} is outstanding.`, href: `/admin/invoices/${row.id}` }))));
  }
  return (await Promise.all(items)).flat();
}
