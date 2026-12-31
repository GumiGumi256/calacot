import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/database/db";
import { staffContext } from "@/lib/sales/permissions";
import { SUBSCRIPTION_MISSING, SUBSCRIPTION_CONFLICT } from "@/lib/admin/notification-client";

function validEndpoint(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      (url.hostname === "fcm.googleapis.com" || url.hostname === "updates.push.services.mozilla.com" || url.hostname.endsWith(".push.apple.com") || url.hostname.endsWith(".notify.windows.com"));
  } catch { return false; }
}
const ownerSchema = z.string().max(512).optional();
const subscription = z.object({ owner: ownerSchema, repair: z.boolean().optional(), endpoint: z.string().max(2048).refine(validEndpoint), keys: z.object({ p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/), auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }) });

export async function POST(request: Request) {
  const ctx = await staffContext(undefined, "fresh");
  if (request.headers.get("origin") !== new URL(request.url).origin) return new Response("Forbidden", { status: 403 });
  const parsed = subscription.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response("Invalid subscription", { status: 400 });
  const { endpoint, keys, owner, repair = false } = parsed.data;
  // A stale tab cannot register a device for a different logged-in account.
  if ((owner && owner !== `${ctx.organizationId}/${ctx.actor}`) || (repair && !owner)) return new Response("Account changed", { status: 409 });
  const result = await db.execute(sql`INSERT INTO staff_push_subscriptions(endpoint,organization_id,clerk_user_id,p256dh,auth) VALUES(${endpoint},${ctx.organizationId},${ctx.actor},${keys.p256dh},${keys.auth}) ON CONFLICT(endpoint) DO UPDATE SET organization_id=excluded.organization_id,clerk_user_id=excluded.clerk_user_id,p256dh=excluded.p256dh,auth=excluded.auth,created_at=CASE WHEN staff_push_subscriptions.organization_id<>excluded.organization_id OR staff_push_subscriptions.clerk_user_id<>excluded.clerk_user_id THEN now() ELSE staff_push_subscriptions.created_at END,updated_at=now()
    WHERE NOT ${repair} OR (staff_push_subscriptions.organization_id=excluded.organization_id AND staff_push_subscriptions.clerk_user_id=excluded.clerk_user_id)
    RETURNING endpoint`);
  // An unattended recovery must never transfer a registration to another account.
  if (!result.rows.length) return new Response("Device belongs to another account", { status: 409 });
  if (repair) console.info("staff_push_repair_registered");
  return new Response(null, { status: 204 });
}
export async function DELETE(request: Request) {
  const ctx = await staffContext(undefined, "fresh");
  if (request.headers.get("origin") !== new URL(request.url).origin) return new Response("Forbidden", { status: 403 });
  const parsed = z.object({ endpoint: z.string().max(2048), owner: ownerSchema }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response("Invalid subscription", { status: 400 });
  if (parsed.data.owner && parsed.data.owner !== `${ctx.organizationId}/${ctx.actor}`) return new Response("Account changed", { status: 409 });
  await db.execute(sql`DELETE FROM staff_push_subscriptions WHERE endpoint=${parsed.data.endpoint} AND organization_id=${ctx.organizationId} AND clerk_user_id=${ctx.actor}`);
  return new Response(null, { status: 204 });
}

/** Check the browser's existing subscription without silently registering or reassigning it. */
export async function PUT(request: Request) {
  const ctx = await staffContext(undefined, "fresh");
  if (request.headers.get("origin") !== new URL(request.url).origin) return new Response("Forbidden", { status: 403 });
  const parsed = z.object({ endpoint: z.string().max(2048).refine(validEndpoint), owner: ownerSchema }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response("Invalid subscription", { status: 400 });
  if (parsed.data.owner && parsed.data.owner !== `${ctx.organizationId}/${ctx.actor}`) return new Response("Account changed", { status: 409 });
  // Distinguish an expired/deleted endpoint from one associated with another account.
  // Return only a conflict code; never disclose the other staff member or organization.
  const r = await db.execute<{ owned: boolean }>(sql`SELECT organization_id=${ctx.organizationId} AND clerk_user_id=${ctx.actor} AS owned FROM staff_push_subscriptions WHERE endpoint=${parsed.data.endpoint}`);
  const headers = { "Cache-Control": "private, no-store" };
  if (!r.rows.length) return Response.json({ code: SUBSCRIPTION_MISSING }, { status: 404, headers });
  return r.rows[0].owned ? new Response(null, { status: 204, headers })
    : Response.json({ code: SUBSCRIPTION_CONFLICT }, { status: 409, headers });
}

