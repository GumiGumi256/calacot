import { SAFETY_CRON, shouldRun } from "../shared/due-gate.mjs";

// Use the existing minute tick for the three-hour safety run instead of spending
// another account-wide Cron Trigger (Free accounts have a shared trigger limit).
export async function notificationGate(controller, env) {
  const date = new Date(typeof controller?.scheduledTime === "number" ? controller.scheduledTime : Date.now());
  if (date.getUTCMinutes() === 17 && date.getUTCHours() % 3 === 0) {
    return shouldRun("push", { cron: SAFETY_CRON, scheduledTime: date.getTime() }, env);
  }
  return shouldRun("push", controller, env);
}

export default {
  async scheduled(controller, env) {
    const gate = await notificationGate(controller, env);
    if (!gate.run) return;
    if (env.NOTIFICATION_WORKER_URL !== "https://www.calacot.com/api/notifications/worker" || !env.NOTIFICATION_WORKER_SECRET || env.NOTIFICATION_WORKER_SECRET.length < 32) throw new Error("notification_scheduler_configuration_invalid");
    const response = await fetch(env.NOTIFICATION_WORKER_URL, { method: "POST", headers: { authorization: `Bearer ${env.NOTIFICATION_WORKER_SECRET}` }, redirect: "manual", signal: AbortSignal.timeout(55000) });
    if (!response.ok) throw new Error(`notification_worker_http_${response.status}`);
    const result = await response.json();
    console.info("notification_worker_completed", result);
  },
};
