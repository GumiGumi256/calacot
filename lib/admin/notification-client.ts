/** A visible, closed bell can wait for push; the fallback must allow Neon to sleep. */
export const CLOSED_REFRESH_MS = 15 * 60_000;
export const OPEN_REFRESH_MS = 60_000;
export const FOCUS_REFRESH_MS = 60_000;
export const DEVICE_VERIFY_MS = 10 * 60_000;
export const NOTIFICATIONS_CHANGED = "calacot:notifications-changed";
export const SUBSCRIPTION_MISSING = "subscription_missing";

export function refreshDue(visible: boolean, lastStartedAt: number | null, now: number, minimumAge: number) {
  return visible && (lastStartedAt === null || now - lastStartedAt >= minimumAge);
}

/** A generic Next/Clerk 404, redirect, or temporary outage does not prove alerts were disabled. */
export async function subscriptionVerification(response: Response): Promise<"enabled" | "repair" | "unverified"> {
  if (response.redirected) return "unverified";
  if (response.status === 204) return "enabled";
  if (response.status === 404) {
    const body = await response.json().catch(() => null);
    if (body?.code === SUBSCRIPTION_MISSING) return "repair";
  }
  return "unverified";
}

/** Prevent a check that began before an explicit enable/disable from overwriting the result. */
export function createVerificationGate() {
  let revision = 0;
  return { begin: () => ++revision, invalidate: () => { revision++; }, current: (token: number) => token === revision };
}
