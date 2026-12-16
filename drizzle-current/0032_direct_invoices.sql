-- Direct invoices: issue an invoice for a project without a quotation (additive).
--
-- Until now the only way to create an invoice was confirming an accepted quotation. Not all work is
-- quoted first, so finance can now issue an invoice directly against a client's open project. The
-- quotation flow (sales_quote_command) is unchanged.
--
-- sales_invoice_create issues the invoice in one transaction, the same way quotation confirmation does:
-- it allocates the CAL-I number, writes the items while the invoice is a draft (issued items are
-- immutable), freezes the document snapshot, flips the status to 'issued' (which captures the accounting
-- event), queues the email delivery intent and writes the invoice.issue audit that document
-- verification relies on. The caller supplies the invoice id, so a repeated submission returns the
-- invoice it already issued instead of issuing a second one.
--
-- Direct invoices are emailed only. The approved WhatsApp invoice template names the quotation number,
-- and WhatsApp consent is looked up through the quotation's delivery contact, so no WhatsApp intent is
-- queued for them.
--
-- project_execution_transition is replaced so a project can be started or completed when it has an
-- accepted quotation OR at least one issued invoice. Its body is otherwise identical to 0008.

CREATE OR REPLACE FUNCTION sales_invoice_create(org text, actor text, p jsonb, cfg jsonb, correlation text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE iid uuid := (p->>'id')::uuid; existing invoices; pr projects; c clients; contact client_contacts; issuer organizations;
  num text; snap jsonb; item jsonb; pos int := 0; due date := nullif(p->>'dueOn','')::date; today date := (now() AT TIME ZONE 'Africa/Kampala')::date;
  v_sub numeric; v_disc numeric; v_tax numeric; v_total numeric;
BEGIN
  IF iid IS NULL THEN RAISE EXCEPTION 'invalid_request'; END IF;
  -- Serialize repeated submissions of the same invoice id.
  PERFORM pg_advisory_xact_lock(hashtextextended('sales/invoice/'||iid::text,0));
  SELECT * INTO existing FROM invoices WHERE id=iid;
  IF FOUND THEN
    -- Only an identical resubmission is a replay; a reused id with different content is refused.
    IF existing.organization_id<>org OR existing.client_id IS DISTINCT FROM (p->>'clientId')::uuid OR existing.project_id IS DISTINCT FROM (p->>'projectId')::uuid OR existing.quotation_version_id IS NOT NULL
      OR existing.total IS DISTINCT FROM (p->>'total')::numeric OR existing.document_snapshot->>'title' IS DISTINCT FROM trim(p->>'title') THEN RAISE EXCEPTION 'invoice_key_conflict'; END IF;
    RETURN jsonb_build_object('id',iid,'number',existing.number,'already',true);
  END IF;

  SELECT * INTO c FROM clients WHERE id=(p->>'clientId')::uuid AND organization_id=org FOR UPDATE;
  IF NOT FOUND OR c.archived_at IS NOT NULL THEN RAISE EXCEPTION 'client_archived'; END IF;
  SELECT * INTO pr FROM projects WHERE id=(p->>'projectId')::uuid AND organization_id=org AND client_id=c.id FOR UPDATE;
  IF NOT FOUND OR pr.archived_at IS NOT NULL OR pr.status NOT IN ('planned','active','on_hold') THEN RAISE EXCEPTION 'invoiceable_project_required'; END IF;
  -- The invoice is always in the project's currency; a stale form showing another currency is refused.
  IF pr.currency IS DISTINCT FROM p->>'currency' THEN RAISE EXCEPTION 'invoice_currency_mismatch'; END IF;
  SELECT * INTO contact FROM client_contacts WHERE id=(p->>'contactId')::uuid AND organization_id=org AND client_id=c.id;
  IF NOT FOUND OR nullif(trim(contact.email),'') IS NULL THEN RAISE EXCEPTION 'delivery_contact_required'; END IF;
  SELECT * INTO issuer FROM organizations WHERE id=org;
  IF nullif(issuer.legal_name,'') IS NULL THEN RAISE EXCEPTION 'issuer_configuration_missing'; END IF;
  IF nullif(trim(p->>'title'),'') IS NULL OR length(p->>'title')>200 THEN RAISE EXCEPTION 'invoice_title_required'; END IF;
  IF due IS NULL OR due<today OR due>today+365 THEN RAISE EXCEPTION 'invoice_due_invalid'; END IF;
  IF jsonb_typeof(p->'items')<>'array' OR jsonb_array_length(p->'items') NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid_totals'; END IF;

  num:=sales_number(org,'invoice');
  INSERT INTO invoices(id,organization_id,client_id,project_id,quotation_version_id,billing_purpose,number,status,customer_snapshot,issuer_snapshot,currency,subtotal,discount_amount,tax_amount,total,issued_at,due_on,terms,notes)
  VALUES(iid,org,c.id,pr.id,NULL,'direct',num,'draft',
    jsonb_build_object('name',coalesce(nullif(c.legal_name,''),c.display_name),'email',contact.email,'address',concat_ws(', ',c.billing_address->>'line1',c.billing_address->>'city',c.billing_address->>'country'),'taxIdentifier',coalesce(c.tax_identifier,'')),
    jsonb_build_object('legalName',issuer.legal_name,'address',coalesce(issuer.billing_address,''),'email',coalesce(issuer.email,''),'phone',coalesce(issuer.phone,''),'taxIdentifier',coalesce(issuer.tax_identifier,'')),
    pr.currency,0,0,0,0,now(),due,nullif(trim(coalesce(p->>'terms','')),''),nullif(trim(coalesce(p->>'notes','')),''));
  -- Line math is enforced by invoice_items_math_check; tax must be the approved rate.
  FOR item IN SELECT * FROM jsonb_array_elements(p->'items') LOOP
    IF (item->>'taxRate')::numeric<>coalesce((cfg->>'taxRate')::numeric,0) THEN RAISE EXCEPTION 'invalid_totals'; END IF;
    INSERT INTO invoice_items(organization_id,invoice_id,position,description,unit,quantity,unit_price,discount_amount,tax_rate,subtotal,tax_amount,total)
    VALUES(org,iid,pos,trim(item->>'description'),trim(item->>'unit'),(item->>'quantity')::numeric,(item->>'unitPrice')::numeric,(item->>'discountAmount')::numeric,(item->>'taxRate')::numeric,(item->>'subtotal')::numeric,(item->>'taxAmount')::numeric,(item->>'total')::numeric);
    pos:=pos+1;
  END LOOP;
  SELECT sum(i.subtotal),sum(i.discount_amount),sum(i.tax_amount),sum(i.total) INTO v_sub,v_disc,v_tax,v_total FROM invoice_items i WHERE i.invoice_id=iid AND i.organization_id=org;
  -- The header must equal the stored lines exactly, and match what the form showed.
  IF v_total<=0 OR v_sub<>(p->>'subtotal')::numeric OR v_disc<>(p->>'discountAmount')::numeric OR v_tax<>(p->>'taxAmount')::numeric OR v_total<>(p->>'total')::numeric THEN RAISE EXCEPTION 'invalid_totals'; END IF;

  snap:=jsonb_build_object('type','invoice','number',num,'version',1,'title',trim(p->>'title'),'project',pr.name,'clientId',c.id,'projectId',pr.id,'quotationVersionId','','currency',pr.currency,
    'customer',(SELECT customer_snapshot FROM invoices WHERE id=iid),'issuer',(SELECT issuer_snapshot FROM invoices WHERE id=iid),
    'scope',trim(coalesce(p->>'scope','')),'deliverables','[]'::jsonb,'exclusions','[]'::jsonb,'terms',trim(coalesce(p->>'terms','')),'instructions',coalesce(cfg->>'instructions',''),'brand',cfg->'brand',
    'items',(SELECT jsonb_agg(jsonb_build_object('description',i.description,'unit',i.unit,'position',i.position,'quantity',i.quantity::text,'unitPrice',i.unit_price::text,'discountAmount',i.discount_amount::text,'taxRate',i.tax_rate::text,'subtotal',i.subtotal::text,'taxAmount',i.tax_amount::text,'total',i.total::text)
        ||jsonb_strip_nulls(jsonb_build_object('name',nullif(trim(coalesce(p->'items'->i.position->>'name','')),''))) ORDER BY i.position) FROM invoice_items i WHERE i.invoice_id=iid AND i.organization_id=org),
    'schedules','[]'::jsonb,'subtotal',v_sub::text,'discountAmount',v_disc::text,'taxAmount',v_tax::text,'total',v_total::text,
    'issuedAt',now(),'due',due::text,'billingPolicy','full','billingPurpose','direct');
  UPDATE invoices SET subtotal=v_sub,discount_amount=v_disc,tax_amount=v_tax,total=v_total,document_snapshot=snap,updated_at=now() WHERE id=iid;
  -- Issuing captures the accounting event (accounting_capture_invoices trigger).
  UPDATE invoices SET status='issued',updated_at=now() WHERE id=iid;
  PERFORM sales_intent(org,'invoice',iid,'email',contact.email,jsonb_build_object('document',snap,'from',cfg->>'from','replyTo',cfg->>'replyTo','template','invoice-v1'),correlation,'sales/'||org||'/invoice/'||iid||'/email');
  PERFORM sales_audit(org,actor,'invoice.issue','invoice',iid::text,jsonb_build_object('total',v_total,'currency',pr.currency,'billingPurpose','direct','projectId',pr.id),correlation);
  RETURN jsonb_build_object('id',iid,'number',num,'already',false);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION project_execution_transition(org text, actor text, pid uuid, target text, reason text, correlation text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE current_project projects; open_tasks int; open_milestones int;
BEGIN
  SELECT * INTO current_project FROM projects WHERE id=pid AND organization_id=org FOR UPDATE;
  IF NOT FOUND OR current_project.archived_at IS NOT NULL THEN RAISE EXCEPTION 'project_unavailable'; END IF;
  IF current_project.status=target THEN RETURN jsonb_build_object('id',pid,'already',true); END IF;
  IF NOT ((current_project.status='active' AND target IN ('on_hold','completed','cancelled')) OR (current_project.status='on_hold' AND target IN ('active','completed','cancelled')) OR (current_project.status='planned' AND target='cancelled')) THEN RAISE EXCEPTION 'invalid_project_transition'; END IF;
  -- Commercial agreement: an accepted quotation, or an invoice issued directly for the project.
  IF target IN ('active','completed') AND current_project.quotation_version_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM invoices i WHERE i.organization_id=org AND i.project_id=pid AND i.status='issued') THEN RAISE EXCEPTION 'confirmed_quotation_required'; END IF;
  IF target IN ('completed','cancelled') THEN
    SELECT count(*) INTO open_tasks FROM tasks WHERE organization_id=org AND project_id=pid AND mandatory AND status NOT IN ('completed','cancelled');
    SELECT count(*) INTO open_milestones FROM project_milestones WHERE organization_id=org AND project_id=pid AND mandatory AND status NOT IN ('completed','cancelled');
    IF (open_tasks>0 OR open_milestones>0) AND length(trim(coalesce(reason,'')))<10 THEN RAISE EXCEPTION 'project_exception_required'; END IF;
  END IF;
  UPDATE projects SET status=target,completed_at=CASE WHEN target='completed' THEN now() ELSE NULL END,updated_at=now() WHERE id=pid AND organization_id=org;
  INSERT INTO audit_logs(organization_id,actor_clerk_user_id,actor_type,action,entity_type,entity_id,changes,request_id)
  VALUES(org,actor,'staff','project.transition','project',pid::text,jsonb_build_object('from',current_project.status,'to',target,'openTasks',coalesce(open_tasks,0),'openMilestones',coalesce(open_milestones,0),'exceptionReason',nullif(trim(coalesce(reason,'')),'')),correlation);
  RETURN jsonb_build_object('id',pid,'already',false);
END $$;
