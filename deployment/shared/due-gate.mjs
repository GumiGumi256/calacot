// Decides, without touching the database, whether a once-a-minute scheduler tick should call the app.
// The app writes when each queue is next due to the SCHEDULER_STATE KV namespace (lib/background/due.ts).
//
// - The safety cron always runs, so a lost KV write delays work by at most a few hours.
// - "none" skips the tick; a due time at or before now runs it.
// - A missing or unreadable value, or no KV binding, runs once an hour (minute 0), which is the
//   behaviour the schedulers had before the gate.
export const SAFETY_CRON = "17 */3 * * *";

export async function shouldRun(queue, controller, env) {
  if (controller?.cron === SAFETY_CRON) return { run: true, reason: "safety" };
  const now = typeof controller?.scheduledTime === "number" ? controller.scheduledTime : Date.now();
  const hourly = new Date(now).getUTCMinutes() === 0;
  if (!env?.SCHEDULER_STATE) return { run: hourly, reason: "no_kv" };
  let value;
  try {
    value = await env.SCHEDULER_STATE.get(`due:${queue}`);
  } catch {
    return { run: hourly, reason: "kv_error" };
  }
  if (value === "none") return { run: false, reason: "idle" };
  const due = value === null ? NaN : Number(value);
  if (!Number.isFinite(due)) return { run: hourly, reason: "unknown" };
  return due <= now ? { run: true, reason: "due" } : { run: false, reason: "not_yet" };
}
