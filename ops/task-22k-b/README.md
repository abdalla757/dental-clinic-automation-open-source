# TASK 22K-B isolated provider test

This package prepares an unpublished native n8n draft with synthetic facts
only. The real-provider run requires separate owner approval. TASK 22K-A's
recorded emulator acceptance is in [the test guide](../../supabase/tests/README.md#prior-evidence).

## Windows editor for manual credential binding

Use PowerShell, Node.js 24 and a fresh user temporary directory outside the
checkout. From the repository root, install the tested runtime versions:

```powershell
$runtime = Join-Path ([IO.Path]::GetTempPath()) ('clinic-22kb-native-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $runtime | Out-Null
npm.cmd install --prefix $runtime --omit=dev --no-save --no-package-lock --no-audit --no-fund n8n@2.48.8 embedded-postgres@17.12.0-beta.19 pg@8.16.3
./ops/task-22k-b/normalize-native-typeorm.ps1 -RuntimeDir $runtime
./ops/task-22k-b/start-native.ps1 -RuntimeDir $runtime
```

The normalization script reconciles the identical TypeORM 0.14.0 copies
used by n8n's dependency injection in this disposable npm install. The
launcher keeps n8n metadata and synthetic clinic data in separate
databases on loopback PostgreSQL. Runtime state, generated fixture
credentials and diagnostics stay in the temporary directory. The
source readiness check verified n8n 2.48.8 and PostgreSQL 17.12,
an unpublished draft, 14 synthetic facts, and zero patients, jobs,
credentials and enabled assistant integrations.

Open [the local workflow](http://127.0.0.1:5682/workflow/Clinic22KBPrep01)
in a separate browser session. Complete local owner setup if prompted.
In **OpenRouter Chat Model → Credential to connect with → Create new
credential → OpenRouter**, enter the test key in **API Key** and
`https://openrouter.ai/api/v1` in **Base URL**. Save and select the
credential. Saving may check `GET /key`, which does not request inference.
Keep the key in the native credential store and leave the draft unpublished
and idle. The package contains no credential bindings to live services.

## Offline Docker alternative

Use an independently approved, already-running isolated engine with the
cached `docker.n8n.io/n8nio/n8n:2.48.8` image. Prepare a fresh
`clinic-22kb-tools-*` directory directly under the user's temporary
directory, with only the Linux x64 npm dependencies for
`embedded-postgres@17.12.0-beta.19` and `pg@8.16.3`. Use npm's Linux x64
target flags when preparing that directory from Windows. The launcher
never starts Docker or pulls an image.

Run `./ops/task-22k-b/start-offline.ps1 -VerifyOnly` to list the input
allowlist without contacting Docker. Pass `-TestToolsDir <directory>`
to also validate the dependency mount, then remove `-VerifyOnly` for
an authorized offline launch. The launcher mounts only individually
listed SQL migrations, the synthetic seed, the fixture bootstrap and
its input files, plus the separate dependency-only `node_modules`.
Mounts are read-only. The container has no external network or published
ports. The offline alternative was not booted during the Windows
preparation or handover checks.

## Real-provider acceptance after approval

- Candidate: `openai/gpt-4o-mini` on global Azure (`azure` only) via
  `https://openrouter.ai/api/v1`. Require ZDR, deny data collection,
  disable provider fallbacks, and require parameter support. The global
  catalog listed Safety Retention off and JSON response support at
  USD 0.15 per million input and USD 0.60 per million output tokens.
  Recheck route, price, and account privacy settings before running.
  Global routing provides no processing-region guarantee. [Global ZDR catalog](https://openrouter.ai/api/v1/endpoints/zdr)
- Approve the exact model, route, retention, execution-history access,
  synthetic data and spending before inference. Bind the PostgreSQL
  nodes only to the fixture's restricted assistant login. Keep
  Telegram and live ingress disconnected. Use an approved OpenRouter
  egress boundary. Disable account prompt logging, training and
  broadcasts. [OpenRouter privacy controls](https://openrouter.ai/docs/guides/privacy/data-collection)
- Use [the matrix](matrix.json) for eight provider cases and seven
  local-only guardrail cases. Check fact reference selection, locally
  rendered Egyptian Arabic, fallback, and provider and end-to-end
  latency. Keep parser auto-fix off and native retries at zero, with
  a five-second timeout and 300 output tokens.
- Admit at most ten inference-eligible synthetic jobs and allow at
  most two claims per job for a maximum of 20 attempts, including
  retries. Allow one in flight. Disable manual reruns and other
  ingress, count uncertain attempts, and stop on unexpected routing
  or billing. At the stated price and a verified 4,000-input-token
  bound, the estimate is USD 0.0156 for 20 attempts. The proposed
  run budget is USD 0.10. The dedicated key's USD 0.20 lifetime
  limit is a separate backstop. Revoke the test key after the run.
