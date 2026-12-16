import { sql, type SQL } from "drizzle-orm";
import { balanceExpression } from "@/lib/sales/queries";

/** Runs a query; the app passes db.execute, tests pass an in-memory PostgreSQL. */
export type StatementExec = <T extends Record<string, unknown>>(query: SQL) => Promise<{ rows: T[] }>;

export type StatementPeriod = { from: string; to: string };
export type StatementRow = {
  id: string;
  date: string;
  kind: "invoice" | "payment" | "credit_note" | "refund" | "withholding" | "withholding_void";
  reference: string;
  description: string;
  debit: string;
  credit: string;
  balance: string;
};
export type StatementAging = { current: string; days1to30: string; days31to60: string; days61to90: string; over90: string };
export type OpenInvoice = { id: string; number: string; issuedOn: string; dueOn: string | null; total: string; balance: string; daysLate: number };
export type CurrencyStatement = {
  currency: string;
  opening: string;
  invoiced: string;
  received: string;
  closing: string;
  rows: StatementRow[];
  /** Open invoices and ageing describe today, so they are only given when the period ends today. */
  open: OpenInvoice[] | null;
  aging: StatementAging | null;
  /** Confirmed payments not yet applied to an invoice; already counted in the closing balance. */
  unapplied: string;
  awaitingVerification: { count: number; amount: string };
};
export type ClientStatement = {
  client: { name: string; legalName: string; address: string; taxIdentifier: string };
  issuer: { legalName: string; address: string; email: string; phone: string; taxIdentifier: string };
  period: StatementPeriod;
  today: string;
  currencies: CurrencyStatement[];
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (value: string) => ISO_DATE.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/** Today's calendar date in Kampala. */
export function kampalaToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala" }).format(now);
}

/**
 * The statement period from request input. Defaults to 1 January of this year up to today; the end
 * is never after today and the start never after the end. Invalid dates fall back to the defaults.
 */
export function statementPeriod(input: { from?: string | null; to?: string | null }, today: string): StatementPeriod {
  let to = input.to && validDate(input.to) ? input.to : today;
  if (to > today) to = today;
  let from = input.from && validDate(input.from) ? input.from : `${today.slice(0, 4)}-01-01`;
  if (from > to) from = to;
  return { from, to };
}

const kampalaDate = (column: SQL) => sql`(${column} AT TIME ZONE 'Africa/Kampala')::date`;

/**
 * One client's account, per currency (amounts in different currencies are never added together).
 * Invoices and completed refunds raise what the client owes; confirmed payments (in full, whether or
 * not applied to an invoice), issued credit notes and tax withheld by the client reduce it (a voided
 * withholding is added back on the day it was voided). Drafts, void documents, payments still
 * awaiting verification or rejected, and pending refunds are left out. Allocation reversals move money
 * between invoices and unapplied funds inside the account, so they do not change its balance.
 * Dates are Kampala calendar dates.
 */
export async function readClientStatement(exec: StatementExec, org: string, clientId: string, period: StatementPeriod, today: string): Promise<ClientStatement | null> {
  const [client, issuer] = await Promise.all([
    exec<{ name: string; legal_name: string | null; address: Record<string, string> | null; tax_identifier: string | null }>(sql`
      SELECT display_name AS name,legal_name,billing_address AS address,tax_identifier FROM clients WHERE organization_id=${org} AND id=${clientId}::uuid`),
    exec<{ legal_name: string; address: string | null; email: string | null; phone: string | null; tax_identifier: string | null }>(sql`
      SELECT legal_name,billing_address AS address,email,phone,tax_identifier FROM organizations WHERE id=${org}`),
  ]);
  const c = client.rows[0];
  if (!c) return null;
  const entries = sql`
    SELECT 'invoice' AS kind,1 AS sort,i.id,${kampalaDate(sql`i.issued_at`)} AS on_date,i.issued_at AS at,i.currency,i.number AS reference,
      concat_ws(' · ','Invoice',nullif(p.name,''),CASE WHEN i.due_on IS NOT NULL THEN 'due '||to_char(i.due_on,'FMDD Mon YYYY') END) AS description,
      i.total AS debit,0::numeric AS credit
    FROM invoices i LEFT JOIN projects p ON p.id=i.project_id AND p.organization_id=i.organization_id
    WHERE i.organization_id=${org} AND i.client_id=${clientId}::uuid AND i.status='issued'
    UNION ALL
    SELECT 'payment',2,p.id,${kampalaDate(sql`p.received_at`)},p.received_at,p.currency,coalesce(p.receipt_number,'Payment'),
      concat_ws(' · ','Payment received',CASE p.method WHEN 'mobile_money' THEN 'Mobile money' WHEN 'bank_transfer' THEN 'Bank transfer' WHEN 'cash' THEN 'Cash' ELSE 'Other' END,nullif(p.reference,'')),
      0,p.amount
    FROM payments p WHERE p.organization_id=${org} AND p.client_id=${clientId}::uuid AND p.status='confirmed'
    UNION ALL
    SELECT 'credit_note',3,cn.id,${kampalaDate(sql`cn.issued_at`)},cn.issued_at,cn.currency,coalesce(cn.number,'Credit note'),
      concat_ws(' · ','Credit note',CASE WHEN i.number IS NOT NULL THEN 'for '||i.number END),0,cn.total
    FROM credit_notes cn LEFT JOIN invoices i ON i.id=cn.invoice_id AND i.organization_id=cn.organization_id
    WHERE cn.organization_id=${org} AND cn.client_id=${clientId}::uuid AND cn.status='issued'
    UNION ALL
    SELECT 'refund',4,f.id,${kampalaDate(sql`f.completed_at`)},f.completed_at,f.currency,coalesce(nullif(f.reference,''),'Refund'),
      concat_ws(' · ','Refund',p.receipt_number),f.amount,0
    FROM payment_refunds f JOIN payments p ON p.id=f.payment_id AND p.organization_id=f.organization_id
    WHERE f.organization_id=${org} AND f.client_id=${clientId}::uuid AND f.status='completed' AND f.completed_at IS NOT NULL
    UNION ALL
    SELECT 'withholding',5,w.id,${kampalaDate(sql`w.created_at`)},w.created_at,w.currency,coalesce(w.certificate_reference,'Certificate pending'),
      concat_ws(' · ','Tax withheld by client','for '||i.number),0,w.amount
    FROM invoice_withholdings w JOIN invoices i ON i.id=w.invoice_id AND i.organization_id=w.organization_id
    WHERE w.organization_id=${org} AND w.client_id=${clientId}::uuid
    UNION ALL
    SELECT 'withholding_void',6,w.id,${kampalaDate(sql`w.voided_at`)},w.voided_at,w.currency,coalesce(w.certificate_reference,'Withholding'),
      concat_ws(' · ','Withholding cancelled','for '||i.number),w.amount,0
    FROM invoice_withholdings w JOIN invoices i ON i.id=w.invoice_id AND i.organization_id=w.organization_id
    WHERE w.organization_id=${org} AND w.client_id=${clientId}::uuid AND w.voided_at IS NOT NULL`;
  const ledgerQuery = exec<{ currency: string; opening: string; invoiced: string; received: string; closing: string }>(sql`
      WITH e AS (${entries})
      SELECT currency,
        coalesce(sum(debit-credit) FILTER (WHERE on_date<${period.from}::date),0)::text AS opening,
        coalesce(sum(debit) FILTER (WHERE on_date BETWEEN ${period.from}::date AND ${period.to}::date),0)::text AS invoiced,
        coalesce(sum(credit) FILTER (WHERE on_date BETWEEN ${period.from}::date AND ${period.to}::date),0)::text AS received,
        coalesce(sum(debit-credit) FILTER (WHERE on_date<=${period.to}::date),0)::text AS closing
      FROM e GROUP BY currency`);
  const rowsQuery = exec<{ id: string; currency: string; kind: StatementRow["kind"]; on_date: string; reference: string; description: string; debit: string; credit: string; balance: string }>(sql`
      WITH e AS (${entries}), running AS (
        SELECT *,sum(debit-credit) OVER (PARTITION BY currency ORDER BY on_date,at,sort,id ROWS UNBOUNDED PRECEDING) AS balance FROM e)
      SELECT id::text,currency,kind,on_date::text,reference,description,debit::text,credit::text,balance::text
      FROM running WHERE on_date BETWEEN ${period.from}::date AND ${period.to}::date ORDER BY currency,on_date,at,sort,id`);
  const openQuery = exec<{ id: string; currency: string; number: string; issued_on: string; due_on: string | null; total: string; balance: string; days_late: number }>(sql`
      SELECT * FROM (SELECT i.id::text,i.currency,i.number,${kampalaDate(sql`i.issued_at`)}::text AS issued_on,i.due_on::text,i.total::text,
        (${balanceExpression})::text AS balance,greatest(${today}::date-coalesce(i.due_on,${today}::date),0) AS days_late
      FROM invoices i WHERE i.organization_id=${org} AND i.client_id=${clientId}::uuid AND i.status='issued') o
      WHERE balance::numeric>0 ORDER BY due_on NULLS LAST,issued_on,number`);
  const fundsQuery = exec<{ currency: string; unapplied: string; pending_count: number; pending_amount: string }>(sql`
      SELECT currency,
        coalesce(sum(greatest(available,0)) FILTER (WHERE status='confirmed'),0)::text AS unapplied,
        count(*) FILTER (WHERE status='submitted')::int AS pending_count,
        coalesce(sum(amount) FILTER (WHERE status='submitted'),0)::text AS pending_amount
      FROM (SELECT p.currency,p.status,p.amount,
          p.amount-coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.organization_id=p.organization_id AND a.payment_id=p.id),0)
            -coalesce((SELECT sum(f.amount) FROM payment_refunds f WHERE f.organization_id=p.organization_id AND f.payment_id=p.id AND f.status='completed'),0) AS available
        FROM payments p WHERE p.organization_id=${org} AND p.client_id=${clientId}::uuid AND p.status IN ('confirmed','submitted')) f
      GROUP BY currency`);
  const [ledger, rows, open, funds] = await Promise.all([ledgerQuery, rowsQuery, openQuery, fundsQuery]);
  const current = period.to === today;
  const currencies = [...new Set([...ledger.rows, ...open.rows, ...funds.rows].map((r) => r.currency))].sort();
  const zero = "0.00";
  const sum = (values: string[]) => {
    // NUMERIC(17,2) amounts: add as integer cents to avoid float drift.
    const cents = values.reduce((total, v) => total + BigInt(Math.round(Number(v) * 100)), BigInt(0));
    const sign = cents < BigInt(0) ? "-" : "", abs = cents < BigInt(0) ? -cents : cents;
    return `${sign}${abs / BigInt(100)}.${(abs % BigInt(100)).toString().padStart(2, "0")}`;
  };
  return {
    client: {
      name: c.name,
      legalName: c.legal_name && c.legal_name !== c.name ? c.legal_name : "",
      address: [c.address?.line1, c.address?.city, c.address?.country].filter(Boolean).join(", "),
      taxIdentifier: c.tax_identifier ?? "",
    },
    issuer: {
      legalName: issuer.rows[0]?.legal_name ?? "",
      address: issuer.rows[0]?.address ?? "",
      email: issuer.rows[0]?.email ?? "",
      phone: issuer.rows[0]?.phone ?? "",
      taxIdentifier: issuer.rows[0]?.tax_identifier ?? "",
    },
    period,
    today,
    currencies: currencies.map((currency) => {
      const l = ledger.rows.find((r) => r.currency === currency);
      const f = funds.rows.find((r) => r.currency === currency);
      const openRows = open.rows.filter((r) => r.currency === currency).map((r) => ({
        id: r.id, number: r.number, issuedOn: r.issued_on, dueOn: r.due_on, total: r.total, balance: r.balance, daysLate: Number(r.days_late),
      }));
      const bucket = (test: (days: number) => boolean) => sum(openRows.filter((r) => test(r.daysLate)).map((r) => r.balance));
      return {
        currency,
        opening: l?.opening ?? zero,
        invoiced: l?.invoiced ?? zero,
        received: l?.received ?? zero,
        closing: l?.closing ?? zero,
        rows: rows.rows.filter((r) => r.currency === currency).map((r) => ({
          id: r.id, date: r.on_date, kind: r.kind, reference: r.reference, description: r.description, debit: r.debit, credit: r.credit, balance: r.balance,
        })),
        open: current ? openRows : null,
        aging: current
          ? { current: bucket((d) => d === 0), days1to30: bucket((d) => d >= 1 && d <= 30), days31to60: bucket((d) => d >= 31 && d <= 60), days61to90: bucket((d) => d >= 61 && d <= 90), over90: bucket((d) => d > 90) }
          : null,
        unapplied: f?.unapplied ?? zero,
        awaitingVerification: { count: f?.pending_count ?? 0, amount: f?.pending_amount ?? zero },
      };
    }).filter((s) => s.rows.length || Number(s.opening) !== 0 || Number(s.closing) !== 0 || (s.open?.length ?? 0) > 0 || Number(s.unapplied) > 0 || s.awaitingVerification.count > 0),
  };
}
