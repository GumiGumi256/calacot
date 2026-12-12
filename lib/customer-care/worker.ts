import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/database/db";
import { publishDue } from "@/lib/background/due";
import { careConversations, careJobs } from "@/database/customer-care-schema";
import { whatsappContacts, whatsappMessages } from "@/database/schema";
import {
  sendWhatsAppInteractiveList,
  sendWhatsAppText,
} from "@/lib/whatsapp/client";
import { hasServiceWindow, isWhatsAppOptOut } from "@/lib/whatsapp/webhook";
import {
  claimJobQuery,
  claimOutboundQuery,
  reapDeadJobsQuery,
  revokeLinkQuery,
} from "./queries";
import { prepareReply, recordFailureHandoff, type CareJob } from "./pipeline";
import { templates } from "./render";
import { CARE_MENU_MESSAGE, careMenuPayload } from "./menu";
import { prepareMenu } from "./menu-flow";
import { mkdir, writeFile } from "node:fs/promises";
import { careFailureCode } from "./errors";

/** "menu" and "agent" (menu plus the WhatsApp assistant for free text) share the menu pipeline. */
const menuPipeline = () => ["menu", "agent"].includes(process.env.CUSTOMER_CARE_MODE || "menu");

/** Persistent outbox: never automatically retry an ambiguous external send. */
export async function deliverCareMessage(
  id: string,
  requireBot = false,
  automated = false,
) {
  const result = await db.execute<{
    id: string;
    customer_phone: string;
    body: string;
    message_type: string;
  }>(claimOutboundQuery(id, requireBot, automated));
  const m = result.rows[0];
  if (!m) return;
  const menuMode = automated && menuPipeline();
  const notificationMode =
    process.env.CUSTOMER_CARE_NOTIFICATION_MODE || "capture";
  if (menuMode && ["capture", "staging"].includes(notificationMode)) {
    await mkdir("tmp/customer-care-capture", { recursive: true });
    await writeFile(
      `tmp/customer-care-capture/${m.id}.json`,
      JSON.stringify({
        type: m.message_type,
        body: m.message_type === "interactive" ? JSON.parse(m.body) : m.body,
      }),
    );
  }
  if (menuMode && notificationMode === "capture") {
    await db
      .update(whatsappMessages)
      .set({ status: "captured", updatedAt: new Date() })
      .where(
        and(
          eq(whatsappMessages.id, m.id),
          eq(whatsappMessages.status, "sending"),
        ),
      );
    return;
  }
  if (
    menuMode &&
    ((notificationMode === "staging" &&
      !(process.env.CUSTOMER_CARE_SEND_ALLOWLIST || "")
        .split(",")
        .map((p) => p.trim().replace(/^\+/, ""))
        .includes(m.customer_phone)) ||
      !["staging", "live", "capture"].includes(notificationMode))
  ) {
    await db
      .update(whatsappMessages)
      .set({ status: "failed", errorCode: "care_recipient_not_allowed" })
      .where(eq(whatsappMessages.id, m.id));
    return;
  }
  const sent =
    m.message_type === "interactive"
      ? await sendWhatsAppInteractiveList(
          m.customer_phone,
          m.id,
          m.body.startsWith("{") ? JSON.parse(m.body) : careMenuPayload,
        )
      : await sendWhatsAppText(m.customer_phone, m.id, m.body);
  await db
    .update(whatsappMessages)
    .set(
      sent.ok
        ? { status: "sent", wamid: sent.wamid, updatedAt: new Date() }
        : {
            status: sent.uncertain ? "uncertain" : "failed",
            errorCode: sent.code,
            updatedAt: new Date(),
          },
    )
    .where(
      and(eq(whatsappMessages.id, id), eq(whatsappMessages.status, "sending")),
    );
}
async function finish(job: CareJob, errorCode?: string) {
  await db
    .update(careJobs)
    .set({
      state: "done",
      leaseUntil: null,
      errorCode: errorCode || null,
      updatedAt: new Date(),
    })
    .where(
      and(eq(careJobs.id, job.id), eq(careJobs.leaseToken, job.lease_token)),
    );
}
async function processJob(job: CareJob) {
  const [message] = await db
    .select()
    .from(whatsappMessages)
    .where(eq(whatsappMessages.id, job.message_id));
  const [contact] = await db
    .select()
    .from(whatsappContacts)
    .where(eq(whatsappContacts.phone, job.phone));
  const [conversation] = await db
    .select()
    .from(careConversations)
    .where(eq(careConversations.phone, job.phone));
  if (
    !message ||
    !contact ||
    contact.optedOutAt ||
    isWhatsAppOptOut(message.body) ||
    !hasServiceWindow(contact.lastInboundAt) ||
    !hasServiceWindow(message.eventAt)
  )
    return finish(job, "contact_not_eligible");
  const dedupeKey = `care/${job.id}`;
  if (
    conversation?.mode === "human" &&
    message.messageType === "text" &&
    /^(unlink|unlink account)$/i.test(message.body?.trim() || "")
  ) {
    await db.execute(revokeLinkQuery(job.phone));
    return finish(job, "account_unlinked");
  }
  let [outbound] = await db
    .select()
    .from(whatsappMessages)
    .where(eq(whatsappMessages.dedupeKey, dedupeKey));
  if (outbound?.status === "sending") {
    await db
      .update(whatsappMessages)
      .set({
        status: "uncertain",
        errorCode: "worker_interrupted",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(whatsappMessages.id, outbound.id),
          eq(whatsappMessages.status, "sending"),
        ),
      );
    await recordFailureHandoff(job);
    return finish(job, "delivery_uncertain");
  }
  if (outbound && outbound.status !== "queued") return finish(job);
  if (
    conversation?.mode !== "bot" &&
    !outbound &&
    !(
      menuPipeline() &&
      conversation?.mode === "human" &&
      !conversation.assignedTo &&
      message.body?.trim().toLowerCase() === "resume"
    )
  )
    return finish(job, "human_control");
  const count = await db.execute<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM whatsapp_messages WHERE customer_phone=${job.phone} AND direction='inbound' AND event_at>now()-interval '5 minutes'`,
  );
  if (
    count.rows[0]?.count >
      (menuPipeline() ? 60 : 20) &&
    !outbound
  ) {
    await recordFailureHandoff(job);
    return finish(job, "rate_limited");
  }
  if (!outbound) {
    if (menuPipeline()) {
      let id: string | null;
      try {
        id = await prepareMenu(job, message.body, message.messageType);
      } catch (e) {
        const detail =
          e instanceof Error
            ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ""}`
            : "";
        if (
          /care_state_conflict|care_review_expired|care_identity_required|quotation_not_confirmable|stale_version|eligible_project_required/.test(
            detail,
          )
        ) {
          // A newer version/session must be reviewed afresh; never silently accept it.
          id = await prepareMenu(
            job,
            "menu",
            "text",
            "This quotation or verification changed, or your review expired. Please review the quotation again before confirming.",
          );
        } else {
          // Commit the fallback and staff request through the same leased,
          // deduplicated outbox. Never expose provider/database errors.
          console.error("customer_care_menu_lookup_failed", { code: "menu_preparation_failed" });
          id = await prepareMenu(
            job,
            null,
            "unknown",
            "I couldn't load your information right now. Your request has been passed to the Calacot team for personal assistance.",
            "menu_lookup_failed",
          );
        }
      }
      if (!id) return finish(job, "obsolete_or_human");
      [outbound] = await db
        .select()
        .from(whatsappMessages)
        .where(eq(whatsappMessages.id, id));
    } else {
      let body: string;
      try {
        body = await prepareReply(job, message.body, message.messageType);
      } catch {
        // Fail closed. No provider error, prompt, model result or customer content reaches the recipient.
        body = templates.failure;
        await recordFailureHandoff(job);
      }
      // Staff may take over while content is loading. A handoff performed by this job is permitted.
      const [current] = await db
        .select()
        .from(careConversations)
        .where(eq(careConversations.phone, job.phone));
      if (
        current?.mode !== "bot" &&
        body !== templates.handoff &&
        body !== templates.failure
      )
        return finish(job, "human_control");
      const lease = await db.execute(
        sql`SELECT id FROM care_jobs WHERE id=${job.id}::uuid AND lease_token=${job.lease_token}::uuid AND lease_until>now()`,
      );
      if (!lease.rows.length) return;
      [outbound] = await db
        .insert(whatsappMessages)
        .values({
          dedupeKey,
          customerPhone: job.phone,
          direction: "outbound",
          messageType: body === CARE_MENU_MESSAGE ? "interactive" : "text",
          body: body.slice(0, 4096),
          status: "queued",
          eventAt: new Date(),
        })
        .onConflictDoNothing()
        .returning();
      if (!outbound) return finish(job);
    }
  }
  await deliverCareMessage(
    outbound.id,
    // Menu commits use text only for handoffs. Allow the acknowledgement
    // after that atomic commit switches the conversation to human mode.
    !(menuPipeline() && outbound.messageType === "text") &&
    outbound.body !== templates.handoff &&
      outbound.body !== templates.failure &&
      !(
        outbound.body?.startsWith("{") &&
        JSON.parse(outbound.body).body.text === templates.handoff
      ),
    true,
  );
  const [sent] = await db
    .select()
    .from(whatsappMessages)
    .where(eq(whatsappMessages.id, outbound.id));
  if (sent?.status === "uncertain" || sent?.status === "failed") {
    if (
      sent.status === "failed" &&
      /^(http_429|meta_130429|meta_131048|meta_131056)$/.test(
        sent.errorCode || "",
      ) &&
      job.attempts < 5
    ) {
      await db
        .update(whatsappMessages)
        .set({ status: "queued" })
        .where(
          and(
            eq(whatsappMessages.id, sent.id),
            eq(whatsappMessages.status, "failed"),
          ),
        );
      await db
        .update(careJobs)
        .set({
          state: "queued",
          leaseUntil: null,
          availableAt: new Date(
            Date.now() + Math.min(300000, 5000 * 2 ** job.attempts),
          ),
          errorCode: "provider_rate_limited",
        })
        .where(
          and(
            eq(careJobs.id, job.id),
            eq(careJobs.leaseToken, job.lease_token),
          ),
        );
      return;
    }
    await recordFailureHandoff(job);
    return finish(
      job,
      sent.status === "uncertain" ? "delivery_uncertain" : "delivery_failed",
    );
  }
  if (sent?.status === "queued") {
    await db
      .update(whatsappMessages)
      .set({ status: "failed", errorCode: "send_not_eligible" })
      .where(
        and(
          eq(whatsappMessages.id, outbound.id),
          eq(whatsappMessages.status, "queued"),
        ),
      );
    return finish(job, "send_not_eligible");
  }
  return finish(job);
}

export async function runCareWorker(limit = 3) {
  if (process.env.CUSTOMER_CARE_ENABLED !== "true") {
    await publishDue("care", null);
    return { processed: 0, disabled: true };
  }
  // Final-attempt crashes must not permanently block later messages from the same phone.
  await db.execute(reapDeadJobsQuery());
  let processed = 0;
  for (; processed < Math.min(5, Math.max(1, limit)); processed++) {
    const claimed = await db.execute<CareJob>(claimJobQuery(randomUUID()));
    const job = claimed.rows[0];
    if (!job) break;
    try {
      await processJob(job);
    } catch (error) {
      console.error("customer_care_job_failed", {
        jobId: job.id,
        attempt: job.attempts,
        code: careFailureCode(error),
      });
      await db
        .update(careJobs)
        .set({
          state: "queued",
          availableAt: new Date(
            Date.now() + Math.min(300_000, 5000 * 2 ** job.attempts),
          ),
          leaseUntil: null,
          errorCode: "processing_error",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(careJobs.id, job.id),
            eq(careJobs.leaseToken, job.lease_token),
          ),
        );
    }
  }
  // Tell the scheduler when the next job becomes claimable (a retry's available_at, or a lease expiry).
  const next = (
    await db.execute<{ due_ms: number | string | null }>(
      sql`SELECT (extract(epoch FROM min(CASE WHEN state='processing' THEN lease_until ELSE available_at END))*1000)::float8 AS due_ms FROM care_jobs WHERE state IN ('queued','processing') AND attempts<5`,
    )
  ).rows[0]?.due_ms;
  await publishDue("care", next == null ? null : new Date(Number(next)));
  // Replies, handoffs and leads written here are staff notifications; the WhatsApp webhook's own kick may
  // have run the push worker before they existed, so ask the notification scheduler to look next minute.
  if (processed > 0) await publishDue("push", new Date());
  return { processed };
}
