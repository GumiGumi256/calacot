// Category routes are safe to open after login, and never include private record identifiers.
const allowedPaths = new Set([
  "/admin/dashboard", "/admin/customer-care", "/admin/expenses", "/admin/deliveries",
  "/admin/payments", "/admin/leads", "/admin/tasks", "/admin/projects",
  "/admin/quotations", "/admin/invoices",
]);
function destination(value) {
  return typeof value === "string" && allowedPaths.has(value) ? value : "/admin/dashboard";
}
// This worker only displays notifications (no cache/fetch interception). Activate updates promptly.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(clients.claim()));
self.addEventListener("push", event => {
  let data = {};
  try { data = event.data?.json() || {}; } catch { /* Use a generic message. */ }
  const display = self.registration.showNotification(
    typeof data.title === "string" ? data.title.slice(0, 100) : "Calacot",
    {
      body: typeof data.body === "string" ? data.body.slice(0, 240) : "You have a new notification.",
      icon: "/calacot-logo.png",
      tag: typeof data.id === "string" ? data.id : "calacot-notification",
      renotify: true,
      data: { url: destination(data.url) },
    },
  );
  // Nudge foreground bells to refresh without shipping any private content to tabs.
  const refresh = clients.matchAll({ type: "window", includeUncontrolled: true }).then(windows => {
    for (const window of windows) window.postMessage({ type: "calacot:notifications-changed" });
  }).catch(() => {});
  event.waitUntil(Promise.all([display, refresh]));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = new URL(destination(event.notification.data?.url), self.location.origin).href;
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(async windows => {
    const existing = windows.find(window => new URL(window.url).origin === self.location.origin && new URL(window.url).pathname.startsWith("/admin/"));
    if (existing) {
      try { const navigated = await existing.navigate(url); if (navigated) { await navigated.focus(); return; } } catch { /* Open a new window. */ }
    }
    await clients.openWindow(url);
  }));
});
