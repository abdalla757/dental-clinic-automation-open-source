import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
const windowsRuntime = process.platform === 'win32' && process.argv[2];
if (process.platform === 'win32') assert.ok(windowsRuntime,'Standalone test runtime directory required');
const prepared = fileURLToPath(new URL('.',import.meta.url));
const repo = resolve(prepared,'..','..');
const stateName = process.argv[3] ?? 'isolated-state';
assert.match(stateName, /^isolated-state(-[0-9]+)?$/);
const dir = windowsRuntime ? join(windowsRuntime,stateName) : '/tmp/clinic-22kb';
const testPort = windowsRuntime ? 5682 : 5678;
const dbPort = windowsRuntime ? 55482 : 5432;
const facts = JSON.parse(await readFile(join(prepared,'facts.synthetic.json'),'utf8'));
const fixture = JSON.parse(await readFile(join(prepared,'workflow.prepared.json'),'utf8'));
assert.equal(fixture.id, 'Clinic22KBPrep01');
assert.equal(fixture.active, false);
const cli = windowsRuntime ? join(windowsRuntime,'node_modules','n8n','bin','n8n') :
    '/usr/local/lib/node_modules/n8n/bin/n8n';
const run = promisify(execFile);
const require = createRequire(windowsRuntime ? join(windowsRuntime,'fixture.cjs') : '/tmp/clinic-test/fixture.cjs');
if (windowsRuntime) {
    createRequire(cli).resolve('n8n-nodes-base');
    await access(join(windowsRuntime,'node_modules','@n8n','n8n-nodes-langchain','dist','nodes','llms',
        'LmChatOpenRouter','LmChatOpenRouter.node.js'));
}
const { default: EmbeddedPostgres } = await import(require('node:url').pathToFileURL(require.resolve('embedded-postgres')));
const { Client } = require('pg');
if (!windowsRuntime) {
    const interfaces = (await readFile('/proc/net/dev', 'utf8')).split('\n').slice(2)
        .filter(Boolean).map((line) => line.split(':')[0].trim());
    assert.deepEqual(interfaces, ['lo']);
}
await mkdir(dir, { mode: 0o700 });
const password = randomUUID();
const instance = new EmbeddedPostgres({
    databaseDir: join(dir,'postgres'), port: dbPort, user: 'postgres', password,
    authMethod: 'scram-sha-256', persistent: true, postgresFlags: ['-h', '127.0.0.1'],
    onLog: () => {}, onError: () => {},
});
await instance.initialise();
await instance.start();
const connect = async (database, options = {}) => {
    const client = new Client({ host: '127.0.0.1', port: dbPort, user: 'postgres', password, database, ...options });
    await client.connect();
    return client;
};
const bootstrap = await connect('postgres');
await bootstrap.query("create database clinic_22kb with template template0 encoding 'UTF8' locale 'C'");
const editorPassword = windowsRuntime ? randomUUID() : null;
if (windowsRuntime) {
    await bootstrap.query(`create role clinic_22kb_editor login password '${editorPassword}'`);
    await bootstrap.query("create database n8n_22kb with owner clinic_22kb_editor template template0 encoding 'UTF8' locale 'C'");
    await bootstrap.query('revoke connect on database clinic_22kb, n8n_22kb from public');
    await bootstrap.query('grant connect on database n8n_22kb to clinic_22kb_editor');
}
await bootstrap.end();
const admin = await connect('clinic_22kb');
await admin.query(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable
        as $$ select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),
            nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
    grant usage on schema auth to anon, authenticated, service_role;
`);
const migrationDir = join(repo,'supabase','migrations');
const migrations = (await readFile(join(prepared,'migrations.txt'), 'utf8')).trim().split(/\r?\n/);
assert.deepEqual(migrations, [...new Set(migrations)].sort(), 'migration allowlist order');
assert.ok(migrations.every((file) => /^\d{14}_[a-z0-9_]+\.sql$/.test(file)), 'invalid migration filename');
for (const file of migrations) {
    await admin.query(await readFile(join(migrationDir, file), 'utf8'));
}
await admin.query(await readFile(join(repo,'supabase','tests','phase1-fixtures.sql'), 'utf8'));
const bot = '00000000-0000-4000-8000-000000000003';
const doctor = '00000000-0000-4000-8000-000000000002';
const exam = '10000000-0000-4000-8000-000000000001';
const bindingPassword = randomUUID();
const driverPassword = randomUUID();
await admin.query(`create role clinic_22kb_assistant login password '${bindingPassword}';
    grant clinic_assistant_worker to clinic_22kb_assistant;
    create role clinic_22kb_driver login password '${driverPassword}';
    grant clinic_telegram_worker to clinic_22kb_driver;`);
if (windowsRuntime) await admin.query('grant connect on database clinic_22kb to clinic_22kb_assistant, clinic_22kb_driver');
await admin.query('insert into dental_clinic.telegram_settings(integration_id,database_login,exam_service_id,session_ttl_seconds,slot_step_minutes) values($1,$2,$3,900,30)',
    [bot, 'clinic_22kb_driver', exam]);
await admin.query(`insert into dental_clinic.assistant_settings(integration_id,database_login,enabled,fallback_text,medical_text,urgent_text)
    values($1,'clinic_22kb_assistant',false,$2,$3,$4)`,
    [bot, 'اختبار: تواصل مع الاستقبال التجريبي.', 'اختبار: تواصل مع الفريق الطبي التجريبي.', 'اختبار: استخدم قناة الطوارئ التجريبية.']);
await admin.query('set role authenticated');
await admin.query("select set_config('request.jwt.claim.sub',$1,false)", [doctor]);
await admin.query('select public.clinic_publish_admin_knowledge($1::jsonb)', [JSON.stringify(facts)]);
await admin.query('reset role');
const { rows:[dbState] } = await admin.query(`select current_setting('server_version') as postgres,
    (select jsonb_array_length(facts) from dental_clinic.admin_knowledge) as synthetic_facts,
    (select count(*)::int from public.clinic_patients) as patients,
    (select count(*)::int from dental_clinic.assistant_jobs) as jobs,
    (select count(*)::int from dental_clinic.assistant_settings where enabled) as enabled`);
assert.equal(dbState.synthetic_facts, facts.length);
assert.deepEqual([dbState.patients, dbState.jobs, dbState.enabled], [0,0,0]);
await admin.end();

await writeFile(dir + '/postgres-fixture.private.json',
    JSON.stringify({ database:'clinic_22kb', host:'127.0.0.1', port:dbPort,
        assistant:{ user:'clinic_22kb_assistant', password:bindingPassword },
        driver:{ user:'clinic_22kb_driver', password:driverPassword } }),
    { mode: 0o600 });
const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|SystemRoot|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(key))),
    N8N_USER_FOLDER: dir, N8N_HOST: '127.0.0.1', N8N_LISTEN_ADDRESS: '127.0.0.1',
    N8N_PORT: String(testPort), N8N_PROTOCOL: 'http', N8N_ENCRYPTION_KEY: randomUUID(),
    N8N_SECURE_COOKIE: 'false', N8N_RUNNERS_BROKER_PORT: '5683', N8N_RUNNERS_BROKER_LISTEN_ADDRESS: '127.0.0.1',
    N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
    N8N_TEMPLATES_ENABLED: 'false', N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: 'true',
    N8N_BLOCK_ENV_ACCESS_IN_NODE: 'true',
    N8N_COMMUNITY_PACKAGES_ENABLED: 'false', N8N_UNVERIFIED_PACKAGES_ENABLED: 'false',
    ...(windowsRuntime ? {
        DB_TYPE: 'postgresdb', DB_POSTGRESDB_HOST: '127.0.0.1',
        DB_POSTGRESDB_PORT: String(dbPort), DB_POSTGRESDB_DATABASE: 'n8n_22kb',
        DB_POSTGRESDB_USER: 'clinic_22kb_editor', DB_POSTGRESDB_PASSWORD: editorPassword,
    } : {}),
};
await run(process.execPath, [cli, 'import:workflow', '--input=' + join(prepared,'workflow.prepared.json')], { env, timeout: 90000 });
const version = (await run(process.execPath, [cli, '--version'], { env, timeout: 30000 })).stdout.trim();
assert.equal(version,'2.48.8');
const n8n = spawn(process.execPath,[cli,'start'],{env,stdio:['ignore','pipe','pipe']});
let diagnostics = '';
let ready = false;
const captureStartup = (data) => {
    if (!ready) diagnostics = (diagnostics + data.toString()).slice(-6000);
};
n8n.stdout.on('data', captureStartup);
n8n.stderr.on('data', captureStartup);
const sanitizedDiagnostics = () => [password, editorPassword, bindingPassword, driverPassword, env.N8N_ENCRYPTION_KEY]
    .filter(Boolean).reduce((output, secret) => output.replaceAll(secret,'[redacted]'), diagnostics);
for (let i=0; i<90; i++) {
    if (n8n.exitCode!==null) throw Error('Isolated n8n exited.\n' + sanitizedDiagnostics());
    const response=await fetch('http://127.0.0.1:'+testPort+'/healthz/readiness',{signal:AbortSignal.timeout(1000)}).catch(() => null);
    if (response?.ok) {
        if (windowsRuntime) {
            const state = await connect('n8n_22kb', { user:'clinic_22kb_editor', password:editorPassword });
            const { rows:[publication] } = await state.query(
                'select active, "activeVersionId" from workflow_entity where id=$1', [fixture.id]);
            assert.deepEqual(publication, { active:false, activeVersionId:null });
            const { rows:[credentials] } = await state.query('select count(*)::int as count from credentials_entity');
            assert.equal(credentials.count,0);
            await state.end();
        } else {
            const state = new DatabaseSync(dir+'/.n8n/database.sqlite',{ readOnly:true });
            const publication = state.prepare('select active, activeVersionId from workflow_entity where id=?').get(fixture.id);
            assert.equal(publication.active,0);
            assert.equal(publication.activeVersionId,null);
            assert.equal(state.prepare('select count(*) as count from credentials_entity').get().count,0);
            state.close();
        }
        ready = true;
        diagnostics = '';
        console.log(JSON.stringify({ n8n:version, url:'http://127.0.0.1:'+testPort+'/workflow/'+fixture.id,
            workflow:fixture.id, active:false, credentials:0, ...dbState }));
        break;
    }
    if (i===89) throw Error('Isolated n8n readiness timed out.\n' + sanitizedDiagnostics());
    await delay(1000);
}
process.on('SIGTERM', () => n8n.kill('SIGTERM'));
