/** A visible, closed bell can wait for push; the fallback must allow Neon to sleep. */
export const CLOSED_REFRESH_MS = 15 * 60_000;
export const OPEN_REFRESH_MS = 60_000;
export const FOCUS_REFRESH_MS = 60_000;
export const DEVICE_VERIFY_MS = 10 * 60_000;
export const NOTIFICATIONS_CHANGED = "calacot:notifications-changed";
export const SUBSCRIPTION_MISSING = "subscription_missing";
export const SUBSCRIPTION_CONFLICT = "subscription_conflict";

export function refreshDue(visible: boolean, lastStartedAt: number | null, now: number, minimumAge: number) {
  return visible && (lastStartedAt === null || now - lastStartedAt >= minimumAge);
}

/** A generic Next/Clerk 404, redirect, or temporary outage does not prove alerts were disabled. */
export async function subscriptionVerification(response: Response): Promise<"enabled" | "repair" | "conflict" | "unverified"> {
  if (response.redirected) return "unverified";
  if (response.status === 204) return "enabled";
  if (response.status === 409) {
    const body = await response.json().catch(() => null);
    if (body?.code === SUBSCRIPTION_CONFLICT) return "conflict";
  }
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


/** One active opt-in per browser origin. A different Clerk account must opt in explicitly. */
export const PUSH_PREFERENCE_KEY = "calacot.push.preference.v1";
export const REPAIR_RETRY_MS = 10 * 60_000;
export type PushPreference = { owner: string; enabled: boolean; endpoint: string | null; lastRepairAt: number | null };

export function parsePushPreference(raw: string | null, owner: string): PushPreference | null {
  try {
    const value = JSON.parse(raw ?? "null");
    if (!value || value.owner !== owner || typeof value.enabled !== "boolean" ||
        (value.endpoint !== null && typeof value.endpoint !== "string") ||
        (value.lastRepairAt !== null && !Number.isFinite(value.lastRepairAt))) return null;
    return value;
  } catch { return null; }
}

/** Browser permission and registration availability are not the user's alert preference. */
export function missingPushState(preference: PushPreference | null, permission: NotificationPermission) {
  if (preference?.enabled === false) return "disabled" as const;
  if (permission === "denied") return "blocked" as const;
  if (preference?.enabled || permission === "granted") return "repair" as const;
  return "disabled" as const;
}

export function canRepairPush(preference: PushPreference | null, permission: NotificationPermission, now: number, existingEndpoint: string | null = null) {
  return preference?.enabled === true && permission === "granted" &&
    (existingEndpoint === null || preference.endpoint === existingEndpoint) &&
    (preference.lastRepairAt === null || now - preference.lastRepairAt >= REPAIR_RETRY_MS);
}
