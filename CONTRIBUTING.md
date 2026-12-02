# Contributing

Use the [local quickstart](docs/QUICKSTART.md) and [test guide](supabase/tests/README.md) to reproduce changes in a disposable environment. Open a small issue for a defect or to discuss a behavioral change.

- Use synthetic datasets, IDs and screenshots. Include reproduction steps, test commands and actual results.
- Keep authorization, idempotency and scheduling constraints in the database. Add a focused regression check for changes at those boundaries.
- Regenerate checked-in workflow exports after editing their source. Leave imports inactive and use example credential names.
- Contribute only work you have permission to share. Include upstream attribution and applicable notices for third-party material.
- Send vulnerability reports through the private channel in [SECURITY.md](SECURITY.md).
