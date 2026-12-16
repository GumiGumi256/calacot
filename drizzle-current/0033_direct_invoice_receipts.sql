-- Direct invoices get WhatsApp messages too: the invoice itself and payment receipts.
--
-- Every WhatsApp path found the client's phone and consent through quotation_versions.delivery_contact_id.
-- A direct invoice (0032) has no quotation, so its receipt was queued with an empty phone and skipped as
-- "invalid phone". The invoice now records the contact it was issued to, and each lookup uses
-- coalesce(invoice contact, quotation contact).
--
-- Direct invoices reuse the approved invoice template; its quotation parameter carries the invoice title.
-- Receipts use the existing receipt template unchanged.
--
-- WhatsApp invoice notices and receipts also go to every other contact of the client who has a phone and
-- documented consent, not only the chosen contact. sales_intent, through which every invoice WhatsApp
-- message is queued, adds one intent per such contact (payload.contactId, its own outbox key). The worker
-- re-checks consent and opt-out for each recipient at send time.

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS delivery_contact_id uuid;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION sales_intent(org text, entity text, eid uuid, channel text, recipient text, payload jsonb, correlation text, logical_key text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE iid uuid := gen_random_uuid(); extra uuid; cc client_contacts;
BEGIN
  INSERT INTO delivery_intents(id,organization_id,entity_type,entity_id,channel,recipient,payload,correlation_id)
  VALUES(iid,org,entity,eid,channel,recipient,payload,correlation);
  INSERT INTO automation_outbox(organization_id,event_type,aggregate_type,aggregate_id,payload,idempotency_key)
  VALUES(org,'sales.delivery',entity,eid::text,jsonb_build_object('intentId',iid),logical_key);
  -- Invoice WhatsApp messages also go to the client's other consented contacts, once per phone number.
  IF channel='whatsapp' AND entity='invoice' AND payload->>'contactId' IS NULL THEN
    FOR cc IN
      SELECT DISTINCT ON (c.phone) c.* FROM client_contacts c
      JOIN invoices i ON i.client_id=c.client_id AND i.organization_id=c.organization_id
      WHERE i.id=eid AND i.organization_id=org AND nullif(trim(coalesce(c.phone,'')),'') IS NOT NULL AND c.phone IS DISTINCT FROM recipient
        AND c.whatsapp_consent_at IS NOT NULL AND nullif(trim(coalesce(c.whatsapp_consent_source,'')),'') IS NOT NULL
      ORDER BY c.phone,c.is_primary DESC,c.created_at,c.id
    LOOP
      extra:=gen_random_uuid();
      INSERT INTO delivery_intents(id,organization_id,entity_type,entity_id,channel,recipient,payload,correlation_id)
      VALUES(extra,org,entity,eid,channel,cc.phone,payload||jsonb_build_object('contactId',cc.id,'consentAt',cc.whatsapp_consent_at,'consentSource',cc.whatsapp_consent_source),correlation);
      INSERT INTO automation_outbox(organization_id,event_type,aggregate_type,aggregate_id,payload,idempotency_key)
      VALUES(org,'sales.delivery',entity,eid::text,jsonb_build_object('intentId',extra),logical_key||'/contact/'||cc.id);
    END LOOP;
  END IF;
  RETURN iid;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE invoices ADD CONSTRAINT invoices_delivery_contact_fk FOREIGN KEY (organization_id,delivery_contact_id) REFERENCES client_contacts(organization_id,id) ON DELETE restrict;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
-- Issued content stays immutable. The delivery contact is routing, not document content: it may be set
-- once on an issued invoice without a quotation that has none yet (direct invoices issued before this
-- migration), and never changed after that.
CREATE OR REPLACE FUNCTION sales_immutable_invoice() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status<>'draft' AND (to_jsonb(NEW)-ARRAY['status','voided_at','void_reason','updated_at','delivery_contact_id']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','voided_at','void_reason','updated_at','delivery_contact_id']) THEN RAISE EXCEPTION 'issued_invoice_immutable'; END IF;
  IF OLD.status<>'draft' AND NEW.delivery_contact_id IS DISTINCT FROM OLD.delivery_contact_id
    AND (OLD.delivery_contact_id IS NOT NULL OR OLD.quotation_version_id IS NOT NULL) THEN RAISE EXCEPTION 'issued_invoice_immutable'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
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
  INSERT INTO invoices(id,organization_id,client_id,project_id,quotation_version_id,delivery_contact_id,billing_purpose,number,status,customer_snapshot,issuer_snapshot,currency,subtotal,discount_amount,tax_amount,total,issued_at,due_on,terms,notes)
  VALUES(iid,org,c.id,pr.id,NULL,contact.id,'direct',num,'draft',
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
  -- WhatsApp goes to the same contact's phone. The worker re-checks consent, opt-out and the approved
  -- invoice template at send time. That template has a quotation slot ({{3}}), which WhatsApp will not
  -- send empty; a direct invoice fills it with the invoice title.
  PERFORM sales_intent(org,'invoice',iid,'whatsapp',coalesce(contact.phone,''),jsonb_build_object('client',snap->'customer'->>'name','project',pr.name,'quotation',trim(p->>'title'),'invoice',num,'consentAt',contact.whatsapp_consent_at,'consentSource',contact.whatsapp_consent_source,'template',cfg->>'template','language',cfg->>'language','approved',cfg->'templateApproved'),correlation,'sales/'||org||'/invoice/'||iid||'/whatsapp');
  PERFORM sales_audit(org,actor,'invoice.issue','invoice',iid::text,jsonb_build_object('total',v_total,'currency',pr.currency,'billingPurpose','direct','projectId',pr.id),correlation);
  RETURN jsonb_build_object('id',iid,'number',num,'already',false);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION sales_queue_whatsapp_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE info record;
BEGIN
  SELECT i.number AS invoice, p.receipt_number AS receipt, p.currency, c.display_name AS client,
         coalesce(cc.phone,'') AS phone
    INTO info
    FROM invoices i
    JOIN payments p ON p.id=NEW.payment_id AND p.organization_id=NEW.organization_id AND p.status='confirmed'
    JOIN clients c ON c.id=i.client_id AND c.organization_id=i.organization_id
    LEFT JOIN quotation_versions v ON v.id=i.quotation_version_id AND v.organization_id=i.organization_id
    LEFT JOIN client_contacts cc ON cc.id=coalesce(i.delivery_contact_id,v.delivery_contact_id) AND cc.client_id=i.client_id AND cc.organization_id=i.organization_id
    WHERE i.id=NEW.invoice_id AND i.organization_id=NEW.organization_id AND i.status='issued';
  IF FOUND AND info.receipt IS NOT NULL THEN
    PERFORM sales_intent(NEW.organization_id,'invoice',NEW.invoice_id,'whatsapp',info.phone,
      jsonb_build_object('notificationKind','payment-receipt','paymentId',NEW.payment_id,'receipt',info.receipt,
        'client',info.client,'invoice',info.invoice,'currency',info.currency,'amount',NEW.amount::text),
      gen_random_uuid()::text,'sales/'||NEW.organization_id||'/payment/'||NEW.payment_id||'/invoice/'||NEW.invoice_id||'/whatsapp-receipt');
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION client_contact_phone_retarget() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.phone IS NOT DISTINCT FROM OLD.phone THEN RETURN NEW; END IF;
  WITH moved AS (
    UPDATE delivery_intents d SET
      recipient = coalesce(NEW.phone, ''),
      payload = d.payload || jsonb_build_object('consentAt', NEW.whatsapp_consent_at, 'consentSource', NEW.whatsapp_consent_source),
      error_code = CASE WHEN d.status = 'skipped' AND d.error_code IN ('consent_missing', 'invalid_phone', 'recipient_missing', 'recipient_opted_out')
        THEN 'consent_missing' ELSE d.error_code END,
      updated_at = now()
    FROM invoices i
    LEFT JOIN quotation_versions v ON v.id = i.quotation_version_id AND v.organization_id = i.organization_id
    WHERE d.organization_id = NEW.organization_id AND d.channel = 'whatsapp' AND d.entity_type = 'invoice'
      AND i.organization_id = d.organization_id AND i.id = d.entity_id AND i.client_id = NEW.client_id
      AND coalesce((d.payload->>'contactId')::uuid, i.delivery_contact_id, v.delivery_contact_id) = NEW.id
      AND d.recipient IS NOT DISTINCT FROM coalesce(OLD.phone, '')
      AND d.status IN ('queued', 'skipped') AND d.provider_id IS NULL AND d.first_attempt_at IS NULL
    RETURNING d.id, d.entity_id, d.status
  )
  INSERT INTO audit_logs(organization_id, actor_clerk_user_id, actor_type, action, entity_type, entity_id, changes)
  SELECT NEW.organization_id, NULL, 'system', 'delivery.recipient_updated', 'invoice', entity_id::text,
    jsonb_build_object('intentId', id, 'status', status, 'contactId', NEW.id, 'reason', 'contact_phone_changed')
  FROM moved;
  RETURN NEW;
END $$;
