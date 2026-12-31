"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAuth } from "@clerk/nextjs";
import { Bell, BellRing, CheckCheck, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CLOSED_REFRESH_MS, OPEN_REFRESH_MS, FOCUS_REFRESH_MS, DEVICE_VERIFY_MS, NOTIFICATIONS_CHANGED, refreshDue, subscriptionVerification, createVerificationGate, PUSH_PREFERENCE_KEY, parsePushPreference, missingPushState, canRepairPush, type PushPreference } from "@/lib/admin/notification-client";

type Item = { id: string; at: string; title: string; description: string; href: string };
type DeviceState = "checking" | "recovering" | "enabled" | "disabled" | "blocked" | "unsupported" | "repair" | "unverified";
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
function decodeKey(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0));
}
function matchesKey(subscription: PushSubscription, value: string) {
  const current = subscription.options.applicationServerKey;
  const wanted = decodeKey(value);
  // Some browsers do not expose the original key; verification/test can still check the registration.
  return !current || (new Uint8Array(current).length === wanted.length && new Uint8Array(current).every((byte, i) => byte === wanted[i]));
}


// Push subscriptions are origin-wide, not per tab or page. Keep the last consenting account.
let memoryPreference: string | null = null;
function readPreference(owner: string) {
  let raw = memoryPreference;
  try { raw = window.localStorage.getItem(PUSH_PREFERENCE_KEY); } catch { /* Private browser: session only. */ }
  return parsePushPreference(raw, owner);
}
function savePreference(value: PushPreference) {
  const raw = JSON.stringify(value);
  memoryPreference = raw;
  try {
    if (window.localStorage.getItem(PUSH_PREFERENCE_KEY) !== raw) window.localStorage.setItem(PUSH_PREFERENCE_KEY, raw);
  } catch { /* Session-only preference still works while the page is open. */ }
}
function withDeviceLock<T>(action: () => Promise<T>) {
  // Serialize opt-in, repair and opt-out between tabs when supported.
  return navigator.locks ? navigator.locks.request("calacot.push.device", action) : action();
}
async function activeRegistration() {
  const registration = await navigator.serviceWorker.register("/notification-worker.js", { scope: "/" });
  if (registration.active) return registration;
  return new Promise<ServiceWorkerRegistration>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("The notification worker is not ready. Please try again.")), 15000);
    navigator.serviceWorker.ready.then(value => { window.clearTimeout(timer); resolve(value); }, error => { window.clearTimeout(timer); reject(error); });
  });
}
async function submitSubscription(sub: PushSubscription, owner: string, repair: boolean) {
  const response = await fetch("/api/notifications/subscription", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...sub.toJSON(), owner, repair }) });
  if (response.status !== 204 || response.redirected) {
    throw new Error(response.status === 409 ? "This device or account has changed. Reconnect alerts manually." : "Could not save this device. Please try again.");
  }
}
export function NotificationBell() {
  const { isLoaded, userId, orgId } = useAuth();
  if (!isLoaded || !userId || !orgId) return null;
  const owner = `${orgId}/${userId}`;
  return <DeviceNotificationBell key={owner} owner={owner} />;
}

function DeviceNotificationBell({ owner }: { owner: string }) {
  const [items, setItems] = useState<Item[]>([]);
  const [seen, setSeen] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  // Known at build time, so push setup does not depend on the feed request succeeding.
  const [pushKey, setPushKey] = useState<string | null>(process.env.NEXT_PUBLIC_WEB_PUSH_KEY || null);
  const [deviceState, setDeviceState] = useState<DeviceState>("checking");
  const [wanted, setWanted] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [busy, setBusy] = useState<"toggle" | "test" | null>(null);
  const [testMessage, setTestMessage] = useState("");
  const busyRef = useRef(false);
  const [pushError, setPushError] = useState("");
  const panel = useRef<HTMLDivElement>(null);

  const feedRequest = useRef<Promise<void> | null>(null);
  const lastRefresh = useRef<number | null>(null);
  const verifyGate = useRef(createVerificationGate());
  const verifiedDevice = useRef<{ endpoint: string; key: string | null; at: number } | null>(null);
  const checkingDevice = useRef<number | null>(null);
  const lastVerifyAttempt = useRef<{ endpoint: string; key: string | null; at: number } | null>(null);

  const refresh = useCallback(async (minimumAge = 0) => {
    if (feedRequest.current) return feedRequest.current;
    if (!refreshDue(document.visibilityState === "visible", lastRefresh.current, Date.now(), minimumAge)) return;
    lastRefresh.current = Date.now();
    const request = (async () => {
      try {
        const response = await fetch("/api/notifications", { cache: "no-store" });
        if (!response.ok || response.redirected) throw new Error("unavailable");
        const data: { items: Item[]; seen: string[]; pushPublicKey: string | null } = await response.json();
        if (typeof data.pushPublicKey === "string" || data.pushPublicKey === null) setPushKey(data.pushPublicKey);
        setSeen(data.seen);
        setItems(data.items);
        setError(false);
      } catch { setError(true); }
    })();
    feedRequest.current = request;
    try { await request; } finally { if (feedRequest.current === request) feedRequest.current = null; }
  }, []);

  const syncDevice = useCallback(async (force = false) => {
    if (busyRef.current || checkingDevice.current !== null || document.visibilityState !== "visible") return;
    const token = verifyGate.current.begin();
    checkingDevice.current = token;
    const current = () => mounted.current && !busyRef.current && verifyGate.current.current(token);
    const update = (state: DeviceState) => { if (current()) setDeviceState(state); };
    const remember = (endpoint: string) => {
      if (!current()) return;
      savePreference({ owner, enabled: true, endpoint, lastRepairAt: readPreference(owner)?.lastRepairAt ?? null });
      setWanted(true);
      verifiedDevice.current = { endpoint, key: pushKey, at: Date.now() };
      update("enabled");
    };
    const recover = async (oldEndpoint: string | null) => {
      // Only recover recorded consent, never prompt in the background, and serialize
      // mutations with explicit enable/disable across tabs. Caller must have confirmed
      // an existing stale endpoint has no server owner before requesting replacement.
      if (!pushKey || !navigator.locks || !canRepairPush(readPreference(owner), Notification.permission, Date.now(), oldEndpoint)) return;
      await withDeviceLock(async () => {
        const saved = readPreference(owner);
        if (!current() || !saved || !canRepairPush(saved, Notification.permission, Date.now(), oldEndpoint)) return;
        const existing = await navigator.serviceWorker.getRegistration("/");
        const local = await existing?.pushManager.getSubscription();
        if (!current() || (local?.endpoint ?? null) !== oldEndpoint) return;
        if (local) {
          // Recheck inside the lock: an explicit opt-in in another tab may have claimed it.
          const response = await fetch("/api/notifications/subscription", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: local.endpoint, owner }) });
          if (!current() || await subscriptionVerification(response) !== "repair" || !current()) return;
        }
        savePreference({ ...saved, lastRepairAt: Date.now() });
        update("recovering");
        try {
          if (local) {
            await local.unsubscribe();
            if (await existing?.pushManager.getSubscription()) { update("repair"); return; }
          }
          const active = await activeRegistration();
          if (!current() || readPreference(owner)?.enabled !== true) return;
          if (Notification.permission !== "granted") { update(missingPushState(readPreference(owner), Notification.permission)); return; }
          if (await active.pushManager.getSubscription()) { update("repair"); return; }
          const fresh = await active.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(pushKey) });
          if (!current() || readPreference(owner)?.enabled !== true) return;
          await submitSubscription(fresh, owner, true);
          remember(fresh.endpoint);
        } catch {
          // Some browsers require a direct gesture even when permission is granted.
          // Keep consent; the user can reconnect explicitly without being shown "off".
          update("repair");
        }
      });
    };
    try {
      const preference = readPreference(owner);
      setWanted(preference?.enabled === true);
      if (preference?.enabled === false) { verifiedDevice.current = null; update("disabled"); return; }
      if (!pushSupported()) { update("unsupported"); return; }
      if (Notification.permission !== "granted") {
        verifiedDevice.current = null;
        update(missingPushState(preference, Notification.permission));
        return;
      }
      const registration = await navigator.serviceWorker.getRegistration("/");
      const sub = await registration?.pushManager.getSubscription();
      if (!current()) return;
      if (registration && !registration.active && (registration.installing || registration.waiting)) { update("unverified"); return; }
      if (!sub) {
        verifiedDevice.current = null;
        update(missingPushState(preference, Notification.permission));
        await recover(null);
        return;
      }
      if (pushKey && !matchesKey(sub, pushKey)) { verifiedDevice.current = null; update("repair"); return; }
      const verified = verifiedDevice.current;
      if (!force && verified?.endpoint === sub.endpoint && verified.key === pushKey && Date.now() - verified.at < DEVICE_VERIFY_MS) {
        update("enabled"); return;
      }
      const attempt = lastVerifyAttempt.current;
      if (!force && attempt?.endpoint === sub.endpoint && attempt.key === pushKey && Date.now() - attempt.at < DEVICE_VERIFY_MS) return;
      lastVerifyAttempt.current = { endpoint: sub.endpoint, key: pushKey, at: Date.now() };
      const response = await fetch("/api/notifications/subscription", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint, owner }) });
      const result = await subscriptionVerification(response);
      if (!current() || readPreference(owner)?.enabled === false) return;
      if (result === "enabled") remember(sub.endpoint);
      else {
        verifiedDevice.current = null;
        update(result === "conflict" ? "repair" : result);
        if (result === "repair") await recover(sub.endpoint);
      }
    } catch { if (current()) verifiedDevice.current = null; update("unverified"); }
    finally { if (checkingDevice.current === token) checkingDevice.current = null; }
  }, [owner, pushKey]);

  useEffect(() => {
    const gate = verifyGate.current;
    void syncDevice();
    const focus = () => {
      if (document.visibilityState !== "visible") return;
      void syncDevice(); void refresh(FOCUS_REFRESH_MS);
    };
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    const pushed = (event: MessageEvent) => {
      if (event.data?.type !== NOTIFICATIONS_CHANGED) return;
      // A push during a fetch might have arrived after that fetch read the database.
      const running = feedRequest.current;
      if (running) void running.then(() => refresh()); else void refresh();
    };
    navigator.serviceWorker?.addEventListener("message", pushed);
    navigator.serviceWorker?.addEventListener("controllerchange", focus);
    const preferenceChanged = (event: StorageEvent) => {
      if (event.key !== PUSH_PREFERENCE_KEY && event.key !== null) return;
      // Observe opt-out from another tab immediately, even if a check is in flight.
      gate.invalidate(); checkingDevice.current = null; verifiedDevice.current = null; lastVerifyAttempt.current = null;
      void syncDevice();
    };
    window.addEventListener("storage", preferenceChanged);
    return () => {
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
      navigator.serviceWorker?.removeEventListener("message", pushed);
      navigator.serviceWorker?.removeEventListener("controllerchange", focus);
      window.removeEventListener("storage", preferenceChanged);
      gate.invalidate();
      checkingDevice.current = null;
    };
  }, [syncDevice, refresh]);
  useEffect(() => {
    void refresh(FOCUS_REFRESH_MS);
    const interval = open ? OPEN_REFRESH_MS : CLOSED_REFRESH_MS;
    const timer = window.setInterval(() => void refresh(interval), interval);
    return () => window.clearInterval(timer);
  }, [open, refresh]);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  const mark = async (ids: string[]) => {
    const next = Array.from(new Set([...seen, ...ids])).slice(-300);
    setSeen(next);
    try {
      const response = await fetch("/api/notifications", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
      if (!response.ok) throw new Error();
    } catch { setError(true); void refresh(); }
  };
  const togglePush = async (enable: boolean) => {
    if (busyRef.current) return;
    verifyGate.current.invalidate(); checkingDevice.current = null; verifiedDevice.current = null; lastVerifyAttempt.current = null;
    busyRef.current = true; setBusy("toggle"); setPushError(""); setTestMessage("");
    try {
      if (enable) {
        if (!pushSupported()) throw new Error("Push alerts are not supported in this browser.");
        if (!pushKey) throw new Error("Push alerts are not configured yet.");
        // Permission prompts must be initiated directly from the user's gesture.
        if (await Notification.requestPermission() !== "granted") {
          setDeviceState(missingPushState(readPreference(owner), Notification.permission));
          throw new Error("Allow notifications in your browser settings to enable alerts.");
        }
      }
      await withDeviceLock(async () => {
        if (!mounted.current) return;
        const preference = readPreference(owner);
        if (!enable) {
          // A recovery may have registered a new endpoint just before this click.
          // Delete both the saved and actual endpoint (DELETE is strictly owner-scoped),
          // but don't unsubscribe a browser registration that is owned by another account.
          const sub = pushSupported() ? await navigator.serviceWorker.getRegistration("/").then(r => r?.pushManager.getSubscription()).catch(() => null) : null;
          let ownSubscription = false;
          if (sub) {
            const response = await fetch("/api/notifications/subscription", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint, owner }) });
            ownSubscription = await subscriptionVerification(response) === "enabled";
          }
          const endpoints = new Set([preference?.endpoint, sub?.endpoint].filter((endpoint): endpoint is string => !!endpoint));
          for (const endpoint of endpoints) {
            const response = await fetch("/api/notifications/subscription", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint, owner }) });
            if (response.status !== 204 || response.redirected) throw new Error("Could not turn off push alerts.");
          }
          if (!mounted.current) return;
          // Do not overwrite another account's newer consent on a shared device.
          if (readPreference(owner)) savePreference({ owner, enabled: false, endpoint: null, lastRepairAt: null });
          else if (ownSubscription) savePreference({ owner, enabled: false, endpoint: null, lastRepairAt: null });
          setWanted(false); setDeviceState("disabled");
          if (ownSubscription && sub) await sub.unsubscribe().catch(() => false);
          return;
        }
        if (!pushKey) throw new Error("Push alerts are not configured yet.");
        // Persist the user's choice before attempting registration; a temporary failure is repair, not opt-out.
        savePreference({ owner, enabled: true, endpoint: preference?.endpoint ?? null, lastRepairAt: null });
        setWanted(true);
        setDeviceState("repair");
        const registration = await activeRegistration();
        let sub = await registration.pushManager.getSubscription();
        if (!mounted.current) return;
        if (sub && (deviceState === "repair" || !matchesKey(sub, pushKey))) {
          await sub.unsubscribe(); sub = await registration.pushManager.getSubscription();
          if (sub) throw new Error("Could not renew the previous registration. Please try again.");
        }
        sub ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(pushKey) });
        if (!mounted.current) return;
        await submitSubscription(sub, owner, false);
        if (!mounted.current) return;
        savePreference({ owner, enabled: true, endpoint: sub.endpoint, lastRepairAt: null });
        verifiedDevice.current = { endpoint: sub.endpoint, key: pushKey, at: Date.now() };
        setDeviceState("enabled");
        setTestMessage("Device registered. Send a test to verify delivery.");
      });
    } catch (e) { setPushError(e instanceof Error ? e.message : "Could not change push alerts."); }
    finally { busyRef.current = false; setBusy(null); }
  };
  const testPush = async () => {
    if (busyRef.current) return;
    verifyGate.current.invalidate(); checkingDevice.current = null;
    busyRef.current = true; setBusy("test"); setPushError(""); setTestMessage("");
    try {
      const registration = await navigator.serviceWorker.getRegistration("/");
      const sub = await registration?.pushManager.getSubscription();
      if (!sub || Notification.permission !== "granted") throw new Error("Enable push alerts on this device first.");
      const response = await fetch("/api/notifications/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
      const result = await response.json().catch(() => null);
      if (response.status === 410) {
        verifiedDevice.current = null;
        setDeviceState("repair");
        await sub.unsubscribe().catch(() => false);
      }
      if (!response.ok || response.redirected || !result?.message) throw new Error(result?.message || "Could not send a test notification.");
      setTestMessage(result?.message || "Test accepted by the push service. Check your device.");
    } catch (e) { setPushError(e instanceof Error ? e.message : "Could not send a test notification."); }
    finally { busyRef.current = false; setBusy(null); }
  };
  const unread = items.filter(item => !seen.includes(item.id)).length;
  const pushWarning = deviceState !== "checking" && deviceState !== "recovering" && deviceState !== "enabled";
  const canEnable = !!pushKey && (deviceState === "disabled" || deviceState === "repair");
  const statusText = deviceState === "checking" ? "Checking this device…" : deviceState === "recovering" ? "Reconnecting push alerts…" : deviceState === "enabled" ? "Push alerts enabled on this device" :
    deviceState === "blocked" ? "Notifications blocked — allow them in your browser’s site settings." :
    deviceState === "unsupported" ? "This browser cannot receive push alerts. On iPhone or iPad, add Calacot to the Home Screen and open it there." :
    !pushKey ? "Push alerts are not configured. Contact an administrator." :
    deviceState === "unverified" ? "Could not verify this device right now. Your alert setting has not been changed." :
    deviceState === "repair" ? (wanted ? "Alerts are still requested, but this device needs to reconnect." : "This device is not connected to push alerts. Connect to receive them.") :
    "Push alerts are off. Enable them to receive important updates when Calacot is closed.";
  return <div className="relative" ref={panel}>
    <button type="button" aria-label={`Notifications${unread ? `, ${unread} unread` : ""}${pushWarning ? ", push alerts need attention on this device" : ""}`} title={pushWarning ? "Push alerts need attention" : "Notifications"} aria-expanded={open} onClick={() => { setOpen(!open); if (!open) { void syncDevice(); void refresh(); } }} className="relative inline-flex size-9 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <Bell className="size-4" />{pushWarning && <span aria-hidden="true" className="absolute -bottom-0.5 -left-0.5 rounded-full bg-background p-0.5"><AlertTriangle className="size-3 text-destructive" /></span>}{unread > 0 && <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-xs leading-none font-bold text-primary-foreground">{unread > 99 ? "99+" : unread}</span>}
    </button>
    {/* Phones: a sheet pinned under the header, inset from both screen edges. Larger screens: a dropdown under the bell. */}
    {open && <div role="dialog" aria-label="Notifications" className="fixed inset-x-3 top-16 z-50 flex max-h-[calc(100dvh-5rem)] flex-col overflow-hidden rounded-xl border border-card-edge bg-brand-white text-foreground shadow-(--elevation-3) dark:bg-popover dark:text-popover-foreground sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-2 sm:max-h-[32rem] sm:w-96">
      <div className="flex items-center justify-between gap-3 border-b border-card-edge bg-brand-primary-50 px-4 py-3 dark:bg-brand-primary-950/40">
        <div className="min-w-0"><p className="font-semibold">Notifications</p><p className="text-xs text-muted-foreground">{error ? "Couldn’t refresh" : unread ? `${unread} unread` : "You’re all caught up"}</p></div>
        <button type="button" onClick={() => mark(items.map(item => item.id))} disabled={!unread} className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-brand-primary-100 hover:text-foreground disabled:pointer-events-none dark:hover:bg-accent disabled:opacity-50"><CheckCheck className="size-4" aria-hidden="true" /> Mark all read</button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {error && items.length === 0 ? <div role="status" className="flex flex-col items-center gap-3 p-6 text-center text-sm text-muted-foreground"><p>Notifications couldn’t be loaded.</p><button type="button" onClick={() => void refresh()} className="min-h-9 rounded-md border border-card-edge px-3 text-foreground hover:bg-brand-primary-100 dark:hover:bg-accent">Try again</button></div>
          : items.length === 0 ? <p className="p-6 text-center text-sm text-muted-foreground">No recent notifications.</p>
          : <ul>{items.map(item => <li key={item.id} className={`border-b border-card-edge last:border-0 ${seen.includes(item.id) ? "" : "bg-brand-primary-50/60 dark:bg-brand-primary-950/30"}`}><Link href={item.href} onClick={() => { void mark([item.id]); setOpen(false); }} className="flex min-h-14 gap-3 px-4 py-3 hover:bg-brand-primary-100/60 focus-visible:bg-brand-primary-100/60 focus-visible:outline-none dark:hover:bg-accent dark:focus-visible:bg-accent">
              <span aria-hidden="true" className={`mt-1.5 size-2 shrink-0 rounded-full ${seen.includes(item.id) ? "bg-transparent" : "bg-primary"}`} />
              <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{item.title}{!seen.includes(item.id) && <span className="sr-only"> (unread)</span>}</span><span className="block text-xs break-words text-muted-foreground">{item.description}</span><time className="mt-1 block text-xs text-muted-foreground" dateTime={item.at} title={new Date(item.at).toLocaleString()}>{ago(item.at)}</time></span>
            </Link></li>)}</ul>}
      </div>
      <div className="shrink-0 border-t border-card-edge px-4 py-3 space-y-2">
        <div className="flex items-start gap-2">
          {pushWarning ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" /> : <BellRing className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
          <p role="status" className="text-xs text-foreground">{statusText}</p>
        </div>
        {canEnable && <Button type="button" size="sm" fullWidth loading={busy === "toggle"} disabled={busy !== null} onClick={() => void togglePush(true)}>{deviceState === "repair" ? "Reconnect alerts" : "Enable push alerts"}</Button>}
        {deviceState === "enabled" && <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" loading={busy === "test"} disabled={busy !== null} onClick={() => void testPush()}>Send test notification</Button>
          <Button type="button" size="sm" variant="ghost" loading={busy === "toggle"} disabled={busy !== null} onClick={() => void togglePush(false)}>Turn off</Button>
        </div>}
        {wanted && deviceState !== "enabled" && deviceState !== "disabled" && <Button type="button" size="sm" variant="ghost" loading={busy === "toggle"} disabled={busy !== null} onClick={() => void togglePush(false)}>Turn off alerts</Button>}
        {(deviceState === "blocked" || deviceState === "unverified") && <Button type="button" size="sm" variant="outline" onClick={() => void syncDevice(true)}>Check again</Button>}
        {pushError && <p role="alert" className="text-xs text-destructive">{pushError}</p>}
        {testMessage && <p role="status" className="text-xs text-muted-foreground">{testMessage}</p>}
      </div>
    </div>}
  </div>;
}

/** "Just now", "5 min ago", "3 hr ago", "2 days ago". */
function ago(at: string) {
  const seconds = Math.round((Date.parse(at) - Date.now()) / 1000);
  if (Number.isNaN(seconds)) return "";
  if (seconds > -60) return "Just now";
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });
  for (const [unit, size] of [["minute", 60], ["hour", 3600], ["day", 86400]] as const) {
    const next = unit === "minute" ? 3600 : unit === "hour" ? 86400 : Infinity;
    if (-seconds < next) return rtf.format(Math.round(seconds / size), unit);
  }
  return "";
}

