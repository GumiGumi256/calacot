# Client withholding accounting and reconciliation

Migration: `0037_withholding_accounting.sql`. This extends the existing accounting integration and
does not activate production posting, create a mapping, choose accounts, backfill data, or claim tax credits.

## Staff workflow

1. Record the actual amount withheld on the invoice. The sales balance is reduced immediately, as before.
2. Open **Accounting → Integration → Client withholding**, or follow **Review accounting events and
   certificates** from the invoice. Filter records needing accounting attention or certificates to collect.
3. Finance proposes a `Client tax withholding recorded` event mapping in Event mappings; a different
   authorized accountant approves it. Accounts must already be active, postable and currency-compatible.
   A possible treatment for review is debit an approved withholding receivable account and credit the
   approved trade-receivables account. Codes 1280 and 1200 are examples from the proposed chart, not defaults
   installed or approved by this release. The accountant determines recognition and supporting evidence.
4. If historical events are missing, an integration operator explicitly runs **Capture historical records**.
   This scans all supported source types, not just the current filter. It creates missing events once,
   including cancelled withholding and its original settlement. It posts nothing.
5. **Process waiting events** uses the current approved integration stage. Shadow results are previews;
   only a journal explicitly shown as posted is in the general ledger. Missing mappings, dependencies,
   closed periods and unsupported currencies remain visible exceptions with existing retry/re-date controls.
6. Cancelling a withholding restores the sales balance and captures a cancellation event. Its accounting
   correction reverses the original settlement exactly, retaining the original accounts and source links.

Read access requires `accounting_read`; processing/historical capture requires
`accounting_integration_operate`; mapping proposal requires `accounting_manage`; mapping approval requires
`accounting_policy_approve` and a different person. Reads authorize before querying and are not cached.
Sales/project-manager roles without these permissions cannot open the accounting register. Invoice links
are offered only to callers with `invoices_read`; destination routes independently authorize access.

## Event contract

| Event | Identity | Date | Depends on |
|---|---|---|---|
| `withholding_recorded` | `withholding_recorded:<withholding UUID>` | Kampala date of the source record's `created_at` | The original `invoice_issued` event |
| `withholding_voided` | `withholding_voided:<withholding UUID>` | Kampala date of `voided_at` | The original `withholding_recorded` event |

Both use `invoice_withholdings` as their source, carry its exact amount/currency and link to the invoice,
client, project and division. A captured snapshot is immutable. Source certificate evidence can arrive
later: the register shows its current reference/date separately from the snapshot. Certificate arrival
and retries create no new settlement or journal. A cancellation cannot post before an original that has
been re-dated forward, in either shadow or ledger mode.

Capture follows the existing disabled/shadow/isolated-test gates and failure queue. Failed capture does
not block the source transaction; explicit historical capture recovers missing events. Event and journal
identities prevent duplicate posting. Voids are source corrections, never edits to a posted journal.

## Reconciliation

**Invoice receivables** now subtracts active client withholding as at the selected date. A subsequent
cancellation restores it from the cancellation date onward. Captured but unposted settlement and reversal
events explain the corresponding signed difference, including forward-dated entries.

**Client withholding settlements** is a traced check: operational recorded amounts less cancellations
versus amounts represented by posted settlement/reversal events (or shadowed events in shadow mode).
It is not the ledger balance of the withholding asset account: that account may also contain separately
approved tax-credit utilization or other adjustments. It is not a claim that a tax credit is eligible.
Uncaptured or intentionally no-entry differences remain visible; no balancing adjustment is invented.
Currencies are always separate. Historical as-of reporting uses actual source and cancellation dates.

Example verified with fictional data and an approved fixture mapping: a 200,000 invoice, 188,000 cash
allocation and 12,000 withholding produce no remaining invoice receivable. The withholding settlement
debits the fixture withholding account and credits receivables. Cancelling it reverses those two lines,
restoring 12,000 receivable without changing revenue or cash.

## Release and verification

Apply migration 0037 before deploying the catalogue/UI changes. Existing invoice/withholding rows and
all prior migrations are preserved. No stage or mapping is created/changed by the migration. The current
production-activation constraint remains in place: approval of this feature is not approval to enable live
automatic accounting. Accountant sign-off and the existing go-live process still govern activation.
The dormant `withholding_tax_records` tax module and income-tax credit claim process are unchanged.

- `npm run test:withholding-accounting`: full-chain isolated database tests, migration preservation,
  historical capture, mapping approval, shadow/posted settlements, current evidence vs captured snapshots,
  retries, exact source-linked reversals, historical dates, transactional rollback, currencies and periods.
- `npm run test:accounting:integration`: catalogue parity and existing integration/authorization regressions,
  including the new register's read access and revoked sessions.
- Existing withholding, client statement and design-system suites verify surrounding behavior.

These tests use local fictional data and mocked identity/provider boundaries. They are not production
posting, accountant sign-off, real-provider delivery or human browser acceptance evidence.
