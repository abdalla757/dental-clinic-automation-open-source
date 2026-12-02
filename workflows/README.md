# n8n workflows

These draft exports target n8n 2.48.8. Regenerate them with `node workflows/build-phase2.mjs` from the repository root. Use the [offline test guide](../supabase/tests/README.md) to validate without messages or paid inference.

| File | Purpose | Local configuration |
| --- | --- | --- |
| `telegram-ingress.json` | Authenticate and record Telegram receipts | HTTP Header Auth for `X-Telegram-Bot-Api-Secret-Token` and dedicated Postgres worker credential |
| `telegram-worker.json` | Process receipts and send outbox messages | Dedicated Postgres worker credential and native Telegram API credential |
| `telegram-assistant-worker.json` | Select approved fact references and render them locally | Separate restricted Postgres credential and native OpenRouter credential, only for approved assistant testing |
| `clinic-error-workflow.json` | Format operator alerts | Placeholder destination. Leave unpublished for local development. |

Credential names are examples. Create and bind your own credentials in n8n. The ingress path is a demo placeholder. When configuring another instance, choose your own webhook path and configure the matching route, authentication header and Telegram webhook in that instance. The public source contains no clinic endpoint or enrollment configuration. Keep the private workflow and any editor endpoint behind your deployment's access controls.

The worker bridge uses the restricted `clinic_telegram_worker` database role through a dedicated mapped login. The assistant uses a separate `clinic_assistant_worker` role and is disabled by default in the database. Leave the assistant draft unpublished with the provider credential unbound. The quickstart uses the loopback emulators for end-to-end checks.
