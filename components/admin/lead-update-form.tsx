"use client";
import { useActionState } from "react";
import { updateLead } from "@/lib/admin/actions";
import { label, leadStatuses } from "@/lib/admin/options";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect } from "@/components/ui/native-select";

const divisions = ["estates", "architecture", "painting", "interiors", "tech"];

export function LeadUpdateForm({ id, status, notes, division, assignee, followUpOn, followUpNotes, staff }: { id: string; status: string; notes: string; division: string; assignee: string; followUpOn: string; followUpNotes: string; staff: {id: string; name: string}[] }) {
  const [state, action, pending] = useActionState(updateLead, { ok: false, message: "" });
  return (
    <form action={action} className="flex flex-col gap-4">
      <input type="hidden" name="id" value={id} />
      <FieldGroup>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor={`status-${id}`}>Status</FieldLabel>
            <NativeSelect id={`status-${id}`} name="status" defaultValue={status}>
              {leadStatuses.map((value) => <option key={value} value={value}>{label(value)}</option>)}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`division-${id}`}>Department</FieldLabel>
            <NativeSelect className="capitalize" id={`division-${id}`} name="division" defaultValue={division}>
              <option value="">Unspecified</option>
              {divisions.map((v) => <option key={v} value={v} className="capitalize">{v}</option>)}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`assignee-${id}`}>Assigned employee</FieldLabel>
            <NativeSelect id={`assignee-${id}`} name="assignedStaffId" defaultValue={assignee}>
              <option value="">Unassigned</option>
              {staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor={`followup-${id}`}>Next follow-up date</FieldLabel>
            <Input id={`followup-${id}`} name="followUpOn" type="date" defaultValue={followUpOn} aria-describedby={`followup-hint-${id}`} />
          </Field>
        </div>
        <FieldDescription id={`followup-hint-${id}`} className="-mt-2">Clear the date when the follow-up is complete, or enter a new date to reschedule.</FieldDescription>
        <Field>
          <FieldLabel htmlFor={`followup-notes-${id}`}>Next action / follow-up notes</FieldLabel>
          <Textarea id={`followup-notes-${id}`} name="followUpNotes" defaultValue={followUpNotes} maxLength={4000} />
        </Field>
        <Field>
          <FieldLabel htmlFor={`notes-${id}`}>Internal notes</FieldLabel>
          <Textarea id={`notes-${id}`} name="adminNotes" defaultValue={notes} maxLength={4000} />
        </Field>
      </FieldGroup>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {state.message && <p role="status" className={state.ok ? "mr-auto text-sm" : "mr-auto text-sm text-destructive-text"}>{state.message}</p>}
        <Button type="submit" loading={pending}>{pending ? "Saving…" : "Save changes"}</Button>
      </div>
    </form>
  );
}
