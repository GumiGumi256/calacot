"use client";
import { RouteError } from "@/components/feedback/route-error";

export default function RecurringInvoicesError({ unstable_retry }: { error: Error & { digest?: string }; unstable_retry: () => void }) {
  return <RouteError title="Recurring invoices" retry={unstable_retry} />;
}
