import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/database/db";
import type { Permission } from "@/lib/sales/permissions";
import { staffReminders } from "./staff-reminders";

export async function notificationFeed(ctx: { organizationId: string; actor?: string; role: string; permissions: readonly Permission[] }) {
  const queries: Promise<{ id: string; at: string; title: string; description: string; href: string }[]>[] = [];
  if (ctx.role === "org:admin") {
    queries.push(db.execute<{ id: string; at: string }>(sql`
      SELECT id::text, created_at::text AS at FROM whatsapp_messages
      WHERE direction='inbound' AND created_at > now() - interval '7 days'
      ORDER BY created_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `whatsapp:${row.id}`, at: row.at, title: "New WhatsApp message", description: "A customer sent a message.", href: "/admin/customer-care" }))));
  }
  if (ctx.role === "org:admin") {
    // Customer care is administrator-only. Conversations carry the organization ownership.
    queries.push(db.execute<{ id: string; at: string; kind: string }>(sql`
      SELECT r.id::text, r.created_at::text AS at, r.kind
      FROM care_requests r JOIN care_conversations c ON c.phone=r.phone
      WHERE c.organization_id=${ctx.organizationId} AND r.status='new'
        AND r.created_at > now() - interval '7 days'
      ORDER BY r.created_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `care:${row.id}`, at: row.at,
      title: row.kind === "handoff" ? "Customer needs assistance" : row.kind === "callback" ? "Customer callback requested" : "New customer enquiry",
      description: "A customer-care request is waiting for attention.", href: "/admin/customer-care" }))));
  }
  if (ctx.role === "org:admin" && ctx.permissions.includes("expenses_read")) {
    // Expenses another administrator added or approved without a separate review (migration 0027).
    queries.push(db.execute<{ id: string; at: string; expense_id: string; actor: string | null; description: string; currency: string; total: string }>(sql`
      SELECT ev.id::text, ev.created_at::text AS at, ev.expense_id::text, nullif(trim(s.display_name),'') AS actor, e.description, e.currency, e.total::text AS total
      FROM expense_events ev JOIN expenses e ON e.organization_id=ev.organization_id AND e.id=ev.expense_id
      LEFT JOIN staff_memberships s ON s.organization_id=ev.organization_id AND s.id=ev.actor_staff_id
      WHERE ev.organization_id=${ctx.organizationId} AND ev.action='admin_verified' AND ev.actor_clerk_user_id IS DISTINCT FROM ${ctx.actor ?? null}::text
        AND ev.created_at > now() - interval '7 days'
      ORDER BY ev.created_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `expense-verified:${row.id}`, at: row.at, title: "Expense added by an administrator", description: `${row.actor ?? "An administrator"} added and approved "${row.description}" (${row.currency} ${Number(row.total).toLocaleString("en-US")}).`, href: `/admin/expenses/${row.expense_id}` }))));
  }
  if (ctx.permissions.includes("expenses_read") && ctx.permissions.includes("expenses_approve")) {
    queries.push(db.execute<{ id: string; at: string }>(sql`
      SELECT e.id::text, e.submitted_at::text AS at FROM expenses e
      JOIN staff_memberships requester ON requester.id=e.requested_by_id AND requester.organization_id=e.organization_id
      WHERE e.organization_id=${ctx.organizationId} AND e.status='submitted'
        AND requester.clerk_user_id IS DISTINCT FROM ${ctx.actor ?? null}::text
        AND e.submitted_at > now() - interval '7 days'
      ORDER BY e.submitted_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `expense-review:${row.id}:${row.at}`, at: row.at,
      title: "Expense awaiting approval", description: "An expense request needs review.", href: `/admin/expenses/${row.id}` }))));
  }
  if (ctx.actor && ctx.permissions.includes("projects_read")) {
    queries.push(db.execute<{ id: string; at: string; project_id: string; action: string }>(sql`
      SELECT a.id::text, a.created_at::text AS at, t.project_id::text, a.action
      FROM audit_logs a JOIN tasks t ON t.organization_id=a.organization_id AND t.id::text=a.changes->>'taskId'
      JOIN staff_memberships s ON s.organization_id=t.organization_id AND s.id=t.assignee_id
      WHERE a.organization_id=${ctx.organizationId} AND s.clerk_user_id=${ctx.actor}
        AND a.entity_type='project' AND a.entity_id=t.project_id::text
        AND a.action IN ('task.create','task.edit') AND a.changes->>'assigneeId'=s.id::text
        AND t.status NOT IN ('completed','cancelled')
        AND a.actor_clerk_user_id IS DISTINCT FROM ${ctx.actor}::text
        AND a.created_at > now() - interval '7 days'
      ORDER BY a.created_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `task:${row.id}`, at: row.at,
      title: row.action === "task.create" ? "New task assigned to you" : "Your assigned task was updated",
      description: "Open the project to review your work.", href: `/admin/projects/${row.project_id}` }))));
    queries.push(db.execute<{ id: string; at: string; project_id: string; action: string }>(sql`
      SELECT a.id::text, a.created_at::text AS at, p.id::text AS project_id, a.action
      FROM audit_logs a JOIN projects p ON p.organization_id=a.organization_id AND p.id::text=a.entity_id
      LEFT JOIN staff_memberships manager ON manager.organization_id=p.organization_id AND manager.id=p.manager_id
      WHERE a.organization_id=${ctx.organizationId} AND a.entity_type='project'
        AND (${ctx.role === "org:admin"} OR manager.clerk_user_id=${ctx.actor})
        AND a.action IN ('project.create','project.start','project.transition','milestone.submit','milestone.approve','milestone.reject','milestone.return')
        AND a.actor_clerk_user_id IS DISTINCT FROM ${ctx.actor}::text
        AND a.created_at > now() - interval '7 days'
      ORDER BY a.created_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `project:${row.id}`, at: row.at,
      title: row.action === "milestone.submit" ? "Milestone awaiting review" : row.action.startsWith("milestone.") ? "Project milestone updated" : "Project updated",
      description: "A project status or milestone has changed.", href: `/admin/projects/${row.project_id}` }))));
  }
  if (ctx.permissions.includes("notifications_manage")) {
    queries.push(db.execute<{ id: string; at: string; channel: string; status: string }>(sql`
      SELECT id::text, updated_at::text AS at, channel, status FROM delivery_intents
      WHERE organization_id=${ctx.organizationId} AND status IN ('failed','blocked','uncertain','bounced')
        AND updated_at > now() - interval '7 days'
      ORDER BY updated_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `delivery:${row.id}:${row.status}:${row.at}`, at: row.at, title: row.channel === "whatsapp" ? "WhatsApp delivery needs attention" : "Email delivery needs attention", description: `${row.channel === "whatsapp" ? "WhatsApp" : "Email"} delivery: ${row.status}.`, href: `/admin/deliveries/${row.id}` }))));
  }
  if (ctx.permissions.includes("payments_read")) {
    queries.push(db.execute<{ id: string; at: string }>(sql`
      SELECT id::text, confirmed_at::text AS at FROM payments
      WHERE organization_id=${ctx.organizationId} AND status='confirmed'
        AND confirmed_at > now() - interval '7 days'
      ORDER BY confirmed_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `payment:${row.id}`, at: row.at, title: "Payment confirmed", description: "A payment has been verified.", href: "/admin/payments" }))));
  }
  if (ctx.permissions.includes("leads_read")) {
    queries.push(db.execute<{ id: string; at: string }>(sql`
      SELECT id::text, created_at::text AS at FROM leads
      WHERE organization_id=${ctx.organizationId} AND created_at > now() - interval '7 days'
      ORDER BY created_at DESC LIMIT 20
    `).then(r => r.rows.map(row => ({ id: `lead:${row.id}`, at: row.at, title: "New lead", description: "A lead has been added.", href: "/admin/leads" }))));
  }
  queries.push(staffReminders((query) => db.execute(query), ctx));
  const items = (await Promise.all(queries)).flat().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 30);
  return items;
}

