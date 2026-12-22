import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { buildPushPayload, testPushPayload } from "../lib/admin/push-payload.ts";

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
let shown, opened, navigated, focused = false;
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
    openWindow: async url => { opened = url; },
  },
};
vm.runInNewContext(await readFile(new URL("../public/notification-worker.js", import.meta.url), "utf8"), context);
async function fire(name, event) {
  let task;
  handlers[name]({ ...event, waitUntil: work => { task = work; } });
  await task;
}
await fire("push", { data: { json: () => whatsapp } });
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
console.log("PASS: privacy-safe event labels, grouped alerts, safe destination, existing-tab navigation, external URL rejection and malformed payload fallback.");
