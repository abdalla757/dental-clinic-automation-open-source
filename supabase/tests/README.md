# Disposable acceptance tests

Use Node.js 24 and PostgreSQL 17. Install the dependencies in a separate temporary directory. For example, on PowerShell from the project root:

```powershell
$tools = Join-Path ([IO.Path]::GetTempPath()) ('clinic-test-tools-' + [guid]::NewGuid())
npm.cmd install --prefix $tools --no-save --no-package-lock embedded-postgres@17.12.0-beta.19 pg@8.16.3
$env:CLINIC_TEST_NODE_MODULES = Join-Path $tools 'node_modules'
node --test supabase/tests/phase1.test.mjs
```

The database suite starts a loopback PostgreSQL cluster with synthetic fixtures and a minimal Supabase Auth shim. It verifies transactional booking and database roles. The dashboard quickstart covers actual Supabase Auth separately.

Use a Linux environment with only the loopback interface, the pinned n8n 2.48.8 CLI and PostgreSQL binaries compatible with that environment for the native workflow checks. Set `CLINIC_TEST_NODE_MODULES` to the directory containing the Linux test dependencies and `CLINIC_TEST_N8N_BIN` to the pinned CLI entry point. Run these modes separately from the project root:

```sh
CLINIC_TEST_TASK22J=1 node --test supabase/tests/phase2.test.mjs
CLINIC_TEST_TASK22K=1 node --test supabase/tests/phase2.test.mjs
```

Both modes use synthetic data. The assistant case uses a loopback OpenRouter emulator and exercises bounded retries, stale-reply suppression, approved fact selection, and booking during inference. Never add live credentials to the harness. Without `CLINIC_TEST_N8N_BIN`, the native case is skipped. To rerun just the 22K native acceptance after database checks pass, set `CLINIC_TEST_TASK22K_NATIVE_ONLY=1` in addition to `CLINIC_TEST_TASK22K=1`.

## Prior evidence

The private source baseline recorded restricted Telegram and dashboard acceptance. The 22K source recorded seven isolated database assistant cases passing and a subsequent native-only run with six passes and zero failures or skips. The sanitized export requires the clean-copy checks in the [quickstart](../../docs/QUICKSTART.md#publication-verification).
