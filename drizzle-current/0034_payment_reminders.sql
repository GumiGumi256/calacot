-- Payment reminders: email the client before and after an invoice's due date while a balance remains.
--
-- The sales worker calls sales_queue_payment_reminders once per Kampala day, from 08:00, only when
-- PAYMENT_REMINDERS_ENABLED=true. Each reminder is an ordinary email delivery intent (template
-- payment-reminder-v1) with its own outbox key per invoice and stage, so a stage is never queued twice.
-- The worker re-checks the balance, pauses and unverified payments at send time.
--
-- A stage is queued only when its date is today or at most two days ago: switching reminders on never
-- messages old invoices about stages long past, and a missed day is caught up. After the last stage,
-- reminders repeat every repeatDays (default 30) while the invoice stays unpaid.
--
-- Skipped: invoices that are not issued, have no due date or no balance, are paused
-- (invoice_reminder_holds), or whose client has a payment awaiting verification in the invoice's currency.

CREATE TABLE IF NOT EXISTS invoice_reminder_holds (
  organization_id text NOT NULL,
  invoice_id uuid NOT NULL,
  reason text NOT NULL,
  actor_clerk_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoice_reminder_holds_pk PRIMARY KEY (organization_id, invoice_id),
  CONSTRAINT invoice_reminder_holds_invoice_fk FOREIGN KEY (organization_id, invoice_id) REFERENCES invoices(organization_id, id) ON DELETE CASCADE,
  CONSTRAINT invoice_reminder_holds_reason_check CHECK (length(trim(reason)) BETWEEN 3 AND 500)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sales_reminder_runs (
  organization_id text PRIMARY KEY,
  last_run_on date NOT NULL
);
--> statement-breakpoint
-- Amount still owed on an invoice: identical to balanceExpression in lib/sales/queries.ts.
CREATE OR REPLACE FUNCTION sales_invoice_balance(org text, iid uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN i.status='issued' THEN greatest(i.total
    - coalesce((SELECT sum(a.amount) FROM payment_allocations a JOIN payments p ON p.id=a.payment_id AND p.organization_id=a.organization_id WHERE a.invoice_id=i.id AND a.organization_id=i.organization_id AND p.status='confirmed'),0)
    - coalesce((SELECT sum(c.total) FROM credit_notes c WHERE c.invoice_id=i.id AND c.organization_id=i.organization_id AND c.status='issued'),0)
    + coalesce((SELECT sum(r.amount) FROM payment_allocation_reversals r JOIN payment_allocations a ON a.id=r.allocation_id AND a.organization_id=r.organization_id JOIN payment_refunds f ON f.id=r.refund_id AND f.organization_id=r.organization_id WHERE a.invoice_id=i.id AND a.organization_id=i.organization_id AND f.status='completed'),0),0) ELSE 0 END
  FROM invoices i WHERE i.organization_id=org AND i.id=iid;
$$;
--> statement-breakpoint
-- The reminder stage due for an invoice today, in days relative to the due date (negative = before it),
-- or NULL. Only stages dated today or up to two days ago count.
CREATE OR REPLACE FUNCTION sales_reminder_stage(due date, today date, offsets int[], repeat_days int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE o int; best int; last_offset int; k int;
BEGIN
  FOREACH o IN ARRAY offsets LOOP
    IF due+o <= today AND due+o >= today-2 AND (best IS NULL OR o>best) THEN best:=o; END IF;
  END LOOP;
  SELECT max(x) INTO last_offset FROM unnest(offsets) x;
  IF repeat_days > 0 AND last_offset IS NOT NULL AND today-due > last_offset THEN
    k := (today-due-last_offset)/repeat_days;
    IF k >= 1 THEN
      o := last_offset+k*repeat_days;
      IF due+o >= today-2 AND (best IS NULL OR o>best) THEN best:=o; END IF;
    END IF;
  END IF;
  RETURN best;
END $$;
--> statement-breakpoint
-- Whether an invoice may be reminded now. Used when queueing and again by the worker just before sending.
CREATE OR REPLACE FUNCTION sales_reminder_blocker(org text, iid uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN i.id IS NULL OR i.status<>'issued' THEN 'invoice_not_issued'
    WHEN sales_invoice_balance(org,iid)<=0 THEN 'invoice_settled'
    WHEN EXISTS(SELECT 1 FROM invoice_reminder_holds h WHERE h.organization_id=org AND h.invoice_id=iid) THEN 'reminders_paused'
    WHEN EXISTS(SELECT 1 FROM payments p WHERE p.organization_id=org AND p.client_id=i.client_id AND p.currency=i.currency AND p.status='submitted') THEN 'payment_awaiting_verification'
    ELSE NULL END
  FROM (SELECT 1) one LEFT JOIN invoices i ON i.organization_id=org AND i.id=iid;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION sales_queue_payment_reminders(org text, cfg jsonb, at timestamptz DEFAULT now()) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  local_time timestamp := at AT TIME ZONE 'Africa/Kampala';
  today date := (at AT TIME ZONE 'Africa/Kampala')::date;
  offsets int[] := ARRAY(SELECT jsonb_array_elements_text(coalesce(cfg->'offsets','[-3,0,7,14]'::jsonb))::int);
  repeat_days int := coalesce((cfg->>'repeatDays')::int,30);
  claimed int; queued int := 0; stage int; reminder_key text; inv record;
BEGIN
  -- Clients are contacted during the working day only.
  IF extract(hour FROM local_time) < coalesce((cfg->>'startHour')::int,8) THEN RETURN 0; END IF;
  -- One pass per Kampala day. A concurrent run waits on this row, then finds the day already claimed.
  INSERT INTO sales_reminder_runs(organization_id,last_run_on) VALUES(org,today)
    ON CONFLICT(organization_id) DO UPDATE SET last_run_on=excluded.last_run_on WHERE sales_reminder_runs.last_run_on<excluded.last_run_on;
  GET DIAGNOSTICS claimed = ROW_COUNT;
  IF claimed=0 THEN RETURN 0; END IF;
  FOR inv IN
    SELECT i.id,i.number,i.due_on,i.customer_snapshot->>'email' AS email FROM invoices i
    WHERE i.organization_id=org AND i.status='issued' AND i.due_on IS NOT NULL
      AND nullif(trim(coalesce(i.customer_snapshot->>'email','')),'') IS NOT NULL
    ORDER BY i.due_on,i.id
  LOOP
    stage := sales_reminder_stage(inv.due_on,today,offsets,repeat_days);
    CONTINUE WHEN stage IS NULL OR sales_reminder_blocker(org,inv.id) IS NOT NULL;
    reminder_key := 'sales/'||org||'/invoice/'||inv.id||'/reminder/'||stage||'/email';
    CONTINUE WHEN EXISTS(SELECT 1 FROM automation_outbox o WHERE o.organization_id=org AND o.idempotency_key=reminder_key);
    PERFORM sales_intent(org,'invoice',inv.id,'email',inv.email,
      jsonb_build_object('template','payment-reminder-v1','stage',stage,'from',cfg->>'from','replyTo',cfg->>'replyTo'),
      'reminders/'||today,reminder_key);
    INSERT INTO audit_logs(organization_id,actor_clerk_user_id,actor_type,action,entity_type,entity_id,changes,request_id)
    VALUES(org,NULL,'system','invoice.reminder_queued','invoice',inv.id::text,jsonb_build_object('stage',stage,'recipient',inv.email,'number',inv.number),'reminders/'||today);
    queued := queued+1;
  END LOOP;
  RETURN queued;
END $$;
--> statement-breakpoint
-- Staff controls on an invoice: pause or resume automatic reminders, or send one now.
CREATE OR REPLACE FUNCTION sales_invoice_reminder_command(org text, actor text, iid uuid, cmd text, reason text, cfg jsonb, correlation text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE inv invoices; blocker text;
BEGIN
  SELECT * INTO inv FROM invoices WHERE organization_id=org AND id=iid FOR UPDATE;
  IF NOT FOUND OR inv.status<>'issued' THEN RAISE EXCEPTION 'invoice_not_issued'; END IF;
  IF cmd='pause' THEN
    IF length(trim(coalesce(reason,''))) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'reminder_reason_required'; END IF;
    INSERT INTO invoice_reminder_holds(organization_id,invoice_id,reason,actor_clerk_user_id) VALUES(org,iid,trim(reason),actor)
      ON CONFLICT (organization_id,invoice_id) DO NOTHING;
  ELSIF cmd='resume' THEN
    DELETE FROM invoice_reminder_holds WHERE organization_id=org AND invoice_id=iid;
  ELSIF cmd='send' THEN
    blocker := sales_reminder_blocker(org,iid);
    IF blocker IS NOT NULL THEN RAISE EXCEPTION '%', blocker; END IF;
    IF inv.due_on IS NULL THEN RAISE EXCEPTION 'invoice_due_missing'; END IF;
    IF nullif(trim(coalesce(inv.customer_snapshot->>'email','')),'') IS NULL THEN RAISE EXCEPTION 'delivery_contact_required'; END IF;
    -- A double click or a second person within the hour does not send the client two reminders.
    IF EXISTS(SELECT 1 FROM delivery_intents d WHERE d.organization_id=org AND d.entity_type='invoice' AND d.entity_id=iid
      AND d.payload->>'template'='payment-reminder-v1' AND d.created_at > now()-interval '1 hour' AND d.status NOT IN ('failed','blocked','skipped')) THEN
      RAISE EXCEPTION 'reminder_recent';
    END IF;
    PERFORM sales_intent(org,'invoice',iid,'email',inv.customer_snapshot->>'email',
      jsonb_build_object('template','payment-reminder-v1','manual',true,'from',cfg->>'from','replyTo',cfg->>'replyTo'),
      correlation,'sales/'||org||'/invoice/'||iid||'/reminder/manual/'||correlation);
  ELSE
    RAISE EXCEPTION 'invalid_request';
  END IF;
  PERFORM sales_audit(org,actor,'invoice.reminder_'||cmd,'invoice',iid::text,jsonb_build_object('reason',nullif(trim(coalesce(reason,'')),'')),correlation);
  RETURN cmd;
END $$;
