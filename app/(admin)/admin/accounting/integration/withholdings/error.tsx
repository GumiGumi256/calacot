"use client";
import { RouteError } from "@/components/feedback/route-error";
export default function WithholdingError({ unstable_retry }: { error: Error & { digest?: string }; unstable_retry: () => void }) {
  return <RouteError title="Client withholding reconciliation" retry={unstable_retry} />;
}
