# Local quickstart

Use a disposable development machine or isolated Docker context, Node.js 24 with npm, the Supabase CLI and a Docker-compatible engine. The dashboard runs on loopback. This walkthrough is for synthetic data.

## 1. Start local Supabase

From the export root, using its own local stack:

```sh
supabase init
supabase start
```

Keep the default project local and loopback-only. Use a dedicated Docker network with loopback host binding if needed. The CLI applies the migrations in `supabase/migrations/`. Run `supabase status` locally to find your API URL, Studio URL and publishable key. Use PostgreSQL 17 for parity with the recorded isolated acceptance. [Supabase local development](https://supabase.com/docs/guides/local-development)

Use local Studio to create two confirmed Auth users with synthetic addresses such as `doctor@example.test` and `reception@example.test`. Use unique local passwords. Copy the Auth UUIDs into this SQL and run it against the local database as an administrator:

```sql
insert into public.clinic_staff (user_id, role, active)
values ('<LOCAL_DOCTOR_AUTH_UUID>', 'doctor', true),
       ('<LOCAL_RECEPTION_AUTH_UUID>', 'receptionist', true);

insert into public.clinic_settings (name, timezone)
values ('Example dental clinic', 'UTC');

insert into public.clinic_working_hours (iso_day, opens_at, closes_at)
select day, '09:00', '17:00' from generate_series(1, 7) as days(day);

insert into public.clinic_services (name, kind, duration_minutes)
values ('Demo examination', 'examination', 30),
       ('Demo treatment', 'treatment', 60);
```

The automated test seed creates synthetic Auth rows for an isolated database shim. For the dashboard walkthrough, use the Auth accounts created above.

## 2. Run the dashboard

Create `dashboard/.env.local` using `dashboard/.env.example`:

```dotenv
VITE_SUPABASE_URL=http://127.0.0.1:54321
VITE_SUPABASE_PUBLISHABLE_KEY=<LOCAL_PUBLISHABLE_KEY>
```

Use your local status output if the port differs. The browser environment accepts only the public-facing key. Keep database passwords and server keys in their own credential stores.

```sh
cd dashboard
npm ci
npm run typecheck
npm run build
npm run dev
```

Open `http://127.0.0.1:5173`. Sign in separately as doctor and receptionist. Verify that each sees the expected role and only its permitted actions.

## 3. Check Telegram offline

Use the local emulator instructions in the [test guide](../supabase/tests/README.md). The checks exercise ingress, booking and delivery without Telegram credentials or patient data. To inspect the exports manually, import them into a fresh loopback n8n 2.48.8 instance and leave them unpublished. See [workflow setup](../workflows/README.md) for the credential placeholders and authentication boundary. Leave the assistant and operator alerts disabled.

## Publication verification

On a clean copy of the proposed public tree, execute the dashboard install, typecheck and build, apply the migrations to a new local Supabase stack, and verify both staff sign-ins. Run the focused offline Telegram 22J and assistant 22K-A checks using synthetic fixtures. Inspect generated workflow diffs and confirm all imports are inactive, no provider or Telegram credentials are bound, and the database assistant setting is off. Record the versions and executed results, then scan the final tree and first public commit before publication.
