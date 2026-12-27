"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bell, BellRing, CheckCheck, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CLOSED_REFRESH_MS, OPEN_REFRESH_MS, FOCUS_REFRESH_MS, DEVICE_VERIFY_MS, NOTIFICATIONS_CHANGED, refreshDue, subscriptionVerification, createVerificationGate } from "@/lib/admin/notification-client";

type Item = { id: string; at: string; title: string; description: string; href: string };
type DeviceState = "checking" | "enabled" | "disabled" | "blocked" | "unsupported" | "repair" | "unverified";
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


export function NotificationBell() {
  const [items, setItems] = useState<Item[]>([]);
  const [seen, setSeen] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  // Known at build time, so push setup does not depend on the feed request succeeding.
  const [pushKey, setPushKey] = useState<string | null>(process.env.NEXT_PUBLIC_WEB_PUSH_KEY || null);
  const [deviceState, setDeviceState] = useState<DeviceState>("checking");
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
    const current = () => !busyRef.current && verifyGate.current.current(token);
    const update = (state: DeviceState) => { if (current()) setDeviceState(state); };
    try {
      if (!pushSupported()) { update("unsupported"); return; }
      if (Notification.permission === "denied") { verifiedDevice.current = null; update("blocked"); return; }
      if (Notification.permission !== "granted") { verifiedDevice.current = null; update("disabled"); return; }
      const registration = await navigator.serviceWorker.getRegistration("/");
      const sub = await registration?.pushManager.getSubscription();
      if (!current()) return;
      if (registration && !registration.active && (registration.installing || registration.waiting)) { update("unverified"); return; }
      if (!sub) { verifiedDevice.current = null; update("disabled"); return; }
      if (pushKey && !matchesKey(sub, pushKey)) { verifiedDevice.current = null; update("repair"); return; }
      const verified = verifiedDevice.current;
      if (!force && verified?.endpoint === sub.endpoint && verified.key === pushKey && Date.now() - verified.at < DEVICE_VERIFY_MS) {
        update("enabled"); return;
      }
      const response = await fetch("/api/notifications/subscription", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
      const result = await subscriptionVerification(response);
      if (!current()) return;
      verifiedDevice.current = result === "enabled" ? { endpoint: sub.endpoint, key: pushKey, at: Date.now() } : null;
      update(result);
    } catch { if (current()) verifiedDevice.current = null; update("unverified"); }
    finally { if (checkingDevice.current === token) checkingDevice.current = null; }
  }, [pushKey]);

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
    return () => {
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
      navigator.serviceWorker?.removeEventListener("message", pushed);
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
  const togglePush = async () => {
    if (busyRef.current) return;
    verifyGate.current.invalidate(); checkingDevice.current = null; verifiedDevice.current = null;
    busyRef.current = true; setBusy("toggle"); setPushError(""); setTestMessage("");
    try {
      if (!pushSupported()) throw new Error("Push alerts are not supported in this browser.");
      const isEnabled = deviceState === "enabled";
      if (!isEnabled && !pushKey) throw new Error("Push alerts are not configured yet.");
      if (!isEnabled && await Notification.requestPermission() !== "granted") {
        setDeviceState(Notification.permission === "denied" ? "blocked" : "disabled");
        throw new Error("Allow notifications in your browser settings to enable alerts.");
      }
      if (!isEnabled) await navigator.serviceWorker.register("/notification-worker.js");
      // A subscription needs an active worker; fail visibly rather than staying busy forever.
      const registration = await new Promise<ServiceWorkerRegistration>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error("The notification worker is not ready. Please try again.")), 15000);
        navigator.serviceWorker.ready.then(value => { window.clearTimeout(timer); resolve(value); }, error => { window.clearTimeout(timer); reject(error); });
      });
      let sub = await registration.pushManager.getSubscription();
      if (isEnabled) {
        if (!sub) { setDeviceState("disabled"); return; }
        const response = await fetch("/api/notifications/subscription", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
        if (response.status !== 204 || response.redirected) throw new Error("Could not turn off push alerts.");
        await sub.unsubscribe(); setDeviceState("disabled"); return;
      }
      if (!pushKey) throw new Error("Push alerts are not configured yet.");
      if (sub && (deviceState === "repair" || !matchesKey(sub, pushKey))) { await sub.unsubscribe(); sub = null; }
      sub ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(pushKey) });
      const response = await fetch("/api/notifications/subscription", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub.toJSON()) });
      if (response.status !== 204 || response.redirected) throw new Error("Could not save this device. Please try again.");
      verifiedDevice.current = { endpoint: sub.endpoint, key: pushKey, at: Date.now() };
      setDeviceState("enabled");
      setTestMessage("Device registered. Send a test to verify delivery.");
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
  const pushWarning = deviceState !== "checking" && deviceState !== "enabled";
  const canEnable = !!pushKey && (deviceState === "disabled" || deviceState === "repair");
  const statusText = deviceState === "checking" ? "Checking this device…" : deviceState === "enabled" ? "Push alerts enabled on this device" :
    deviceState === "blocked" ? "Notifications blocked — allow them in your browser’s site settings." :
    deviceState === "unsupported" ? "This browser cannot receive push alerts. On iPhone or iPad, add Calacot to the Home Screen and open it there." :
    !pushKey ? "Push alerts are not configured. Contact an administrator." :
    deviceState === "unverified" ? "Could not verify this device right now. Your alert setting has not been changed." :
    deviceState === "repair" ? "This device registration needs repair. Reconnect to receive alerts." :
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
        {canEnable && <Button type="button" size="sm" fullWidth loading={busy === "toggle"} disabled={busy !== null} onClick={() => void togglePush()}>{deviceState === "repair" ? "Reconnect alerts" : "Enable push alerts"}</Button>}
        {deviceState === "enabled" && <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" loading={busy === "test"} disabled={busy !== null} onClick={() => void testPush()}>Send test notification</Button>
          <Button type="button" size="sm" variant="ghost" loading={busy === "toggle"} disabled={busy !== null} onClick={() => void togglePush()}>Turn off</Button>
        </div>}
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
