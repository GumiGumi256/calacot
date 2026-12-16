import { RefreshStaff } from "@/components/admin/refresh-staff";
import { readLeads, type SearchParams } from "@/lib/admin/reads";import { LeadUpdateForm } from "@/components/admin/lead-update-form";import { LeadSheet } from "@/components/admin/lead-sheet";import { LeadActivity } from "@/components/admin/lead-activity";import { StatusBadge } from "@/components/ui/status-badge";import { Button, buttonVariants } from "@/components/ui/button";import { Fragment } from "react";import { LeadConversion } from "@/components/admin/lead-conversion";import Link from "next/link";import { label, leadStatuses, leadTypes } from "@/lib/admin/options";import { FilterBar, Pager, fmtDate } from "@/components/admin/list-controls";import { Badge } from "@/components/ui/badge";import { NativeSelect } from "@/components/ui/native-select";
import { PageHeader } from "@/components/layout/page-header";
import { PageContainer } from "@/components/layout/page-container";
import { Card, CardContent } from "@/components/ui/card";import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const cap = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const data = await readLeads(await searchParams);
  const counts = Object.fromEntries(data.stats.map((s) => [s.status, s.count]));
  return (
    <PageContainer>
      <PageHeader
        title="Leads"
        description="Enquiries from the scheduling, project and contact forms."
      />
      <Card>
        <CardContent className="flex flex-col gap-4">
          {data.canRefreshStaff && <RefreshStaff />}
          <div className="flex flex-wrap gap-2">
            {leadStatuses.map((s) => (
              <Badge key={s} variant="secondary" className="capitalize">
                {label(s)}: {counts[s] ?? 0}
              </Badge>
            ))}
          </div>
          <FilterBar
            reset="?"
            values={data.filters}
            fields={[
              { name: "search", label: "Search", type: "search" },
              { name: "status", label: "Status", type: "select", options: leadStatuses },
              { name: "type", label: "Source", type: "select", options: leadTypes },
              { name: "division", label: "Department", type: "select", options: ["estates", "architecture", "painting", "interiors", "tech"] },
              { name: "followUp", label: "Follow-up date", type: "date" },
            ]}
          />
          <form method="get" className="flex flex-wrap items-end gap-2"><label htmlFor="assignee-filter">Assigned employee</label><NativeSelect id="assignee-filter" name="assignee" defaultValue={data.filters.assignee}><option value="">All</option><option value="unassigned">Unassigned</option>{data.staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</NativeSelect><Button type="submit" variant="outline">Filter</Button></form>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>Service</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead>Received</TableHead>
                  <TableHead><span className="sr-only">Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.rows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={8} className="text-center">
                      No leads match these filters.
                    </TableCell>
                  </TableRow>
                )}
                {data.rows.map((l) => {
                  const owner = data.staff.find((s) => s.id === l.assigned_staff_id)?.name ?? (l.assigned_staff_id ? "Unavailable employee" : "Unassigned");
                  const details: [string, string][] = [
                    ["Email", l.email ?? ""],
                    ["Phone", l.phone],
                    ["Service", cap(l.service)],
                    ["Source", cap(label(l.type))],
                    ["Department", cap(l.division ?? "")],
                    ["Received", fmtDate(l.created_at)],
                    ["Preferred", l.preferred_date ? `${fmtDate(l.preferred_date)} ${l.preferred_time ?? ""}`.trim() : ""],
                    ["Location", l.project_location ?? ""],
                    ["Budget", l.estimated_budget ?? ""],
                    ["Timeline", l.timeline ?? ""],
                  ];
                  return (
                    <TableRow key={l.id}>
                      <TableCell className="font-medium">
                        <div>{l.full_name}</div>
                        {l.source === "whatsapp" && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            <Badge variant="neutral">WhatsApp</Badge>
                            {l.qualification && (
                              <Badge
                                variant={l.qualification.temperature === "hot" ? "danger" : l.qualification.temperature === "warm" ? "warning" : "info"}
                                title={l.qualification.reasons.join(" · ")}
                                className="capitalize"
                              >
                                {l.qualification.temperature} · {l.qualification.score}
                              </Badge>
                            )}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        {l.email && <div>{l.email}</div>}
                        <div className="text-muted-foreground">{l.phone}</div>
                      </TableCell>
                      <TableCell className="capitalize">{l.service}</TableCell>
                      <TableCell className="capitalize">{label(l.type)}</TableCell>
                      <TableCell><StatusBadge domain="lead" status={l.status} /></TableCell>
                      <TableCell>
                        <div>{owner}</div>
                        {l.follow_up_on && (
                          <div className={l.overdue ? "text-destructive-text" : "text-muted-foreground"}>
                            Follow-up {l.follow_up_on}{l.overdue && " · overdue"}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>{fmtDate(l.created_at)}</TableCell>
                      <TableCell className="text-right">
                        <LeadSheet name={l.full_name} description={`${label(l.type)} · received ${fmtDate(l.created_at)}`}>
                          <section className="flex flex-col gap-3" aria-label="Lead details">
                            <div className="flex flex-wrap items-center gap-2">
                              <StatusBadge domain="lead" status={l.status} />
                              <span className="text-muted-foreground">{owner}{l.follow_up_on && <> · Follow-up {l.follow_up_on}{l.overdue && <strong className="text-destructive-text"> overdue</strong>}</>}</span>
                            </div>
                            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
                              {details.filter(([, value]) => value).map(([name, value]) => (
                                <Fragment key={name}>
                                  <dt className="text-muted-foreground">{name}</dt>
                                  <dd className="break-words">{value}</dd>
                                </Fragment>
                              ))}
                            </dl>
                            {l.project_overview && <p className="rounded-lg border bg-muted/30 p-3 break-words whitespace-pre-line">{l.project_overview}</p>}
                          </section>
                          {(l.client_id || (data.canConvert && l.status === "qualified")) && (
                            <section className="flex flex-col gap-2 border-t pt-4" aria-label="Client">
                              <h3 className="font-semibold">Client</h3>
                              {l.client_id ? (
                                <div className="flex flex-wrap gap-2">
                                  <Link className={buttonVariants({ variant: "outline", size: "sm" })} href={`/admin/clients/${l.client_id}`}>Open linked client</Link>
                                  {data.canProject && <Link className={buttonVariants({ variant: "outline", size: "sm" })} href={`/admin/projects/new?clientId=${l.client_id}`}>Create project</Link>}
                                </div>
                              ) : (
                                <LeadConversion id={l.id} name={l.full_name} email={l.email ?? ""} phone={l.phone} division={l.division ?? ""} canProject={data.canProject} />
                              )}
                            </section>
                          )}
                          {data.canWrite && (
                            <section className="flex flex-col gap-3 border-t pt-4" aria-label="Update lead">
                              <h3 className="font-semibold">Update lead</h3>
                              <LeadUpdateForm id={l.id} status={l.status} notes={l.admin_notes ?? ""} division={l.division ?? ""} assignee={l.assigned_staff_id ?? ""} followUpOn={l.follow_up_on ?? ""} followUpNotes={l.follow_up_notes ?? ""} staff={data.staff} />
                            </section>
                          )}
                          <section className="flex flex-col gap-3 border-t pt-4" aria-label="Activity">
                            <h3 className="font-semibold">Activity</h3>
                            <LeadActivity events={l.activity} staff={data.staff} />
                          </section>
                        </LeadSheet>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <Pager
            path=""
            params={{ ...data.filters, size: String(data.size) }}
            page={data.page}
            size={data.size}
            total={data.total}
          />
        </CardContent>
      </Card>
    </PageContainer>
  );
}
