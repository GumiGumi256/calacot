-- Tax withheld by clients (for example the 6% withholding tax deducted by designated withholding
-- agents in Uganda). The client pays the invoice net and gives a withholding certificate; the withheld
-- part settles the invoice like a payment would, without being cash. This is a sales-side record only:
-- the amount is what staff enter (nothing computes a rate), and it is not an accounting source event.
-- Ledger treatment (for example Dr 1280 Withholding tax receivable / Cr 1200 Trade receivables) stays
-- with the accountant; the Phase 2D withholding_tax_records table and its readiness gate are untouched.
-- Mistakes are voided with a reason, never edited; a certificate can be added once when it arrives.
CREATE TABLE IF NOT EXISTS invoice_withholdings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL REFERENCES organizations(id),
  invoice_id uuid NOT NULL,
  client_id uuid NOT NULL,
  currency text NOT NULL,
  amount numeric(17,2) NOT NULL CHECK (amount > 0),
  certificate_reference text CHECK (certificate_reference IS NULL OR length(trim(certificate_reference)) BETWEEN 1 AND 100),
  certificate_date date,
  payment_id uuid,
  note text CHECK (note IS NULL OR length(note) <= 500),
  recorded_by_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by_id uuid,
  void_reason text,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, invoice_id, client_id, currency) REFERENCES invoices(organization_id, id, client_id, currency) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, payment_id, client_id, currency) REFERENCES payments(organization_id, id, client_id, currency) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, recorded_by_id) REFERENCES staff_memberships(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, voided_by_id) REFERENCES staff_memberships(organization_id, id) ON DELETE RESTRICT,
  CHECK ((certificate_reference IS NULL) = (certificate_date IS NULL)),
  CHECK ((voided_at IS NULL AND voided_by_id IS NULL AND void_reason IS NULL)
    OR (voided_at IS NOT NULL AND voided_by_id IS NOT NULL AND length(trim(void_reason)) BETWEEN 3 AND 500))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoice_withholdings_invoice_idx ON invoice_withholdings (organization_id, invoice_id) WHERE voided_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoice_withholdings_client_idx ON invoice_withholdings (organization_id, client_id);
--> statement-breakpoint
-- Only two changes are allowed after recording: adding the certificate once, and voiding once.
CREATE OR REPLACE FUNCTION invoice_withholdings_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'withholding_immutable'; END IF;
  IF (NEW.id, NEW.organization_id, NEW.invoice_id, NEW.client_id, NEW.currency, NEW.amount, NEW.payment_id, NEW.note, NEW.recorded_by_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.organization_id, OLD.invoice_id, OLD.client_id, OLD.currency, OLD.amount, OLD.payment_id, OLD.note, OLD.recorded_by_id, OLD.created_at)
     OR (OLD.certificate_reference IS NOT NULL AND (NEW.certificate_reference, NEW.certificate_date) IS DISTINCT FROM (OLD.certificate_reference, OLD.certificate_date))
     OR (OLD.voided_at IS NOT NULL AND (NEW.voided_at, NEW.voided_by_id, NEW.void_reason) IS DISTINCT FROM (OLD.voided_at, OLD.voided_by_id, OLD.void_reason)) THEN
    RAISE EXCEPTION 'withholding_immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS invoice_withholdings_guard ON invoice_withholdings;
--> statement-breakpoint
CREATE TRIGGER invoice_withholdings_guard BEFORE UPDATE OR DELETE ON invoice_withholdings FOR EACH ROW EXECUTE FUNCTION invoice_withholdings_guard();
--> statement-breakpoint
-- Invoice balance (mirrors balanceExpression in lib/sales/queries.ts): withheld tax settles the invoice.
CREATE OR REPLACE FUNCTION sales_invoice_balance(org text, iid uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN i.status='issued' THEN greatest(i.total
    - coalesce((SELECT sum(a.amount) FROM payment_allocations a JOIN payments p ON p.id=a.payment_id AND p.organization_id=a.organization_id WHERE a.invoice_id=i.id AND a.organization_id=i.organization_id AND p.status='confirmed'),0)
    - coalesce((SELECT sum(c.total) FROM credit_notes c WHERE c.invoice_id=i.id AND c.organization_id=i.organization_id AND c.status='issued'),0)
    - coalesce((SELECT sum(w.amount) FROM invoice_withholdings w WHERE w.invoice_id=i.id AND w.organization_id=i.organization_id AND w.voided_at IS NULL),0)
    + coalesce((SELECT sum(r.amount) FROM payment_allocation_reversals r JOIN payment_allocations a ON a.id=r.allocation_id AND a.organization_id=r.organization_id JOIN payment_refunds f ON f.id=r.refund_id AND f.organization_id=r.organization_id WHERE a.invoice_id=i.id AND a.organization_id=i.organization_id AND f.status='completed'),0),0) ELSE 0 END
  FROM invoices i WHERE i.organization_id=org AND i.id=iid;
$$;
--> statement-breakpoint
-- Payment allocation: what is still due excludes tax already withheld (unchanged otherwise from 0016).
CREATE OR REPLACE FUNCTION sales_payment(org text, actor text, p jsonb, correlation text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE i invoices; pay payments; pid uuid; staff uuid; paid numeric; credited numeric; due numeric; notification_recipient text; receipt text;
BEGIN
  SELECT * INTO i FROM invoices WHERE id=(p->>'invoiceId')::uuid AND organization_id=org FOR UPDATE;
  IF NOT FOUND OR i.status<>'issued' THEN RAISE EXCEPTION 'invoice_unavailable'; END IF;
  IF p->>'command'='submit' THEN
    pid:=gen_random_uuid();
    PERFORM pg_advisory_xact_lock(hashtextextended(org||'/payment/'||i.client_id::text||'/'||lower(p->>'reference'),0));
    IF NOT EXISTS(SELECT 1 FROM payments WHERE organization_id=org AND idempotency_key=p->>'key') AND EXISTS(SELECT 1 FROM payments WHERE organization_id=org AND client_id=i.client_id AND currency=i.currency AND lower(reference)=lower(p->>'reference') AND amount=(p->>'amount')::numeric AND status<>'rejected') THEN RAISE EXCEPTION 'duplicate_payment'; END IF;
    INSERT INTO payments(id,organization_id,client_id,amount,currency,method,reference,idempotency_key,received_at) VALUES(pid,org,i.client_id,(p->>'amount')::numeric,i.currency,p->>'method',p->>'reference',p->>'key',(p->>'receivedAt')::timestamptz) ON CONFLICT(organization_id,idempotency_key) DO NOTHING;
    SELECT id INTO pid FROM payments WHERE organization_id=org AND idempotency_key=p->>'key' AND client_id=i.client_id AND currency=i.currency;
    IF pid IS NULL THEN RAISE EXCEPTION 'payment_key_conflict'; END IF;
  ELSE
    SELECT * INTO pay FROM payments WHERE id=(p->>'paymentId')::uuid AND organization_id=org AND client_id=i.client_id AND currency=i.currency FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'payment_unavailable'; END IF;
    pid:=pay.id;
    IF EXISTS(SELECT 1 FROM payment_allocations WHERE payment_id=pid AND invoice_id=i.id AND organization_id=org) THEN RETURN pid; END IF;
    SELECT id INTO staff FROM staff_memberships WHERE organization_id=org AND clerk_user_id=actor;
    IF staff IS NULL THEN RAISE EXCEPTION 'staff_mirror_required_for_ledger'; END IF;
    IF pay.status='rejected' THEN RAISE EXCEPTION 'payment_rejected'; END IF;
    IF pay.status='submitted' THEN
      IF nullif(p->>'evidence','') IS NULL THEN RAISE EXCEPTION 'verification_evidence_required'; END IF;
      UPDATE payments SET status='confirmed',confirmed_at=now(),confirmed_by_id=staff,receipt_number=sales_number(org,'receipt'),notes=p->>'evidence',updated_at=now() WHERE id=pid;
    END IF;
    SELECT coalesce(sum(amount),0) INTO paid FROM payment_allocations WHERE payment_id=pid AND organization_id=org;
    SELECT coalesce(sum(amount),0) INTO credited FROM payment_refunds WHERE payment_id=pid AND organization_id=org AND status='completed';
    IF (p->>'amount')::numeric<=0 OR (p->>'amount')::numeric>pay.amount-paid-credited THEN RAISE EXCEPTION 'allocation_exceeds_funds'; END IF;
    SELECT coalesce(sum(a.amount),0) INTO paid FROM payment_allocations a JOIN payments pp ON pp.id=a.payment_id AND pp.organization_id=a.organization_id WHERE a.invoice_id=i.id AND a.organization_id=org AND pp.status='confirmed';
    SELECT coalesce(sum(total),0) INTO credited FROM credit_notes WHERE invoice_id=i.id AND organization_id=org AND status='issued';
    SELECT i.total-paid-credited-coalesce((SELECT sum(w.amount) FROM invoice_withholdings w WHERE w.invoice_id=i.id AND w.organization_id=org AND w.voided_at IS NULL),0)+coalesce(sum(r.amount),0) INTO due FROM payment_allocation_reversals r JOIN payment_allocations a ON a.id=r.allocation_id AND a.organization_id=r.organization_id JOIN payment_refunds f ON f.id=r.refund_id AND f.organization_id=r.organization_id WHERE a.invoice_id=i.id AND a.organization_id=org AND f.status='completed';
    IF (p->>'amount')::numeric>due THEN RAISE EXCEPTION 'allocation_exceeds_balance'; END IF;
    INSERT INTO payment_allocations(organization_id,payment_id,client_id,currency,invoice_id,amount) VALUES(org,pid,i.client_id,i.currency,i.id,(p->>'amount')::numeric);
    SELECT coalesce((SELECT recipient FROM delivery_intents WHERE organization_id=org AND entity_type='invoice' AND entity_id=i.id AND channel='email' AND recipient<>'' ORDER BY created_at LIMIT 1), (SELECT email FROM client_contacts WHERE organization_id=org AND client_id=i.client_id AND is_primary AND email IS NOT NULL LIMIT 1), '') INTO notification_recipient;
    SELECT receipt_number INTO receipt FROM payments WHERE organization_id=org AND id=pid;
    PERFORM sales_intent(org,'invoice',i.id,'email',notification_recipient,
      jsonb_build_object('template','payment-confirmation-v1','from',coalesce(p->>'notificationFrom',''),'replyTo',coalesce(p->>'notificationReplyTo',''), 'receipt',receipt,'invoice',i.number,'currency',i.currency,'amount',p->>'amount','total',i.total::text,'balance',(due-(p->>'amount')::numeric)::text),
      correlation,'sales/'||org||'/payment/'||pid||'/invoice/'||i.id||'/confirmation');
  END IF;
  PERFORM sales_audit(org,actor,'payment.'||(p->>'command'),'invoice',i.id::text,jsonb_build_object('paymentId',pid,'amount',p->>'amount','evidence',p->>'evidence'),correlation);
  RETURN pid;
END $$;
--> statement-breakpoint
-- Credit notes cannot exceed what is left after withholding; an invoice with withheld tax cannot be voided
-- (void the withholding first). Unchanged otherwise from 0001.
CREATE OR REPLACE FUNCTION sales_invoice_command(org text, actor text, iid uuid, cmd text, p jsonb, correlation text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE i invoices; paid numeric; credited numeric; withheld numeric; cn uuid;
BEGIN
  SELECT * INTO i FROM invoices WHERE id=iid AND organization_id=org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'record_unavailable'; END IF;
  IF i.status<>'issued' OR nullif(p->>'reason','') IS NULL THEN RAISE EXCEPTION 'invoice_transition_not_permitted'; END IF;
  SELECT coalesce(sum(a.amount),0) INTO paid FROM payment_allocations a JOIN payments pay ON pay.id=a.payment_id AND pay.organization_id=a.organization_id WHERE a.invoice_id=iid AND a.organization_id=org AND pay.status='confirmed';
  SELECT coalesce(sum(total),0) INTO credited FROM credit_notes WHERE invoice_id=iid AND organization_id=org AND status='issued';
  withheld := coalesce((SELECT sum(w.amount) FROM invoice_withholdings w WHERE w.invoice_id=iid AND w.organization_id=org AND w.voided_at IS NULL),0);
  IF cmd='void' THEN
    IF paid>0 OR credited>0 OR withheld>0 THEN RAISE EXCEPTION 'allocated_invoice_requires_credit_process'; END IF;
    UPDATE invoices SET status='void',voided_at=now(),void_reason=p->>'reason',updated_at=now() WHERE id=iid;
  ELSIF cmd='credit' THEN
    IF (p->>'amount')::numeric<=0 OR (p->>'amount')::numeric>i.total-credited-withheld OR paid>0 THEN RAISE EXCEPTION 'credit_requires_unallocated_balance'; END IF;
    cn:=gen_random_uuid();
    INSERT INTO credit_notes(id,organization_id,invoice_id,client_id,number,status,reason,currency,subtotal,total,issued_at) VALUES(cn,org,iid,i.client_id,sales_number(org,'credit_note'),'issued',p->>'reason',i.currency,(p->>'amount')::numeric,(p->>'amount')::numeric,now());
  ELSE RAISE EXCEPTION 'invalid_transition'; END IF;
  PERFORM sales_audit(org,actor,'invoice.'||cmd,'invoice',iid::text,p,correlation);
  RETURN jsonb_build_object('id',iid,'creditNoteId',cn);
END $$;
--> statement-breakpoint
-- Staff commands: record (amount and, if already received, the certificate), certificate (add it once),
-- void (with a reason). Every command is audited on the invoice.
CREATE OR REPLACE FUNCTION sales_invoice_withholding(org text, actor text, p jsonb, correlation text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE i invoices; w invoice_withholdings; staff uuid; wid uuid; amt numeric; cert text := nullif(trim(coalesce(p->>'certificateReference','')),''); cert_on date;
BEGIN
  SELECT id INTO staff FROM staff_memberships WHERE organization_id=org AND clerk_user_id=actor;
  IF staff IS NULL THEN RAISE EXCEPTION 'staff_mirror_required_for_ledger'; END IF;
  IF cert IS NOT NULL THEN
    cert_on := (p->>'certificateDate')::date;
    IF cert_on IS NULL OR cert_on > (now() AT TIME ZONE 'Africa/Kampala')::date THEN RAISE EXCEPTION 'withholding_certificate_invalid'; END IF;
  END IF;
  IF p->>'command' = 'record' THEN
    SELECT * INTO i FROM invoices WHERE id=(p->>'invoiceId')::uuid AND organization_id=org FOR UPDATE;
    IF NOT FOUND OR i.status<>'issued' THEN RAISE EXCEPTION 'invoice_unavailable'; END IF;
    SELECT id INTO wid FROM invoice_withholdings WHERE organization_id=org AND id=(p->>'id')::uuid;
    IF wid IS NOT NULL THEN RETURN wid; END IF;
    amt := (p->>'amount')::numeric;
    IF amt IS NULL OR amt <= 0 OR amt > sales_invoice_balance(org, i.id) THEN RAISE EXCEPTION 'withholding_exceeds_balance'; END IF;
    INSERT INTO invoice_withholdings(id,organization_id,invoice_id,client_id,currency,amount,certificate_reference,certificate_date,note,recorded_by_id)
      VALUES((p->>'id')::uuid,org,i.id,i.client_id,i.currency,amt,cert,cert_on,nullif(trim(coalesce(p->>'note','')),''),staff) RETURNING id INTO wid;
    PERFORM sales_audit(org,actor,'invoice.withholding_recorded','invoice',i.id::text,jsonb_build_object('withholdingId',wid,'amount',amt::text,'certificateReference',cert),correlation);
    RETURN wid;
  END IF;
  SELECT * INTO w FROM invoice_withholdings WHERE id=(p->>'id')::uuid AND organization_id=org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'record_unavailable'; END IF;
  IF w.voided_at IS NOT NULL THEN RAISE EXCEPTION 'withholding_voided'; END IF;
  IF p->>'command' = 'certificate' THEN
    IF cert IS NULL THEN RAISE EXCEPTION 'withholding_certificate_invalid'; END IF;
    IF w.certificate_reference IS NOT NULL THEN
      IF w.certificate_reference = cert AND w.certificate_date = cert_on THEN RETURN w.id; END IF;
      RAISE EXCEPTION 'withholding_certificate_recorded';
    END IF;
    UPDATE invoice_withholdings SET certificate_reference=cert,certificate_date=cert_on WHERE id=w.id;
  ELSIF p->>'command' = 'void' THEN
    IF length(trim(coalesce(p->>'reason',''))) < 3 THEN RAISE EXCEPTION 'withholding_reason_required'; END IF;
    PERFORM 1 FROM invoices WHERE id=w.invoice_id AND organization_id=org FOR UPDATE;
    UPDATE invoice_withholdings SET voided_at=now(),voided_by_id=staff,void_reason=trim(p->>'reason') WHERE id=w.id;
  ELSE RAISE EXCEPTION 'invalid_command'; END IF;
  PERFORM sales_audit(org,actor,'invoice.withholding_'||(p->>'command'),'invoice',w.invoice_id::text,jsonb_build_object('withholdingId',w.id,'amount',w.amount::text,'certificateReference',cert,'reason',p->>'reason'),correlation);
  RETURN w.id;
END $$;
