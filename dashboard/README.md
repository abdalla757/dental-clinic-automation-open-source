# Staff dashboard

Use Node.js 24 and run these commands from this directory.

```sh
npm ci
npm run typecheck
npm run build
npm run dev
```

Use the [local quickstart](../docs/QUICKSTART.md) for the disposable database and staff setup.
target configuration, installation order, HTTPS hosting and staging sign-off.

Create a local `.env.local` from `.env.example` with an approved Supabase project URL and an `sb_publishable_` key. For local development use the disposable Supabase API endpoint. The frontend uses the `public` schema and the existing staff roles and transition RPC. Staff accounts must already exist in Supabase Auth and have an active `clinic_staff` assignment. Never put server credentials in the dashboard environment.

The browser restores the Auth session within the same tab. It keeps visit drafts and pending transition payloads in memory. Logout or an account change discards that state.

Reception can correct a patient's phone from appointment detail or the pending treatment queue. PostgreSQL validates the number and records reception as its source. Appointment detail also lets reception cancel a confirmed appointment with an internal reason or mark a no-show after its start. Both actions use existing scheduling and audit rules and appear in Exceptions.

Reception can open a completed appointment, choose an active service and an
available clinic-local time, and explicitly confirm an agreed follow-up. The
appointment links to the completed visit. If the response is lost, use **Retry
same follow-up request** while the dashboard session remains open. This
reuses the request UUID and returns the existing appointment if it committed.

The receptionist's pending treatment queue uses the protected
`clinic_pending_treatment_requests` RPC. It shows the recorded phone number,
configured duration, original requested time, and database-reported hold.
Reception can confirm the original or choose an alternative from
`clinic_treatment_alternative_slots` on any available future date after the
patient agrees by phone. Unreachable patients and expired holds stay pending.
The dashboard disables alternative approval without a recorded contact phone.
Retry an uncertain approval in the same session to preserve its request UUID.

Run `npm test` with Playwright Chromium available. Set `DASHBOARD_BROWSER` to an existing compatible Chromium executable to use that browser in a fresh headless context. The test suite intercepts local Auth and Data API requests with synthetic fixtures. It verifies frontend behavior. Real Auth, PostgREST, and RLS over HTTP require a disposable Supabase stack.
