# Staff notifications

The admin bell shows recent WhatsApp messages, customer-care requests and handoffs (administrators only), leads/follow-ups, confirmed payments, overdue invoices, recent expenses and pending expense approvals, assigned task changes and project/milestone updates, and delivery failures. Every event remains scoped to the staff member’s current permission and ownership. Read status is stored per organization and user. Push messages use fixed event-category labels and safe module routes; no phone numbers, message contents, customer names, amounts, or record identifiers are sent to a push provider. The app rechecks access when opened. Devices receive events created after they subscribed. The feed retains seven days of activity and shows at most 30 recent entries.

## Setup

1. Apply `drizzle-current/0025_staff_notifications.sql` using the normal reviewed migration process before deploying the application.
2. Generate a VAPID key pair with `npx web-push generate-vapid-keys`. Store the public key as `NEXT_PUBLIC_WEB_PUSH_KEY`, the private key as `WEB_PUSH_PRIVATE_KEY`, and a contact such as `mailto:admin@example.com` as `WEB_PUSH_SUBJECT`. Keep the private key secret and stable across deployments.
3. Set a random `NOTIFICATION_WORKER_SECRET` of at least 32 characters in the application and as a secret on `deployment/notification-scheduler`; deploy the scheduler after the application. It ticks once per minute, calls the protected worker when KV indicates work is due, and uses the existing minute tick for a three-hour safety run. Verify the cron, KV binding, and server logs after deployment.
4. Staff opt in using the bell on each browser/device. A supported secure origin is required; on iOS, Web Push requires an installed Home Screen web app. The bell warns when alerts are off, blocked, unsupported, or unverified. Then choose **Send test notification**: the endpoint is authenticated, checks ownership of the registered device, and limits tests to one per user per minute. Success means the push provider accepted the message, not that the operating system displayed it. Confirm the notification on the device and tap it to check navigation.

An unavailable push provider is retried on the next run; expired subscriptions are removed. A recovered lease can result in a repeated notification if a provider accepted a request just before a worker stopped. Push is not a substitute for the in-app feed. Revoked or suspended staff are excluded on the next worker run. Do not send private record content in push payloads.

## Troubleshooting

If there are zero rows in `staff_push_subscriptions`, no device opted in. If there is a subscription but tests fail, confirm the stable VAPID key pair, browser/OS permissions, and provider response status. A 404/410 provider response expires the registration; enable the device again. If a test succeeds but WhatsApp alerts do not appear, check that new signed messages actually reach the webhook and are stored in `whatsapp_messages`; an inactive inbox cannot produce message notifications. Do not rotate secrets or replay customer messages simply to test push.
