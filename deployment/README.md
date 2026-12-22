# Background schedulers

Three scheduled-only Cloudflare Workers call the app's worker endpoints:

| Folder | Calls | KV key |
| --- | --- | --- |
| `customer-care-scheduler` | `/api/customer-care/worker` | `due:care` |
| `sales-scheduler` | `/api/sales/worker` | `due:sales` |
| `notification-scheduler` | `/api/notifications/worker` | `due:push` |

New work is started straight away by the app (`lib/background/kick.ts` and the WhatsApp webhook), so
the schedulers only handle retries, expired leases and anything an interrupted run missed.

## Wake only when due

Each worker run ends by writing when its queue next has claimable work to the `SCHEDULER_STATE` KV
namespace (`lib/background/due.ts`): `none`, or a time in epoch milliseconds. Each scheduler ticks every
minute and reads that key, which costs no database time. It calls the app only when the time has
come (`deployment/shared/due-gate.mjs`), so an idle Neon database is left asleep.

Safety nets:

- Every three hours at minute 17, the app is called in case a KV write was lost. Customer-care and sales use a separate `17 */3 * * *` trigger; the notification worker uses its existing minute tick for both checks to fit the five-trigger Free account limit.
- A missing or unreadable key, or no KV binding, calls the app once an hour (minute 0).
- Without the `SCHEDULER_KV_*` variables the app publishes nothing, so the schedulers run hourly.

KV use stays inside the free plan: about 4,300 reads a day from the schedulers, and the app writes
only when a value changes (the free plan allows 1,000 writes a day).

## Setup

1. The `calacot-scheduler-state` namespace exists (created December 2026), and its id is in all three
   `wrangler.jsonc` files. On a new account, create one with
   `npx wrangler kv namespace create calacot-scheduler-state` and replace the id.
2. Create a Cloudflare API token with only the **Workers KV Storage: Edit** permission on this account.
3. In Vercel (production), set `CLOUDFLARE_ACCOUNT_ID` (the `account_id` in `wrangler.jsonc`),
   `SCHEDULER_KV_NAMESPACE_ID` (the namespace id in `wrangler.jsonc`) and `SCHEDULER_KV_API_TOKEN` (the token), then
   redeploy the app.
4. Run `npx wrangler deploy` in each of the three scheduler folders.

To check it works, open the KV namespace in the Cloudflare dashboard: after a worker run each
`due:*` key should read `none` or a time. Scheduler logs show no calls while the queues are idle.
