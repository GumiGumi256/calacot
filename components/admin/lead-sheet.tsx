"use client";

import { useState, type ReactNode } from "react";
import { PanelRightOpenIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";

/** Opens one lead's details, update form and activity in a side panel, keeping the table rows compact. */
export function LeadSheet({ name, description, children }: { name: string; description: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)} aria-label={`Open lead ${name}`}>
        <PanelRightOpenIcon /> Open
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>{name}</SheetTitle>
            <SheetDescription>{description}</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-6 px-4 pb-6">{children}</div>
        </SheetContent>
      </Sheet>
    </>
  );
}
