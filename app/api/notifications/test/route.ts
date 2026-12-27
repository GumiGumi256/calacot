import { sql } from "drizzle-orm";
import { sendNotification, setVapidDetails } from "web-push";
import { z } from "zod";
import { db } from "@/database/db";
import { staffContext } from "@/lib/sales/permissions";
import { testPushPayload } from "@/lib/admin/push-payload";

const reply = (status: number, message: string) => Response.json({ message }, { status, headers: { "Cache-Control": "private, no-store" } });

export async function POST(request: Request) {
  const ctx = await staffContext(undefined, "fresh");
  if (request.headers.get("origin") !== new URL(request.url).origin) return reply(403, "Request origin is not permitted.");
  const input = z.object({ endpoint: z.string().min(1).max(2048) }).safeParse(await request.json().catch(() => null));
  if (!input.success) return reply(400, "Invalid device.");
  const result = await db.execute<{ endpoint: string; p256dh: string; auth: string }>(sql`
    SELECT endpoint,p256dh,auth FROM staff_push_subscriptions
    WHERE endpoint=${input.data.endpoint} AND organization_id=${ctx.organizationId} AND clerk_user_id=${ctx.actor}
  `);
  const device = result.rows[0];
  if (!device) return reply(404, "Enable push alerts on this device first.");
  const publicKey = process.env.NEXT_PUBLIC_WEB_PUSH_KEY;
  const privateKey = process.env.WEB_PUSH_PRIVATE_KEY;
  const subject = process.env.WEB_PUSH_SUBJECT;
  if (!publicKey || !privateKey || !subject) return reply(503, "Push alerts are not configured. Contact an administrator.");
  // Durable, per-user limit across server instances and devices; no caller-supplied message or recipient.
  const key = `${ctx.organizationId}/${ctx.actor}/notification-test`;
  const rate = await db.execute<{ count: number }>(sql`
    INSERT INTO sales_rate_limits(key,count,expires_at) VALUES(${key},1,now()+interval '1 minute')
    ON CONFLICT(key) DO UPDATE SET count=CASE WHEN sales_rate_limits.expires_at<now() THEN 1 ELSE sales_rate_limits.count+1 END,
      expires_at=CASE WHEN sales_rate_limits.expires_at<now() THEN now()+interval '1 minute' ELSE sales_rate_limits.expires_at END
    RETURNING count
  `);
  if ((rate.rows[0]?.count ?? 0) > 1) return reply(429, "Wait one minute before testing again.");
  try {
    setVapidDetails(subject, publicKey, privateKey);
    await sendNotification({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
      JSON.stringify(testPushPayload), { TTL: 120, timeout: 10000 });
    return reply(200, "Test sent to the push service. Check your device's notifications.");
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      await db.execute(sql`DELETE FROM staff_push_subscriptions WHERE endpoint=${device.endpoint} AND organization_id=${ctx.organizationId} AND clerk_user_id=${ctx.actor} AND p256dh=${device.p256dh} AND auth=${device.auth}`);
      console.info("staff_push_subscription_expired", { status });
      return reply(410, "This device registration expired. Reconnect alerts to restore delivery.");
    }
    console.warn("staff_push_test_failed", { status: status ?? "unknown" });
    return reply(503, "The push service could not accept the test. Try again in a minute.");
  }
}
