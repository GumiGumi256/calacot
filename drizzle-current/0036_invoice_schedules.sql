-- Recurring direct invoices require explicit staff confirmation. No automatic issuance.
CREATE TABLE "invoice_schedule_occurrences" (
	"organization_id" text NOT NULL,
	"schedule_id" uuid NOT NULL,
	"scheduled_on" date NOT NULL,
	"invoice_id" uuid NOT NULL,
	"confirmed_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_schedule_occurrences_organization_id_schedule_id_scheduled_on_pk" PRIMARY KEY("organization_id","schedule_id","scheduled_on"),
	CONSTRAINT "invoice_schedule_occurrences_invoice_uq" UNIQUE("organization_id","invoice_id"),
	CONSTRAINT "invoice_schedule_occurrences_actor_check" CHECK (length(trim("invoice_schedule_occurrences"."confirmed_by")) > 0)
);
--> statement-breakpoint
CREATE TABLE "invoice_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"source_invoice_id" uuid NOT NULL,
	"first_on" date NOT NULL,
	"every_months" integer NOT NULL,
	"due_days" integer NOT NULL,
	"occurrence" integer DEFAULT 0 NOT NULL,
	"next_on" date NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_schedules_org_id_uq" UNIQUE("organization_id","id"),
	CONSTRAINT "invoice_schedules_source_uq" UNIQUE("organization_id","source_invoice_id"),
	CONSTRAINT "invoice_schedules_months_check" CHECK ("invoice_schedules"."every_months" IN (1,3,12)),
	CONSTRAINT "invoice_schedules_due_days_check" CHECK ("invoice_schedules"."due_days" BETWEEN 0 AND 365),
	CONSTRAINT "invoice_schedules_occurrence_check" CHECK ("invoice_schedules"."occurrence" >= 0),
	CONSTRAINT "invoice_schedules_actor_check" CHECK (length(trim("invoice_schedules"."created_by")) > 0),
	CONSTRAINT "invoice_schedules_next_check" CHECK ("invoice_schedules"."next_on" = ("invoice_schedules"."first_on" + make_interval(months => "invoice_schedules"."occurrence" * "invoice_schedules"."every_months"))::date)
);
--> statement-breakpoint
ALTER TABLE "invoice_schedule_occurrences" ADD CONSTRAINT "invoice_schedule_occurrences_schedule_fk" FOREIGN KEY ("organization_id","schedule_id") REFERENCES "public"."invoice_schedules"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_schedule_occurrences" ADD CONSTRAINT "invoice_schedule_occurrences_invoice_fk" FOREIGN KEY ("organization_id","invoice_id") REFERENCES "public"."invoices"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_schedules" ADD CONSTRAINT "invoice_schedules_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_schedules" ADD CONSTRAINT "invoice_schedules_source_fk" FOREIGN KEY ("organization_id","source_invoice_id") REFERENCES "public"."invoices"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_schedules_due_idx" ON "invoice_schedules" USING btree ("organization_id","next_on") WHERE NOT "invoice_schedules"."paused";
--> statement-breakpoint
CREATE FUNCTION sales_invoice_schedule_create(org text, actor text, p jsonb, correlation text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE src invoices; existing invoice_schedules; sid uuid := (p->>'id')::uuid;
  first_date date := (p->>'firstOn')::date; months integer := (p->>'everyMonths')::integer;
  days integer := (p->>'dueDays')::integer;
BEGIN
  IF sid IS NULL OR first_date IS NULL OR months IS NULL OR months NOT IN (1,3,12) OR days IS NULL OR days NOT BETWEEN 0 AND 365
    OR nullif(trim(actor),'') IS NULL THEN RAISE EXCEPTION 'schedule_invalid'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('sales/schedule/'||sid::text,0));
  SELECT * INTO existing FROM invoice_schedules WHERE id=sid;
  IF FOUND THEN
    IF existing.organization_id<>org OR existing.source_invoice_id IS DISTINCT FROM (p->>'sourceInvoiceId')::uuid
      OR existing.first_on<>first_date OR existing.every_months<>months OR existing.due_days<>days THEN RAISE EXCEPTION 'schedule_conflict'; END IF;
    RETURN sid;
  END IF;
  SELECT * INTO src FROM invoices WHERE organization_id=org AND id=(p->>'sourceInvoiceId')::uuid FOR UPDATE;
  IF NOT FOUND OR src.status<>'issued' OR src.quotation_version_id IS NOT NULL OR src.billing_purpose IS DISTINCT FROM 'direct'
    OR src.document_snapshot IS NULL OR src.delivery_contact_id IS NULL THEN RAISE EXCEPTION 'schedule_source_invalid'; END IF;
  IF first_date < (now() AT TIME ZONE 'Africa/Kampala')::date OR first_date > (now() AT TIME ZONE 'Africa/Kampala')::date+366
    THEN RAISE EXCEPTION 'schedule_date_invalid'; END IF;
  IF EXISTS(SELECT 1 FROM invoice_schedules WHERE organization_id=org AND source_invoice_id=src.id) THEN RAISE EXCEPTION 'schedule_exists'; END IF;
  INSERT INTO invoice_schedules(id,organization_id,source_invoice_id,first_on,every_months,due_days,next_on,created_by)
    VALUES(sid,org,src.id,first_date,months,days,first_date,actor);
  PERFORM sales_audit(org,actor,'invoice_schedule.create','invoice_schedule',sid::text,p,correlation);
  RETURN sid;
END $$;
--> statement-breakpoint
CREATE FUNCTION sales_invoice_schedule_pause(org text, actor text, sid uuid, target boolean, correlation text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE s invoice_schedules;
BEGIN
  SELECT * INTO s FROM invoice_schedules WHERE organization_id=org AND id=sid FOR UPDATE;
  IF NOT FOUND OR target IS NULL OR nullif(trim(actor),'') IS NULL THEN RAISE EXCEPTION 'schedule_unavailable'; END IF;
  IF s.paused=target THEN RETURN; END IF;
  UPDATE invoice_schedules SET paused=target,updated_at=now() WHERE id=sid AND organization_id=org;
  PERFORM sales_audit(org,actor,'invoice_schedule.pause','invoice_schedule',sid::text,jsonb_build_object('paused',target),correlation);
END $$;
--> statement-breakpoint
CREATE FUNCTION sales_invoice_schedule_issue(org text, actor text, sid uuid, scheduled date, reviewed_email text, reviewed_due date, cfg jsonb, correlation text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE s invoice_schedules; src invoices; contact client_contacts; previous uuid; iid uuid; p jsonb; result jsonb;
  today date := (now() AT TIME ZONE 'Africa/Kampala')::date;
BEGIN
  IF scheduled IS NULL OR nullif(trim(actor),'') IS NULL THEN RAISE EXCEPTION 'schedule_invalid'; END IF;
  SELECT * INTO s FROM invoice_schedules WHERE organization_id=org AND id=sid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule_unavailable'; END IF;
  -- The schedule row lock plus unique occurrence key serializes simultaneous confirmations.
  SELECT invoice_id INTO previous FROM invoice_schedule_occurrences WHERE organization_id=org AND schedule_id=sid AND scheduled_on=scheduled;
  IF FOUND THEN RETURN jsonb_build_object('id',previous,'already',true); END IF;
  IF s.paused THEN RAISE EXCEPTION 'schedule_paused'; END IF;
  IF scheduled<>s.next_on OR scheduled>today THEN RAISE EXCEPTION 'schedule_not_due'; END IF;
  IF reviewed_due IS DISTINCT FROM today+s.due_days THEN RAISE EXCEPTION 'schedule_review_changed'; END IF;
  SELECT * INTO src FROM invoices WHERE organization_id=org AND id=s.source_invoice_id FOR UPDATE;
  IF src.status IS DISTINCT FROM 'issued' THEN RAISE EXCEPTION 'schedule_source_invalid'; END IF;
  SELECT * INTO contact FROM client_contacts WHERE organization_id=org AND id=src.delivery_contact_id AND client_id=src.client_id FOR SHARE;
  IF NOT FOUND OR nullif(trim(contact.email),'') IS NULL OR contact.email IS DISTINCT FROM reviewed_email THEN RAISE EXCEPTION 'schedule_contact_changed'; END IF;
  iid:=gen_random_uuid();
  p:=jsonb_build_object('id',iid,'clientId',src.client_id,'projectId',src.project_id,'contactId',src.delivery_contact_id,
    'currency',src.currency,'title',src.document_snapshot->>'title','scope',coalesce(src.document_snapshot->>'scope',''),
    'terms',coalesce(src.terms,''),'notes',coalesce(src.notes,''),'dueOn',(today+s.due_days)::text,
    'items',src.document_snapshot->'items','subtotal',src.subtotal::text,'discountAmount',src.discount_amount::text,'taxAmount',src.tax_amount::text,'total',src.total::text);
  -- Reuses all project/client, currency, tax, accounting, audit and outbox checks.
  result:=sales_invoice_create(org,actor,p,cfg,correlation);
  INSERT INTO invoice_schedule_occurrences(organization_id,schedule_id,scheduled_on,invoice_id,confirmed_by) VALUES(org,sid,scheduled,iid,actor);
  UPDATE invoice_schedules SET occurrence=occurrence+1,
    next_on=(first_on+make_interval(months => (occurrence+1)*every_months))::date,updated_at=now() WHERE id=sid AND organization_id=org;
  PERFORM sales_audit(org,actor,'invoice_schedule.issue','invoice_schedule',sid::text,jsonb_build_object('invoiceId',iid,'scheduledOn',scheduled),correlation);
  RETURN result;
END $$;
--> statement-breakpoint
-- Issuance evidence is append-only, like the issued invoice it links to.
CREATE FUNCTION sales_invoice_schedule_occurrence_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'schedule_occurrence_immutable'; END $$;
CREATE TRIGGER invoice_schedule_occurrence_immutable BEFORE UPDATE OR DELETE ON invoice_schedule_occurrences
  FOR EACH ROW EXECUTE FUNCTION sales_invoice_schedule_occurrence_immutable();
