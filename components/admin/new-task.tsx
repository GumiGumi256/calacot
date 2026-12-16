"use client";

import { useActionState, useState } from "react";
import { useRouter } from "next/navigation";
import { PlusIcon } from "lucide-react";
import { createProjectTask } from "@/lib/projects/actions";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { notify } from "@/components/feedback/notify";

type Option = { id: string; name: string };

/** "New task" page action: picks an open project, then creates the task with the same action as the project page. */
export function NewTask({ projects, staff, defaultProjectId = "" }: { projects: Option[]; staff: Option[]; defaultProjectId?: string }) {
  const [open, setOpen] = useState(false);
  const [formKey, setFormKey] = useState(0);
  return (
    <>
      <Button type="button" onClick={() => { setFormKey((k) => k + 1); setOpen(true); }}>
        <PlusIcon /> New task
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>New task</SheetTitle>
            <SheetDescription>Add a task to an open project and, if you like, assign it to someone.</SheetDescription>
          </SheetHeader>
          <div className="px-4 pb-6">
            {projects.length ? (
              <TaskForm key={formKey} projects={projects} staff={staff} defaultProjectId={defaultProjectId} onDone={() => setOpen(false)} />
            ) : (
              <p className="text-sm text-muted-foreground">There are no open projects. Tasks can be added to planned, active or on-hold projects.</p>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

function TaskForm({ projects, staff, defaultProjectId, onDone }: { projects: Option[]; staff: Option[]; defaultProjectId: string; onDone: () => void }) {
  const router = useRouter();
  // One id per opened form: a repeated submit of the same task is recognised by the server, not duplicated.
  const [taskId] = useState(() => crypto.randomUUID());
  const [state, action, pending] = useActionState(async (previous: { ok: boolean; message: string }, data: FormData) => {
    const result = await createProjectTask(previous, data);
    if (result.ok) {
      notify.success("Task created");
      onDone();
      router.refresh();
    }
    return result;
  }, { ok: false, message: "" });
  const initialProject = projects.some((p) => p.id === defaultProjectId) ? defaultProjectId : "";

  return (
    <form action={action} className="flex flex-col gap-4">
      <input type="hidden" name="taskId" value={taskId} />
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="new-task-project">Project</FieldLabel>
          <NativeSelect id="new-task-project" name="projectId" defaultValue={initialProject} required>
            <option value="" disabled>Select a project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </NativeSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor="new-task-title">Task title</FieldLabel>
          <Input id="new-task-title" name="title" required maxLength={200} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="new-task-priority">Priority</FieldLabel>
            <NativeSelect id="new-task-priority" name="priority" defaultValue="normal">
              {["low", "normal", "high", "urgent"].map((v) => <option key={v} value={v}>{v[0].toUpperCase() + v.slice(1)}</option>)}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor="new-task-due">Due date</FieldLabel>
            <Input id="new-task-due" name="dueDate" type="date" />
          </Field>
          <Field>
            <FieldLabel htmlFor="new-task-assignee">Assigned employee</FieldLabel>
            <NativeSelect id="new-task-assignee" name="assigneeId" defaultValue="">
              <option value="">Unassigned</option>
              {staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor="new-task-mandatory">Closure requirement</FieldLabel>
            <NativeSelect id="new-task-mandatory" name="mandatory" defaultValue="true" aria-describedby="new-task-mandatory-hint">
              <option value="true">Required</option>
              <option value="false">Optional</option>
            </NativeSelect>
          </Field>
        </div>
        <FieldDescription id="new-task-mandatory-hint" className="-mt-2">Required tasks must be completed or cancelled before the project can be closed without an exception.</FieldDescription>
      </FieldGroup>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {!state.ok && state.message && <p role="alert" className="mr-auto text-sm text-destructive-text">{state.message}</p>}
        <Button type="button" variant="outline" disabled={pending} onClick={onDone}>Cancel</Button>
        <Button type="submit" loading={pending}>{pending ? "Saving…" : "Create task"}</Button>
      </div>
    </form>
  );
}
