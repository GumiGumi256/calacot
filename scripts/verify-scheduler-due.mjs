// Wake-only-when-due scheduling: the scheduler gate (deployment/shared/due-gate.mjs) and the app's
// KV publisher (lib/background/due.ts). No network, no database.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { SAFETY_CRON, shouldRun } from "../deployment/shared/due-gate.mjs";
import { notificationGate } from "../deployment/notification-scheduler/worker.mjs";

const minute = Date.UTC(2026, 11, 12, 10, 7), topOfHour = Date.UTC(2026, 11, 12, 10, 0);
const tick = (scheduledTime, cron = "* * * * *") => ({ cron, scheduledTime });
const kv = (value) => ({ SCHEDULER_STATE: { get: async (key) => { kv.lastKey = key; return value; } } });

// Idle queues are skipped; due work runs; future work waits.
assert.deepEqual(await shouldRun("sales", tick(minute), kv("none")), { run: false, reason: "idle" });
assert.equal(kv.lastKey, "due:sales");
assert.equal((await shouldRun("care", tick(minute), kv(String(minute - 60_000)))).run, true);
assert.equal((await shouldRun("care", tick(minute), kv(String(minute)))).run, true);
assert.deepEqual(await shouldRun("care", tick(minute), kv(String(minute + 60_000))), { run: false, reason: "not_yet" });
// The safety run always calls the app, even when KV says idle.
assert.deepEqual(await shouldRun("push", tick(minute, SAFETY_CRON), kv("none")), { run: true, reason: "safety" });
// Unknown state falls back to the hourly run.
for (const env of [kv(null), kv("garbage"), {}, { SCHEDULER_STATE: { get: async () => { throw new Error("kv down"); } } }]) {
  assert.equal((await shouldRun("sales", tick(minute), env)).run, false);
  assert.equal((await shouldRun("sales", tick(topOfHour), env)).run, true);
}

// Notification safety runs on the same minute tick, including when KV says idle.
assert.deepEqual(await notificationGate(tick(Date.UTC(2026, 11, 12, 12, 17)), kv("none")), { run: true, reason: "safety" });
assert.deepEqual(await notificationGate(tick(Date.UTC(2026, 11, 12, 12, 18)), kv("none")), { run: false, reason: "idle" });
assert.deepEqual(await notificationGate(tick(Date.UTC(2026, 11, 12, 13, 17)), kv("none")), { run: false, reason: "idle" });

// Care and sales use two crons. Notifications use one.
const { readFile } = await import("node:fs/promises");
for (const name of ["customer-care", "sales", "notification"]) {
  const config = await readFile(`deployment/${name}-scheduler/wrangler.jsonc`, "utf8");
  assert.ok(config.includes('"* * * * *"'), `${name} scheduler is missing the minute cron`);
  if (name === "notification") assert.ok(!config.includes(`"${SAFETY_CRON}"`), "notification should use its single minute tick");
  else assert.ok(config.includes(`"${SAFETY_CRON}"`), `${name} scheduler is missing the safety cron`);
  assert.ok(config.includes('"binding": "SCHEDULER_STATE"'), `${name} scheduler is missing the KV binding`);
}

// Publisher: writes only on change, never throws, no-op without configuration.
await mkdir("tmp/scheduler-due-test", { recursive: true });
await build({
  entryPoints: ["lib/background/due.ts"], outfile: "tmp/scheduler-due-test/due.cjs",
  bundle: true, platform: "node", format: "cjs", packages: "external",
  plugins: [{ name: "no-server-only", setup(b) {
    b.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "test" }));
    b.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: "" }));
  } }],
});
const { dueValue, publishDue } = createRequire(import.meta.url)("../tmp/scheduler-due-test/due.cjs");

assert.equal(dueValue(null), "none");
assert.equal(dueValue(new Date(minute)), String(minute));
assert.equal(dueValue(new Date(minute + 1)), String(minute + 60_000));

const calls = [];
const fakeKv = (stored, putStatus = 200) => async (url, options = {}) => {
  calls.push({ url, method: options.method ?? "GET", body: options.body, auth: options.headers?.authorization });
  if ((options.method ?? "GET") === "GET")
    return stored === null ? new Response("not found", { status: 404 }) : new Response(stored);
  return new Response("{}", { status: putStatus });
};

delete process.env.CLOUDFLARE_ACCOUNT_ID;
await publishDue("sales", null, fakeKv("x"));
assert.equal(calls.length, 0, "unconfigured publisher must not call Cloudflare");

process.env.CLOUDFLARE_ACCOUNT_ID = "a".repeat(32);
process.env.SCHEDULER_KV_NAMESPACE_ID = "b".repeat(32);
process.env.SCHEDULER_KV_API_TOKEN = "t".repeat(40);
const key = `https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/storage/kv/namespaces/${"b".repeat(32)}/values/due%3Asales`;

calls.length = 0;
await publishDue("sales", null, fakeKv("none"));
assert.deepEqual(calls.map((c) => c.method), ["GET"], "unchanged value must not be rewritten");
assert.equal(calls[0].url, key);
assert.equal(calls[0].auth, `Bearer ${"t".repeat(40)}`);

calls.length = 0;
await publishDue("sales", new Date(minute), fakeKv(null));
assert.deepEqual(calls.map((c) => [c.method, c.body]), [["GET", undefined], ["PUT", String(minute)]]);

calls.length = 0;
const errors = [];
const original = console.error;
console.error = (...args) => errors.push(args);
await publishDue("sales", null, fakeKv("1", 500));
await publishDue("sales", null, async () => { throw new Error("network down"); });
console.error = original;
assert.equal(errors.length, 2);
assert.equal(errors[0][0], "scheduler_due_publish_failed");

process.env.SCHEDULER_KV_NAMESPACE_ID = "not-an-id";
calls.length = 0;
await publishDue("sales", null, fakeKv("x"));
assert.equal(calls.length, 0, "malformed ids must not build a request");

console.log("scheduler due checks passed");
