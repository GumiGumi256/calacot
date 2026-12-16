import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/database/db";
import { staffContext } from "@/lib/sales/permissions";
import { invoicePickers } from "@/lib/sales/reads";
import { salesConfig } from "@/lib/sales/config";
import { InvoiceForm, type InvoicePickers } from "@/components/sales/invoice-form";
import { Card, CardContent } from "@/components/ui/card";
import { PageContainer } from "@/components/layout/page-container";
import { PageHeader } from "@/components/layout/page-header";

/** Calendar date in Kampala, offset by whole days (YYYY-MM-DD). */
function kampalaDate(offsetDays = 0) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(new Date(Date.now() + offsetDays * 86400000));
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const ctx = await staffContext("invoices_issue");
  // Opened from a project page: start with that project's client and the project selected.
  let initial = { clientId: "", projectId: "" };
  if (typeof raw.projectId === "string" && z.uuid().safeParse(raw.projectId).success) {
    const project = (
      await db.execute<{ client_id: string }>(
        sql`SELECT client_id FROM projects WHERE id=${raw.projectId}::uuid AND organization_id=${ctx.organizationId} AND archived_at IS NULL AND status IN ('planned','active','on_hold')`,
      )
    ).rows[0];
    if (project) initial = { clientId: project.client_id, projectId: raw.projectId };
  } else if (typeof raw.clientId === "string" && z.uuid().safeParse(raw.clientId).success) {
    initial = { clientId: raw.clientId, projectId: "" };
  }
  const data = (await invoicePickers(initial.clientId || undefined)) as InvoicePickers;
  const owners = ctx.permissions.includes("projects_write")
    ? (
        await db.execute(
          sql`SELECT id,coalesce(display_name,clerk_user_id) AS name FROM staff_memberships WHERE organization_id=${ctx.organizationId} AND status='active' ORDER BY display_name,id LIMIT 50`,
        )
      ).rows
    : null;
  const config = salesConfig();
  return (
    <PageContainer width="reading">
      <PageHeader
        title="New invoice"
        description="Bill a client for project work directly, without a quotation. Nothing is sent until you confirm Issue and email."
      />
      <Card>
        <CardContent>
          <InvoiceForm
            invoiceId={randomUUID()}
            pickers={data}
            initial={initial}
            taxRate={config.taxRate}
            today={kampalaDate()}
            defaultDue={kampalaDate(config.dueDays)}
            can={{ pick: ctx.permissions.includes("catalogue_read"), override: ctx.permissions.includes("quotation_price_override") }}
            owners={owners}
          />
        </CardContent>
      </Card>
    </PageContainer>
  );
}
