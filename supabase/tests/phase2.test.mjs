import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeTelegramUpdate, receiptHttpStatus, telegramDeliveryOutcome, telegramInlineKeyboard } from '../../workflows/telegram-utils.mjs';
import { assistantWorker, buildErrorWorkflow, errorWorkflowId, ingress, worker } from '../../workflows/build-phase2.mjs';
import { assistantFailure } from '../../workflows/assistant-utils.mjs';
import { formatClinicError } from '../../workflows/clinic-error-utils.mjs';
import { runN8nLoopback } from './phase2-n8n.mjs';
import { assistantUser, syntheticAssistantCopy, verifyAssistantDatabase } from './phase2-assistant.mjs';
import { verifyExceptions } from './phase2-exceptions.mjs';
import { verifyTask22d } from './phase2-task22d.mjs';
import { verifyTask22f } from './phase2-task22f.mjs';
import { verifyTask22g } from './phase2-task22g.mjs';
import { verifyTask22j } from './phase2-task22j.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const recipient = '00000000-0000-4000-8000-000000000001';
const doctorId = '00000000-0000-4000-8000-000000000002';
const bot = '00000000-0000-4000-8000-000000000003';
const exam = '10000000-0000-4000-8000-000000000001';
const treatment = '10000000-0000-4000-8000-000000000002';
const cleaning = '10000000-0000-4000-8000-000000000012';
const login = 'clinic_phase2_test_login';
const unmapped = 'clinic_phase2_unmapped';
const inspect = (condition, label) => {
    if (!condition) throw new Error('SQL or workflow fixture failed: ' + label);
};
const message = (id, sender, text, type = 'private') => ({
    update_id: id,
    message: { from: { id: sender }, chat: { id: type === 'private' ? sender : -100, type },
        ...(text === undefined ? { voice: { file_id: 'synthetic' } } : { text }) },
});
const callback = (id, sender, data) => ({
    update_id: id, callback_query: { id: 'synthetic-' + id, from: { id: sender }, data,
        message: { chat: { id: sender, type: 'private' } } },
});

test('Telegram normalization and ingress status mapping', () => {
    for (const [input, kind] of [['/start', 'start'], ['/help@TestBot', 'help'], ['/cancel', 'cancel'],
        ['/unknown', 'unsupported'], [undefined, 'unsupported'], ['  مريض تجريبي ', 'text']]) {
        assert.equal(normalizeTelegramUpdate(message(1, 101, input)).update.kind, kind);
    }
    assert.equal(normalizeTelegramUpdate(callback(1, 101, 'exam')).update.callback_id, 'synthetic-1');
    assert.equal(normalizeTelegramUpdate(message(1, 101, '/start', 'group')).update.kind, 'ignore');
    for (const body of [null, [], {}, message(-1, 101, '/start'), message(1, 0, '/start'),
        { update_id: 1, callback_query: { id: 'inline' } }, callback(1, 101, 9)]) {
        assert.deepEqual(normalizeTelegramUpdate(body), { status: 'invalid' });
    }
    for (const [database, code] of [['received', 200], ['duplicate', 200], ['invalid', 400], ['conflict', 409], [null, 503]]) {
        assert.equal(receiptHttpStatus(database ? { status: database } : null), code);
    }
});

test('Delivery classification retries definite rate limits and preserves ambiguous sends', () => {
    const claim = { id: '1', lease: randomUUID() };
    assert.equal(telegramDeliveryOutcome({ ok: true, result: { message_id: 7 } }, claim).outcome, 'sent');
    assert.equal(telegramDeliveryOutcome({ ok: false, error_code: 429, parameters: { retry_after: 19 } }, claim).retry_after, 19);
    assert.equal(telegramDeliveryOutcome({ error: 'Too Many Requests: retry after 12' }, claim).outcome, 'retry');
    assert.equal(telegramDeliveryOutcome({ ok: false, error_code: 403 }, claim).outcome, 'failed');
    for (const response of [{ error: 'ETIMEDOUT' }, { error: 'proxy 429' }, { ok: true }, { ok: false, error_code: 502 }]) {
        assert.equal(telegramDeliveryOutcome(response, claim).outcome, 'uncertain');
    }
});

test('Inactive workflow artifacts use authenticated ingress and explicit post-commit responses', async () => {
    for (const [fixture, expected] of [['telegram-ingress.json', ingress], ['telegram-worker.json', worker],
        ['telegram-assistant-worker.json', assistantWorker]]) {
        const actual = JSON.parse(await readFile(join(here, '../../workflows', fixture), 'utf8'));
        assert.deepEqual(actual, expected);
        assert.equal(actual.active, false);
        const saveHistory = fixture === 'telegram-assistant-worker.json';
        assert.equal(actual.settings.saveManualExecutions, saveHistory);
        assert.equal(actual.settings.saveDataSuccessExecution, saveHistory ? 'all' : 'none');
        assert.equal(actual.settings.saveDataErrorExecution, saveHistory ? 'all' : 'none');
        assert.equal(actual.settings.saveExecutionProgress, false);
        assert.equal(actual.settings.redactionPolicy, undefined);
        assert.equal(actual.settings.errorWorkflow,errorWorkflowId);
        assert.ok(!actual.nodes.some((node) => node.type.endsWith('.telegramTrigger')));
    }
    const alert = JSON.parse(await readFile(join(here,'../../workflows/clinic-error-workflow.json'),'utf8'));
    assert.deepEqual(alert,buildErrorWorkflow());
    assert.equal(alert.active,false);
    assert.equal(alert.settings.errorWorkflow,undefined);
    assert.equal(alert.nodes.find((node)=>node.type.endsWith('.telegram')).retryOnFail,undefined);
    const config = {operatorChatId:'12345',editorBaseUrl:'https://editor.example.invalid',
        workflows:[{name:worker.name,nodes:['Process and claim']}]};
    const failure = {workflow:{id:'worker01',name:worker.name},execution:{
        id:'42',url:'https://editor.example.invalid/workflow/worker01/executions/42?synthetic-secret=removed',
        lastNodeExecuted:'Process and claim',error:{message:'Synthetic private data'},
    }};
    const formatted = formatClinicError(failure,config);
    assert.equal(formatted.chat,'12345');
    assert.match(formatted.text,/Execution URL: https:\/\/editor\.example\.invalid\/workflow\/worker01\/executions\/42$/);
    assert.doesNotMatch(formatted.text,/private data|synthetic-secret/);
    assert.equal(formatClinicError({...failure,workflow:{name:'Other workflow'}},config),null);
    assert.throws(()=>formatClinicError(failure,{...config,operatorChatId:''}),/authorized operator/);
    const webhook = ingress.nodes.find((node) => node.type.endsWith('.webhook'));
    assert.equal(webhook.parameters.authentication, 'headerAuth');
    assert.equal(webhook.parameters.responseMode, 'responseNode');
    assert.equal(ingress.connections['Commit durable receipt'].main[1][0].node, 'Receipt unavailable');
    assert.equal(worker.nodes.find((node) => node.name === 'Send Telegram reply').retryOnFail, undefined);
    const inline = worker.nodes.find((node) => node.name === 'Send Telegram keyboard 11111').parameters;
    assert.deepEqual(inline.inlineKeyboard.rows.map(({row}) => row.buttons.length),[1,1,1,1,1]);
    assert.match(inline.inlineKeyboard.rows[4].row.buttons[0].additionalFields.callback_data, /\.delivery\.keyboard\[4\]\[0\]/);
    assert.equal(inline.replyMarkup, 'inlineKeyboard');
    assert.equal(inline.additionalFields.parse_mode, 'HTML');
    assert.equal(inline.additionalFields.disable_web_page_preview, true);
    const layoutRouter = worker.nodes.find((node) => node.name === 'Route Telegram keyboard');
    const branches = worker.connections[layoutRouter.name].main;
    assert.equal(layoutRouter.parameters.numberOutputs,branches.length);
    assert.equal(branches[0][0].node,'Reject unsupported Telegram keyboard');
    const uneven = [[{text:'عرض',callback_data:'page:1'}],[{text:'أ',callback_data:'a'},{text:'ب',callback_data:'b'}]];
    assert.deepEqual(telegramInlineKeyboard(uneven).rows.map(({row}) =>
        row.buttons.map((button) => button.additionalFields.callback_data)), [['page:1'],['a','b']]);
});

async function getPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    return port;
}

const nativeTimeout = process.env.CLINIC_TEST_TASK22K === '1' ? 900_000 : 540_000;
test('Assistant retries only definite rate-limit failures', () => {
    for (const error of [{response:{status:429}}, {cause:{httpCode:'429'}},
        '429 rate limited', 'OpenAI: Rate limit reached', 'The service is receiving too many requests from you']) {
        assert.equal(assistantFailure(error),'retry');
    }
    for (const error of [{statusCode:503, message:'The service is receiving too many requests from you'},
        'The service is receiving too many requests from you: unknown response', 'OpenAI: Rate limit reached by model text',
        'Insufficient quota detected.', 'request timed out', 'model returned 429']) {
        assert.equal(assistantFailure(error),'fallback');
    }
});
test('Phase 2 disposable PostgreSQL integration', { timeout: process.env.CLINIC_TEST_N8N_BIN ? nativeTimeout : 300_000 }, async (t) => {
    const require = createRequire(process.env.CLINIC_TEST_NODE_MODULES
        ? join(process.env.CLINIC_TEST_NODE_MODULES, 'clinic-tests.cjs') : import.meta.url);
    const { default: EmbeddedPostgres } = await import(pathToFileURL(require.resolve('embedded-postgres')));
    const { Client } = require('pg');
    const root = await realpath(tmpdir());
    const data = await mkdtemp(join(root, 'dental-clinic-phase2-'));
    const port = await getPort();
    const password = randomUUID();
    const instance = new EmbeddedPostgres({ databaseDir: data, port, user: 'postgres', password,
        authMethod: 'scram-sha-256', persistent: true, postgresFlags: ['-h', '127.0.0.1'],
        onLog: () => {}, onError: (error) => t.diagnostic(String(error)) });
    const clients = [];
    let started = false;
    let updateId = 0;
    let messageId = 800;
    async function connect(user = 'postgres', database = 'clinic_phase2') {
        const client = new Client({ host: '127.0.0.1', port, user, password, database,
            connectionTimeoutMillis: 5000, statement_timeout: 10_000 });
        await client.connect();
        clients.push(client);
        return client;
    }
    async function scalar(client, query, parameters = []) {
        const { rows } = await client.query(query, parameters);
        assert.equal(rows.length, 1);
        return Object.values(rows[0])[0];
    }
    const bridge = (client, action, payload = {}) =>
        scalar(client, 'select dental_clinic.telegram_bridge($1,$2::jsonb)', [action, payload]);

    try {
        await instance.initialise();
        await instance.start();
        started = true;
        const bootstrap = await connect('postgres', 'postgres');
        await bootstrap.query("create database clinic_phase2 with template template0 encoding 'UTF8' locale 'C'");
        await bootstrap.query("create database clinic_n8n with template template0 encoding 'UTF8' locale 'C'");
        const admin = await connect();
        const version = await scalar(admin, 'show server_version');
        assert.match(version, /^17\./);
        t.diagnostic('PostgreSQL ' + version + '; independent worker and staff connections');
        await admin.query([
            'create role anon; create role authenticated; create role service_role bypassrls;',
            'create schema auth; create table auth.users(id uuid primary key);',
            'create function auth.uid() returns uuid language sql stable as $auth$',
            "select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),",
            "nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid",
            '$auth$; grant usage on schema auth to anon, authenticated, service_role;',
        ].join('\n'));
        const migrationDir = join(here, '..', 'migrations');
        const migrations = (await readdir(migrationDir))
            .filter((name) => /^\d+_.+\.sql$/.test(name))
            .sort();
        assert.ok(migrations.includes('20261125111000_telegram_patient_phone.sql'));
        assert.ok(migrations.includes('20261126120000_telegram_booking_navigation.sql'));
        const task22f = process.env.CLINIC_TEST_TASK22F === '1';
        const task22g = process.env.CLINIC_TEST_TASK22G === '1';
        const task22j = process.env.CLINIC_TEST_TASK22J === '1';
        const task22k = process.env.CLINIC_TEST_TASK22K === '1';
        const task22d = task22f || task22g || process.env.CLINIC_TEST_TASK22D === '1';
        const task22dMigrations = [
            '20261126200000_booking_obligations.sql',
            '20261126201000_patient_examination_changes.sql',
            '20261126202000_telegram_patient_experience.sql',
        ];
        const uiMigration = '20261127125232_telegram_ui.sql';
        const assistantMigration = '20261129180000_assistant_readiness.sql';
        for (const migration of migrations.filter((name) => ![...task22dMigrations,uiMigration,assistantMigration].includes(name))) {
            await admin.query(await readFile(join(migrationDir, migration), 'utf8'));
        }
        await admin.query(await readFile(join(here, 'phase1-fixtures.sql'), 'utf8'));
        await admin.query(`
            insert into public.clinic_services(id,name,kind,duration_minutes,active,telegram_treatment_enabled) values
              ($1,'Synthetic cleaning','treatment',30,true,true),
              ('10000000-0000-4000-8000-000000000013','Synthetic filling','treatment',45,true,true),
              ('10000000-0000-4000-8000-000000000014','Synthetic extraction','treatment',45,true,true),
              ('10000000-0000-4000-8000-000000000015','Inactive treatment','treatment',45,false,true)
        `, [cleaning]);
        await admin.query("create role " + login + " login password '" + password + "'; create role "
            + unmapped + " login password '" + password + "'; grant clinic_telegram_worker to " + login + ", " + unmapped);
        await admin.query(
            'insert into dental_clinic.telegram_settings(integration_id,database_login,exam_service_id,session_ttl_seconds,slot_step_minutes) values($1,$2,$3,900,30)',
            [bot, login, exam]);
        const automation = await connect(login);
        const otherConnection = await connect(login);
        const unauthorised = await connect(unmapped);
        const staff = await connect();
        await staff.query('set role authenticated');
        await staff.query("select set_config('request.jwt.claim.sub',$1,false)", [recipient]);
        const manual = await scalar(staff, 'select public.clinic_register_patient($1,$2)', [randomUUID(), 'Synthetic manual patient']);
        const day = await scalar(admin, "select ((now() at time zone 'UTC')::date+2)::text");
        const start = (time) => day + 'T' + time + ':00Z';

        const accept = (raw, client = automation) => {
            const normal = normalizeTelegramUpdate(raw);
            assert.equal(normal.status, 'valid');
            return bridge(client, 'receive', normal.update);
        };
        const next = () => bridge(automation, 'work');
        const finish = (claim, outcome = 'sent', extra = {}) => bridge(automation, 'finish',
            { id: claim.id, lease: claim.lease, outcome, ...(outcome === 'sent' ? { message_id: ++messageId } : {}), ...extra });
        async function exchange(raw, outcome = 'sent') {
            assert.equal((await accept(raw)).status, 'received');
            let work = await next();
            for (let attempt = 0; attempt < 12 && work.status === 'idle' && !work.delivery; attempt++) {
                await delay(50);
                work = await next();
            }
            assert.equal(work.status, 'processed', 'Worker did not process the accepted update ' + raw.update_id);
            assert.ok(work.delivery);
            assert.equal(await scalar(admin, 'select update_id::text from dental_clinic.telegram_outbox where id=$1',
                [work.delivery.id]), String(raw.update_id));
            if (outcome) await finish(work.delivery, outcome);
            return work.delivery;
        }
        const text = (sender, value) => message(++updateId, sender, value);
        const contact = (sender, phone, owner = sender) => ({
            update_id: ++updateId,
            message: { from:{id:sender}, chat:{id:sender,type:'private'}, contact:{phone_number:phone,user_id:owner} },
        });
        const button = (sender, value) => callback(++updateId, sender, value);
        const dataOf = (reply) => reply.keyboard[0][0].callback_data;
        const register = async (sender) => {
            assert.match((await exchange(text(sender, '/start'))).text, /اسمك/);
            const registration = text(sender, 'مريض تجريبي');
            const prompt = await exchange(registration);
            assert.match(prompt.text, /تسجيلك/);
            assert.equal(prompt.keyboard[0][0].request_contact,true);
            assert.equal(dataOf(await exchange(contact(sender,'+1 202 555 0142'))),'exam');
            return registration;
        };
        const openDates = (sender) => exchange(button(sender, 'exam'));
        const findDateButton = async (sender, dates, target = day) => {
            for (let page = 0; page < 15; page++) {
                const choices = dates.keyboard.flat();
                const dateButton = choices.find((item) => item.text === target && item.callback_data.startsWith('date:'));
                if (dateButton) return dateButton;
                const nextPage = choices.find((item) => item.callback_data.startsWith('date-page:'));
                if (!nextPage || nextPage.callback_data.endsWith(':0')) break;
                dates = await exchange(button(sender, nextPage.callback_data));
            }
            assert.fail('The requested fixture date was not offered: ' + target);
        };
        const chooseDay = async (sender) => {
            const chosen = await findDateButton(sender, await openDates(sender));
            const selection = button(sender, chosen.callback_data);
            const reply = await exchange(selection);
            assert.equal(reply.answer_id, selection.callback_query.id);
            return reply;
        };
        const staffBook = (time, key = randomUUID()) =>
            scalar(staff, 'select public.clinic_book_examination($1,$2,$3,$4)', [key, exam, start(time), manual]);
        const confirmedCount = () =>
            scalar(admin, "select count(*)::int from public.clinic_appointments where status='confirmed'");
        const asStaff = async (subject) => {
            const client = await connect();
            await client.query('set role authenticated');
            await client.query("select set_config('request.jwt.claim.sub',$1,false)", [subject]);
            return client;
        };
        const doctor = await asStaff(doctorId);
        const transition = (client, id, status, summary = null) => status === 'cancelled'
            ? scalar(client, 'select public.clinic_record_appointment_exception($1,$2,$3,$4)',
                [randomUUID(),id,status,'Synthetic internal cancellation reason'])
            : scalar(client, 'select public.clinic_transition_appointment($1,$2,$3,$4)', [randomUUID(), id, status, summary]);
        const complete = async (id) => {
            await transition(staff, id, 'checked_in');
            await transition(doctor, id, 'in_progress');
            await transition(doctor, id, 'completed', 'Synthetic doctor-only summary');
        };
        const reserveFollowUp = (client, key, source, service, time) =>
            scalar(client, 'select public.clinic_book_follow_up($1,$2,$3,$4)', [key, source, service, time]);
        const bookForPatient = (client, time, patient) =>
            scalar(client, 'select public.clinic_book_examination($1,$2,$3,$4)', [randomUUID(), exam, time, patient]);

        async function failReceipt(run) {
            await admin.query(`
                create function dental_clinic.test_fail_ingress_receipt() returns trigger
                language plpgsql as $test$ begin raise exception 'synthetic receipt failure'; end $test$;
                create trigger test_fail_ingress_receipt before insert on dental_clinic.telegram_receipts
                for each row execute function dental_clinic.test_fail_ingress_receipt();
            `);
            try {
                await run();
            } finally {
                await admin.query(`
                    drop trigger test_fail_ingress_receipt on dental_clinic.telegram_receipts;
                    drop function dental_clinic.test_fail_ingress_receipt();
                `);
            }
        }

        if (task22j || task22k) {
            for (const migration of task22dMigrations) {
                await admin.query(await readFile(join(migrationDir,migration),'utf8'));
            }
            await admin.query(await readFile(join(migrationDir,uiMigration),'utf8'));
            if (task22k) {
                await admin.query(await readFile(join(migrationDir,assistantMigration),'utf8'));
                const nativeOnly = process.env.CLINIC_TEST_TASK22K_NATIVE_ONLY === '1';
                assert.ok(!nativeOnly || process.env.CLINIC_TEST_N8N_BIN, 'native-only mode requires the pinned n8n CLI');
                await verifyAssistantDatabase(t, { admin, automation, connect, scalar, asStaff, accept, next, finish,
                    message, callback, bot, doctorId, recipient, password, task22k, nativeOnly });
                await t.test('22K native Telegram and OpenRouter workflow through isolated emulators',
                    { skip: !process.env.CLINIC_TEST_N8N_BIN }, async (local) => {
                        assert.equal(process.platform, 'linux', 'requires a loopback-only Linux network namespace');
                        const devices = await readFile('/proc/net/dev','utf8');
                        assert.deepEqual(devices.split('\n').slice(2).filter(Boolean)
                            .map((line) => line.split(':')[0].trim()), ['lo']);
                        assert.equal((await readFile('/proc/net/route','utf8')).trim().split('\n').length,1);
                        const executionDb = await connect('postgres','clinic_n8n');
                        await runN8nLoopback({
                            baseDir:data, cli:process.env.CLINIC_TEST_N8N_BIN, port:await getPort(), brokerPort:await getPort(),
                            dbPort:port, database:'clinic_phase2', user:login, password, day, failReceipt,
                            diagnostic:(value) => local.diagnostic(value),
                            async assertBooking(sender, update) {
                                assert.equal(await scalar(admin,`
                                    select count(*)::int
                                    from public.clinic_appointments a
                                    join dental_clinic.telegram_identities i on i.patient_id=a.patient_id
                                    join dental_clinic.chair_claims c on c.appointment_id=a.id and c.released_at is null
                                    join public.clinic_notifications n on n.appointment_id=a.id and n.event='appointment_confirmed'
                                    join dental_clinic.telegram_outbox o on o.booking_notification_id=n.id
                                    where i.integration_id=$1 and i.telegram_user_id=$2 and o.update_id=$3
                                        and a.status='confirmed'`,[bot,sender,update]),1);
                            },
                            assistant:{
                                task22k, user:assistantUser, fallback:syntheticAssistantCopy.fallback,
                                state:(id) => scalar(admin,'select state from dental_clinic.assistant_jobs where update_id=$1',[id]),
                                outcome:(id) => scalar(admin,`select (select jsonb_build_object(
                                    'state',j.state,'attempts',j.attempts,'elapsedBeforeSend',
                                    extract(epoch from o.next_attempt_at-j.created_at)::int,
                                    'budget',extract(epoch from j.deadline-j.created_at)::int)
                                    from dental_clinic.assistant_jobs j
                                    left join dental_clinic.telegram_outbox o using (integration_id,update_id)
                                    where j.integration_id=$1 and j.update_id=$2)`,[bot,id]),
                                readExecutions:async (id) => (await executionDb.query(`
                                    select e.id::text, e.mode, e.status, d.data from execution_entity e
                                    join execution_data d on d."executionId"=e.id
                                    where e."workflowId"=$1 and e.status in ('success','error') order by e.id desc`,[id])).rows,
                                async withClaimFailure(verify) {
                                    await admin.query('revoke execute on function dental_clinic.clinic_assistant_claim() from clinic_assistant_worker');
                                    try { return await verify(); }
                                    finally {
                                        await admin.query('grant execute on function dental_clinic.clinic_assistant_claim() to clinic_assistant_worker');
                                    }
                                },
                            },
                        });
                    });
                return;
            }
            const native = process.env.CLINIC_TEST_N8N_BIN ? (options) => runN8nLoopback({
                baseDir: data, cli: process.env.CLINIC_TEST_N8N_BIN, port: options.port, brokerPort: options.brokerPort,
                dbPort: port, database: 'clinic_phase2', user: login, password, day, task22d: options.exercise,
                diagnostic: (value) => options.test.diagnostic(value), failReceipt,
            }) : null;
            await verifyTask22j(t, { admin, staff, doctor, scalar, exam, cleaning, exchange, accept, next, finish, otherConnection,
                nextOther: () => bridge(otherConnection,'work'), button, text, contact, bot,
                bookForPatient, complete, getPort, native, failReceipt });
            return;
        }
        if (task22d) {
            const legacyPatient = await scalar(staff, 'select public.clinic_register_patient($1,$2)',
                [randomUUID(), 'Synthetic legacy duplicate']);
            for (const time of ['14:00','15:00']) await bookForPatient(staff,start(time),legacyPatient);
            const legacyTreatment = await scalar(staff,'select public.clinic_register_patient($1,$2)',
                [randomUUID(),'Synthetic legacy requests']);
            const legacyDay=await scalar(admin,"select (current_date+8)::text");
            const legacyRequests=[];
            for (const hour of ['09:00','11:00']) {
                const time=legacyDay+'T'+hour+':00Z';
                const id=await scalar(staff,'select public.clinic_request_treatment($1,$2,$3,$4)',
                    [randomUUID(),cleaning,time,legacyTreatment]);
                legacyRequests.push({id,time});
            }
            for (const migration of task22dMigrations) {
                await admin.query(await readFile(join(migrationDir,migration),'utf8'));
            }
            const verifyCandidate = task22g ? verifyTask22g : task22f ? verifyTask22f : verifyTask22d;
            await verifyCandidate(t, { admin, staff, doctor, scalar, asStaff, bookForPatient, legacyPatient, start,
                complete, reserveFollowUp, exam, treatment, cleaning, exchange, accept, next, finish, button, text, contact, bot, connect,
                recipient, automation, legacyRequests, native: process.env.CLINIC_TEST_N8N_BIN ? (options) => runN8nLoopback({
                    baseDir: data, cli: process.env.CLINIC_TEST_N8N_BIN, port: options.port, brokerPort: options.brokerPort,
                    dbPort: port, database: 'clinic_phase2', user: login, password, day, task22d: options.exercise,
                    diagnostic: (value) => options.test.diagnostic(value), failReceipt,
                }) : null, getPort });
            return;
        }

        await t.test('Incorrect database login, forged claims, and direct table access are denied', async () => {
            await unauthorised.query("select set_config('request.jwt.claim.sub',$1,false)", [bot]);
            await assert.rejects(bridge(unauthorised, 'work'), { code: '42501', message: 'telegram_database_login_not_authorized' });
            await automation.query("select set_config('request.jwt.claim.sub',$1,false)", [recipient]);
            await assert.rejects(bridge(automation, 'work'), { code: '42501', message: 'unexpected_legacy_auth_context' });
            await automation.query("select set_config('request.jwt.claim.sub','',false)");
            const suppliedClaims = JSON.stringify({ sub: recipient, role: 'doctor' });
            await automation.query("select set_config('request.jwt.claims',$1,false)", [suppliedClaims]);
            await assert.rejects(automation.query('select * from public.clinic_patients'), { code: '42501' });
            await assert.rejects(automation.query('select * from dental_clinic.telegram_receipts'), { code: '42501' });
            await assert.rejects(automation.query('select public.clinic_expire_treatment_holds()'), { code: '42501' });
            await assert.rejects(bridge(staff, 'work'), { code: '42501' });
            assert.equal((await bridge(automation, 'receive', { kind: 'text' })).status, 'invalid');
            assert.equal(await scalar(automation, "select current_setting('request.jwt.claims')"), suppliedClaims);
        });

        await t.test('/start safely registers new patients and recognizes existing identities', async () => {
            const registration = await register(101);
            const prior = await scalar(admin, 'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=101', [bot]);
            assert.match(prior, /^[0-9a-f-]{36}$/);
            assert.equal((await accept(registration)).status, 'duplicate');
            assert.deepEqual(await next(), { status: 'idle' });
            assert.equal(dataOf(await exchange(text(101, '/start'))), 'exam');
            assert.equal(await scalar(admin,
                'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=101', [bot]), prior);
            assert.equal(await scalar(admin, 'select count(*)::int from public.clinic_patients'), 2);
        });

        await t.test('/help, /cancel, unsupported updates, and non-private updates', async () => {
            assert.match((await exchange(text(101, '/help'))).text, /\/cancel/);
            assert.match((await exchange(text(101, '/cancel'))).text, /موعد مؤكد/);
            assert.match((await exchange(text(101, undefined))).text, /غير مدعومة/);
            assert.equal((await accept(message(++updateId, 101, '/start', 'group'))).status, 'received');
            assert.deepEqual(await next(), { status: 'processed' });
            const forged = button(101, 'appointments:0');
            forged.callback_query.message.chat.id = 102;
            assert.equal((await accept(forged)).status, 'received');
            assert.deepEqual(await next(), { status: 'processed' });
            assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.telegram_outbox where update_id=$1',
                [forged.update_id]), 0);
        });

        await t.test('Clinic information shows only configured and approved public facts with AI off', async () => {
            const initial = await exchange(button(101, 'clinic_info'));
            assert.match(initial.text, /العيادة:.*\nمواعيد العمل بتوقيت العيادة:/);
            assert.doesNotMatch(initial.text, /العنوان:|رقم الاستقبال:/);
            assert.deepEqual(initial.keyboard[0].map(({ callback_data }) => callback_data), ['help', 'start']);
            const facts = [
                { id: 'address.clinic', type: 'address', subject: 'clinic', value: 'Synthetic <address>' },
                { id: 'contact.reception', type: 'contact', subject: 'reception', value: '+12025550150' },
                { id: 'faq.parking', type: 'faq', subject: 'parking', value: 'Synthetic unrelated fact' },
            ];
            await scalar(doctor, 'select public.clinic_publish_admin_knowledge($1::jsonb)', [JSON.stringify(facts)]);
            try {
                const published = await exchange(button(101, 'clinic_info'));
                assert.match(published.text, /العنوان: Synthetic &lt;address&gt;/);
                assert.match(published.text, /رقم الاستقبال: \+12025550150/);
                assert.doesNotMatch(published.text, /Synthetic unrelated fact/);
            } finally {
                await admin.query('delete from dental_clinic.admin_knowledge where singleton');
            }
        });

        await t.test('Concurrent duplicate Telegram delivery is acknowledged once without repeating work', async () => {
            const copy = text(101, '/help');
            const results = await Promise.all([accept(copy), accept(copy, otherConnection)]);
            assert.deepEqual(results.map((result) => result.status).sort(), ['duplicate', 'received']);
            assert.equal((await accept(message(copy.update_id, 101, '/cancel'))).status, 'conflict');
            const work = await next();
            await finish(work.delivery);
            assert.deepEqual(await next(), { status: 'idle' });
            assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.telegram_outbox where update_id=$1', [copy.update_id]), 1);
        });

        await t.test('Date buttons page within the configured horizon and reject typed, forged and cross-user choices', async () => {
            await register(104);
            await admin.query('update dental_clinic.telegram_settings set exam_booking_horizon_days=4');
            try {
                const dates = await openDates(101);
                assert.match(dates.text, /اختر تاريخ الكشف من الأزرار/);
                assert.deepEqual(dates.keyboard.map((row) => row.length), [1, 1, 1]);
                const [first, second, nextPage] = dates.keyboard.flat();
                assert.match(first.callback_data, /^date:[0-9a-f]{32}:1$/);
                assert.match(second.callback_data, /^date:[0-9a-f]{32}:2$/);
                assert.match(nextPage.callback_data, /^date-page:[0-9a-f]{32}:1$/);
                assert.ok(dates.keyboard.flat().every((item) => Buffer.byteLength(item.callback_data, 'utf8') <= 64));
                const ownDates = await openDates(104);
                const copied = await exchange(button(104, first.callback_data));
                assert.match(copied.text, /اختيار التاريخ غير صالح أو قديم/);
                assert.deepEqual(copied.keyboard, ownDates.keyboard);
                const offer = first.callback_data.split(':')[1];
                for (const choice of [
                    text(101, day), button(101, 'date:malformed'),
                    button(101, 'date:' + offer + ':3'), button(101, 'date-page:' + offer + ':99'),
                    button(101, 'date:00000000000000000000000000000000:1'),
                ]) {
                    const reply = await exchange(choice);
                    assert.match(reply.text, /اختيار التاريخ غير صالح أو قديم/);
                    assert.deepEqual(reply.keyboard, dates.keyboard);
                }
                const pageTwo = await exchange(button(101, nextPage.callback_data));
                assert.match(dataOf(pageTwo), /^date:[0-9a-f]{32}:3$/);
                const options = [...dates.keyboard.flat(), ...pageTwo.keyboard.flat()]
                    .filter((item) => item.callback_data.startsWith('date:'));
                const firstDay = await scalar(admin, "select (clock_timestamp() at time zone 'UTC')::date::text");
                const lastDay = await scalar(admin, "select ((clock_timestamp() at time zone 'UTC')::date+3)::text");
                assert.ok(options.length >= 3 && options.length <= 4);
                assert.ok(options.every(({ text: label }) => label >= firstDay && label <= lastDay));
                assert.match((await exchange(button(101, first.callback_data))).text, /اختيار التاريخ غير صالح أو قديم/);
                const cycle = pageTwo.keyboard.flat().find((item) => item.callback_data.startsWith('date-page:'));
                assert.deepEqual((await exchange(button(101, cycle.callback_data))).keyboard, dates.keyboard);
                await openDates(101);
                assert.match((await exchange(button(101, first.callback_data))).text, /اختيار التاريخ غير صالح أو قديم/);
                assert.equal(await confirmedCount(), 0);
            } finally {
                await admin.query('update dental_clinic.telegram_settings set exam_booking_horizon_days=default');
            }
        });

        await t.test('A date that becomes fully booked returns a fresh date offer', async () => {
            const dateButton = await findDateButton(101, await openDates(101));
            const block = await scalar(admin, 'insert into public.clinic_schedule_blocks(slot)'
                + " values (tstzrange(($1::date::timestamp at time zone 'UTC'),"
                + " (($1::date+1)::timestamp at time zone 'UTC'), '[)')) returning id", [day]);
            try {
                const reply = await exchange(button(101, dateButton.callback_data));
                assert.match(reply.text, /مفيش مواعيد كشف متاحة/);
                assert.match(dataOf(reply), /^date:/);
                assert.notEqual(dataOf(reply).split(':')[1], dateButton.callback_data.split(':')[1]);
                assert.equal(await confirmedCount(), 0);
            } finally {
                await admin.query('delete from public.clinic_schedule_blocks where id=$1', [block]);
            }
        });

        await t.test('Slot display, review, committed confirmation, and duplicate click protection', async () => {
            const offered = await chooseDay(101);
            assert.equal(offered.keyboard[0][0].text, '09:00');
            assert.match(offered.text, /مواعيد/);
            const review = await exchange(button(101, dataOf(offered)));
            assert.match(review.text, /راجع/);
            assert.equal(await confirmedCount(), 0);
            const confirm = button(101, dataOf(review));
            const reply = await exchange(confirm);
            assert.match(reply.text, /تم تأكيد/);
            assert.equal(await confirmedCount(), 1);
            assert.equal(await scalar(admin, `
                select count(*)::int from dental_clinic.chair_claims c
                join public.clinic_appointments a on a.id=c.appointment_id
                where a.status='confirmed' and c.released_at is null
            `), 1);
            assert.equal((await accept(confirm)).status, 'duplicate');
            assert.match((await exchange(button(101, dataOf(review)))).text, /انتهت/);
            assert.equal(await confirmedCount(), 1);
            assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.telegram_outbox where booking_notification_id is not null'), 1);
            await exchange(text(101, '/cancel'));
            assert.equal(await confirmedCount(), 1);
        });

        await t.test('A slot taken after display is rechecked atomically', async () => {
            const offered = await chooseDay(101);
            assert.equal(offered.keyboard[0][0].text, '09:30');
            const review = await exchange(button(101, dataOf(offered)));
            await staffBook('09:30');
            const reply = await exchange(button(101, dataOf(review)));
            assert.match(reply.text, /لم يعد متاحًا/);
            assert.match(dataOf(reply), /^date:/);
            assert.match((await exchange(button(101, dataOf(offered)))).text, /اختيار التاريخ غير صالح أو قديم/);
            assert.equal(await confirmedCount(), 2);
        });

        await t.test('Conversation expiry clears selection without changing a booking', async () => {
            const dateButton = await findDateButton(101, await openDates(101));
            await admin.query("update dental_clinic.telegram_sessions set expires_at=clock_timestamp()-interval '1 second' where sender_id=101");
            const reply = await exchange(button(101, dateButton.callback_data));
            assert.match(reply.text, /انتهت جلسة الحجز/);
            assert.equal(await confirmedCount(), 2);
            assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.telegram_sessions where sender_id=101'), 0);
        });

        await t.test('Receipt rollback, worker failure, and transient retry', async () => {
            const raw = text(101, '/help');
            await automation.query('begin');
            assert.equal((await accept(raw)).status, 'received');
            await automation.query('rollback');
            assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.telegram_receipts where update_id=$1', [raw.update_id]), 0);
            assert.equal((await accept(raw)).status, 'received');
            await admin.query("create function dental_clinic.test_fail_outbox() returns trigger language plpgsql as $test$ begin raise exception 'synthetic transient failure'; end $test$; create trigger test_fail_outbox before insert on dental_clinic.telegram_outbox for each row execute function dental_clinic.test_fail_outbox();");
            assert.equal((await next()).status, 'processing_failed');
            assert.equal(await scalar(admin, 'select attempts from dental_clinic.telegram_receipts where update_id=$1', [raw.update_id]), 1);
            assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.telegram_outbox where update_id=$1', [raw.update_id]), 0);
            await admin.query('drop trigger test_fail_outbox on dental_clinic.telegram_outbox');
            await admin.query('update dental_clinic.telegram_receipts set retry_at=clock_timestamp() where update_id=$1', [raw.update_id]);
            const retry = await next();
            assert.equal(retry.status, 'processed');
            await finish(retry.delivery);
            assert.equal(await scalar(admin, 'select update_data is null from dental_clinic.telegram_receipts where update_id=$1', [raw.update_id]), true);
        });

        await t.test('Two patients selecting the same slot produce one committed booking', async () => {
            await register(102);
            const a = await chooseDay(101);
            const b = await chooseDay(102);
            assert.equal(a.keyboard[0][0].text, b.keyboard[0][0].text);
            const reviewA = await exchange(button(101, dataOf(a)));
            const reviewB = await exchange(button(102, dataOf(b)));
            await Promise.all([accept(button(101, dataOf(reviewA))), accept(button(102, dataOf(reviewB)), otherConnection)]);
            const work = await Promise.all([next(), bridge(otherConnection, 'work')]);
            if (work.some((entry) => !entry.delivery)) work.push(await next());
            const delivered = work.filter((entry) => entry.delivery);
            assert.equal(delivered.length, 2);
            assert.equal(delivered.filter((entry) => /تم تأكيد/.test(entry.delivery.text)).length, 1);
            assert.equal(delivered.filter((entry) => /لم يعد متاحًا/.test(entry.delivery.text)).length, 1);
            for (const entry of delivered) await finish(entry.delivery);
            assert.equal(await confirmedCount(), 3);
        });

        await t.test('Rate-limited and uncertain Telegram delivery preserve the committed appointment', async () => {
            const offered = await chooseDay(101);
            const review = await exchange(button(101, dataOf(offered)));
            const claim = await exchange(button(101, dataOf(review)), null);
            const notice = await scalar(admin, 'select booking_notification_id from dental_clinic.telegram_outbox where id=$1', [claim.id]);
            assert.ok(notice);
            assert.equal((await finish(claim, 'retry', { retry_after: 6 })).status, 'retry');
            assert.equal((await finish(claim, 'retry', { retry_after: 6 })).status, 'pending');
            assert.equal(await scalar(admin, 'select state from public.clinic_notifications where id=$1', [notice]), 'pending');
            assert.deepEqual(await next(), { status: 'idle' });
            await admin.query('update dental_clinic.telegram_outbox set next_attempt_at=clock_timestamp() where id=$1', [claim.id]);
            const retry = (await next()).delivery;
            assert.equal(retry.id, claim.id);
            assert.notEqual(retry.lease, claim.lease);
            assert.equal((await finish(claim)).status, 'stale');
            await admin.query("update dental_clinic.telegram_outbox set lease_until=clock_timestamp()-interval '1 second' where id=$1", [claim.id]);
            assert.deepEqual(await next(), { status: 'idle' });
            assert.equal(await scalar(admin, 'select state from dental_clinic.telegram_outbox where id=$1', [claim.id]), 'uncertain');
            assert.equal(await confirmedCount(), 4);
            assert.equal(await scalar(admin, 'select message_text is null and answer_id is null from dental_clinic.telegram_outbox where id=$1', [claim.id]), true);
            assert.equal((await finish(retry)).status, 'sent');
            assert.equal(await scalar(admin, 'select state from public.clinic_notifications where id=$1', [notice]), 'sent');
        });
        await t.test('Reception directly books agreed treatment follow-ups from completed examination and treatment visits', async () => {
            const sender = 1101;
            await register(sender);
            const patient = await scalar(admin, 'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=$2', [bot, sender]);
            const day = await scalar(admin, "select ((now() at time zone 'UTC')::date+6)::text");
            const at = (time) => day + 'T' + time + ':00Z';
            const examVisit = await bookForPatient(staff, at('09:00'), patient);
            await complete(examVisit);
            const key = randomUUID();
            const book = () => reserveFollowUp(staff, key, examVisit, treatment, at('10:00'));
            const appointment = await book();
            assert.equal(await book(), appointment);
            await assert.rejects(reserveFollowUp(staff, key, examVisit, treatment, at('11:00')),
                { code: '22023', message: 'idempotency_key_conflict' });
            const read = await scalar(admin, `
                select jsonb_build_object('source', a.source_appointment_id,'patient', a.patient_id,'state', a.status,
                    'minutes', extract(epoch from (a.ends_at-a.starts_at))/60,'request', a.treatment_request_id,
                    'claims', (select count(*) from dental_clinic.chair_claims c where c.appointment_id=a.id and c.released_at is null),
                    'events', (select count(*) from public.clinic_appointment_events e where e.appointment_id=a.id and e.actor_id=$2 and e.to_status='confirmed'),
                    'intents', (select count(*) from public.clinic_notifications n where n.appointment_id=a.id))
                from public.clinic_appointments a where a.id=$1`, [appointment, recipient]);
            assert.deepEqual(read, { source: examVisit, patient, state: 'confirmed', minutes: 60,
                request: null, claims: 1, events: 1, intents: 1 });

            const polls = await Promise.all([next(), bridge(otherConnection, 'work')]);
            const claims = polls.flatMap((entry) => entry.delivery ? [entry.delivery] : []);
            assert.equal(claims.length, 1);
            const [claim] = claims;
            assert.equal(claim.chat_id, String(sender));
            assert.equal(claim.answer_id, null);
            assert.match(claim.text, /تم تأكيد موعد المتابعة/);
            assert.doesNotMatch(claim.text, /doctor-only/);
            assert.equal(await scalar(admin, 'select update_id from dental_clinic.telegram_outbox where id=$1', [claim.id]), null);
            await finish(claim);
            assert.deepEqual(await next(), { status: 'idle' });

            const menu = await exchange(text(sender, '/start'));
            const mine = menu.keyboard.flat().find((entry) => entry.callback_data === 'appointments:0');
            assert.equal(mine?.callback_data, 'appointments:0');
            const offers = await openDates(sender);
            const before = await scalar(admin, 'select to_jsonb(s) from dental_clinic.telegram_sessions s where integration_id=$1 and sender_id=$2', [bot, sender]);
            const listing = await exchange(button(sender, mine.callback_data));
            assert.equal(listing.text, 'حجوزاتي القادمة بتوقيت العيادة:\nTest treatment · ' + day + ' 10:00 · مؤكد');
            assert.equal(dataOf(listing), 'start');
            assert.deepEqual(await scalar(admin, 'select to_jsonb(s) from dental_clinic.telegram_sessions s where integration_id=$1 and sender_id=$2', [bot, sender]), before);
            assert.ok(dataOf(offers).startsWith('date:'));
            const unlinked = await exchange(button(1102, 'appointments:0'));
            assert.match(unlinked.text, /لا توجد مواعيد مرتبطة/);
            assert.doesNotMatch(unlinked.text, /10:00|doctor-only/);
            await register(1102);
            assert.doesNotMatch((await exchange(button(1102, 'appointments:0'))).text, /10:00|doctor-only/);

            await complete(appointment);
            const subsequent = await reserveFollowUp(staff, randomUUID(), appointment, treatment, at('11:00'));
            assert.equal(await scalar(admin, 'select source_appointment_id from public.clinic_appointments where id=$1', [subsequent]), appointment);
            const second = (await next()).delivery;
            await finish(second, 'retry', { retry_after: 20 });
            assert.deepEqual(await next(), { status: 'idle' });
            await admin.query('update dental_clinic.telegram_outbox set next_attempt_at=clock_timestamp() where id=$1', [second.id]);
            const retry = (await next()).delivery;
            assert.equal(retry.id, second.id);
            assert.notEqual(retry.lease, second.lease);
            assert.equal((await finish(retry, 'uncertain')).status, 'uncertain');
            assert.deepEqual(await next(), { status: 'idle' });
            assert.match((await exchange(button(sender, 'appointments:0'))).text, /11:00 · مؤكد/);
            assert.equal(await scalar(admin, 'select state from dental_clinic.telegram_outbox where id=$1', [retry.id]), 'uncertain');

            const stale = await reserveFollowUp(staff, randomUUID(), appointment, treatment, at('12:00'));
            const scheduled = (await next()).delivery;
            await finish(scheduled, 'retry', { retry_after: 20 });
            await transition(staff, stale, 'cancelled');
            const cancellation = (await next()).delivery;
            assert.match(cancellation.text, /تم إلغاء موعدك/);
            assert.deepEqual(cancellation.keyboard.flat().map((item) => item.callback_data),
                ['exam', 'treatment', 'clinic_info']);
            await finish(cancellation);
            assert.deepEqual(await next(), { status: 'idle' });
            assert.equal(await scalar(admin, 'select state from dental_clinic.telegram_outbox where id=$1', [scheduled.id]), 'failed');
        });

        await t.test('Follow-up role, source, slot, rollback and concurrent reservation invariants', async () => {
            const day = await scalar(admin, "select ((now() at time zone 'UTC')::date+7)::text");
            const at = (time) => day + 'T' + time + ':00Z';
            const source = await bookForPatient(staff, at('09:00'), manual);
            await assert.rejects(reserveFollowUp(staff, randomUUID(), source, treatment, at('10:00')),
                { code:'22023', message:'completed_source_appointment_required' });
            await complete(source);
            for (const blocked of [doctor, await asStaff('00000000-0000-4000-8000-000000000006'),
                await asStaff('00000000-0000-4000-8000-000000000004'), automation]) {
                await assert.rejects(reserveFollowUp(blocked, randomUUID(), source, treatment, at('10:00')), { code:'42501' });
            }
            await assert.rejects(reserveFollowUp(staff, randomUUID(), randomUUID(), treatment, at('10:00')),
                { code:'22023', message:'completed_source_appointment_required' });
            await assert.rejects(reserveFollowUp(staff, randomUUID(), source, randomUUID(), at('10:00')),
                { code:'22023', message:'service_unavailable' });
            await assert.rejects(reserveFollowUp(staff, randomUUID(), source, treatment, '2000-01-01T10:00:00Z'),
                { code:'22023', message:'invalid_appointment_start' });

            const key = randomUUID();
            await staff.query('begin');
            let rolledBack;
            try {
                rolledBack = await reserveFollowUp(staff, key, source, exam, at('10:00'));
            } finally {
                await staff.query('rollback');
            }
            assert.equal(await scalar(admin, `select
                (select count(*) from public.clinic_appointments where id=$1) +
                (select count(*) from dental_clinic.chair_claims where appointment_id=$1) +
                (select count(*) from public.clinic_appointment_events where appointment_id=$1) +
                (select count(*) from dental_clinic.operations where request_id=$2)`, [rolledBack,key]), '0');
            const replay = await reserveFollowUp(staff, key, source, exam, at('10:00'));
            assert.notEqual(replay, rolledBack);
            assert.equal(await scalar(admin, 'select count(*)::int from public.clinic_notifications where appointment_id=$1', [replay]), 0);

            const otherStaff = await asStaff(recipient);
            const contested = at('11:00');
            await admin.query('begin');
            let race;
            try {
                await admin.query('select 1 from public.clinic_settings where singleton for update');
                race = Promise.allSettled([
                    reserveFollowUp(staff, randomUUID(), source, treatment, contested),
                    bookForPatient(otherStaff, contested, manual),
                ]);
                const pids = [staff.processID, otherStaff.processID];
                let blocked = 0;
                for (let attempt = 0; blocked !== 2 && attempt < 80; attempt++) {
                    blocked = await scalar(bootstrap, `select count(*)::int from pg_stat_activity
                        where pid=any($1::int[]) and wait_event_type='Lock'`, [pids]);
                    if (blocked !== 2) await new Promise((resolve) => setTimeout(resolve, 25));
                }
                assert.equal(blocked, 2);
            } finally {
                await admin.query('rollback');
            }
            const result = await race;
            assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
            assert.equal(result.find((r) => r.status === 'rejected').reason.code, '23P01');
            assert.equal(await scalar(admin, `select count(*)::int from dental_clinic.chair_claims c
                where c.released_at is null and lower(c.slot)=$1`, [contested]), 1);
        });

        await t.test('Telegram treatment catalog, stale callbacks, private status and receptionist-approved alternative', async () => {
            const sender = 1211;
            await register(sender);
            assert.match((await exchange(button(sender, 'clinic_info'))).text, /العيادة:/);
            const patient = await scalar(admin, 'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=$2', [bot, sender]);
            const getCleaning = (offer) => offer.keyboard.flat().find((item) => item.text === 'Synthetic cleaning')?.callback_data;
            const catalog = await exchange(button(sender, 'treatment'));
            assert.deepEqual(catalog.keyboard.flat().filter((entry) => entry.callback_data.startsWith('service:'))
                .map((entry) => entry.text), ['Synthetic cleaning', 'Synthetic extraction', 'Synthetic filling']);
            const choice = getCleaning(catalog);
            assert.ok(choice);
            await exchange(button(1102, 'treatment'));
            assert.match((await exchange(button(1102, choice))).text, /قديم أو غير صالح/);
            assert.match((await exchange(button(sender, choice.replace(/:\d+$/, ':99')))).text, /قديم أو غير صالح/);
            await admin.query('update public.clinic_services set active=false where id=$1', [cleaning]);
            assert.match((await exchange(button(sender, choice))).text, /لم تعد متاحة/);
            await admin.query('update public.clinic_services set active=true where id=$1', [cleaning]);
            const day = await scalar(admin, "select ((now() at time zone 'UTC')::date+4)::text");
            const openTreatment = async () => {
                const serviceButton = getCleaning(await exchange(button(sender, 'treatment')));
                const dates = await exchange(button(sender, serviceButton));
                const dateButton = await findDateButton(sender, dates, day);
                const slots = await exchange(button(sender, dateButton.callback_data));
                return exchange(button(sender, dataOf(slots)));
            };
            const stale = await openTreatment();
            await admin.query('update public.clinic_services set telegram_treatment_enabled=false where id=$1', [cleaning]);
            assert.match((await exchange(button(sender, dataOf(stale)))).text, /لم تعد متاحة/);
            assert.equal(await scalar(admin, 'select count(*)::int from public.clinic_treatment_requests where patient_id=$1', [patient]), 0);
            await admin.query('update public.clinic_services set telegram_treatment_enabled=true where id=$1', [cleaning]);
            const review = await openTreatment();
            const event = button(sender, dataOf(review));
            assert.match((await exchange(event)).text, /في انتظار تأكيد الاستقبال/);
            assert.equal((await accept(event)).status, 'duplicate');
            assert.match((await exchange(button(sender, dataOf(review)))).text, /انتهت/);
            const hold = await scalar(admin, `
                select jsonb_build_object('id',r.id,'status',r.status,'duration',extract(epoch from upper(c.slot)-lower(c.slot))/60,
                    'ttl',extract(epoch from c.hold_expires_at-r.created_at), 'origin',r.telegram_origin_integration_id)
                from public.clinic_treatment_requests r join dental_clinic.chair_claims c on c.treatment_request_id=r.id
                where r.patient_id=$1`, [patient]);
            assert.equal(hold.status, 'pending_approval');
            assert.equal(hold.origin, bot);
            assert.equal(hold.duration,30);
            assert.ok(hold.ttl >= 599 && hold.ttl <= 601);
            assert.match((await exchange(button(sender, 'treatment_requests'))).text, /في انتظار تأكيد الاستقبال/);
            assert.match((await exchange(button(1102, 'treatment_requests'))).text, /لا توجد طلبات/);
            let queue = await staff.query('select * from public.clinic_pending_treatment_requests(0)');
            assert.deepEqual(queue.rows.filter((row) => row.id === hold.id).map((row) => [row.status,row.duration_minutes,row.hold_active,row.contact_phone]),
                [['pending_approval',30,true,'+12025550142']]);
            const alternatives = await staff.query('select * from public.clinic_treatment_alternative_slots($1,$2,15)', [hold.id,day]);
            assert.ok(alternatives.rows.some((row) => Object.values(row)[0].toISOString() === day+'T09:15:00.000Z'));
            for (const query of ['select * from public.clinic_pending_treatment_requests(0)',
                'select * from public.clinic_treatment_alternative_slots(gen_random_uuid(), current_date, 15)']) {
                await assert.rejects(doctor.query(query), { code:'42501' });
            }
            const anon = await connect();
            await anon.query('set role anon');
            await assert.rejects(anon.query('select * from public.clinic_pending_treatment_requests(0)'), {code:'42501'});
            await admin.query("update dental_clinic.chair_claims set hold_expires_at=clock_timestamp()-interval '1 second' where treatment_request_id=$1",[hold.id]);
            queue = await staff.query('select * from public.clinic_pending_treatment_requests(0)');
            assert.deepEqual(queue.rows.filter((row) => row.id === hold.id).map((row) => [row.status,row.hold_active]), [['pending_approval',false]]);
            const alternative = (await scalar(admin, "select ((now() at time zone 'UTC')::date+19)::text")) + 'T11:00:00Z';
            const key = randomUUID();
            const decision = (agreed, starts = alternative) => scalar(staff,
                'select public.clinic_approve_treatment_alternative($1,$2,$3,$4)', [key,hold.id,starts,agreed]);
            await assert.rejects(decision(false),{code:'22023',message:'patient_agreement_required'});
            const appointment = await decision(true);
            assert.equal(await decision(true), appointment);
            await assert.rejects(decision(true, alternative.replace('11:00','12:00')), {code:'22023',message:'idempotency_key_conflict'});
            const delivered = await next();
            assert.equal(delivered.status, 'idle');
            assert.match(delivered.delivery.text, /تم تأكيد موعد Synthetic cleaning.*11:00/);
            await finish(delivered.delivery);
            assert.deepEqual(await next(), {status:'idle'});
            assert.match((await exchange(button(sender, 'treatment_requests'))).text, /11:00 · تم تأكيد الطلب/);
            assert.match((await exchange(button(sender, 'appointments:0'))).text, /11:00 · مؤكد/);
        });

        await t.test('Patient treatment, exam and staff follow-up contend for one chair without historical delivery', async () => {
            const day = await scalar(admin, "select ((now() at time zone 'UTC')::date+23)::text");
            const source = await bookForPatient(staff, day+'T09:00:00Z', manual);
            await complete(source);
            const start = day+'T10:00:00Z';
            const examStaff = await asStaff(recipient);
            const treatmentStaff = await asStaff(recipient);
            const request = () => scalar(treatmentStaff,
                'select public.clinic_request_treatment($1,$2,$3,$4)', [randomUUID(),cleaning,start,manual]);
            await admin.query('begin');
            let race;
            try {
                await admin.query('select 1 from public.clinic_settings where singleton for update');
                race = Promise.allSettled([bookForPatient(examStaff,start,manual),
                    reserveFollowUp(staff,randomUUID(),source,treatment,start), request()]);
                let blocked = 0;
                for (let attempt=0; blocked !== 3 && attempt<80; attempt++) {
                    blocked = await scalar(bootstrap, "select count(*)::int from pg_stat_activity where pid=any($1::int[]) and wait_event_type='Lock'",
                        [[staff.processID,examStaff.processID,treatmentStaff.processID]]);
                    if (blocked !== 3) await new Promise((resolve)=>setTimeout(resolve,25));
                }
                assert.equal(blocked,3);
            } finally {
                await admin.query('rollback');
            }
            const results = await race;
            assert.equal(results.filter((result)=>result.status==='fulfilled').length,1);
            assert.ok(results.filter((result)=>result.status==='rejected').every((result)=>result.reason.code==='23P01'));
            assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.chair_claims where released_at is null and lower(slot)=$1',[start]),1);
            assert.deepEqual(await next(), {status:'idle'});
        });

        await t.test('Phone collection rejects third-party contacts, resumes registration and preserves correction replay', async () => {
            const sender = 17101;
            assert.match((await exchange(text(sender,'/start'))).text,/اسمك/);
            assert.equal((await exchange(text(sender,'مريض تجريبي جديد'))).keyboard[0][0].request_contact,true);
            const patient = await scalar(admin,'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=$2',[bot,sender]);
            const read = () => scalar(admin,'select jsonb_build_array(contact_phone,contact_phone_source) from public.clinic_patients where id=$1',[patient]);
            assert.match((await exchange(contact(sender,'+12025550142',sender+1))).text,/لا تشارك رقم شخص آخر/);
            assert.match((await exchange(contact(sender,'bad phone'))).text,/الرقم غير صالح/);
            assert.deepEqual(await read(),[null,null]);
            assert.equal((await exchange(text(sender,'/start'))).keyboard[0][0].request_contact,true);
            const supplied = text(sender,'٠١٠٠٠٠٠٠٠٠٠');
            assert.match((await exchange(supplied)).text,/رقم التواصل محفوظ/);
            assert.equal((await accept(supplied)).status,'duplicate');
            assert.deepEqual(await read(),['01000000000','patient_entered']);
            assert.equal(await scalar(admin,'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=$2',[bot,sender]),patient);
            const correction = (client,args) => scalar(client,'select public.clinic_correct_patient_phone($1,$2,$3)',args);
            const args = [randomUUID(),patient,'+1 (202) 555-0142'];
            await assert.rejects(correction(doctor,args),{code:'42501'});
            await assert.rejects(correction(staff,[randomUUID(),patient,'invalid phone']),{message:'invalid_contact_phone'});
            await assert.rejects(staff.query("update public.clinic_patients set contact_phone='1234567' where id=$1",[patient]),{code:'42501'});
            assert.equal(await correction(staff,args),patient);
            assert.equal(await correction(staff,args),patient);
            await assert.rejects(correction(staff,[args[0],patient,'+12025550143']),{message:'idempotency_key_conflict'});
            assert.deepEqual(await read(),['+12025550142','reception']);
            await exchange(contact(sender,'+12025550143'));
            assert.deepEqual(await read(),['+12025550142','reception']);
            const duplicateNumberPatients = await scalar(admin,"select count(*)::int from public.clinic_patients where contact_phone='+12025550142'");
            assert.ok(duplicateNumberPatients>1);
        });

        await t.test('Reception exceptions enforce status, cutoff, audit, competition and exact replay', async () => {
            const day = await scalar(admin,"select ((now() at time zone 'UTC')::date+28)::text");
            const at = (time) => day+'T'+time+':00Z';
            const first = await bookForPatient(staff,at('09:00'),manual);
            const second = await bookForPatient(staff,at('10:00'),manual);
            const protectedVisit = await bookForPatient(staff,at('11:00'),manual);
            const record = (client,args) => scalar(client,'select public.clinic_record_appointment_exception($1,$2,$3,$4)',args);
            const cancelled = [randomUUID(),first,'cancelled','Synthetic confidential reason'];
            await assert.rejects(record(doctor,cancelled),{code:'42501'});
            await assert.rejects(record(staff,[randomUUID(),first,'cancelled',null]),{message:'cancellation_reason_required'});
            await assert.rejects(record(staff,[randomUUID(),second,'no_show',null]),{message:'appointment_has_not_started'});
            await assert.rejects(scalar(staff,'select public.clinic_transition_appointment($1,$2,$3,$4)',[randomUUID(),first,'cancelled',null]),
                {message:'cancellation_reason_required'});
            await transition(staff,protectedVisit,'checked_in');
            await assert.rejects(record(staff,[randomUUID(),protectedVisit,'cancelled','Synthetic reason']),{message:'invalid_appointment_transition'});
            await admin.query("update public.clinic_appointments set starts_at=clock_timestamp()-interval '1 second' where id=$1",[second]);
            const noShow=[randomUUID(),second,'no_show',null];
            assert.equal(await record(staff,noShow),second);
            assert.equal(await record(staff,noShow),second);
            const other = await asStaff(recipient);
            const competing = [randomUUID(),first,'cancelled','Competing synthetic reason'];
            const race = await Promise.allSettled([record(staff,cancelled),record(other,competing)]);
            assert.equal(race.filter((item)=>item.status==='fulfilled').length,1);
            const winningArgs = race[0].status==='fulfilled' ? cancelled : competing;
            assert.equal(await record(staff,winningArgs),first);
            await assert.rejects(record(staff,[...winningArgs.slice(0,3),'Changed reason']),{message:'idempotency_key_conflict'});
            assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.chair_claims where appointment_id=any($1::uuid[]) and released_at is null',[[first,second]]),0);
            assert.equal(await scalar(admin,"select count(*)::int from public.clinic_appointment_events where appointment_id=$1 and to_status='cancelled'",[first]),1);
            assert.match(await scalar(staff,'select reason from public.clinic_exception_cases(0) where id=$1',[first]),/reason/);
        });

        await verifyAssistantDatabase(t, { admin, automation, connect, scalar, asStaff, accept, next, finish,
            message, callback, bot, doctorId, recipient, password });
        await t.test('Actual n8n exports through loopback PostgreSQL and fake Telegram',
            { skip: !process.env.CLINIC_TEST_N8N_BIN }, async (local) => {
                const devices = process.platform === 'linux' && await readFile('/proc/net/dev','utf8');
                assert.deepEqual(devices && devices.split('\n').slice(2).filter(Boolean)
                    .map((line) => line.split(':')[0].trim()), ['lo'], 'requires a loopback-only network namespace');
                assert.equal((await readFile('/proc/net/route','utf8')).trim().split('\n').length,1);
                const nativeAssistant = process.env.CLINIC_TEST_N8N_ASSISTANT !== '0';
                if (!nativeAssistant) {
                    await admin.query('update dental_clinic.assistant_settings set enabled=false where integration_id=$1', [bot]);
                    await scalar(doctor, 'select public.clinic_publish_admin_knowledge($1::jsonb)', ['[]']);
                }
                const executionDb = nativeAssistant ? await connect('postgres', 'clinic_n8n') : null;
                await runN8nLoopback({
                    baseDir: data, cli: process.env.CLINIC_TEST_N8N_BIN, port: await getPort(), brokerPort: await getPort(), dbPort: port,
                    database: 'clinic_phase2', user: login, password, day,
                    assistant: nativeAssistant ? {
                        user: assistantUser, fallback: syntheticAssistantCopy.fallback,
                        state: (id) => scalar(admin,'select state from dental_clinic.assistant_jobs where update_id=$1',[id]),
                        completeVisit: complete,
                        readExecutions: async (id) => (await executionDb.query(`
                            select e.id::text, e.mode, e.status, d.data
                            from execution_entity e join execution_data d on d."executionId" = e.id
                            where e."workflowId"=$1 and e.status in ('success','error')
                            order by e.id desc`, [id])).rows,
                        async withClaimFailure(verify) {
                            await admin.query('revoke execute on function dental_clinic.clinic_assistant_claim() from clinic_assistant_worker');
                            try { return await verify(); }
                            finally {
                                await admin.query('grant execute on function dental_clinic.clinic_assistant_claim() to clinic_assistant_worker');
                            }
                        },
                    } : undefined,
                    approveTreatment: async (sender, day, alternative) => {
                        const request = await scalar(admin, `
                            select jsonb_build_object('id',r.id,'start',r.requested_start,'status',r.status,
                                'holds',(select count(*) from dental_clinic.chair_claims c
                                    where c.treatment_request_id=r.id and c.released_at is null))
                            from public.clinic_treatment_requests r join dental_clinic.telegram_identities i on i.patient_id=r.patient_id
                            where i.integration_id=$1 and i.telegram_user_id=$2
                                and (r.requested_start at time zone 'UTC')::date=$3`,[bot,sender,day]);
                        assert.equal(request.status,'pending_approval');
                        assert.equal(request.holds,1);
                        if (alternative) return scalar(staff,'select public.clinic_approve_treatment_alternative($1,$2,$3,$4)',
                            [randomUUID(),request.id,alternative,true]);
                        return scalar(staff,'select public.clinic_approve_treatment($1,$2,$3)',[randomUUID(),request.id,request.start]);
                    },
                    prepareFollowUps: async (source) => {
                        await complete(source);
                        const day = await scalar(admin, "select ((now() at time zone 'UTC')::date+9)::text");
                        return Promise.all(['10:00', '11:00', '12:00'].map(async (time) => ({
                            time: day + ' ' + time,
                            id: await reserveFollowUp(await asStaff(recipient), randomUUID(), source,
                                treatment, day + 'T' + time + ':00Z'),
                        })));
                    },
                    readFollowUp: (id) => scalar(admin, `
                        select jsonb_build_object('state', a.status, 'outbox', coalesce(jsonb_agg(
                            jsonb_build_object('state',o.state,'attempts',o.attempts,'update_id',o.update_id,
                                'answer_id',o.answer_id)) filter (where o.id is not null), '[]'::jsonb))
                        from public.clinic_appointments a
                        left join public.clinic_notifications n on n.appointment_id=a.id and n.event='appointment_confirmed'
                        left join dental_clinic.telegram_outbox o on o.booking_notification_id=n.id
                        where a.id=$1 group by a.id
                    `, [id]),
                    async reminderFixture(id) {
                        await admin.query("update public.clinic_settings set recovery_phone='01000000000'");
                        await admin.query(`select dental_clinic.queue_due_reminders($1,starts_at-interval '12 hours')
                            from public.clinic_appointments where id=$2`, [bot,id]);
                        await admin.query(`update public.clinic_notifications set due_at=clock_timestamp()
                            where appointment_id=$1 and event='appointment_reminder'`, [id]);
                    },
                    cancelFixture: (id) => transition(staff,id,'cancelled'),
                    failReceipt,
                    diagnostic: (value) => local.diagnostic(value),
                    readReceipt: (update) => scalar(admin, `
                        select to_jsonb(r) from dental_clinic.telegram_receipts r
                        where r.integration_id=$1 and r.update_id=$2
                    `, [bot, update]),
                    readDelivery: (update) => scalar(admin, `
                        select (select jsonb_build_object(
                            'state', o.state, 'attempts', o.attempts, 'lease_id', o.lease_id,
                            'lease_until', o.lease_until, 'telegram_message_id', o.telegram_message_id,
                            'notification_id', n.id, 'notification_state', n.state, 'appointment_id', n.appointment_id
                        ) from dental_clinic.telegram_outbox o
                        join public.clinic_notifications n on n.id=o.booking_notification_id
                        where o.integration_id=$1 and o.update_id=$2)
                    `, [bot, update]),
                    async assertBooking(sender, update) {
                        assert.equal(await scalar(admin,
                            'select count(*)::int from dental_clinic.telegram_receipts where update_id in (100000,100001,100002)'), 0);
                        const appointments = await scalar(admin, `
                            select jsonb_agg(jsonb_build_object('id', a.id, 'status', a.status))
                            from public.clinic_appointments a
                            join dental_clinic.telegram_identities i on i.patient_id=a.patient_id
                            where i.integration_id=$1 and i.telegram_user_id=$2
                        `, [bot, sender]);
                        assert.equal(appointments?.length, 1);
                        assert.equal(appointments[0].status, 'confirmed');
                        assert.equal(await scalar(admin, `
                            select count(*)::int from dental_clinic.chair_claims c
                            where c.appointment_id=$1 and c.released_at is null
                        `, [appointments[0].id]), 1);
                        assert.equal(await scalar(admin,
                            'select count(*)::int from dental_clinic.telegram_outbox where integration_id=$1 and update_id=$2', [bot, update]), 1);
                        return appointments[0].id;
                    },
                });
            });
        await verifyExceptions(t, { admin, staff, doctor, scalar, asStaff, register, bookForPatient, complete,
            transition, exchange, button, next, finish, bot, doctorId, recipient, cleaning, manual });
    } finally {
        await Promise.allSettled(clients.map((client) => client.end()));
        if (started) await instance.stop();
        const resolved = await realpath(data);
        const name = relative(root, resolved);
        inspect(name.startsWith('dental-clinic-phase2-') && !name.includes(sep), 'temporary cluster path');
        await rm(resolved, { recursive: true, force: true, maxRetries: 3 });
    }
});
