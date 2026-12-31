import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { buildPushPayload, testPushPayload } from "../lib/admin/push-payload.ts";
import { CLOSED_REFRESH_MS, OPEN_REFRESH_MS, FOCUS_REFRESH_MS, refreshDue, subscriptionVerification, createVerificationGate, NOTIFICATIONS_CHANGED, SUBSCRIPTION_MISSING, SUBSCRIPTION_CONFLICT, parsePushPreference, missingPushState, canRepairPush, REPAIR_RETRY_MS } from "../lib/admin/notification-client.ts";

// Closed bells allow Neon to suspend, hidden tabs never poll. Opening/push can refresh immediately.
assert.ok(CLOSED_REFRESH_MS > 5 * 60_000);
assert.equal(refreshDue(false, null, 1000, 0), false);
assert.equal(refreshDue(false, 0, CLOSED_REFRESH_MS * 2, CLOSED_REFRESH_MS), false);
assert.equal(refreshDue(true, null, 1000, CLOSED_REFRESH_MS), true);
assert.equal(refreshDue(true, 0, CLOSED_REFRESH_MS - 1, CLOSED_REFRESH_MS), false);
assert.equal(refreshDue(true, 0, CLOSED_REFRESH_MS, CLOSED_REFRESH_MS), true);
assert.equal(refreshDue(true, 0, OPEN_REFRESH_MS, OPEN_REFRESH_MS), true);
assert.equal(refreshDue(true, 0, FOCUS_REFRESH_MS - 1, FOCUS_REFRESH_MS), false);
assert.equal(refreshDue(true, 1000, 1000, 0), true);
// A temporary 404 from auth/Clerk is not the same as an explicitly absent DB registration.
assert.equal(await subscriptionVerification(new Response(null, { status: 204 })), "enabled");
assert.equal(await subscriptionVerification(Response.json({ code: SUBSCRIPTION_MISSING }, { status: 404 })), "repair");
assert.equal(await subscriptionVerification(new Response("Not Found", { status: 404 })), "unverified");
assert.equal(await subscriptionVerification(Response.json({ code: SUBSCRIPTION_CONFLICT }, { status: 409 })), "conflict");
assert.equal(await subscriptionVerification(new Response(null, { status: 409 })), "unverified");
assert.equal(await subscriptionVerification(Response.json({ code: "not_found" }, { status: 404 })), "unverified");
assert.equal(await subscriptionVerification(new Response(null, { status: 503 })), "unverified");
assert.equal(await subscriptionVerification(new Response("Sign in", { status: 200 })), "unverified");
const gate = createVerificationGate();
const old = gate.begin(); gate.invalidate();
assert.equal(gate.current(old), false);
const fresh = gate.begin(); assert.equal(gate.current(fresh), true);
assert.equal(gate.current(old), false);

// Durable consent is independent of temporarily absent browser storage/permission/subscriptions.
const owner = "org_a/user_a";
const enabled = { owner, enabled: true, endpoint: "https://fcm.googleapis.com/fcm/send/example", lastRepairAt: null };
const off = { ...enabled, enabled: false, endpoint: null };
assert.deepEqual(parsePushPreference(JSON.stringify(enabled), owner), enabled);
assert.equal(parsePushPreference(JSON.stringify(enabled), "org_a/user_b"), null);
assert.equal(parsePushPreference(JSON.stringify(enabled), "org_b/user_a"), null);
assert.equal(parsePushPreference("broken JSON", owner), null);
assert.equal(parsePushPreference(JSON.stringify({ ...enabled, enabled: "true" }), owner), null);
assert.equal(missingPushState(enabled, "granted"), "repair");
assert.equal(missingPushState(enabled, "default"), "repair");
assert.equal(missingPushState(enabled, "denied"), "blocked");
assert.equal(missingPushState(null, "granted"), "repair");
assert.equal(missingPushState(null, "default"), "disabled");
assert.equal(missingPushState(off, "granted"), "disabled");
assert.equal(canRepairPush(enabled, "granted", 1000), true);
assert.equal(canRepairPush(enabled, "granted", 1000, enabled.endpoint), true);
assert.equal(canRepairPush(enabled, "granted", 1000, "https://fcm.googleapis.com/changed"), false);
assert.equal(canRepairPush(enabled, "default", 1000), false);
assert.equal(canRepairPush(enabled, "denied", 1000), false);
assert.equal(canRepairPush(off, "granted", 1000), false);
assert.equal(canRepairPush(null, "granted", 1000), false);
assert.equal(canRepairPush(parsePushPreference(JSON.stringify(enabled), "org_a/user_b"), "granted", 1000), false);
assert.equal(canRepairPush({ ...enabled, lastRepairAt: 500 }, "granted", 500 + REPAIR_RETRY_MS - 1), false);
assert.equal(canRepairPush({ ...enabled, lastRepairAt: 500 }, "granted", 500 + REPAIR_RETRY_MS), true);


const whatsapp = buildPushPayload([{ id: "whatsapp:private-message-id", title: "Customer Jane: confidential text" }]);
assert.equal(whatsapp.title, "New WhatsApp message");
assert.equal(whatsapp.url, "/admin/customer-care");
assert.doesNotMatch(JSON.stringify(whatsapp), /private-message-id|Jane|confidential/);
const grouped = buildPushPayload([
  { id: "whatsapp:1", title: "New WhatsApp message" },
  { id: "payment:2", title: "Payment confirmed" },
  { id: "whatsapp:3", title: "New WhatsApp message" },
]);
assert.equal(grouped.title, "3 new Calacot updates");
assert.match(grouped.body, /New WhatsApp message.*Payment confirmed/);
assert.equal(grouped.url, "/admin/dashboard");
assert.equal(buildPushPayload([{ id: "reminder:invoice-overdue:private", title: "Private invoice" }]).title, "Invoice overdue");
assert.equal(buildPushPayload([{ id: "constructor:unsafe", title: "secret" }]).url, "/admin/dashboard");
assert.equal(testPushPayload.url, "/admin/dashboard");

const handlers = {};
let shown, opened, navigated, focused = false, refreshMessage, claimed = false;
let windows = [];
const context = {
  URL,
  self: {
    location: { origin: "https://www.calacot.com" },
    addEventListener: (name, handler) => { handlers[name] = handler; },
    registration: { showNotification: async (title, options) => { shown = { title, options }; } },
  },
  clients: {
    matchAll: async () => windows,
    claim: async () => { claimed = true; },
    openWindow: async url => { opened = url; },
  },
};
vm.runInNewContext(await readFile(new URL("../public/notification-worker.js", import.meta.url), "utf8"), context);
async function fire(name, event) {
  let task;
  handlers[name]({ ...event, waitUntil: work => { task = work; } });
  await task;
}
await fire("activate", {});
assert.equal(claimed, true);
windows = [{ postMessage: message => { refreshMessage = message; } }];
await fire("push", { data: { json: () => whatsapp } });
assert.equal(refreshMessage.type, NOTIFICATIONS_CHANGED);
assert.equal(Object.keys(refreshMessage).length, 1);
assert.equal(shown.title, "New WhatsApp message");
assert.equal(shown.options.data.url, "/admin/customer-care");
windows = [{ url: "https://www.calacot.com/admin/dashboard", navigate: async url => { navigated = url; return { focus: async () => { focused = true; } }; } }];
await fire("notificationclick", { notification: { data: shown.options.data, close() {} } });
assert.equal(navigated, "https://www.calacot.com/admin/customer-care");
assert.equal(focused, true);
windows = [];
await fire("notificationclick", { notification: { data: { url: "https://evil.example" }, close() {} } });
assert.equal(opened, "https://www.calacot.com/admin/dashboard");
await fire("push", { data: { json: () => { throw new Error("invalid"); } } });
assert.equal(shown.title, "Calacot");
console.log("PASS: durable account-scoped opt-in, explicit opt-out, bounded automatic repair, visibility-aware polling, stale check guard, explicit missing registration vs transient errors, push refresh, privacy-safe labels, safe navigation and invalid payload fallback.");

