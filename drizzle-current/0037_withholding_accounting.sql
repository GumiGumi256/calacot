-- Customer withholding settlement integration. No policy, mappings, tax claims or posting activation
-- are created here. Existing source records and issued documents are untouched. Capture, history
-- recovery, mapping approvals, shadow mode, currency/period gates and exact reversals are reused.
-- Based on the canonical 0019 services; only withholding branches are added.
ALTER TABLE accounting_event_mappings DROP CONSTRAINT accounting_event_mappings_event_type_check;
--> statement-breakpoint
ALTER TABLE accounting_event_mappings ADD CONSTRAINT accounting_event_mappings_event_type_check CHECK (event_type IN ('invoice_issued','credit_note_issued','payment_confirmed','payment_allocated','refund_completed','allocation_reversed','expense_approved','disbursement_recorded','disbursement_reconciled','withholding_recorded'));
--> statement-breakpoint

ALTER TABLE accounting_integration_events DROP CONSTRAINT accounting_integration_events_event_type_check;
--> statement-breakpoint
ALTER TABLE accounting_integration_events ADD CONSTRAINT accounting_integration_events_event_type_check CHECK (event_type IN ('invoice_issued','invoice_voided','credit_note_issued','credit_note_voided','payment_confirmed','payment_allocated','refund_completed','allocation_reversed','expense_approved','disbursement_recorded','disbursement_voided','disbursement_reconciled','withholding_recorded','withholding_voided'));
--> statement-breakpoint

ALTER TABLE accounting_integration_events DROP CONSTRAINT accounting_integration_events_source_table_check;
--> statement-breakpoint
ALTER TABLE accounting_integration_events ADD CONSTRAINT accounting_integration_events_source_table_check CHECK (source_table IN ('invoices','credit_notes','payments','payment_allocations','payment_refunds','payment_allocation_reversals','expenses','expense_disbursements','invoice_withholdings'));
--> statement-breakpoint

CREATE OR REPLACE FUNCTION accounting_event_catalog()
RETURNS TABLE (event_type text, stage text, requires_mapping boolean, amount_keys text[], condition_keys text[], reverses text, taxable boolean)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('invoice_issued',          'recognition', true,  ARRAY['total','net','tax'], ARRAY['currency','division','billingKind','taxTreatment'], NULL::text, true),
    ('invoice_voided',          'correction',  false, ARRAY[]::text[],           ARRAY[]::text[], 'invoice_issued', false),
    ('credit_note_issued',      'recognition', true,  ARRAY['total','net','tax'], ARRAY['currency','division','billingKind','taxTreatment'], NULL, true),
    ('credit_note_voided',      'correction',  false, ARRAY[]::text[],           ARRAY[]::text[], 'credit_note_issued', false),
    ('payment_confirmed',       'cash',        true,  ARRAY['amount'],           ARRAY['currency','method'], NULL, false),
    ('payment_allocated',       'settlement',  true,  ARRAY['amount'],           ARRAY['currency','division','billingKind'], NULL, false),
    ('refund_completed',        'cash',        true,  ARRAY['amount'],           ARRAY['currency'], NULL, false),
    ('allocation_reversed',     'settlement',  true,  ARRAY['amount'],           ARRAY['currency','division','billingKind'], NULL, false),
    ('expense_approved',        'approval',    false, ARRAY['total','net','tax'], ARRAY['currency','division','category','taxTreatment','supplierLinked'], NULL, true),
    ('disbursement_recorded',   'cash',        true,  ARRAY['amount'],           ARRAY['currency','division','category','method','financeAccountId','expenseRecognized','taxTreatment'], NULL, true),
    ('disbursement_voided',     'correction',  false, ARRAY[]::text[],           ARRAY[]::text[], 'disbursement_recorded', false),
    ('disbursement_reconciled', 'evidence',    false, ARRAY['amount'],           ARRAY['currency','method','financeAccountId'], NULL, false)
    ,('withholding_recorded',    'settlement',  true, ARRAY['amount'], ARRAY['currency','division','billingKind'], NULL, false)
    ,('withholding_voided',      'correction', false, ARRAY[]::text[], ARRAY[]::text[], 'withholding_recorded', false)
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION accounting_capture(org text, etype text, sid uuid, by_whom text, mode text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE src text; occ timestamptz; eff date; paid date; cur text; amt numeric; pl jsonb; deps text[] := '{}'; r record; inserted uuid;
BEGIN
  IF etype IN ('invoice_issued','invoice_voided') THEN
    src := 'invoices';
    SELECT i.*, p.division AS project_division INTO r FROM invoices i LEFT JOIN projects p ON p.organization_id = i.organization_id AND p.id = i.project_id WHERE i.organization_id = org AND i.id = sid;
    IF NOT FOUND OR (etype = 'invoice_issued' AND r.status NOT IN ('issued','void')) OR (etype = 'invoice_voided' AND r.status <> 'void') THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    occ := CASE WHEN etype = 'invoice_issued' THEN r.issued_at ELSE r.voided_at END;
    cur := r.currency; amt := r.total;
    pl := jsonb_build_object('number', r.number, 'clientId', r.client_id, 'projectId', r.project_id, 'division', r.project_division,
      'billingKind', accounting_billing_kind(r.billing_schedule_id, r.billing_purpose), 'billingPurpose', r.billing_purpose,
      'subtotal', r.subtotal::text, 'discount', r.discount_amount::text, 'net', (r.subtotal - r.discount_amount)::text, 'tax', r.tax_amount::text, 'total', r.total::text,
      'taxTreatment', CASE WHEN r.tax_amount > 0 THEN 'taxed' ELSE 'none' END, 'issuedAt', r.issued_at);
    IF etype = 'invoice_voided' THEN pl := pl || jsonb_build_object('voidReason', r.void_reason); deps := ARRAY['invoice_issued:' || sid]; END IF;
  ELSIF etype IN ('credit_note_issued','credit_note_voided') THEN
    src := 'credit_notes';
    SELECT c.*, p.division AS project_division, i.number AS invoice_number, accounting_billing_kind(i.billing_schedule_id, i.billing_purpose) AS billing_kind INTO r
      FROM credit_notes c JOIN invoices i ON i.organization_id = c.organization_id AND i.id = c.invoice_id
      LEFT JOIN projects p ON p.organization_id = i.organization_id AND p.id = i.project_id WHERE c.organization_id = org AND c.id = sid;
    IF NOT FOUND OR (etype = 'credit_note_issued' AND r.status NOT IN ('issued','void')) OR (etype = 'credit_note_voided' AND r.status <> 'void') THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    occ := CASE WHEN etype = 'credit_note_issued' THEN r.issued_at ELSE r.voided_at END;
    cur := r.currency; amt := r.total;
    pl := jsonb_build_object('number', r.number, 'invoiceId', r.invoice_id, 'invoiceNumber', r.invoice_number, 'clientId', r.client_id, 'division', r.project_division, 'billingKind', r.billing_kind,
      'subtotal', r.subtotal::text, 'discount', r.discount_amount::text, 'net', (r.subtotal - r.discount_amount)::text, 'tax', r.tax_amount::text, 'total', r.total::text,
      'taxTreatment', CASE WHEN r.tax_amount > 0 THEN 'taxed' ELSE 'none' END, 'reason', r.reason);
    deps := CASE WHEN etype = 'credit_note_issued' THEN ARRAY['invoice_issued:' || r.invoice_id] ELSE ARRAY['credit_note_issued:' || sid] END;
  ELSIF etype = 'payment_confirmed' THEN
    src := 'payments';
    SELECT * INTO r FROM payments WHERE organization_id = org AND id = sid;
    IF NOT FOUND OR r.status <> 'confirmed' THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    -- Cash receipt is dated when the customer paid (received_at); staff confirmation is evidence,
    -- not proof of bank settlement.
    occ := r.received_at; cur := r.currency; amt := r.amount;
    pl := jsonb_build_object('receiptNumber', r.receipt_number, 'clientId', r.client_id, 'method', r.method, 'reference', r.reference, 'provider', r.provider,
      'receivedAt', r.received_at, 'confirmedAt', r.confirmed_at, 'amount', r.amount::text);
  ELSIF etype = 'payment_allocated' THEN
    src := 'payment_allocations';
    SELECT a.*, i.number AS invoice_number, p.division AS project_division, accounting_billing_kind(i.billing_schedule_id, i.billing_purpose) AS billing_kind, pay.receipt_number INTO r
      FROM payment_allocations a JOIN invoices i ON i.organization_id = a.organization_id AND i.id = a.invoice_id
      JOIN payments pay ON pay.organization_id = a.organization_id AND pay.id = a.payment_id
      LEFT JOIN projects p ON p.organization_id = i.organization_id AND p.id = i.project_id WHERE a.organization_id = org AND a.id = sid;
    IF NOT FOUND THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    occ := r.created_at; cur := r.currency; amt := r.amount;
    pl := jsonb_build_object('paymentId', r.payment_id, 'invoiceId', r.invoice_id, 'invoiceNumber', r.invoice_number, 'receiptNumber', r.receipt_number, 'clientId', r.client_id,
      'division', r.project_division, 'billingKind', r.billing_kind, 'amount', r.amount::text);
    deps := ARRAY['payment_confirmed:' || r.payment_id, 'invoice_issued:' || r.invoice_id];
  ELSIF etype IN ('withholding_recorded','withholding_voided') THEN
    src := 'invoice_withholdings';
    SELECT w.*,i.number AS invoice_number,i.project_id,p.division AS project_division,
      accounting_billing_kind(i.billing_schedule_id,i.billing_purpose) AS billing_kind INTO r
      FROM invoice_withholdings w JOIN invoices i ON i.organization_id=w.organization_id AND i.id=w.invoice_id
      LEFT JOIN projects p ON p.organization_id=i.organization_id AND p.id=i.project_id
      WHERE w.organization_id=org AND w.id=sid;
    IF NOT FOUND OR (etype='withholding_voided' AND r.voided_at IS NULL) THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    occ := CASE WHEN etype='withholding_recorded' THEN r.created_at ELSE r.voided_at END;
    cur := r.currency; amt := r.amount;
    pl := jsonb_build_object('withholdingId',sid,'invoiceId',r.invoice_id,'invoiceNumber',r.invoice_number,
      'clientId',r.client_id,'projectId',r.project_id,'division',r.project_division,'billingKind',r.billing_kind,
      'paymentId',r.payment_id,'amount',r.amount::text,'note',r.note,'certificateReference',r.certificate_reference,
      'certificateDate',r.certificate_date,'recordedAt',r.created_at);
    IF etype='withholding_recorded' THEN deps := ARRAY['invoice_issued:'||r.invoice_id];
    ELSE deps := ARRAY['withholding_recorded:'||sid]; pl := pl||jsonb_build_object('voidReason',r.void_reason); END IF;
  ELSIF etype = 'refund_completed' THEN
    src := 'payment_refunds';
    SELECT * INTO r FROM payment_refunds WHERE organization_id = org AND id = sid;
    IF NOT FOUND OR r.status <> 'completed' THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    occ := r.completed_at; cur := r.currency; amt := r.amount;
    pl := jsonb_build_object('paymentId', r.payment_id, 'creditNoteId', r.credit_note_id, 'clientId', r.client_id, 'reason', r.reason, 'reference', r.reference, 'amount', r.amount::text);
    deps := ARRAY['payment_confirmed:' || r.payment_id];
  ELSIF etype = 'allocation_reversed' THEN
    src := 'payment_allocation_reversals';
    SELECT x.*, f.status AS refund_status, f.completed_at, a.invoice_id, a.currency, p.division AS project_division, accounting_billing_kind(i.billing_schedule_id, i.billing_purpose) AS billing_kind INTO r
      FROM payment_allocation_reversals x JOIN payment_refunds f ON f.organization_id = x.organization_id AND f.id = x.refund_id
      JOIN payment_allocations a ON a.organization_id = x.organization_id AND a.id = x.allocation_id
      JOIN invoices i ON i.organization_id = a.organization_id AND i.id = a.invoice_id
      LEFT JOIN projects p ON p.organization_id = i.organization_id AND p.id = i.project_id WHERE x.organization_id = org AND x.id = sid;
    -- A reversal only affects balances once its refund is completed (as in the sales ledger).
    IF NOT FOUND OR r.refund_status <> 'completed' THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    occ := greatest(r.completed_at, r.created_at); cur := r.currency; amt := r.amount;
    pl := jsonb_build_object('allocationId', r.allocation_id, 'refundId', r.refund_id, 'paymentId', r.payment_id, 'invoiceId', r.invoice_id, 'division', r.project_division, 'billingKind', r.billing_kind, 'amount', r.amount::text);
    deps := ARRAY['payment_allocated:' || r.allocation_id];
  ELSIF etype = 'expense_approved' THEN
    src := 'expenses';
    SELECT * INTO r FROM expenses WHERE organization_id = org AND id = sid;
    IF NOT FOUND OR r.status NOT IN ('approved','paid') OR r.approved_at IS NULL THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    occ := r.approved_at; cur := r.currency; amt := r.total;
    pl := jsonb_build_object('division', r.division, 'category', lower(trim(r.category)), 'projectId', r.project_id, 'supplierId', r.supplier_id,
      'supplierLinked', CASE WHEN r.supplier_id IS NULL THEN 'no' ELSE 'yes' END, 'supplierInvoiceReference', r.supplier_invoice_reference,
      'net', r.net_amount::text, 'tax', r.tax_amount::text, 'total', r.total::text, 'taxTreatment', CASE WHEN r.tax_amount > 0 THEN 'taxed' ELSE 'none' END,
      'description', left(r.description, 200), 'incurredAt', r.incurred_at);
  ELSIF etype IN ('disbursement_recorded','disbursement_voided','disbursement_reconciled') THEN
    src := 'expense_disbursements';
    SELECT d.*, e.division, e.category, e.project_id, e.supplier_id, e.tax_amount AS expense_tax INTO r
      FROM expense_disbursements d JOIN expenses e ON e.organization_id = d.organization_id AND e.id = d.expense_id WHERE d.organization_id = org AND d.id = sid;
    IF NOT FOUND OR (etype = 'disbursement_voided' AND r.status <> 'void') OR (etype = 'disbursement_reconciled' AND r.reconciled_at IS NULL) THEN RAISE EXCEPTION 'source_unavailable'; END IF;
    cur := r.currency; amt := r.amount;
    occ := CASE etype WHEN 'disbursement_recorded' THEN r.created_at WHEN 'disbursement_voided' THEN r.voided_at ELSE r.reconciled_at END;
    pl := jsonb_build_object('expenseId', r.expense_id, 'method', r.method, 'financeAccountId', r.source_account_id, 'reference', r.reference, 'paidOn', r.paid_on,
      'division', r.division, 'category', lower(trim(r.category)), 'projectId', r.project_id, 'supplierId', r.supplier_id,
      'taxTreatment', CASE WHEN r.expense_tax > 0 THEN 'taxed' ELSE 'none' END, 'amount', r.amount::text);
    IF etype = 'disbursement_recorded' THEN deps := ARRAY['expense_approved:' || r.expense_id]; paid := r.paid_on;
    ELSE deps := ARRAY['disbursement_recorded:' || sid]; END IF;
    IF etype = 'disbursement_voided' THEN pl := pl || jsonb_build_object('voidReason', r.void_reason); END IF;
    IF etype = 'disbursement_reconciled' THEN pl := pl || jsonb_build_object('reconciliationReference', r.reconciliation_reference); END IF;
  ELSE
    RAISE EXCEPTION 'invalid_event_type';
  END IF;
  -- A disbursement is dated when the money was paid; everything else when it happened (Kampala).
  eff := coalesce(paid, accounting_kampala_date(occ));
  INSERT INTO accounting_integration_events (organization_id, event_type, event_key, source_table, source_id, occurred_at, effective_date, currency, amount, payload, depends_on, captured_by, capture_stage)
  VALUES (org, etype, etype || ':' || sid, src, sid, occ, eff, cur, amt, pl, deps, by_whom, mode)
  ON CONFLICT (organization_id, event_key) DO NOTHING RETURNING id INTO inserted;
  IF inserted IS NOT NULL THEN
    INSERT INTO accounting_integration_attempts (organization_id, event_id, action, to_status, note, worker)
    VALUES (org, inserted, 'captured', 'pending', by_whom, NULL);
  END IF;
  RETURN inserted IS NOT NULL;
END $$;
--> statement-breakpoint

-- Certificate arrival is evidence only: it creates no second settlement event.
CREATE OR REPLACE FUNCTION accounting_capture_withholding_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM accounting_capture_safely(NEW.organization_id,'withholding_recorded',NEW.id);
    IF NEW.voided_at IS NOT NULL THEN PERFORM accounting_capture_safely(NEW.organization_id,'withholding_voided',NEW.id); END IF;
  ELSIF OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL THEN
    -- Recover the original when it happened while capture was disabled, then its reversal.
    PERFORM accounting_capture_safely(NEW.organization_id,'withholding_recorded',NEW.id);
    PERFORM accounting_capture_safely(NEW.organization_id,'withholding_voided',NEW.id);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER accounting_capture_invoice_withholdings AFTER INSERT OR UPDATE OF voided_at ON invoice_withholdings
  FOR EACH ROW EXECUTE FUNCTION accounting_capture_withholding_trigger();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION accounting_integration_backfill(org text, actor text, key text, correlation text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE staff uuid := finance_staff(org, actor); st text := accounting_integration_stage(org); x record; created integer := 0; mode text;
BEGIN
  IF st = 'disabled' THEN RAISE EXCEPTION 'integration_disabled'; END IF;
  IF accounting_replay(org, key, 'integration_setting', org, 'backfill') THEN RETURN jsonb_build_object('created', 0, 'already', true); END IF;
  mode := st;
  PERFORM pg_advisory_xact_lock(hashtextextended(org || ':accounting_backfill', 0));
  FOR x IN
    SELECT 1 AS o, 'invoice_issued' AS t, id, issued_at AS at FROM invoices WHERE organization_id = org AND status IN ('issued','void')
    UNION ALL SELECT 2, 'invoice_voided', id, voided_at FROM invoices WHERE organization_id = org AND status = 'void' AND issued_at IS NOT NULL
    UNION ALL SELECT 1, 'credit_note_issued', id, issued_at FROM credit_notes WHERE organization_id = org AND status IN ('issued','void')
    UNION ALL SELECT 2, 'credit_note_voided', id, voided_at FROM credit_notes WHERE organization_id = org AND status = 'void' AND issued_at IS NOT NULL
    UNION ALL SELECT 1, 'payment_confirmed', id, confirmed_at FROM payments WHERE organization_id = org AND status = 'confirmed'
    UNION ALL SELECT 2, 'payment_allocated', id, created_at FROM payment_allocations WHERE organization_id = org
    UNION ALL SELECT 2, 'withholding_recorded', id, created_at FROM invoice_withholdings WHERE organization_id=org
    UNION ALL SELECT 3, 'withholding_voided', id, voided_at FROM invoice_withholdings WHERE organization_id=org AND voided_at IS NOT NULL
    UNION ALL SELECT 3, 'refund_completed', id, completed_at FROM payment_refunds WHERE organization_id = org AND status = 'completed'
    UNION ALL SELECT 3, 'allocation_reversed', r.id, r.created_at FROM payment_allocation_reversals r JOIN payment_refunds f ON f.organization_id = r.organization_id AND f.id = r.refund_id WHERE r.organization_id = org AND f.status = 'completed'
    UNION ALL SELECT 1, 'expense_approved', id, approved_at FROM expenses WHERE organization_id = org AND status IN ('approved','paid') AND approved_at IS NOT NULL
    UNION ALL SELECT 2, 'disbursement_recorded', id, created_at FROM expense_disbursements WHERE organization_id = org
    UNION ALL SELECT 3, 'disbursement_voided', id, voided_at FROM expense_disbursements WHERE organization_id = org AND status = 'void'
    UNION ALL SELECT 3, 'disbursement_reconciled', id, reconciled_at FROM expense_disbursements WHERE organization_id = org AND reconciled_at IS NOT NULL
    ORDER BY 4, 1
  LOOP
    IF accounting_capture(org, x.t, x.id, 'backfill', mode) THEN created := created + 1; END IF;
  END LOOP;
  UPDATE accounting_integration_capture_failures SET resolved_at = now() WHERE organization_id = org AND resolved_at IS NULL;
  PERFORM accounting_event(org, 'integration_setting', org, actor, staff, 'backfill', NULL, st, NULL, NULL, jsonb_build_object('created', created), key, correlation);
  RETURN jsonb_build_object('created', created, 'already', false);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION accounting_integration_apply(org text, actor text, staff uuid, ev accounting_integration_events, st text, correlation text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  cat record; pol accounting_policy_versions; dep text; dst text; facts jsonb; m accounting_event_mappings; best_spec integer; ties integer;
  pdate date := coalesce(ev.posting_date, ev.effective_date); per accounting_periods; l jsonb; acc jsonb; acode text; aid uuid; amt numeric;
  n integer := 0; dr numeric := 0; cr numeric := 0; lines jsonb := '[]'::jsonb; jid uuid; orig accounting_integration_events; rev jsonb; recognized text := NULL;
  tax numeric; descr text; x jsonb; a accounting_accounts;
BEGIN
  SELECT * INTO cat FROM accounting_event_catalog() c WHERE c.event_type = ev.event_type;
  -- 1. Dependencies: earlier events for the same records must be resolved first.
  FOREACH dep IN ARRAY ev.depends_on LOOP
    SELECT status INTO dst FROM accounting_integration_events WHERE organization_id = org AND event_key = dep;
    IF NOT FOUND THEN RAISE EXCEPTION 'dependency_missing'; END IF;
    IF dst = 'pending' OR (dst = 'shadowed' AND st <> 'shadow') THEN RAISE EXCEPTION 'dependency_pending'; END IF;
    IF dst IN ('blocked','failed') THEN RAISE EXCEPTION 'dependency_blocked'; END IF;
    IF ev.event_type = 'disbursement_recorded' AND dep LIKE 'expense_approved:%' THEN recognized := CASE WHEN dst IN ('posted','shadowed') THEN 'yes' ELSE 'no' END; END IF;
  END LOOP;
  -- 2. Policy and currency. Nothing is converted: only functional-currency events can post.
  pol := accounting_policy(org);
  IF pol.id IS NULL THEN RAISE EXCEPTION 'accounting_policy_required'; END IF;
  IF ev.currency <> pol.functional_currency THEN RAISE EXCEPTION 'fx_policy_unapproved'; END IF;
  -- 3. Period: never backdate into a closed period, never invent one.
  SELECT * INTO per FROM accounting_periods WHERE organization_id = org AND pdate BETWEEN start_date AND end_date;
  IF NOT FOUND THEN RAISE EXCEPTION 'period_missing'; END IF;
  IF per.status <> 'open' THEN RAISE EXCEPTION 'period_closed'; END IF;

  -- 4a. Corrections reverse the original entry exactly (never an edit, never a new guess).
  IF cat.reverses IS NOT NULL THEN
    SELECT * INTO orig FROM accounting_integration_events WHERE organization_id = org AND event_key = ev.depends_on[1];
    IF ev.event_type='withholding_voided' AND pdate<coalesce(orig.posting_date,orig.effective_date) THEN RAISE EXCEPTION 'reversal_date_before_original'; END IF;
    IF orig.status = 'no_effect' THEN RETURN jsonb_build_object('status', 'no_effect', 'reason', 'original_had_no_effect'); END IF;
    IF st = 'shadow' THEN
      IF orig.status <> 'shadowed' THEN RAISE EXCEPTION 'original_not_posted'; END IF;
      DELETE FROM accounting_shadow_lines WHERE organization_id = org AND event_id = ev.id;
      INSERT INTO accounting_shadow_lines (organization_id, event_id, line_number, account_id, account_code, currency, debit, credit, entry_date, reversal, division, project_id)
      SELECT org, ev.id, line_number, account_id, account_code, currency, credit, debit, pdate, true, division, project_id FROM accounting_shadow_lines WHERE organization_id = org AND event_id = orig.id;
      RETURN jsonb_build_object('status', 'shadowed', 'policyVersion', pol.version);
    END IF;
    IF orig.status <> 'posted' THEN RAISE EXCEPTION 'original_not_posted'; END IF;
    IF NOT accounting_integration_posting_allowed(org) THEN RAISE EXCEPTION 'isolated_test_requires_test_database'; END IF;
    rev := accounting_journal_reverse(org, actor, orig.journal_id, jsonb_build_object('key', 'integration:' || ev.event_key, 'entryDate', pdate,
      'reason', left('Source correction ' || ev.event_type || ' ' || coalesce(ev.payload->>'number', ev.source_id::text), 300)), correlation);
    RETURN jsonb_build_object('status', 'posted', 'journalId', rev->>'id', 'policyVersion', pol.version);
  END IF;

  -- 4b. Mapping resolution: the most specific approved mapping whose conditions all match.
  facts := ev.payload || jsonb_build_object('currency', ev.currency);
  IF recognized IS NOT NULL THEN facts := facts || jsonb_build_object('expenseRecognized', recognized); END IF;
  SELECT max(c.spec) INTO best_spec FROM (
    SELECT (SELECT count(*) FROM jsonb_object_keys(mm.conditions))::integer AS spec FROM accounting_event_mappings mm
    WHERE mm.organization_id = org AND mm.event_type = ev.event_type AND mm.status = 'approved' AND mm.effective_from <= pdate
      AND (mm.policy_version IS NULL OR mm.policy_version = pol.version) AND facts @> mm.conditions) c;
  IF best_spec IS NULL THEN
    IF cat.requires_mapping THEN RAISE EXCEPTION 'mapping_missing'; END IF;
    -- Approval and evidence events have no accounting effect unless a policy says otherwise.
    RETURN jsonb_build_object('status', 'no_effect', 'reason', 'no_recognition_policy', 'policyVersion', pol.version);
  END IF;
  SELECT * INTO m FROM accounting_event_mappings mm
  WHERE mm.organization_id = org AND mm.event_type = ev.event_type AND mm.status = 'approved' AND mm.effective_from <= pdate
    AND (mm.policy_version IS NULL OR mm.policy_version = pol.version) AND facts @> mm.conditions
    AND (SELECT count(*) FROM jsonb_object_keys(mm.conditions)) = best_spec
  ORDER BY mm.priority DESC LIMIT 1;
  SELECT count(*) INTO ties FROM accounting_event_mappings mm
  WHERE mm.organization_id = org AND mm.event_type = ev.event_type AND mm.status = 'approved' AND mm.effective_from <= pdate
    AND (mm.policy_version IS NULL OR mm.policy_version = pol.version) AND facts @> mm.conditions
    AND (SELECT count(*) FROM jsonb_object_keys(mm.conditions)) = best_spec AND mm.priority = m.priority;
  IF ties > 1 THEN RAISE EXCEPTION 'mapping_ambiguous'; END IF;
  -- Taxed documents need a mapping the accountant approved specifically for taxed items.
  IF cat.taxable AND facts->>'taxTreatment' = 'taxed' AND NOT (m.conditions ? 'taxTreatment') THEN RAISE EXCEPTION 'tax_treatment_unapproved'; END IF;
  IF m.treatment = 'no_entry' THEN
    RETURN jsonb_build_object('status', 'no_effect', 'reason', 'mapping_no_entry', 'mappingId', m.id, 'mappingVersion', m.version, 'policyVersion', pol.version);
  END IF;

  -- 5. Build the lines.
  FOR l IN SELECT value FROM jsonb_array_elements(m.definition->'lines') LOOP
    amt := CASE WHEN l->>'amount' = 'amount' THEN ev.amount ELSE (ev.payload->>(l->>'amount'))::numeric END;
    IF amt IS NULL OR amt < 0 THEN RAISE EXCEPTION 'mapping_unbalanced'; END IF;
    CONTINUE WHEN amt = 0;
    acc := l->'account';
    acode := CASE WHEN acc ? 'code' THEN acc->>'code' ELSE coalesce(acc->'byDivision'->>(ev.payload->>'division'), acc->>'fallback') END;
    IF acode IS NULL THEN RAISE EXCEPTION 'mapping_account_missing'; END IF;
    SELECT * INTO a FROM accounting_accounts WHERE organization_id = org AND accounting_accounts.code = acode;
    IF NOT FOUND THEN RAISE EXCEPTION 'mapping_account_missing'; END IF;
    IF a.status <> 'active' THEN RAISE EXCEPTION 'account_not_active'; END IF;
    IF NOT a.is_postable THEN RAISE EXCEPTION 'account_not_postable'; END IF;
    IF a.currency IS NOT NULL AND a.currency <> ev.currency THEN RAISE EXCEPTION 'account_currency_mismatch'; END IF;
    n := n + 1;
    lines := lines || jsonb_build_object('n', n, 'accountId', a.id, 'code', a.code, 'side', l->>'side', 'amount', amt::text, 'memo', l->>'memo');
    IF l->>'side' = 'debit' THEN dr := dr + amt; ELSE cr := cr + amt; END IF;
  END LOOP;
  IF n < 2 OR dr <> cr OR dr <= 0 THEN RAISE EXCEPTION 'mapping_unbalanced'; END IF;
  descr := left(initcap(replace(ev.event_type, '_', ' ')) || ' ' || coalesce(ev.payload->>'number', ev.payload->>'receiptNumber', ev.payload->>'invoiceNumber', ev.source_id::text), 500);

  IF st = 'shadow' THEN
    DELETE FROM accounting_shadow_lines WHERE organization_id = org AND event_id = ev.id;
    FOR x IN SELECT value FROM jsonb_array_elements(lines) LOOP
      INSERT INTO accounting_shadow_lines (organization_id, event_id, line_number, account_id, account_code, currency, debit, credit, entry_date, division, project_id)
      VALUES (org, ev.id, (x->>'n')::integer, (x->>'accountId')::uuid, x->>'code', ev.currency,
        CASE WHEN x->>'side' = 'debit' THEN (x->>'amount')::numeric ELSE 0 END, CASE WHEN x->>'side' = 'credit' THEN (x->>'amount')::numeric ELSE 0 END,
        pdate, ev.payload->>'division', nullif(ev.payload->>'projectId', '')::uuid);
    END LOOP;
    RETURN jsonb_build_object('status', 'shadowed', 'mappingId', m.id, 'mappingVersion', m.version, 'policyVersion', pol.version);
  END IF;

  -- 6. Post a system journal. The Phase 2A posting gate re-checks everything.
  IF NOT accounting_integration_posting_allowed(org) THEN RAISE EXCEPTION 'isolated_test_requires_test_database'; END IF;
  INSERT INTO accounting_journals (organization_id, journal_type, status, entry_date, description, reference, source_type, source_id, source_event, prepared_by_id, idempotency_key)
  VALUES (org, 'system', 'draft', pdate, descr, left(coalesce(ev.payload->>'number', ev.payload->>'receiptNumber', ev.payload->>'invoiceNumber'), 100),
    ev.event_type, ev.source_id::text, ev.event_key, staff, 'integration:' || ev.event_key) RETURNING id INTO jid;
  FOR x IN SELECT value FROM jsonb_array_elements(lines) LOOP
    INSERT INTO accounting_journal_lines (organization_id, journal_id, line_number, account_id, description, currency, debit, credit, functional_debit, functional_credit, division, project_id)
    VALUES (org, jid, (x->>'n')::integer, (x->>'accountId')::uuid, nullif(x->>'memo', ''), ev.currency,
      CASE WHEN x->>'side' = 'debit' THEN (x->>'amount')::numeric ELSE 0 END, CASE WHEN x->>'side' = 'credit' THEN (x->>'amount')::numeric ELSE 0 END,
      CASE WHEN x->>'side' = 'debit' THEN (x->>'amount')::numeric ELSE 0 END, CASE WHEN x->>'side' = 'credit' THEN (x->>'amount')::numeric ELSE 0 END,
      ev.payload->>'division',
      -- The project dimension is kept only when it agrees with the source division.
      (SELECT p.id FROM projects p WHERE p.organization_id = org AND p.id = nullif(ev.payload->>'projectId', '')::uuid AND p.division = coalesce(ev.payload->>'division', p.division)));
  END LOOP;
  UPDATE accounting_journals SET status = 'posted', posted_by_id = staff, posted_at = now(), version = version + 1, updated_at = now() WHERE organization_id = org AND id = jid;
  PERFORM accounting_event(org, 'journal', jid::text, actor, staff, 'posted', NULL, 'posted', 2, NULL,
    jsonb_build_object('source', ev.event_key, 'mappingId', m.id, 'mappingVersion', m.version, 'policyVersion', pol.version), NULL, correlation);
  RETURN jsonb_build_object('status', 'posted', 'journalId', jid, 'mappingId', m.id, 'mappingVersion', m.version, 'policyVersion', pol.version);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION accounting_integration_reconciliation(org text, as_of date, mode text)
RETURNS TABLE (check_key text, currency text, account_code text, operational numeric, ledger numeric, unposted numeric, difference numeric, status text)
LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE pol accounting_policy_versions := accounting_policy(org); c text; k text; ctl text; op numeric; led numeric; unp numeric; sgn integer;
BEGIN
  IF mode NOT IN ('ledger','shadow') THEN RAISE EXCEPTION 'invalid_reconciliation_mode'; END IF;
  FOREACH c IN ARRAY ARRAY['UGX','USD'] LOOP
    FOREACH k IN ARRAY ARRAY['receivables','unallocatedReceipts','payables','outputTax','disbursements','refunds','withholdingSettlements'] LOOP
      ctl := CASE WHEN k IN ('disbursements','refunds','withholdingSettlements') THEN NULL ELSE accounting_integration_control_account(org, k) END;
      CONTINUE WHEN k IN ('receivables','unallocatedReceipts','payables','outputTax') AND ctl IS NULL;
      -- Operational balance, from the business records as at the date (Kampala dates, the same date
      -- basis as the captured events).
      op := CASE k
        WHEN 'receivables' THEN
          coalesce((SELECT sum(total) FROM invoices WHERE organization_id = org AND invoices.currency = c AND status IN ('issued','void') AND accounting_kampala_date(issued_at) <= as_of
            AND NOT (status = 'void' AND accounting_kampala_date(voided_at) <= as_of)), 0)
          - coalesce((SELECT sum(total) FROM credit_notes WHERE organization_id = org AND credit_notes.currency = c AND status IN ('issued','void') AND accounting_kampala_date(issued_at) <= as_of
            AND NOT (status = 'void' AND accounting_kampala_date(voided_at) <= as_of)), 0)
          - coalesce((SELECT sum(a.amount) FROM payment_allocations a JOIN payments p ON p.organization_id = a.organization_id AND p.id = a.payment_id
            WHERE a.organization_id = org AND a.currency = c AND p.status = 'confirmed' AND accounting_kampala_date(a.created_at) <= as_of), 0)
          + coalesce((SELECT sum(r.amount) FROM payment_allocation_reversals r JOIN payment_refunds f ON f.organization_id = r.organization_id AND f.id = r.refund_id
            WHERE r.organization_id = org AND f.currency = c AND f.status = 'completed' AND accounting_kampala_date(greatest(f.completed_at, r.created_at)) <= as_of), 0)
          - coalesce((SELECT sum(w.amount) FROM invoice_withholdings w WHERE w.organization_id=org AND w.currency=c
            AND accounting_kampala_date(w.created_at)<=as_of AND (w.voided_at IS NULL OR accounting_kampala_date(w.voided_at)>as_of)),0)
        WHEN 'unallocatedReceipts' THEN
          coalesce((SELECT sum(amount) FROM payments WHERE organization_id = org AND payments.currency = c AND status = 'confirmed' AND accounting_kampala_date(received_at) <= as_of), 0)
          - coalesce((SELECT sum(a.amount) FROM payment_allocations a JOIN payments p ON p.organization_id = a.organization_id AND p.id = a.payment_id
            WHERE a.organization_id = org AND a.currency = c AND p.status = 'confirmed' AND accounting_kampala_date(a.created_at) <= as_of), 0)
          - coalesce((SELECT sum(amount) FROM payment_refunds WHERE organization_id = org AND payment_refunds.currency = c AND status = 'completed' AND accounting_kampala_date(completed_at) <= as_of), 0)
          + coalesce((SELECT sum(r.amount) FROM payment_allocation_reversals r JOIN payment_refunds f ON f.organization_id = r.organization_id AND f.id = r.refund_id
            WHERE r.organization_id = org AND f.currency = c AND f.status = 'completed' AND accounting_kampala_date(greatest(f.completed_at, r.created_at)) <= as_of), 0)
        WHEN 'payables' THEN
          -- Only liabilities the approved policy actually recognized (approval events that produced an entry).
          coalesce((SELECT sum(e.total) FROM expenses e JOIN accounting_integration_events ev ON ev.organization_id = e.organization_id AND ev.event_key = 'expense_approved:' || e.id
            WHERE e.organization_id = org AND e.currency = c AND ev.status = CASE WHEN mode = 'shadow' THEN 'shadowed' ELSE 'posted' END AND ev.effective_date <= as_of), 0)
          - coalesce((SELECT sum(d.amount) FROM expense_disbursements d JOIN accounting_integration_events ev ON ev.organization_id = d.organization_id AND ev.event_key = 'expense_approved:' || d.expense_id
            WHERE d.organization_id = org AND d.currency = c AND ev.status = CASE WHEN mode = 'shadow' THEN 'shadowed' ELSE 'posted' END AND d.paid_on <= as_of
              AND NOT (d.status = 'void' AND accounting_kampala_date(d.voided_at) <= as_of)), 0)
        WHEN 'outputTax' THEN
          coalesce((SELECT sum(tax_amount) FROM invoices WHERE organization_id = org AND invoices.currency = c AND status IN ('issued','void') AND accounting_kampala_date(issued_at) <= as_of
            AND NOT (status = 'void' AND accounting_kampala_date(voided_at) <= as_of)), 0)
          - coalesce((SELECT sum(tax_amount) FROM credit_notes WHERE organization_id = org AND credit_notes.currency = c AND status IN ('issued','void') AND accounting_kampala_date(issued_at) <= as_of
            AND NOT (status = 'void' AND accounting_kampala_date(voided_at) <= as_of)), 0)
        WHEN 'withholdingSettlements' THEN
          coalesce((SELECT sum(w.amount) FROM invoice_withholdings w WHERE w.organization_id=org AND w.currency=c
            AND accounting_kampala_date(w.created_at)<=as_of AND (w.voided_at IS NULL OR accounting_kampala_date(w.voided_at)>as_of)),0)
        WHEN 'disbursements' THEN
          coalesce((SELECT sum(amount) FROM expense_disbursements WHERE organization_id = org AND expense_disbursements.currency = c AND paid_on <= as_of
            AND NOT (status = 'void' AND accounting_kampala_date(voided_at) <= as_of)), 0)
        ELSE
          coalesce((SELECT sum(amount) FROM payment_refunds WHERE organization_id = org AND payment_refunds.currency = c AND status = 'completed' AND accounting_kampala_date(completed_at) <= as_of), 0)
      END;
      -- Ledger side. Account checks use the control account balance (asset: debit - credit;
      -- liability: credit - debit). Traced checks sum the entries made for those source events.
      sgn := CASE WHEN k = 'receivables' THEN 1 ELSE -1 END;
      IF ctl IS NOT NULL THEN
        IF mode = 'ledger' THEN
          led := CASE WHEN c = pol.functional_currency THEN coalesce((SELECT sum(l.functional_debit - l.functional_credit) FROM accounting_journal_lines l
            JOIN accounting_journals j ON j.organization_id = l.organization_id AND j.id = l.journal_id JOIN accounting_accounts a ON a.organization_id = l.organization_id AND a.id = l.account_id
            WHERE l.organization_id = org AND j.status = 'posted' AND j.entry_date <= as_of AND a.code = ctl AND l.currency = c), 0) * sgn ELSE 0 END;
        ELSE
          led := coalesce((SELECT sum(s.debit - s.credit) FROM accounting_shadow_lines s WHERE s.organization_id = org AND s.account_code = ctl AND s.currency = c AND s.entry_date <= as_of), 0) * sgn;
        END IF;
      ELSE
        led := coalesce((SELECT sum(CASE WHEN ev.event_type IN ('disbursement_voided','withholding_voided') THEN -ev.amount ELSE ev.amount END) FROM accounting_integration_events ev
          LEFT JOIN accounting_journals j ON j.organization_id = ev.organization_id AND j.id = ev.journal_id
          WHERE ev.organization_id = org AND ev.currency = c AND ev.event_type = ANY (CASE WHEN k = 'disbursements' THEN ARRAY['disbursement_recorded','disbursement_voided'] WHEN k='withholdingSettlements' THEN ARRAY['withholding_recorded','withholding_voided'] ELSE ARRAY['refund_completed'] END)
            AND ((mode = 'ledger' AND ev.status = 'posted' AND j.entry_date <= as_of) OR (mode = 'shadow' AND ev.status = 'shadowed' AND coalesce(ev.posting_date, ev.effective_date) <= as_of))), 0);
      END IF;
      -- Captured events that should affect this balance but are not reflected by the date.
      unp := coalesce((SELECT sum(ev.amount * CASE
          WHEN k = 'receivables' THEN CASE ev.event_type WHEN 'invoice_issued' THEN 1 WHEN 'credit_note_voided' THEN 1 WHEN 'allocation_reversed' THEN 1 WHEN 'withholding_voided' THEN 1
            WHEN 'invoice_voided' THEN -1 WHEN 'credit_note_issued' THEN -1 WHEN 'payment_allocated' THEN -1 WHEN 'withholding_recorded' THEN -1 ELSE 0 END
          WHEN k = 'unallocatedReceipts' THEN CASE ev.event_type WHEN 'payment_confirmed' THEN 1 WHEN 'allocation_reversed' THEN 1 WHEN 'payment_allocated' THEN -1 WHEN 'refund_completed' THEN -1 ELSE 0 END
          WHEN k = 'outputTax' THEN 0
          WHEN k = 'payables' THEN 0
          WHEN k = 'withholdingSettlements' THEN CASE ev.event_type WHEN 'withholding_recorded' THEN 1 WHEN 'withholding_voided' THEN -1 ELSE 0 END
          WHEN k = 'disbursements' THEN CASE ev.event_type WHEN 'disbursement_recorded' THEN 1 WHEN 'disbursement_voided' THEN -1 ELSE 0 END
          ELSE CASE ev.event_type WHEN 'refund_completed' THEN 1 ELSE 0 END END)
        FROM accounting_integration_events ev
        LEFT JOIN accounting_journals j ON j.organization_id = ev.organization_id AND j.id = ev.journal_id
        WHERE ev.organization_id = org AND ev.currency = c AND ev.effective_date <= as_of AND ev.status <> 'no_effect'
          AND NOT ((mode = 'ledger' AND ev.status = 'posted' AND j.entry_date <= as_of) OR (mode = 'shadow' AND ev.status = 'shadowed' AND coalesce(ev.posting_date, ev.effective_date) <= as_of))), 0);
      IF k = 'outputTax' THEN
        unp := coalesce((SELECT sum((ev.payload->>'tax')::numeric * CASE ev.event_type WHEN 'invoice_issued' THEN 1 WHEN 'credit_note_voided' THEN 1 ELSE -1 END)
          FROM accounting_integration_events ev LEFT JOIN accounting_journals j ON j.organization_id = ev.organization_id AND j.id = ev.journal_id
          WHERE ev.organization_id = org AND ev.currency = c AND ev.effective_date <= as_of AND ev.status <> 'no_effect'
            AND ev.event_type IN ('invoice_issued','invoice_voided','credit_note_issued','credit_note_voided') AND (ev.payload->>'tax') IS NOT NULL
            AND NOT ((mode = 'ledger' AND ev.status = 'posted' AND j.entry_date <= as_of) OR (mode = 'shadow' AND ev.status = 'shadowed' AND coalesce(ev.posting_date, ev.effective_date) <= as_of))), 0);
      END IF;
      CONTINUE WHEN op = 0 AND led = 0 AND unp = 0;
      check_key := k; currency := c; account_code := ctl; operational := op; ledger := led; unposted := unp; difference := op - led;
      status := CASE WHEN op = led THEN 'matched' WHEN op - led = unp THEN 'explained' ELSE 'unexplained' END;
      RETURN NEXT;
    END LOOP;
  END LOOP;
END $$;
