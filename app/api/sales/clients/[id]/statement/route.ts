import { z } from "zod";
import { db } from "@/database/db";
import { paymentInstructionText } from "@/lib/company";
import { staffContext } from "@/lib/sales/permissions";
import { kampalaToday, readClientStatement, statementPeriod } from "@/lib/sales/statement";
import { renderStatementPdf } from "@/lib/sales/statement-pdf";

/** Statement of account PDF for one client: GET ?from=YYYY-MM-DD&to=YYYY-MM-DD (defaults: 1 January to today). */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return new Response("Not found", { status: 404 });
  const ctx = await staffContext("invoices_read");
  if (!ctx.permissions.includes("payments_read")) return new Response("Not found", { status: 404 });
  const url = new URL(request.url);
  const today = kampalaToday();
  const period = statementPeriod({ from: url.searchParams.get("from"), to: url.searchParams.get("to") }, today);
  const statement = await readClientStatement((query) => db.execute(query), ctx.organizationId, id, period, today);
  if (!statement) return new Response("Not found", { status: 404 });
  const bytes = await renderStatementPdf(statement, await paymentInstructionText(ctx.organizationId));
  const name = statement.client.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "client";
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename=statement-${name}-${period.to}.pdf`,
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
