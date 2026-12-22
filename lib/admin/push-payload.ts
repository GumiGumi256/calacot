// Push payloads must never include message contents, names, amounts, record IDs or arbitrary URLs.
export type PushItem = { id: string; title: string };
export type PushPayload = { title: string; body: string; id: string; url: string };
const categories: Record<string, { title: string; url: string }> = {
  whatsapp: { title: "New WhatsApp message", url: "/admin/customer-care" },
  care: { title: "Customer enquiry needs attention", url: "/admin/customer-care" },
  "expense-verified": { title: "New expense recorded", url: "/admin/expenses" },
  "expense-review": { title: "Expense awaiting approval", url: "/admin/expenses" },
  delivery: { title: "Message delivery needs attention", url: "/admin/deliveries" },
  payment: { title: "Payment confirmed", url: "/admin/payments" },
  lead: { title: "New lead", url: "/admin/leads" },
  task: { title: "Assigned task updated", url: "/admin/tasks" },
  project: { title: "Project updated", url: "/admin/projects" },
  "reminder:tasks": { title: "Tasks need attention", url: "/admin/tasks" },
  "reminder:leads": { title: "Lead follow-up due", url: "/admin/leads" },
  "reminder:quotations": { title: "Quotations expiring soon", url: "/admin/quotations" },
  "reminder:invoice-overdue": { title: "Invoice overdue", url: "/admin/invoices" },
  "reminder:recurring-invoices": { title: "Recurring invoices need review", url: "/admin/invoices" },
};
const safe = { title: "New Calacot activity", url: "/admin/dashboard" };
const exactTitles = new Set([
  "Customer needs assistance", "Customer callback requested", "New customer enquiry",
  "New task assigned to you", "Your assigned task was updated", "Project milestone updated",
  "Milestone awaiting review", "Email delivery needs attention", "WhatsApp delivery needs attention",
  "Tasks overdue", "Tasks due today",
]);

export function buildPushPayload(items: readonly PushItem[]): PushPayload {
  const groups = new Map<string, { title: string; url: string; count: number }>();
  for (const item of items) {
    const parts = item.id.split(":");
    const key = parts[0] === "reminder" ? parts.slice(0, 2).join(":") : parts[0];
    const category = Object.hasOwn(categories, key) ? categories[key] : safe;
    const title = category !== safe && exactTitles.has(item.title) ? item.title : category.title;
    const existing = groups.get(title);
    groups.set(title, { ...category, title, count: (existing?.count ?? 0) + 1 });
  }
  const list = [...groups.values()];
  if (!list.length) return { title: safe.title, body: "Open Calacot to review.", id: "calacot-activity", url: safe.url };
  const first = list[0];
  if (list.length === 1) return {
    title: first.title, body: items.length > 1 ? `${items.length} updates. Open Calacot to review.` : "Open Calacot to review.",
    id: "calacot-" + first.url.split("/").pop(), url: first.url,
  };
  const summary = list.slice(0, 3).map(group => group.count > 1 ? `${group.title} (×${group.count})` : group.title).join("; ");
  return { title: `${items.length} new Calacot updates`, body: summary + (list.length > 3 ? "; and more." : "."), id: "calacot-activity", url: list.every(g => g.url === first.url) ? first.url : safe.url };
}

export const testPushPayload: PushPayload = {
  title: "Calacot test notification", body: "Push alerts are working on this device.", id: "calacot-test", url: "/admin/dashboard",
};
