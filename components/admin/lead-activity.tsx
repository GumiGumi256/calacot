import { formatDateTime } from "@/lib/format";
import { label } from "@/lib/admin/options";

type Event = { action: string; actor: string; created_at: string; changes: Record<string, unknown> };
type Staff = { id: string; name: string; clerkUserId?: string };

const text = (v: unknown) => (v === null || v === undefined || v === "" ? "" : String(v));
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const statusName = (v: unknown) => capital(label(text(v)) || "none");

function actorName(actor: string, staff: Staff[]) {
  if (actor === "website") return "Website form";
  if (actor === "whatsapp-assistant") return "WhatsApp assistant";
  return staff.find((s) => s.clerkUserId === actor || s.id === actor)?.name ?? "A staff member";
}

/** Turns one stored activity event into a sentence and an optional detail line. */
function describe(e: Event, staff: Staff[]): { title: string; detail?: string } {
  const c = e.changes ?? {};
  const rating = c.temperature ? `Rated ${text(c.temperature)}${c.score !== undefined ? `, score ${text(c.score)}` : ""}` : undefined;
  const person = (id: unknown) => staff.find((s) => s.id === id)?.name ?? "an employee who has left";
  switch (e.action) {
    case "created":
      return { title: "Lead received", detail: c.source ? `From the ${label(text(c.source))} form` : undefined };
    case "lead.created":
      return { title: "Lead created from a WhatsApp conversation", detail: rating };
    case "lead.qualified":
      return { title: "Lead re-qualified from a WhatsApp conversation", detail: rating };
    case "status_changed":
      return { title: `Status changed from ${statusName(c.from)} to ${statusName(c.to)}` };
    case "assignment_changed":
      return { title: c.to ? `Assigned to ${person(c.to)}` : "Unassigned", detail: c.from ? `Previously ${person(c.from)}` : undefined };
    case "follow_up_changed":
      return { title: c.to ? `Follow-up set for ${text(c.to)}` : "Follow-up cleared", detail: text(c.notes) || undefined };
    case "details_changed":
      return { title: "Notes or department updated", detail: c.division ? `Department: ${capital(text(c.division))}` : undefined };
    case "converted":
      return { title: "Converted to a client" };
    default:
      return { title: capital(label(e.action.replaceAll(".", " "))) };
  }
}

export function LeadActivity({ events, staff }: { events: Event[]; staff: Staff[] }) {
  if (!events.length) return <p className="text-sm text-muted-foreground">No recorded activity.</p>;
  return (
    <ol className="flex flex-col gap-4 border-l pl-4">
      {events.map((event, index) => {
        const { title, detail } = describe(event, staff);
        return (
          <li key={`${event.created_at}-${index}`} className="relative text-sm">
            <span aria-hidden className="absolute top-1.5 -left-[1.3rem] size-2 rounded-full bg-muted-foreground/50" />
            <p className="font-medium">{title}</p>
            {detail && <p className="break-words">{detail}</p>}
            <p className="text-muted-foreground">{actorName(event.actor, staff)} · {formatDateTime(event.created_at)}</p>
          </li>
        );
      })}
    </ol>
  );
}
