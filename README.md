# Dental Clinic Automation

Dental Clinic Automation is a reference application for a single-chair dental clinic. Patients use a private Telegram chat to register, book examinations, request treatments and view appointments. Clinic staff use a React dashboard for approvals, check-in, visits and follow-up booking.

Supabase PostgreSQL owns authorization, scheduling and transaction integrity. n8n processes Telegram updates and delivers messages from a durable outbox. The administrative assistant is optional and disabled by default.

## Start here

- [Local quickstart](docs/QUICKSTART.md) opens the staff dashboard against a disposable Supabase stack and explains the offline Telegram checks.
- [Workflow setup](workflows/README.md) describes the unbound n8n exports.
- [Contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md) cover participation and responsible disclosure.

Use synthetic data for development and demonstrations. Real clinic operation needs a separate deployment, privacy and security review.

## Repository layout

| Path | Contents |
| --- | --- |
| `dashboard/` | Staff interface, lockfile and browser checks |
| `supabase/` | Schema migrations, restricted database APIs and synthetic acceptance fixtures |
| `workflows/` | n8n workflow generator and inactive JSON exports |
| `ops/task-22k-b/` | Optional isolated assistant preparation and synthetic fact matrix |

## License

Project source is available under the [MIT License](LICENSE). External dependencies and services retain their own terms. See [third-party licensing and notices](docs/LICENSING-REVIEW.md).
