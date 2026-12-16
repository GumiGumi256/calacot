"use server";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { db } from "@/database/db";
import { paymentInstructionText } from "@/lib/company";
import {
  clientSchema,
  projectSchema,
  quoteSchema,
  commandSchema,
  directInvoiceSchema,
} from "./contracts";
import { staffContext, type Permission } from "./permissions";
import { salesConfig } from "./config";
import { totals, scaled } from "./money";
import { pickers, invoicePickers } from "./reads";
import { headers } from "next/headers";
import { currentUser, clerkClient } from "@clerk/nextjs/server";
import { expireOrgData } from "@/lib/cache-tags";
import { liveStaffContext } from "@/lib/admin/clerk-auth";
import { whatsAppConsentSchema, whatsAppConsentStatement, whatsAppDeliveryRetryStatement } from "./whatsapp-consent";
const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
const messages: Record<string, string> = {
  schedule_invalid: "Check the schedule dates, frequency and payment period.",
  schedule_conflict: "This request has changed. Refresh before trying again.",
  schedule_exists: "This invoice already has a recurring schedule. Open Recurring invoices to manage it.",
  schedule_source_invalid: "Choose an issued direct invoice. A void invoice cannot be used for recurring billing.",
  schedule_date_invalid: "The first occurrence must be today or within the next year.",
  schedule_unavailable: "This recurring schedule is unavailable in your organization.",
  schedule_paused: "This schedule is paused. Resume it before issuing an invoice.",
  schedule_not_due: "This occurrence is not due or has changed. Refresh the schedule.",
  schedule_contact_changed: "The delivery contact changed. Refresh and review the recipient before issuing.",
  schedule_review_changed: "The payment due date changed. Refresh and review the invoice before issuing.",
  manager_unavailable: "The selected project manager is unavailable or could not be verified. Refresh staff and try again.",
  client_matches_changed: "Possible client matches changed. Check the matches again before creating a client.",
  client_review_required: "Review the possible matches and confirm that this is a distinct client.",
  organization_setup_required: "Your Clerk organization has no company record in the database. Restore the organization setup before creating clients.",
  staging_recipient_not_allowed:"This recipient is outside the staging send allowlist.",
  deposit_tax_policy_required:"Deposit billing for taxable quotations needs an approved allocation policy. Use full billing or obtain finance configuration approval.",
  draft_conflict: "This draft changed or was finalized. Refresh before saving.",
  catalogue_item_unavailable: "A selected catalogue item is unavailable. Remove the line or choose another item.",
  catalogue_item_inactive: "A selected catalogue item has been deactivated. Remove the line or choose an active item.",
  catalogue_item_mismatch: "Catalogue items must match the quotation's division and currency.",
  catalogue_unit_mismatch: "A catalogue line's unit cannot be changed. Use a custom line for a different unit.",
  price_override_not_permitted: "You are not permitted to change catalogue prices. Use the catalogue price or ask an authorized colleague.",
  services_active_item_uq: "An active catalogue item with this name, unit and currency already exists in this division.",
  eligible_project_required:
    "Select a planned, unarchived project belonging to this client with the same division and currency.",
  quotation_expired: "This quotation has expired. Create a revision.",
  quotation_not_confirmable:
    "This exact quotation version cannot be confirmed.",
  acceptance_evidence_required:
    "Record verified acceptance with source, identity, time and evidence.",
  schedule_total_mismatch: "Payment schedule must equal the quotation total.",
  allocated_invoice_requires_credit_process:
    "This invoice has financial allocations. Use a reviewed credit/refund process.",
  division_disabled: "That division is not currently enabled in company settings. Choose an enabled division.",
  staff_mirror_required_for_ledger:
    "Sync your staff membership before verifying ledger payments.",
  allocation_exceeds_balance: "Allocation exceeds the invoice balance.",
  allocation_exceeds_funds: "Allocation exceeds available payment funds.",
  duplicate_payment:
    "A payment with this reference and amount is already recorded for this client. Verify the existing one instead of recording it again.",
  payment_key_conflict: "This payment key was already used for a different payment. Refresh and try again.",
  invoice_unavailable: "This invoice is not issued or no longer available.",
  payment_unavailable: "Select a payment that belongs to this invoice's client and currency.",
  payment_rejected: "This payment was rejected and cannot be allocated.",
  verification_evidence_required: "Enter the verification evidence before verifying a payment.",
  whatsapp_contact_changed: "The contact or phone number changed. Refresh and try again.",
  whatsapp_delivery_retry_unavailable: "This WhatsApp message can't be retried. It may already be sending, may have reached WhatsApp, or the recipient has opted out. Refresh to see its latest status.",
  whatsapp_retry_unavailable: "Unable to retry. Check that this invoice is issued, the original phone has documented consent, and the recipient has not opted out.",
  invoice_not_issued: "Reminders are only available for issued invoices.",
  invoice_settled: "This invoice has no balance left to remind the client about.",
  reminders_paused: "Reminders are paused for this invoice. Resume them first.",
  payment_awaiting_verification: "This client has a payment waiting for verification. Verify or reject it before sending a reminder.",
  invoice_due_missing: "This invoice has no due date, so a reminder can't say when payment is due.",
  reminder_reason_required: "Give a reason for pausing reminders (3 to 500 characters).",
  reminder_recent: "A reminder for this invoice was already sent in the last hour.",
  withholding_exceeds_balance: "The tax withheld cannot be more than the amount still due on this invoice.",
  withholding_certificate_invalid: "Enter the certificate number and a certificate date that is not in the future.",
  withholding_certificate_recorded: "A different certificate is already recorded. Cancel this entry and record it again if it is wrong.",
  withholding_reason_required: "Give a reason for cancelling this entry.",
  withholding_voided: "This entry has already been cancelled.",
  withholding_immutable: "Recorded withholding tax cannot be changed. Cancel it and record it again.",
  delivery_requires_reconciliation: "This message can't be retried because it is no longer marked as failed. It may already have been sent. Refresh to see its latest status.",
  delivery_in_progress: "This message is already being sent. Refresh in a moment to see its status.",
  invoiceable_project_required: "Select an open project (planned, active or on hold) that belongs to this client.",
  invoice_currency_mismatch: "The project's currency changed. Refresh and check the invoice before issuing it.",
  invoice_due_invalid: "Choose a due date from today up to one year ahead.",
  invoice_title_required: "Give the invoice a title.",
  invoice_key_conflict: "This invoice was already issued with different details. Refresh to start a new invoice.",
  delivery_contact_required: "Choose a client contact with an email address to receive the invoice.",
  issuer_configuration_missing: "Company details are missing. Add the company legal name in settings before issuing documents.",
  client_archived: "This client is archived. Restore the client before billing them.",
  invalid_totals: "The totals did not match the lines. Check every line and try again.",
  credit_requires_unallocated_balance:
    "Credit amount exceeds the unallocated balance, or this invoice requires a refund process.",
};
async function mutation<T>(
  permission: Permission,
  fn: (
    ctx: Awaited<ReturnType<typeof staffContext>>,
    correlation: string,
  ) => Promise<T>,
) {
  const ctx = await staffContext(permission);
  const h = await headers();
  const origin = h.get("origin");
  const host = h.get("x-forwarded-host") || h.get("host");
  if (origin && new URL(origin).host !== host)
    return { ok: false as const, error: "Request origin is not permitted." };
  const correlation = randomUUID();
  try {
    const key = `${ctx.organizationId}/${ctx.actor}/${permission}`;
    const rate = await db.execute<{ count: number }>(
      sql`INSERT INTO sales_rate_limits(key,count,expires_at) VALUES(${key},1,now()+interval '1 minute') ON CONFLICT(key) DO UPDATE SET count=CASE WHEN sales_rate_limits.expires_at<now() THEN 1 ELSE sales_rate_limits.count+1 END,expires_at=CASE WHEN sales_rate_limits.expires_at<now() THEN now()+interval '1 minute' ELSE sales_rate_limits.expires_at END RETURNING count`,
    );
    if (rate.rows[0].count > 30)
      return {
        ok: false as const,
        error: "Too many changes. Wait a minute and try again.",
      };
    if (permission === "payments_verify") {
      const user = await currentUser();
      await db.execute(
        sql`INSERT INTO staff_memberships(organization_id,clerk_user_id,display_name,email,clerk_role,status,last_synced_at) VALUES(${ctx.organizationId},${ctx.actor},${user?.fullName ?? null},${user?.primaryEmailAddress?.emailAddress ?? null},${ctx.role},'active',now()) ON CONFLICT(organization_id,clerk_user_id) DO UPDATE SET display_name=EXCLUDED.display_name,email=EXCLUDED.email,clerk_role=EXCLUDED.clerk_role,status='active',last_synced_at=now(),updated_at=now()`,
      );
    }
    const value = await fn(ctx, correlation);
    for (const route of [
      "clients",
      "projects",
      "quotations",
      "invoices",
      "deliveries",
    ])
      revalidatePath(`/admin/${route}`, "layout");
    // Sales writes touch clients, projects, quotations, invoices, payments and deliveries together.
    expireOrgData(ctx.organizationId);
    return { ok: true as const, value };
  } catch (e) {
    if (e instanceof z.ZodError)
      return {
        ok: false as const,
        error: e.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .slice(0, 4)
          .join("; "),
      };
    const text =
      e instanceof Error
        ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ""}`
        : "";
    const code = Object.keys(messages).find((k) => text.includes(k));
    console.error("sales_mutation_failed", {
      correlation,
      permission,
      code: code || "validation_or_database",
      detail: e instanceof Error ? e.message.split("\n")[0] : String(e),
      cause:
        e instanceof Error && e.cause instanceof Error
          ? e.cause.message
          : undefined,
    });
    return {
      ok: false as const,
      error: code
        ? messages[code]
        : "Change could not be completed. Check the fields and organization setup, then refresh.",
    };
  }
}
export async function saveClient(input: unknown, review?: { reviewedClientIds: string[]; confirmDistinct: boolean }) {
  return mutation("clients_write", async (ctx, c) => {
    const p = clientSchema.parse(input);
    const organization = await db.execute(sql`SELECT id FROM organizations WHERE id=${ctx.organizationId}`);
    if (!organization.rows.length) throw new Error("organization_setup_required");
    const r = await db.execute<{ id: string }>(
      sql`SELECT sales_client(${ctx.organizationId},${ctx.actor},${json({ ...p, ...z.object({ reviewedClientIds: z.array(z.uuid()).max(1000), confirmDistinct: z.boolean() }).parse(review ?? { reviewedClientIds: [], confirmDistinct: false }) })},${c}) AS id`,
    );
    return r.rows[0].id;
  });
}
export async function previewClientMatches(input: unknown) {
  const ctx = await staffContext("clients_read");
  if (!ctx.permissions.includes("clients_write")) throw new Error("Client write permission required");
  const p = clientSchema.parse(input);
  const r = await db.execute<{ id: string; name: string }>(sql`SELECT id,display_name AS name FROM clients WHERE organization_id=${ctx.organizationId} AND id=ANY(client_possible_matches(${ctx.organizationId},${json(p)})) ORDER BY id LIMIT 1001`);
  if (r.rows.length > 1000) throw new Error("Too many possible matches; refine the details.");
  return r.rows;
}
export async function saveProject(input: unknown) {
  return mutation("projects_write", async (ctx, c) => {
    const p = projectSchema.parse(input);
    if (p.managerId) {
      const staff = await db.execute<{clerk_user_id:string}>(sql`SELECT clerk_user_id FROM staff_memberships WHERE organization_id=${ctx.organizationId} AND id=${p.managerId}::uuid AND status='active'`);
      if (!staff.rows[0]) throw new Error("manager_unavailable");
      try {
        const clerk = await clerkClient();
        const members = await clerk.organizations.getOrganizationMembershipList({organizationId:ctx.organizationId,userId:[staff.rows[0].clerk_user_id],limit:1});
        if (!members.data.some(m=>m.organization.id===ctx.organizationId && m.publicUserData?.userId===staff.rows[0].clerk_user_id)) throw new Error("manager_unavailable");
      } catch { throw new Error("manager_unavailable"); }
    }
    const r = await db.execute<{ id: string }>(
      sql`SELECT sales_project(${ctx.organizationId},${ctx.actor},${json(p)},${c}) AS id`,
    );
    return r.rows[0].id;
  });
}
export async function saveQuote(input: unknown) {
  const p = quoteSchema.safeParse(input);
  if (!p.success)
    return {
      ok: false as const,
      error: p.error.issues
        .map((i) => i.message)
        .slice(0, 3)
        .join("; "),
    };
  return mutation(
    p.data.id ? "quotations_edit" : "quotations_create",
    async (ctx, c) => {
      const config = salesConfig();
      const value = p.data;
      if (new Date(value.validUntil) <= new Date())
        throw new Error("quotation_expired");
      const calculated = totals(value.items, config.taxRate);
      if (
        value.schedules.reduce((s, v) => s + scaled(v.amount), BigInt(0)) !==
        scaled(calculated.total)
      )
        throw new Error("schedule_total_mismatch");
      const r = await db.execute<{ id: string }>(
        sql`SELECT sales_quote_save(${ctx.organizationId},${ctx.actor},${json({ ...value, ...calculated, allowPriceOverride: ctx.permissions.includes("quotation_price_override") })},${c}) AS id`,
      );
      return r.rows[0].id;
    },
  );
}
/** Configuration frozen into every issued commercial document: approved payment instructions and brand. */
async function documentConfig(organizationId: string, cfg: ReturnType<typeof salesConfig>) {
  const logo = await readFile(`${process.cwd()}/public/calacot-logo.png`);
  const instructions = await paymentInstructionText(organizationId);
  return {
    ...cfg,
    instructions,
    brand: {
      template: "calacot-commercial-v1",
      logo: "calacot-logo.png",
      logoSha256: createHash("sha256").update(logo).digest("hex"),
      logoBase64: logo.toString("base64"),
    },
  };
}
export async function quotationCommand(input: unknown) {
  const p = commandSchema.parse(input);
  const permission =
    p.command === "confirm"
      ? "quotations_confirm"
      : p.command === "send"
        ? "quotations_send"
        : "quotations_edit";
  return mutation(permission, async (ctx, c) => {
    if (
      !["send", "confirm", "decline", "revise"].includes(p.command) ||
      !p.versionId
    )
      throw new Error("Invalid command");
    const cfg = salesConfig();
    if (
      ["send", "confirm"].includes(p.command) &&
      cfg.mode !== "capture" &&
      (!process.env.RESEND_API_KEY || !z.email().safeParse(cfg.from).success)
    )
      throw new Error("Sender configuration missing");
    if (p.command === "send") {
      const selected=await db.execute<{email:string}>(sql`SELECT cc.email FROM quotation_versions v JOIN quotations q ON q.id=v.quotation_id AND q.organization_id=v.organization_id JOIN client_contacts cc ON cc.id=v.delivery_contact_id AND cc.organization_id=q.organization_id AND cc.client_id=q.client_id WHERE q.organization_id=${ctx.organizationId} AND q.id=${p.id}::uuid AND v.id=${p.versionId}::uuid`);
      z.email().parse(selected.rows[0]?.email);
      if(cfg.mode==="staging"&&!cfg.allowlist.includes(selected.rows[0].email.toLowerCase()))throw new Error("staging_recipient_not_allowed");
    }
    if (
      p.command === "confirm" &&
      (!p.acceptedAt ||
        !p.evidence?.trim() ||
        !p.source ||
        !p.acceptedBy?.trim())
    )
      throw new Error("acceptance_evidence_required");
    const config = await documentConfig(ctx.organizationId, cfg);
    const r = await db.execute<{ result: { id: string; invoiceId?: string } }>(
      sql`SELECT sales_quote_command(${ctx.organizationId},${ctx.actor},${p.id}::uuid,${p.versionId}::uuid,${p.revision ?? null},${p.command},${json(p)},${json(config)},${c}) AS result`,
    );
    return r.rows[0].result;
  });
}
/**
 * Issue an invoice directly for a client's open project, without a quotation. One transaction numbers it,
 * freezes the document, records the accounting event and queues the email (sales_invoice_create).
 */
export async function issueDirectInvoice(input: unknown) {
  const parsed = directInvoiceSchema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      error: parsed.error.issues.map((i) => i.message).slice(0, 3).join("; "),
    };
  return mutation("invoices_issue", async (ctx, c) => {
    const value = parsed.data;
    const cfg = salesConfig();
    if (cfg.mode !== "capture" && (!process.env.RESEND_API_KEY || !z.email().safeParse(cfg.from).success))
      throw new Error("Sender configuration missing");
    const contact = await db.execute<{ email: string | null }>(
      sql`SELECT email FROM client_contacts WHERE organization_id=${ctx.organizationId} AND client_id=${value.clientId}::uuid AND id=${value.contactId}::uuid`,
    );
    const email = contact.rows[0]?.email;
    if (!email || !z.email().safeParse(email).success) throw new Error("delivery_contact_required");
    if (cfg.mode === "staging" && !cfg.allowlist.includes(email.toLowerCase()))
      throw new Error("staging_recipient_not_allowed");
    let calculated: ReturnType<typeof totals>;
    try {
      calculated = totals(value.items, cfg.taxRate);
    } catch {
      throw new Error("invalid_totals");
    }
    const config = await documentConfig(ctx.organizationId, cfg);
    const r = await db.execute<{ result: { id: string; number: string; already: boolean } }>(
      sql`SELECT sales_invoice_create(${ctx.organizationId},${ctx.actor},${json({ ...value, ...calculated })},${json(config)},${c}) AS result`,
    );
    return r.rows[0].result;
  });
}
export async function invoiceCommand(input: unknown) {
  return mutation("invoices_void", async (ctx, c) => {
    const p = commandSchema.parse(input);
    if (!["void", "credit"].includes(p.command))
      throw new Error("Invalid command");
    if (p.amount) scaled(p.amount);
    const r = await db.execute(
      sql`SELECT sales_invoice_command(${ctx.organizationId},${ctx.actor},${p.id}::uuid,${p.command},${json(p)},${c}) AS result`,
    );
    return r.rows[0];
  });
}
export async function createInvoiceSchedule(input: unknown) {
  return mutation("invoices_issue", async (ctx, c) => {
    const p = z.object({ id: z.uuid(), sourceInvoiceId: z.uuid(), firstOn: z.iso.date(), everyMonths: z.union([z.literal(1), z.literal(3), z.literal(12)]), dueDays: z.number().int().min(0).max(365) }).parse(input);
    const r = await db.execute<{ id: string }>(sql`SELECT sales_invoice_schedule_create(${ctx.organizationId},${ctx.actor},${json(p)},${c}) AS id`);
    return r.rows[0].id;
  });
}
export async function pauseInvoiceSchedule(input: unknown) {
  return mutation("invoices_issue", async (ctx, c) => {
    const p = z.object({ id: z.uuid(), paused: z.boolean() }).parse(input);
    await db.execute(sql`SELECT sales_invoice_schedule_pause(${ctx.organizationId},${ctx.actor},${p.id}::uuid,${p.paused},${c})`);
    return p.id;
  });
}
export async function issueScheduledInvoice(input: unknown) {
  return mutation("invoices_issue", async (ctx, c) => {
    const p = z.object({ id: z.uuid(), scheduledOn: z.iso.date(), email: z.email(), dueOn: z.iso.date() }).parse(input);
    const cfg = salesConfig();
    if (cfg.mode !== "capture" && (!process.env.RESEND_API_KEY || !z.email().safeParse(cfg.from).success)) throw new Error("Sender configuration missing");
    if (cfg.mode === "staging" && !cfg.allowlist.includes(p.email.toLowerCase())) throw new Error("staging_recipient_not_allowed");
    const config = await documentConfig(ctx.organizationId, cfg);
    const r = await db.execute<{ result: { id: string; already: boolean } }>(sql`SELECT sales_invoice_schedule_issue(${ctx.organizationId},${ctx.actor},${p.id}::uuid,${p.scheduledOn}::date,${p.email},${p.dueOn}::date,${json(config)},${c}) AS result`);
    return r.rows[0].result;
  });
}
export async function archiveClient(id: string) {
  return mutation("clients_write", async (ctx, c) => {
    z.uuid().parse(id);
    const r = await db.execute(
      sql`WITH changed AS (UPDATE clients SET archived_at=now(),updated_at=now() WHERE id=${id}::uuid AND organization_id=${ctx.organizationId} AND archived_at IS NULL RETURNING id), audit AS (INSERT INTO audit_logs(organization_id,actor_clerk_user_id,actor_type,action,entity_type,entity_id,changes,request_id) SELECT ${ctx.organizationId},${ctx.actor},'staff','client.archive','client',id::text,'{"archived":true}'::jsonb,${c} FROM changed) SELECT id FROM changed`,
    );
    return r.rows;
  });
}
export async function deliveryCommand(input: unknown) {
  return mutation("notifications_manage", async (ctx, c) => {
    const p = commandSchema.parse(input);
    if (!["retry", "resend"].includes(p.command))
      throw new Error("Invalid command");
    const r = await db.execute<{ result: string }>(
      sql`SELECT sales_delivery_command(${ctx.organizationId},${ctx.actor},${p.id}::uuid,${p.command},${json(p)},${c}) AS result`,
    );
    return r.rows[0].result;
  });
}
/** Record documented permission for this exact phone number; never infer customer consent. */
export async function updateWhatsAppConsent(input: unknown) {
  return mutation("clients_write", async (session, correlation) => {
    const ctx = await liveStaffContext("clients_write");
    if (ctx.organizationId !== session.organizationId || ctx.actor !== session.actor) throw new Error("Access changed");
    const p = whatsAppConsentSchema.parse(input);
    const r = await db.execute(whatsAppConsentStatement(ctx, p, correlation));
    if (!r.rows.length) throw new Error("whatsapp_contact_changed");
    return p.contactId;
  });
}

/** Requeue only a message known never to have been sent, after consent is recorded. */
export async function retryWhatsAppAfterConsent(id: string) {
  return mutation("notifications_manage", async (session, correlation) => {
    const ctx = await liveStaffContext("notifications_manage");
    if (ctx.organizationId !== session.organizationId || ctx.actor !== session.actor) throw new Error("Access changed");
    z.uuid().parse(id);
    const r = await db.execute(sql`WITH eligible AS (
      SELECT d.id,d.entity_id,cc.whatsapp_consent_at,cc.whatsapp_consent_source
      FROM delivery_intents d JOIN invoices i ON i.id=d.entity_id AND i.organization_id=d.organization_id AND i.status='issued'
      LEFT JOIN quotation_versions v ON v.id=i.quotation_version_id AND v.organization_id=i.organization_id
      JOIN client_contacts cc ON cc.id=coalesce((d.payload->>'contactId')::uuid,i.delivery_contact_id,v.delivery_contact_id) AND cc.client_id=i.client_id AND cc.organization_id=i.organization_id AND cc.phone=d.recipient
      WHERE d.id=${id}::uuid AND d.organization_id=${ctx.organizationId} AND d.channel='whatsapp' AND d.entity_type='invoice'
        AND d.status='skipped' AND d.error_code='consent_missing' AND d.provider_id IS NULL AND d.first_attempt_at IS NULL
        AND cc.whatsapp_consent_at IS NOT NULL AND nullif(trim(cc.whatsapp_consent_source),'') IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM whatsapp_contacts w WHERE w.phone=regexp_replace(d.recipient,'^\\+','') AND w.opted_out_at IS NOT NULL)
      FOR UPDATE OF d,cc
    ), requeued AS (
      UPDATE automation_outbox o SET status='pending',attempts=0,available_at=now(),completed_at=NULL,locked_at=NULL,locked_by=NULL,lease_expires_at=NULL,last_error_code=NULL,updated_at=now()
      FROM eligible e WHERE o.organization_id=${ctx.organizationId} AND o.event_type='sales.delivery' AND o.payload->>'intentId'=e.id::text AND o.status='completed' RETURNING e.*
    ), changed AS (
      UPDATE delivery_intents d SET status='queued',error_code=NULL,payload=d.payload||jsonb_build_object('consentAt',r.whatsapp_consent_at,'consentSource',r.whatsapp_consent_source),updated_at=now()
      FROM requeued r WHERE d.id=r.id AND d.organization_id=${ctx.organizationId} RETURNING d.id,d.entity_id
    ), audit AS (
      INSERT INTO audit_logs(organization_id,actor_clerk_user_id,actor_type,action,entity_type,entity_id,changes,request_id)
      SELECT ${ctx.organizationId},${ctx.actor},'staff','delivery.retry_after_consent','invoice',entity_id::text,jsonb_build_object('intentId',id),${correlation} FROM changed RETURNING id
    ) SELECT id FROM changed`);
    if (!r.rows.length) throw new Error("whatsapp_retry_unavailable");
    return id;
  });
}
/**
 * Requeue a WhatsApp message that WhatsApp definitively refused (blocked/failed with no
 * provider message id). Never retries an uncertain send, so the client cannot get it twice.
 * The worker re-checks consent, opt-out, template and document link before sending again.
 */
export async function retryWhatsAppDelivery(id: string) {
  return mutation("notifications_manage", async (session, correlation) => {
    const ctx = await liveStaffContext("notifications_manage");
    if (ctx.organizationId !== session.organizationId || ctx.actor !== session.actor) throw new Error("Access changed");
    z.uuid().parse(id);
    const r = await db.execute(whatsAppDeliveryRetryStatement(ctx, id, correlation));
    if (!r.rows.length) throw new Error("whatsapp_delivery_retry_unavailable");
    return id;
  });
}
export async function paymentCommand(input: unknown) {
  return mutation("payments_verify", async (ctx, c) => {
    const p = z
      .object({
        command: z.enum(["submit", "verify"]),
        invoiceId: z.uuid(),
        paymentId: z.uuid().optional(),
        amount: z.string().regex(/^\d{1,15}(\.\d{1,2})?$/),
        method: z.enum(["mobile_money", "bank_transfer", "cash", "other"]),
        reference: z.string().trim().min(1).max(200),
        receivedAt: z.iso.datetime(),
        key: z.uuid(),
        evidence: z.string().trim().max(2000),
      })
      .parse(input);
    scaled(p.amount);
    if (p.command === "verify" && !p.paymentId)
      throw new Error("Select a payment");
    const r = await db.execute<{ id: string }>(
      sql`SELECT sales_payment(${ctx.organizationId},${ctx.actor},${json({ ...p, notificationFrom: salesConfig().from, notificationReplyTo: salesConfig().replyTo })},${c}) AS id`,
    );
    return r.rows[0].id;
  });
}
export async function getPickers(clientId?: string, search = "") {
  return pickers(clientId, search.slice(0, 200));
}
export async function getInvoicePickers(clientId?: string, search = "") {
  return invoicePickers(clientId, search.slice(0, 200));
}
export async function startProject(id: string, evidence: string) {
  return mutation("projects_write", async (ctx, c) => {
    z.uuid().parse(id);
    z.string().trim().min(10).max(2000).parse(evidence);
    const r = await db.execute(
      sql`WITH changed AS(UPDATE projects SET status='active',updated_at=now() WHERE id=${id}::uuid AND organization_id=${ctx.organizationId} AND status='planned' AND archived_at IS NULL AND (quotation_version_id IS NOT NULL OR EXISTS(SELECT 1 FROM invoices i WHERE i.organization_id=projects.organization_id AND i.project_id=projects.id AND i.status='issued')) RETURNING id),audit AS(INSERT INTO audit_logs(organization_id,actor_clerk_user_id,actor_type,action,entity_type,entity_id,changes,request_id) SELECT ${ctx.organizationId},${ctx.actor},'staff','project.start','project',id::text,${JSON.stringify({ before: "planned", after: "active", evidence })}::jsonb,${c} FROM changed) SELECT id FROM changed`,
    );
    if (!r.rows.length) throw new Error("Project unavailable");
    return id;
  });
}
export async function duplicateClients(
  name: string,
  email: string,
  phone: string,
) {
  const ctx = await staffContext("clients_read");
  return (
    await db.execute<{ id: string; name: string }>(
      sql`SELECT c.id,c.display_name AS name FROM clients c WHERE c.organization_id=${ctx.organizationId} AND (lower(c.display_name)=lower(${name.slice(0, 200)}) OR EXISTS(SELECT 1 FROM client_contacts cc WHERE cc.client_id=c.id AND cc.organization_id=c.organization_id AND ((nullif(${email.slice(0, 254)},'') IS NOT NULL AND cc.email=lower(${email.slice(0, 254)})) OR (nullif(${phone.slice(0, 30)},'') IS NOT NULL AND cc.phone=${phone.slice(0, 30)})))) LIMIT 5`,
    )
  ).rows;
}

/** Pause or resume automatic payment reminders for an invoice, or email the client a reminder now. */
export async function invoiceReminderCommand(input: unknown) {
  return mutation("invoices_issue", async (ctx, c) => {
    const p = z.object({ invoiceId: z.uuid(), command: z.enum(["pause", "resume", "send"]), reason: z.string().trim().max(500).optional() }).parse(input);
    const cfg = salesConfig();
    if (p.command === "send" && cfg.mode !== "capture" && (!process.env.RESEND_API_KEY || !z.email().safeParse(cfg.from).success))
      throw new Error("Email sending is not configured.");
    await db.execute(sql`SELECT sales_invoice_reminder_command(${ctx.organizationId},${ctx.actor},${p.invoiceId}::uuid,${p.command},${p.reason ?? null},${json({ from: cfg.from, replyTo: cfg.replyTo })},${c}) AS result`);
    return p.command;
  });
}
/** Tax withheld by the client: record it (amount entered by staff; nothing is calculated), add the certificate, or cancel it. */
export async function invoiceWithholdingCommand(input: unknown) {
  return mutation("payments_verify", async (ctx, c) => {
    const p = z.discriminatedUnion("command", [
      z.object({
        command: z.literal("record"), id: z.uuid(), invoiceId: z.uuid(), amount: z.string().regex(/^\d{1,15}(\.\d{1,2})?$/),
        certificateReference: z.string().trim().max(100).optional(), certificateDate: z.iso.date().optional(), note: z.string().trim().max(500).optional(),
      }),
      z.object({ command: z.literal("certificate"), id: z.uuid(), certificateReference: z.string().trim().min(1).max(100), certificateDate: z.iso.date() }),
      z.object({ command: z.literal("void"), id: z.uuid(), reason: z.string().trim().min(3).max(500) }),
    ]).parse(input);
    if (p.command === "record") scaled(p.amount);
    await db.execute(sql`SELECT sales_invoice_withholding(${ctx.organizationId},${ctx.actor},${json(p)},${c})`);
    return p.command;
  });
}
