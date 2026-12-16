import "server-only";

/*
 * Wake-only-when-due scheduling.
 *
 * The Cloudflare schedulers (deployment/*-scheduler) tick every minute but only call the app, and so
 * only wake the database, when this file says a queue has work due. After every worker run the app
 * writes when its queue is next due to Cloudflare KV:
 *
 *   due:<queue> = "none"           nothing queued or retrying
 *   due:<queue> = "<epoch ms>"     earliest time a job becomes claimable (now or in the past = due)
 *
 * The scheduler reads that key (a KV read, no database) once a minute. A missing key, a KV error, or
 * a run that never published falls back to the scheduler's hourly run and its safety run, so a lost
 * write delays work but never loses it.
 *
 * Writes go through the Cloudflare REST API and are skipped when the value is unchanged, to stay well
 * inside KV's free daily write allowance. Without SCHEDULER_KV_* configuration this is a no-op.
 */

export type DueQueue = "sales" | "care" | "push";

type KvConfig = { url: string; token: string };

function kvConfig(): KvConfig | null {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const namespace = process.env.SCHEDULER_KV_NAMESPACE_ID;
  const token = process.env.SCHEDULER_KV_API_TOKEN;
  if (!account || !namespace || !token) return null;
  if (!/^[0-9a-f]{32}$/.test(account) || !/^[0-9a-f]{32}$/.test(namespace)) return null;
  return {
    url: `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${namespace}/values/`,
    token,
  };
}

/** Value stored for a due time: "none", or epoch ms rounded up to the next whole minute. */
export function dueValue(at: Date | null): string {
  if (!at || Number.isNaN(at.getTime())) return "none";
  return String(Math.ceil(at.getTime() / 60_000) * 60_000);
}

/** Record when `queue` next has work. Never throws: scheduling falls back to the hourly run. */
export async function publishDue(
  queue: DueQueue,
  at: Date | null,
  request: typeof fetch = fetch,
): Promise<void> {
  const config = kvConfig();
  if (!config) return;
  const key = `${config.url}due%3A${queue}`;
  const value = dueValue(at);
  const headers = { authorization: `Bearer ${config.token}` };
  try {
    const current = await request(key, { headers, signal: AbortSignal.timeout(5000) });
    if (current.ok && (await current.text()) === value) return;
    if (!current.ok) await current.body?.cancel();
    const write = await request(key, {
      method: "PUT",
      headers: { ...headers, "content-type": "text/plain" },
      body: value,
      signal: AbortSignal.timeout(5000),
    });
    await write.body?.cancel();
    if (!write.ok) throw new Error(`kv_http_${write.status}`);
  } catch (error) {
    console.error("scheduler_due_publish_failed", {
      queue,
      code: error instanceof Error ? error.message.slice(0, 80) : "unknown",
    });
  }
}
/** The next 08:00 in Kampala (UTC+3, no daylight saving), i.e. 05:00 UTC. */
export function nextKampalaMorning(now = new Date()) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 5));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}
