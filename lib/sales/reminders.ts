/**
 * Payment reminder schedule and wording. Pure functions: the database decides when a reminder is due
 * (drizzle-current/0034_payment_reminders.sql); this module formats it and reads the settings.
 */

export type ReminderSettings = { enabled: boolean; offsets: number[]; repeatDays: number };

/**
 * PAYMENT_REMINDERS_ENABLED=true switches reminders on. PAYMENT_REMINDER_DAYS lists the days relative to
 * the due date (negative = before), default "-3,0,7,14". PAYMENT_REMINDER_REPEAT_DAYS repeats after the
 * last of them while unpaid, default 30; 0 stops after the last.
 */
export function reminderSettings(env: Record<string, string | undefined> = process.env): ReminderSettings {
  const offsets = (env.PAYMENT_REMINDER_DAYS || "-3,0,7,14")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => /^-?\d{1,3}$/.test(v))
    .map(Number)
    .filter((n) => n >= -60 && n <= 365);
  const repeat = Number(env.PAYMENT_REMINDER_REPEAT_DAYS ?? "30");
  return {
    enabled: env.PAYMENT_REMINDERS_ENABLED === "true" && offsets.length > 0,
    offsets: [...new Set(offsets)].sort((a, b) => a - b),
    repeatDays: Number.isInteger(repeat) && repeat >= 0 && repeat <= 365 ? repeat : 30,
  };
}

/** The next date a reminder would be sent for an invoice, or null (mirrors sales_reminder_stage). */
export function nextReminderDate(dueOn: string, today: string, settings: Pick<ReminderSettings, "offsets" | "repeatDays">): string | null {
  const day = 86_400_000;
  const due = Date.parse(`${dueOn}T00:00:00Z`);
  const now = Date.parse(`${today}T00:00:00Z`);
  const late = Math.round((now - due) / day);
  const upcoming = settings.offsets.filter((o) => o > late);
  let next: number | undefined = upcoming[0];
  const last = settings.offsets.at(-1);
  if (next === undefined && last !== undefined && settings.repeatDays > 0) {
    next = last + (Math.floor((late - last) / settings.repeatDays) + 1) * settings.repeatDays;
  }
  return next === undefined ? null : new Date(due + next * day).toISOString().slice(0, 10);
}

const money = (currency: string, value: string) => `${currency} ${Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const date = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

export type ReminderInput = {
  number: string; client: string; project: string; currency: string; total: string; balance: string;
  dueOn: string; daysLate: number; instructions: string; url: string;
};

/** Subject, plain text and template fields for one reminder, worded from how late the invoice is today. */
export function reminderContent(r: ReminderInput) {
  const status = r.daysLate < 0
    ? `is due on ${date(r.dueOn)}`
    : r.daysLate === 0
      ? "is due today"
      : `was due on ${date(r.dueOn)} and is ${r.daysLate} ${r.daysLate === 1 ? "day" : "days"} overdue`;
  const heading = r.daysLate > 0 ? "Payment overdue" : "Payment reminder";
  const message = `Dear ${r.client}, this is a reminder that invoice ${r.number}${r.project ? ` for ${r.project}` : ""} ${status}. `
    + `The amount still due is ${money(r.currency, r.balance)}. If you have already paid, thank you, and please send us the payment reference so we can match it.`;
  const details: Array<[string, string]> = [
    ["Invoice", r.number],
    ["Due date", date(r.dueOn)],
    ["Invoice total", money(r.currency, r.total)],
    ["Amount due", money(r.currency, r.balance)],
    ...(r.instructions.trim() ? [["How to pay", r.instructions.trim()] as [string, string]] : []),
  ];
  const subject = `${r.daysLate > 0 ? "Overdue" : "Reminder"}: invoice ${r.number} | Calacot`;
  const text = `${heading}\n\n${message}\n\n${details.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\nView or download the invoice: ${r.url}`;
  return { subject, text, heading, message, details };
}
