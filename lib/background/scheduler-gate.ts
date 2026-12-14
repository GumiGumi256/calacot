/*
 * Holds back the schedulers deployed before the wake-only-when-due change (deployment/*-scheduler as of
 * 26 November 2026), which still call the worker endpoints every minute and keep the Neon database
 * awake. Until those Workers are redeployed, a call is only acted on at minute 0 of each hour (UTC);
 * other calls get a 200 with nothing processed, without touching the database.
 *
 * The current schedulers send `x-calacot-scheduler: due-gate` and decide for themselves when work is
 * due (deployment/shared/due-gate.mjs), so their calls always go through. Manual callers can send the
 * same header.
 */
export const SCHEDULER_HEADER = "x-calacot-scheduler";
export const SCHEDULER_GATED = "due-gate";

export function isUngatedOffHourCall(request: Request, now = new Date()): boolean {
  if (request.headers.get(SCHEDULER_HEADER) === SCHEDULER_GATED) return false;
  return now.getUTCMinutes() !== 0;
}

/** Response the old schedulers accept as a successful, empty run. */
export function skippedRun(): Response {
  return Response.json(
    { processed: 0, skipped: "ungated_scheduler_off_hour" },
    { headers: { "Cache-Control": "no-store" } },
  );
}
