import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = process.env.CLINIC_TEST_NODE_MODULES
    ? createRequire(join(process.env.CLINIC_TEST_NODE_MODULES, 'clinic-tests.cjs'))
    : createRequire(import.meta.url);
const { default: EmbeddedPostgres } = await import(pathToFileURL(require.resolve('embedded-postgres')));
const { Client } = require('pg');

const actor = (suffix) => '00000000-0000-4000-8000-00000000000' + suffix;
const reception = actor(1);
const doctor = actor(2);
const telegram = actor(3);
const outsider = actor(4);
const otherBot = actor(5);
const inactiveReception = actor(6);
const otherReception = actor(7);
const exam = '10000000-0000-4000-8000-000000000001';
const treatment = '10000000-0000-4000-8000-000000000002';

async function loopbackPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    return port;
}

const authShim = [
    'create role anon;',
    'create role authenticated;',
    'create role service_role bypassrls;',
    'create schema auth;',
    'create table auth.users(id uuid primary key);',
    'create function auth.uid() returns uuid language sql stable as $auth$',
    "    select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid",
    '$auth$;',
    'grant usage on schema auth to anon, authenticated, service_role;',
    'alter default privileges in schema public grant all on tables to anon, authenticated, service_role;',
    'alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;',
].join('\n');

async function scalar(client, sql, params = []) {
    const { rows } = await client.query(sql, params);
    assert.equal(rows.length, 1);
    return Object.values(rows[0])[0];
}
async function asRole(client, subject, role = 'authenticated') {
    assert.ok(['anon', 'authenticated', 'service_role'].includes(role));
    await client.query('set role ' + role);
    await client.query("select set_config('request.jwt.claims', $1, false)",
        [JSON.stringify({ sub: subject, user_metadata: { role: 'doctor' } })]);
}
function expectError(code, message) {
    return { code, ...(message ? { message } : {}) };
}
function register(client, name, sender = null, contact = null, phone = null) {
    return scalar(client, 'select public.clinic_register_patient($1,$2,$3,$4,$5)',
        [randomUUID(), name, phone, sender, contact]);
}
function book(client, start, { key = randomUUID(), patient = null, sender = null } = {}) {
    return scalar(client, 'select public.clinic_book_examination($1,$2,$3,$4,$5)',
        [key, exam, start, patient, sender]);
}
function request(client, start, { key = randomUUID(), patient = null, sender = null } = {}) {
    return scalar(client, 'select public.clinic_request_treatment($1,$2,$3,$4,$5)',
        [key, treatment, start, patient, sender]);
}
function approve(client, id, start, key = randomUUID()) {
    return scalar(client, 'select public.clinic_approve_treatment($1,$2,$3)', [key, id, start]);
}
function approveAlternative(client, id, start, key = randomUUID(), agreed = true) {
    return scalar(client, 'select public.clinic_approve_treatment_alternative($1,$2,$3,$4)',
        [key, id, start, agreed]);
}
function transition(client, id, status, summary = null, key = randomUUID()) {
    return scalar(client, 'select public.clinic_transition_appointment($1,$2,$3,$4)', [key, id, status, summary]);
}
async function expectBlocked(admin, waiting, blocker) {
    const end = Date.now() + 3000;
    while (Date.now() < end) {
        if (await scalar(admin, 'select $2::integer = any(pg_blocking_pids($1))', [waiting, blocker])) {
            return;
        }
        await delay(15);
    }
    assert.fail('PostgreSQL did not observe the competing request waiting for the first session.');
}

test('Phase 1 on a disposable PostgreSQL 17 cluster', { timeout: 90_000 }, async (t) => {
    const tempRoot = await realpath(tmpdir());
    const cluster = await mkdtemp(join(tempRoot, 'dental-clinic-phase1-'));
    const port = await loopbackPort();
    const password = randomUUID();
    const instance = new EmbeddedPostgres({
        databaseDir: cluster, port, user: 'postgres', password,
        authMethod: 'scram-sha-256', persistent: true,
        postgresFlags: ['-h', '127.0.0.1'],
        onLog: () => {},
        onError: (error) => t.diagnostic(String(error)),
    });
    const clients = [];
    let running = false;
    async function connect(database = 'postgres') {
        const client = new Client({
            host: '127.0.0.1', port, user: 'postgres', password, database,
            connectionTimeoutMillis: 5000, statement_timeout: 10_000,
        });
        await client.connect();
        clients.push(client);
        return client;
    }

    try {
        await instance.initialise();
        await instance.start();
        running = true;
        const admin = await connect();
        const serverVersion = await scalar(admin, 'show server_version');
        assert.match(serverVersion, /^17\./);
        t.diagnostic('PostgreSQL ' + serverVersion);
        await admin.query(authShim);
        const migrationDir = join(here, '..', 'migrations');
        const migrations = (await readdir(migrationDir))
            .filter((name) => /^\d+_(clinic_foundation|require_treatment_slot|enforce_treatment_approval_intent|validate_visit_summary)\.sql$/.test(name))
            .sort();
        assert.equal(migrations.length, 4);
        const [foundation, requireTreatmentSlot, enforceApprovalIntent, validateVisitSummary] = await Promise.all(
            migrations.map((name) => readFile(join(migrationDir, name), 'utf8')),
        );
        await admin.query(foundation);
        await admin.query(await readFile(join(here, 'phase1-fixtures.sql'), 'utf8'));

        await t.test('An upgrade preserves replay of a legacy null-slot request', async () => {
            const key = randomUUID();
            await admin.query('begin');
            try {
                await asRole(admin, telegram);
                await register(admin, 'Synthetic legacy patient', 12345);
                const legacy = await request(admin, null, { key, sender: 12345 });
                await admin.query('reset role');
                await admin.query(requireTreatmentSlot);
                await asRole(admin, telegram);
                assert.equal(await request(admin, null, { key, sender: 12345 }), legacy);
                await assert.rejects(request(admin, '2099-01-01T12:00:00Z', { key, sender: 12345 }),
                    expectError('22023', 'idempotency_key_conflict'));
            } finally {
                await admin.query('rollback');
            }
        });
        await admin.query(requireTreatmentSlot);

        await t.test('A2 preserves replay of approvals committed under the original fingerprint', async () => {
            await admin.query('create database clinic_pre_a2 with template postgres');
            const legacy = await connect('clinic_pre_a2');
            const legacyDay = await scalar(admin, "select ((now() at time zone 'UTC')::date + 2)::text");
            const original = legacyDay + 'T09:00:00Z';
            const alternative = legacyDay + 'T10:00:00Z';
            const key = randomUUID();
            await asRole(legacy, reception);
            const patient = await register(legacy, 'Synthetic pre-A2 patient');
            const pending = await request(legacy, original, { patient });
            const appointment = await approve(legacy, pending, alternative, key);
            await legacy.query('reset role');
            await legacy.query(enforceApprovalIntent);
            await asRole(legacy, reception);
            assert.equal(await approve(legacy, pending, alternative, key), appointment);
            await assert.rejects(approveAlternative(legacy, pending, alternative, key),
                expectError('22023', 'idempotency_key_conflict'));
            assert.equal(await scalar(legacy,
                'select count(*)::int from public.clinic_appointments where treatment_request_id=$1', [pending]), 1);
        });
        await admin.query(enforceApprovalIntent);

        await t.test('Summary validation upgrade rejects invalid history and preserves valid records and replay', async () => {
            const day = await scalar(admin, "select ((now() at time zone 'UTC')::date + 2)::text");
            const summary = '  Synthetic historical summary  ';
            const key = randomUUID();
            await admin.query('begin');
            try {
                await asRole(admin, reception);
                const patient = await register(admin, 'Synthetic pre-10A patient');
                const valid = await book(admin, day + 'T09:00:00Z', { patient });
                await transition(admin, valid, 'checked_in');
                await asRole(admin, doctor);
                await transition(admin, valid, 'in_progress');
                await transition(admin, valid, 'completed', summary, key);
                const readSummary = (id) => scalar(admin,
                    'select medical_summary from public.clinic_visit_records where appointment_id=$1', [id]);
                const stored = await readSummary(valid);
                await admin.query('savepoint before_invalid_history');

                await asRole(admin, reception);
                const invalid = await book(admin, day + 'T10:00:00Z', { patient });
                await transition(admin, invalid, 'checked_in');
                await asRole(admin, doctor);
                await transition(admin, invalid, 'in_progress');
                await transition(admin, invalid, 'completed', '\t\r\n');
                await admin.query('reset role');
                await admin.query('savepoint before_upgrade');
                await assert.rejects(admin.query(validateVisitSummary),
                    { code: '23514', constraint: 'clinic_visit_records_summary_nonblank' });
                await admin.query('rollback to savepoint before_upgrade');
                assert.equal(await readSummary(invalid), '\t\r\n');
                assert.equal(await readSummary(valid), stored);

                await admin.query('rollback to savepoint before_invalid_history');
                await admin.query('reset role');
                await admin.query(validateVisitSummary);
                await asRole(admin, doctor);
                assert.equal(await transition(admin, valid, 'completed', summary, key), valid);
                assert.equal(await readSummary(valid), stored);
            } finally {
                await admin.query('rollback');
            }
        });
        await admin.query(validateVisitSummary);

        const receptionist = await connect();
        const secondReceptionist = await connect();
        const dentist = await connect();
        const bot = await connect();
        const unassigned = await connect();
        const secondBot = await connect();
        const formerStaff = await connect();
        const anonymous = await connect();
        const service = await connect();
        await admin.query('insert into auth.users(id) values ($1)', [otherReception]);
        await admin.query("insert into public.clinic_staff(user_id, role, active) values ($1, 'receptionist', true)",
            [otherReception]);
        await Promise.all([
            asRole(receptionist, reception), asRole(dentist, doctor), asRole(bot, telegram),
            asRole(unassigned, outsider), asRole(secondBot, otherBot), asRole(formerStaff, inactiveReception),
            asRole(anonymous, null, 'anon'), asRole(service, null, 'service_role'), asRole(secondReceptionist, otherReception),
        ]);
        const day = await scalar(admin, "select ((now() at time zone 'UTC')::date + 2)::text");
        const at = (hour) => day + 'T' + hour + ':00Z';
        const extraDay = await scalar(admin, 'select ($1::date + 1)::text', [day]);
        const extra = (hour) => extraDay + 'T' + hour + ':00Z';
        const treatmentCounts = () => scalar(admin, `
            select jsonb_build_object(
                'requests', (select count(*) from public.clinic_treatment_requests),
                'holds', (select count(*) from dental_clinic.chair_claims where treatment_request_id is not null),
                'operations', (select count(*) from dental_clinic.operations where operation='request_treatment'))
        `);
        let patient;
        let manual;
        let appointment;
        let treatmentRequest;
        let expiredRequest;

        await t.test('Telegram identity is bound to a separate patient UUID through a trusted account', async () => {
            patient = await register(bot, 'Synthetic Telegram patient', 12345, 12345, '000-test');
            manual = await register(receptionist, 'Synthetic manual patient', null, null, '000-test');
            assert.notEqual(patient, manual);
            assert.equal(await register(bot, 'Same Telegram account', 12345), patient);
            assert.equal(await scalar(admin, 'select count(*)::int from public.clinic_patients'), 2);
            await assert.rejects(register(bot, 'Wrong contact', 12346, 12347), expectError('22023', 'telegram_contact_mismatch'));
            await assert.rejects(register(unassigned, 'Forged sender', 12345), expectError('42501'));
            await assert.rejects(book(bot, at('09:00'), { patient }), expectError('42501'));
            await assert.rejects(book(secondBot, at('09:00'), { sender: 12345 }), expectError('22023', 'patient_binding_required'));
        });

        await t.test('Normal examination booking, availability, and idempotent replay', async () => {
            const key = randomUUID();
            const slots = () => bot.query('select public.clinic_available_slots($1,$2,$3) as slot', [exam, day, 30]);
            assert.ok((await slots()).rows.some(({ slot }) => +slot === Date.parse(at('09:00'))));
            appointment = await book(bot, at('09:00'), { key, sender: 12345 });
            assert.equal(await book(bot, at('09:00'), { key, sender: 12345 }), appointment);
            await assert.rejects(book(bot, at('09:30'), { key, sender: 12345 }),
                expectError('22023', 'idempotency_key_conflict'));
            assert.equal(await scalar(admin, 'select status from public.clinic_appointments where id=$1', [appointment]), 'confirmed');
            assert.equal(await scalar(admin, 'select count(*)::int from public.clinic_appointments'), 1);
            assert.equal(await scalar(admin, 'select count(*)::int from public.clinic_appointment_events where appointment_id=$1', [appointment]), 1);
            assert.equal(await scalar(admin, 'select count(*)::int from public.clinic_notifications where appointment_id=$1', [appointment]), 1);
            assert.ok(!(await slots()).rows.some(({ slot }) => +slot === Date.parse(at('09:00'))));
        });

        await t.test('Overlaps, schedule blocks, and working-hour violations are rejected', async () => {
            await admin.query("insert into public.clinic_schedule_blocks(slot) values (tstzrange($1,$2,'[)'))", [at('15:30'), at('16:00')]);
            for (const hour of ['08:30', '09:15', '15:30', '16:45']) {
                await assert.rejects(book(receptionist, at(hour), { patient: manual }), expectError('23P01', 'slot_unavailable'));
            }
            assert.ok(await book(receptionist, at('09:30'), { patient: manual }));
        });

        await t.test('Two independent PostgreSQL sessions contend and only one can reserve an overlapping slot', async (race) => {
            const first = await connect();
            const second = await connect();
            await asRole(first, reception);
            await asRole(second, telegram);
            await first.query('begin');
            let competing;
            try {
                const firstId = await book(first, at('10:00'), { patient: manual });
                competing = book(second, at('10:15'), { sender: 12345 }).then(
                    (id) => ({ id }), (error) => ({ error }),
                );
                await expectBlocked(admin, second.processID, first.processID);
                await first.query('commit');
                const outcome = await competing;
                assert.equal(outcome.error?.code, '23P01');
                const rows = await admin.query('select id from public.clinic_appointments where starts_at in ($1,$2)',
                    [at('10:00'), at('10:15')]);
                assert.deepEqual(rows.rows, [{ id: firstId }]);
                race.diagnostic('pg_blocking_pids confirmed contention; one committed appointment; loser SQLSTATE 23P01');
            } finally {
                await first.query('rollback');
                if (competing) await competing;
            }
        });

        await t.test('Public treatment RPC rejects null, omitted and unavailable slots without partial writes', async () => {
            const before = await treatmentCounts();
            const key = randomUUID();
            await assert.rejects(request(bot, null, { key, sender: 12345 }),
                expectError('22023', 'invalid_appointment_start'));
            await assert.rejects(scalar(bot,
                'select public.clinic_request_treatment($1,$2,p_telegram_user_id => $3)',
                [key, treatment, 12345]), expectError('22023', 'invalid_appointment_start'));
            await assert.rejects(request(bot, at('09:00'), { key, sender: 12345 }),
                expectError('23P01', 'slot_unavailable'));
            assert.deepEqual(await treatmentCounts(), before);
        });

        await t.test('Treatment request holds a slot for ten minutes and only reception can approve', async () => {
            const key = randomUUID();
            const before = await scalar(admin, 'select clock_timestamp()::text');
            treatmentRequest = await request(bot, at('11:00'), { key, sender: 12345 });
            const exactHold = await scalar(admin, `
                select count(*) = 1 and bool_and(
                    lower(slot) = $2::timestamptz and upper(slot) = $2::timestamptz + interval '60 minutes'
                    and hold_expires_at - interval '10 minutes' between $3::timestamptz and clock_timestamp()
                    and released_at is null)
                from dental_clinic.chair_claims where treatment_request_id=$1
            `, [treatmentRequest, at('11:00'), before]);
            assert.equal(exactHold, true);
            const { rows: [hold] } = await receptionist.query('select * from public.clinic_treatment_hold($1)', [treatmentRequest]);
            assert.equal(hold.active, true);
            assert.equal(await request(bot, at('11:00'), { key, sender: 12345 }), treatmentRequest);
            await assert.rejects(request(bot, null, { key, sender: 12345 }),
                expectError('22023', 'idempotency_key_conflict'));
            await assert.rejects(request(bot, at('11:30'), { key, sender: 12345 }),
                expectError('22023', 'idempotency_key_conflict'));
            assert.equal(+(await scalar(admin, 'select hold_expires_at from dental_clinic.chair_claims where treatment_request_id=$1', [treatmentRequest])), +hold.expires_at);
            assert.equal(await scalar(receptionist, 'select status from public.clinic_treatment_requests where id=$1', [treatmentRequest]), 'pending_approval');
            await assert.rejects(book(receptionist, at('11:00'), { patient: manual }), expectError('23P01'));
            for (const denied of [dentist, unassigned, bot, formerStaff]) {
                await assert.rejects(approve(denied, treatmentRequest, at('11:00')), expectError('42501'));
            }
            const approveKey = randomUUID();
            const booked = await approve(receptionist, treatmentRequest, at('11:00'), approveKey);
            assert.equal(await approve(receptionist, treatmentRequest, at('11:00'), approveKey), booked);
            assert.equal(await scalar(receptionist, 'select approved_by from public.clinic_treatment_requests where id=$1', [treatmentRequest]), reception);
            assert.equal(await scalar(receptionist, 'select status from public.clinic_appointments where id=$1', [booked]), 'confirmed');
            assert.equal(await scalar(receptionist, 'select active from public.clinic_treatment_hold($1)', [treatmentRequest]), false);
            await assert.rejects(approve(receptionist, treatmentRequest, at('12:00')), expectError('22023'));
        });

        await t.test('Expiry frees the chair, preserves the request, and approval rechecks availability', async () => {
            const key = randomUUID();
            expiredRequest = await request(bot, at('12:00'), { key, sender: 12345 });
            assert.deepEqual(await scalar(admin, `
                select jsonb_build_array(
                    dental_clinic.slot_is_free(slot, hold_expires_at - interval '1 microsecond', null),
                    dental_clinic.slot_is_free(slot, hold_expires_at, null))
                from dental_clinic.chair_claims where treatment_request_id=$1
            `, [expiredRequest]), [false, true]);
            // Move the test-only deadline into the past to exercise the real expiry path.
            await admin.query("update dental_clinic.chair_claims set hold_expires_at=clock_timestamp()-interval '1 second' where treatment_request_id=$1", [expiredRequest]);
            const available = await receptionist.query('select public.clinic_available_slots($1,$2,$3) as slot', [exam, day, 30]);
            assert.ok(available.rows.some(({ slot }) => +slot === Date.parse(at('12:00'))));
            assert.equal(await scalar(receptionist, 'select public.clinic_expire_treatment_holds()'), 1);
            assert.equal(await scalar(receptionist, 'select public.clinic_expire_treatment_holds()'), 0);
            assert.equal(await scalar(receptionist, 'select status from public.clinic_treatment_requests where id=$1', [expiredRequest]), 'pending_approval');
            assert.ok(await book(receptionist, at('12:00'), { patient: manual }));
            const beforeReplay = await treatmentCounts();
            assert.equal(await request(bot, at('12:00'), { key, sender: 12345 }), expiredRequest);
            assert.deepEqual(await treatmentCounts(), beforeReplay);
            await assert.rejects(approve(receptionist, expiredRequest, at('12:00')), expectError('23P01'));
            assert.equal(await scalar(receptionist, 'select status from public.clinic_treatment_requests where id=$1', [expiredRequest]), 'pending_approval');
            assert.ok(await approveAlternative(receptionist, expiredRequest, at('12:30')));
        });

        await t.test('The GiST exclusion constraint independently rejects overlap', async () => {
            const pending = await request(bot, extra('15:00'), { sender: 12345 });
            await assert.rejects(admin.query(
                "update dental_clinic.chair_claims set slot=tstzrange($1,$2,'[)') where treatment_request_id=$3",
                [at('10:15'), at('10:45'), pending]),
                { code: '23P01', constraint: 'clinic_chair_no_overlap' });
        });

        for (const [name, time, competitor] of [
            ['Concurrent treatment requests', '09:00', request],
            ['Concurrent treatment and examination', '11:00', book],
        ]) {
            await t.test(name + ' reserve the chair at most once', async (race) => {
                const start = extra(time);
                const before = await treatmentCounts();
                await receptionist.query('begin');
                let competing;
                try {
                    const winner = await request(receptionist, start, { patient: manual });
                    competing = competitor(bot, start, { sender: 12345 }).then(
                        (id) => ({ id }), (error) => ({ error }),
                    );
                    await expectBlocked(admin, bot.processID, receptionist.processID);
                    await receptionist.query('commit');
                    assert.equal((await competing).error?.code, '23P01');
                    const { rows } = await admin.query(
                        'select treatment_request_id, appointment_id from dental_clinic.chair_claims'
                        + ' where released_at is null and slot @> $1::timestamptz', [start],
                    );
                    assert.deepEqual(rows, [{ treatment_request_id: winner, appointment_id: null }]);
                    assert.deepEqual(await treatmentCounts(), {
                        requests: before.requests + 1, holds: before.holds + 1, operations: before.operations + 1,
                    });
                    race.diagnostic('pg_blocking_pids confirmed contention; one active hold; loser SQLSTATE 23P01');
                } finally {
                    await receptionist.query('rollback');
                    if (competing) await competing;
                }
            });
        }

        await t.test('A hold insert failure rolls back the request and its operation key', async () => {
            const before = await treatmentCounts();
            const key = randomUUID();
            const start = extra('13:00');
            await admin.query('begin');
            try {
                await admin.query('alter table dental_clinic.chair_claims add constraint test_reject_hold'
                    + ' check (treatment_request_id is null) not valid');
                await admin.query('savepoint before_request');
                await asRole(admin, telegram);
                await assert.rejects(request(admin, start, { key, sender: 12345 }),
                    { code: '23514', constraint: 'test_reject_hold' });
                await admin.query('rollback to savepoint before_request');
                await admin.query('reset role');
                assert.deepEqual(await treatmentCounts(), before);
            } finally {
                await admin.query('rollback');
            }
            const committed = await request(bot, start, { key, sender: 12345 });
            assert.equal(await request(bot, start, { key, sender: 12345 }), committed);
            assert.deepEqual(await treatmentCounts(), {
                requests: before.requests + 1, holds: before.holds + 1, operations: before.operations + 1,
            });
        });

        const approvalSlot = (offset, time) => new Date(Date.parse(at(time)) + offset * 86_400_000).toISOString();
        const approvalState = (id) => scalar(admin, `
            select jsonb_build_object(
                'request', to_jsonb(r),
                'hold', (select to_jsonb(h) from dental_clinic.chair_claims h where h.treatment_request_id=r.id),
                'appointments', (select count(*) from public.clinic_appointments a where a.treatment_request_id=r.id))
            from public.clinic_treatment_requests r where r.id=$1
        `, [id]);
        const activeClaim = (start) => admin.query(`
            select appointment_id, treatment_request_id
            from dental_clinic.chair_claims where released_at is null and slot @> $1::timestamptz
        `, [start]);

        await t.test('Late original approval succeeds for a free slot and conflicted alternative leaves the request pending', async () => {
            const start = approvalSlot(2, '09:00');
            const alternative = approvalSlot(2, '11:00');
            const pending = await request(bot, start, { sender: 12345 });
            await admin.query("update dental_clinic.chair_claims set hold_expires_at=clock_timestamp()-interval '1 second'"
                + ' where treatment_request_id=$1', [pending]);
            await book(receptionist, alternative, { patient: manual });
            const before = await approvalState(pending);
            await assert.rejects(approveAlternative(receptionist, pending, alternative), expectError('23P01', 'slot_unavailable'));
            assert.deepEqual(await approvalState(pending), before);
            const booked = await approve(receptionist, pending, start);
            assert.deepEqual((await activeClaim(start)).rows, [{ appointment_id: booked, treatment_request_id: null }]);
        });

        await t.test('Active hold transfers atomically to an agreed slot and alternative replay is idempotent', async () => {
            const start = approvalSlot(3, '09:00');
            const taken = approvalSlot(3, '13:00');
            const alternative = approvalSlot(3, '11:00');
            const pending = await request(bot, start, { sender: 12345 });
            const another = await request(bot, approvalSlot(3, '15:00'), { sender: 12345 });
            await book(receptionist, taken, { patient: manual });
            const before = await approvalState(pending);
            const key = randomUUID();
            assert.equal(before.hold.released_at, null);
            for (const agreed of [false, null]) {
                await assert.rejects(approveAlternative(receptionist, pending, alternative, key, agreed),
                    expectError('22023', 'patient_agreement_required'));
            }
            await assert.rejects(scalar(receptionist, 'select public.clinic_approve_treatment_alternative($1,$2,$3)',
                [key, pending, alternative]), expectError('42883'));
            await assert.rejects(approve(receptionist, pending, alternative, key),
                expectError('22023', 'original_treatment_slot_required'));
            await assert.rejects(approveAlternative(receptionist, pending, start, key),
                expectError('22023', 'different_treatment_slot_required'));
            await assert.rejects(approveAlternative(receptionist, pending, taken, key),
                expectError('23P01', 'slot_unavailable'));
            assert.deepEqual(await approvalState(pending), before);

            const booked = await approveAlternative(receptionist, pending, alternative, key);
            const after = await approvalState(pending);
            assert.equal(after.request.status, 'approved');
            assert.equal(Date.parse(after.request.requested_start), Date.parse(start));
            assert.equal(after.request.approved_by, reception);
            assert.equal(after.request.approved_at, after.hold.released_at);
            assert.ok(Date.parse(after.hold.released_at) < Date.parse(before.hold.hold_expires_at));
            assert.equal(after.hold.hold_expires_at, before.hold.hold_expires_at);
            assert.equal(after.appointments, 1);
            assert.equal(await scalar(admin, `
                select starts_at=$2 and status='confirmed' from public.clinic_appointments where id=$1
            `, [booked, alternative]), true);
            assert.deepEqual((await activeClaim(alternative)).rows, [{ appointment_id: booked, treatment_request_id: null }]);
            assert.deepEqual((await activeClaim(start)).rows, []);
            assert.ok(await book(receptionist, start, { patient: manual }));
            assert.equal(await approveAlternative(receptionist, pending, alternative, key), booked);
            for (const replay of [
                () => approveAlternative(receptionist, pending, taken, key),
                () => approveAlternative(receptionist, another, alternative, key),
                () => approve(receptionist, pending, alternative, key),
            ]) {
                await assert.rejects(replay, expectError('22023', 'idempotency_key_conflict'));
            }
            await assert.rejects(approve(receptionist, pending, start),
                expectError('22023', 'pending_treatment_request_required'));
            await assert.rejects(approveAlternative(receptionist, pending, taken),
                expectError('22023', 'pending_treatment_request_required'));
            assert.deepEqual(await approvalState(pending), after);

            const notices = await bot.query('select id from public.clinic_list_notifications() where appointment_id=$1', [booked]);
            assert.equal(notices.rowCount, 1);
            await scalar(bot, 'select public.clinic_record_notification_outcome($1,$2,$3)',
                [randomUUID(), notices.rows[0].id, 'failed']);
            assert.equal(await approveAlternative(receptionist, pending, alternative, key), booked);
            assert.equal(await scalar(admin, 'select state from public.clinic_notifications where appointment_id=$1', [booked]), 'failed');
            assert.equal(await scalar(admin, 'select status from public.clinic_appointments where id=$1', [booked]), 'confirmed');
            assert.deepEqual((await activeClaim(alternative)).rows, [{ appointment_id: booked, treatment_request_id: null }]);
        });

        await t.test('Expired holds allow an agreed alternative without first attempting the original slot', async () => {
            const original = approvalSlot(4, '09:00');
            const alternative = approvalSlot(4, '11:00');
            const pending = await request(bot, original, { sender: 12345 });
            await admin.query("update dental_clinic.chair_claims set hold_expires_at=clock_timestamp()-interval '1 second'"
                + ' where treatment_request_id=$1', [pending]);
            const key = randomUUID();
            const booked = await approveAlternative(receptionist, pending, alternative, key);
            assert.equal(await approveAlternative(receptionist, pending, alternative, key), booked);
            assert.deepEqual((await activeClaim(alternative)).rows, [{ appointment_id: booked, treatment_request_id: null }]);
            assert.deepEqual((await activeClaim(original)).rows, []);
        });

        await t.test('Approval grants and replay require an active receptionist', async () => {
            const start = approvalSlot(5, '09:00');
            const alternative = approvalSlot(5, '11:00');
            const pending = await request(bot, start, { sender: 12345 });
            const key = randomUUID();
            for (const denied of [dentist, formerStaff, unassigned, bot, anonymous, service]) {
                await assert.rejects(approve(denied, pending, start, key), expectError('42501'));
                await assert.rejects(approveAlternative(denied, pending, alternative, key), expectError('42501'));
            }
            for (const role of ['anon', 'authenticated', 'service_role']) {
                assert.equal(await scalar(admin, 'select has_function_privilege($1, $2, $3)', [
                    role, 'dental_clinic.confirm_treatment_approval(uuid,uuid,timestamptz,boolean,boolean)', 'EXECUTE',
                ]), false);
            }
            await assert.rejects(scalar(receptionist,
                'select dental_clinic.confirm_treatment_approval($1,$2,$3,true,true)', [key, pending, alternative]),
                expectError('42501'));
            for (const schema of ['public.clinic_approve_treatment_alternative', 'dental_clinic.approve_treatment_alternative']) {
                for (const role of ['anon', 'authenticated', 'service_role']) {
                    assert.equal(await scalar(admin, 'select has_function_privilege($1, $2, $3)', [
                        role, schema + '(uuid,uuid,timestamptz,boolean)', 'EXECUTE',
                    ]), role === 'authenticated');
                }
            }
            const booked = await approve(secondReceptionist, pending, start, key);
            assert.equal(await approve(secondReceptionist, pending, start, key), booked);
            await assert.rejects(approveAlternative(secondReceptionist, pending, start, key),
                expectError('22023', 'idempotency_key_conflict'));
            const alternateRequest = await request(bot, approvalSlot(5, '13:00'), { sender: 12345 });
            const alternateKey = randomUUID();
            await approveAlternative(secondReceptionist, alternateRequest, alternative, alternateKey);
            await admin.query('update public.clinic_staff set active=false where user_id=$1', [otherReception]);
            try {
                await assert.rejects(approve(secondReceptionist, pending, start, key), expectError('42501', 'receptionist_required'));
                await assert.rejects(approveAlternative(secondReceptionist, alternateRequest, alternative, alternateKey),
                    expectError('42501', 'receptionist_required'));
            } finally {
                await admin.query('update public.clinic_staff set active=true where user_id=$1', [otherReception]);
            }
        });

        for (const [name, offset, useAlternative, compete, contestedTarget] of [
            ['Two receptionists approving the original', 6, false, (id, original) =>
                approve(secondReceptionist, id, original), false],
            ['Original and alternative approval', 7, false, (id, original, target) =>
                approveAlternative(secondReceptionist, id, target), false],
            ['Alternative approval and an examination', 8, true, (_id, _original, target) =>
                book(secondReceptionist, target, { patient: manual }), true],
            ['Alternative approval and a treatment hold', 9, true, (_id, _original, target) =>
                request(secondReceptionist, target, { patient: manual }), true],
        ]) {
            await t.test(name + ' serialize without duplicate claims', async (race) => {
                const original = approvalSlot(offset, '09:00');
                const target = approvalSlot(offset, '11:00');
                const pending = await request(bot, original, { sender: 12345 });
                await receptionist.query('begin');
                let competing;
                try {
                    const booked = useAlternative
                        ? await approveAlternative(receptionist, pending, target)
                        : await approve(receptionist, pending, original);
                    competing = compete(pending, original, target).then(
                        (id) => ({ id }), (error) => ({ error }),
                    );
                    await expectBlocked(admin, secondReceptionist.processID, receptionist.processID);
                    await receptionist.query('commit');
                    const { error } = await competing;
                    assert.equal(error?.code, contestedTarget ? '23P01' : '22023');
                    assert.equal(error.message, contestedTarget ? 'slot_unavailable' : 'pending_treatment_request_required');
                    assert.equal((await approvalState(pending)).appointments, 1);
                    assert.deepEqual((await activeClaim(useAlternative ? target : original)).rows,
                        [{ appointment_id: booked, treatment_request_id: null }]);
                    assert.deepEqual((await activeClaim(useAlternative ? original : target)).rows, []);
                    race.diagnostic('pg_blocking_pids confirmed contention; one appointment and one active claim');
                } finally {
                    await receptionist.query('rollback');
                    if (competing) await competing;
                }
            });
        }

        await t.test('Approval uses a fresh PostgreSQL clock after waiting across hold expiry', async () => {
            const start = approvalSlot(10, '09:00');
            const pending = await request(bot, start, { sender: 12345 });
            const deadline = await scalar(admin, `
                update dental_clinic.chair_claims set hold_expires_at=clock_timestamp()+interval '2 seconds'
                where treatment_request_id=$1 returning hold_expires_at::text
            `, [pending]);
            await admin.query('begin');
            let waiting;
            try {
                await admin.query('select 1 from public.clinic_settings where singleton for update');
                waiting = approve(receptionist, pending, start).then((id) => ({ id }), (error) => ({ error }));
                await expectBlocked(admin, receptionist.processID, admin.processID);
                assert.equal(await scalar(admin, 'select clock_timestamp() < $1', [deadline]), true);
                await admin.query('select pg_sleep(greatest(0, extract(epoch from $1::timestamptz - clock_timestamp()) + 0.01))',
                    [deadline]);
                await admin.query('commit');
                const outcome = await waiting;
                assert.ifError(outcome.error);
                assert.equal(await scalar(admin, 'select approved_at >= $2 from public.clinic_treatment_requests where id=$1',
                    [pending, deadline]), true);
                assert.deepEqual((await activeClaim(start)).rows, [{ appointment_id: outcome.id, treatment_request_id: null }]);
            } finally {
                await admin.query('rollback');
                if (waiting) await waiting;
            }
        });

        await t.test('Original approval is valid one microsecond before and exactly at expiry', async () => {
            for (const beforeExpiry of [true, false]) {
                const start = approvalSlot(11, '09:00');
                await admin.query('begin');
                try {
                    await asRole(admin, reception);
                    const pending = await request(admin, start, { patient: manual });
                    await admin.query('reset role');
                    const instant = await scalar(admin, `
                        select (hold_expires_at - case when $2 then interval '1 microsecond' else interval '0' end)::text
                        from dental_clinic.chair_claims where treatment_request_id=$1
                    `, [pending, beforeExpiry]);
                    assert.equal(await scalar(admin, `
                        select dental_clinic.slot_is_free(slot, $2, null)
                        from dental_clinic.chair_claims where treatment_request_id=$1
                    `, [pending, instant]), !beforeExpiry);
                    await admin.query("select set_config('test.approval_time',$1,true)", [instant]);
                    await admin.query(`
                        create or replace function dental_clinic.lock_schedule() returns timestamptz
                        language plpgsql set search_path = '' as $clock$
                        begin
                            perform 1 from public.clinic_settings where singleton for update;
                            return current_setting('test.approval_time')::timestamptz;
                        end
                        $clock$;
                    `);
                    await asRole(admin, reception);
                    const booked = await approve(admin, pending, start);
                    await admin.query('reset role');
                    assert.equal(await scalar(admin, 'select approved_at=$2 from public.clinic_treatment_requests where id=$1',
                        [pending, instant]), true);
                    assert.deepEqual((await activeClaim(start)).rows, [{ appointment_id: booked, treatment_request_id: null }]);
                } finally {
                    await admin.query('rollback');
                }
            }
        });

        await t.test('A forced appointment claim failure rolls back an alternative transfer and key', async () => {
            const original = approvalSlot(12, '09:00');
            const alternative = approvalSlot(12, '11:00');
            const pending = await request(bot, original, { sender: 12345 });
            const key = randomUUID();
            const before = await approvalState(pending);
            await admin.query('begin');
            try {
                await admin.query('alter table dental_clinic.chair_claims add constraint test_reject_appointment_claim'
                    + ' check (appointment_id is null) not valid');
                await admin.query('savepoint before_transfer');
                await asRole(admin, reception);
                await assert.rejects(approveAlternative(admin, pending, alternative, key),
                    { code: '23514', constraint: 'test_reject_appointment_claim' });
                await admin.query('rollback to savepoint before_transfer');
                await admin.query('reset role');
                assert.deepEqual(await approvalState(pending), before);
                assert.deepEqual((await activeClaim(original)).rows, [{ treatment_request_id: pending, appointment_id: null }]);
                assert.deepEqual((await activeClaim(alternative)).rows, []);
                assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.operations where request_id=$1',
                    [key]), 0);
            } finally {
                await admin.query('rollback');
            }
            const booked = await approveAlternative(receptionist, pending, alternative, key);
            assert.equal(await approveAlternative(receptionist, pending, alternative, key), booked);
            assert.equal((await approvalState(pending)).appointments, 1);
        });

        const visitState = (id, key) => scalar(admin, `
            select jsonb_build_object(
                'status', a.status,
                'visits', (select count(*) from public.clinic_visit_records where appointment_id=a.id),
                'events', (select array_agg(to_status order by occurred_at)
                    from public.clinic_appointment_events where appointment_id=a.id),
                'operations', (select count(*) from dental_clinic.operations
                    where operation='transition_appointment' and request_id=$2))
            from public.clinic_appointments a where a.id=$1
        `, [id, key]);
        async function startVisit(start) {
            const id = await book(receptionist, start, { patient: manual });
            await transition(receptionist, id, 'checked_in');
            await transition(dentist, id, 'in_progress');
            return id;
        }

        await t.test('Transitions enforce staff roles, require a nonblank summary and replay completion exactly', async () => {
            await assert.rejects(transition(dentist, appointment, 'in_progress'), expectError('22023', 'invalid_appointment_transition'));
            for (const client of [dentist, unassigned, formerStaff]) {
                await assert.rejects(transition(client, appointment, 'checked_in'), expectError('42501', 'receptionist_required'));
            }
            assert.equal(await transition(receptionist, appointment, 'checked_in'), appointment);
            await assert.rejects(transition(receptionist, appointment, 'in_progress'), expectError('42501', 'doctor_required'));
            assert.equal(await transition(dentist, appointment, 'in_progress'), appointment);
            const summary = '  Synthetic clinical summary\n\tPreserve formatting.\r\n ';
            const key = randomUUID();
            for (const client of [receptionist, unassigned, formerStaff]) {
                await assert.rejects(transition(client, appointment, 'completed', summary), expectError('42501', 'doctor_required'));
            }
            const before = await visitState(appointment, key);
            assert.equal(before.status, 'in_progress');
            for (const blank of [null, '', '  ', '\t', '\n', '\r', ' \t\r\n ']) {
                await assert.rejects(transition(dentist, appointment, 'completed', blank, key),
                    expectError('22023', 'medical_summary_required'));
                if (blank !== null) {
                    await assert.rejects(admin.query(`
                        insert into public.clinic_visit_records(appointment_id, doctor_id, medical_summary) values ($1,$2,$3)
                    `, [appointment, doctor, blank]), { code: '23514', constraint: 'clinic_visit_records_summary_nonblank' });
                }
            }
            assert.deepEqual(await visitState(appointment, key), before);
            assert.equal(await transition(dentist, appointment, 'completed', summary, key), appointment);
            assert.equal(await transition(dentist, appointment, 'completed', summary, key), appointment);
            await assert.rejects(transition(dentist, appointment, 'completed', summary.trim(), key),
                expectError('22023', 'idempotency_key_conflict'));
            const fresh = randomUUID();
            await assert.rejects(transition(dentist, appointment, 'completed', summary, fresh),
                expectError('22023', 'invalid_appointment_transition'));
            assert.equal((await visitState(appointment, fresh)).operations, 0);
            assert.equal(await scalar(dentist, 'select medical_summary from public.clinic_visit_records where appointment_id=$1',
                [appointment]), summary);
            assert.deepEqual(await visitState(appointment, key), {
                status: 'completed', visits: 1, events: ['confirmed', 'checked_in', 'in_progress', 'completed'], operations: 1,
            });
            await assert.rejects(transition(receptionist, appointment, 'cancelled'), expectError('22023', 'invalid_appointment_transition'));
        });

        await t.test('Concurrent doctor completions commit one visit and one transition history', async (race) => {
            const id = await startVisit(extra('16:00'));
            const second = await connect();
            await asRole(second, doctor);
            const winner = randomUUID();
            const loser = randomUUID();
            let competing;
            await dentist.query('begin');
            try {
                assert.equal(await transition(dentist, id, 'completed', 'Synthetic winning summary', winner), id);
                competing = assert.rejects(transition(second, id, 'completed', 'Synthetic competing summary', loser),
                    expectError('22023', 'invalid_appointment_transition'));
                competing.catch(() => {});
                await expectBlocked(admin, second.processID, dentist.processID);
                await dentist.query('commit');
                await competing;
                assert.deepEqual(await visitState(id, winner), {
                    status: 'completed', visits: 1, events: ['confirmed', 'checked_in', 'in_progress', 'completed'], operations: 1,
                });
                assert.equal((await visitState(id, loser)).operations, 0);
                race.diagnostic('pg_blocking_pids verified contention; one committed completion; loser SQLSTATE 22023');
            } finally {
                await dentist.query('rollback');
                await competing?.catch(() => {});
            }
        });

        await t.test('A forced completion result failure rolls back the visit, status, audit and operation', async () => {
            const id = await startVisit(extra('16:30'));
            const key = randomUUID();
            const summary = 'Synthetic completion rollback';
            const before = await visitState(id, key);
            await admin.query('begin');
            try {
                await admin.query(`alter table dental_clinic.operations add constraint test_reject_completion_result
                    check (result is null or request_id <> '${key}'::uuid) not valid`);
                await admin.query('savepoint before_completion');
                await asRole(admin, doctor);
                await assert.rejects(transition(admin, id, 'completed', summary, key),
                    { code: '23514', constraint: 'test_reject_completion_result' });
                await admin.query('rollback to savepoint before_completion');
                await admin.query('reset role');
                assert.deepEqual(await visitState(id, key), before);
            } finally {
                await admin.query('rollback');
            }
            assert.equal(await transition(dentist, id, 'completed', summary, key), id);
            assert.deepEqual(await visitState(id, key), {
                status: 'completed', visits: 1, events: ['confirmed', 'checked_in', 'in_progress', 'completed'], operations: 1,
            });
        });

        await t.test('RLS denies medical notes and direct writes, including for unassigned and service roles', async () => {
            assert.equal(await scalar(receptionist, 'select count(*)::int from public.clinic_visit_records'), 0);
            assert.equal(await scalar(unassigned, 'select count(*)::int from public.clinic_visit_records'), 0);
            assert.equal(await scalar(bot, 'select count(*)::int from public.clinic_patients'), 0);
            assert.equal(await scalar(formerStaff, 'select count(*)::int from public.clinic_appointments'), 0);
            assert.equal(await scalar(receptionist, 'select count(*)::int from public.clinic_staff'), 1);
            await assert.rejects(receptionist.query("update public.clinic_staff set role='doctor'"), expectError('42501'));
            await assert.rejects(dentist.query("update public.clinic_visit_records set medical_summary='changed'"), expectError('42501'));
            await assert.rejects(receptionist.query("update public.clinic_appointments set status='cancelled'"), expectError('42501'));
            await assert.rejects(anonymous.query('select * from public.clinic_patients'), expectError('42501'));
            await assert.rejects(anonymous.query('select public.clinic_expire_treatment_holds()'), expectError('42501'));
            await assert.rejects(service.query('select * from public.clinic_visit_records'), expectError('42501'));
            await assert.rejects(bot.query('select * from dental_clinic.telegram_identities'), expectError('42501'));
            await assert.rejects(receptionist.query('select telegram_user_id from public.clinic_notifications'), expectError('42501'));
        });

        await t.test('A notification failure and retry preserve the committed booking', async () => {
            const booked = await book(bot, at('14:00'), { sender: 12345 });
            const { rows } = await bot.query('select * from public.clinic_list_notifications() where appointment_id=$1', [booked]);
            assert.equal(rows.length, 1);
            const notice = rows[0].id;
            const mark = (client, state, key = randomUUID()) =>
                scalar(client, 'select public.clinic_record_notification_outcome($1,$2,$3)', [key, notice, state]);
            await assert.rejects(mark(secondBot, 'sent'), expectError('42501', 'notification_not_authorized'));
            const key = randomUUID();
            await mark(bot, 'failed', key);
            await mark(bot, 'failed', key);
            assert.equal(await scalar(receptionist, 'select attempts from public.clinic_notifications where id=$1', [notice]), 1);
            assert.equal(await scalar(receptionist, 'select state from public.clinic_notifications where id=$1', [notice]), 'failed');
            assert.equal(await scalar(receptionist, 'select status from public.clinic_appointments where id=$1', [booked]), 'confirmed');
            await mark(bot, 'sent');
            await assert.rejects(mark(bot, 'failed'), expectError('22023', 'notification_already_sent'));
            assert.equal(await scalar(receptionist, 'select state from public.clinic_notifications where id=$1', [notice]), 'sent');
            assert.equal(await scalar(receptionist, 'select status from public.clinic_appointments where id=$1', [booked]), 'confirmed');
            await transition(receptionist, booked, 'cancelled');
            assert.ok(await book(receptionist, at('14:00'), { patient: manual }));
        });

        await t.test('Rollback removes booking, claim, notification, audit and idempotency result, then retry succeeds', async () => {
            const key = randomUUID();
            await bot.query('begin');
            let uncommitted;
            try {
                uncommitted = await book(bot, at('16:00'), { key, sender: 12345 });
                await assert.rejects(bot.query('select 1 / 0'), expectError('22012'));
            } finally {
                await bot.query('rollback');
            }
            for (const [relation, column] of [
                ['public.clinic_appointments', 'id'], ['dental_clinic.chair_claims', 'appointment_id'],
                ['public.clinic_notifications', 'appointment_id'], ['public.clinic_appointment_events', 'appointment_id'],
                ['dental_clinic.operations', 'request_id'],
            ]) {
                const id = column === 'request_id' ? key : uncommitted;
                assert.equal(await scalar(admin, 'select count(*)::int from ' + relation + ' where ' + column + '=$1', [id]), 0);
            }
            const committed = await book(bot, at('16:00'), { key, sender: 12345 });
            assert.notEqual(committed, uncommitted);
            assert.equal(await book(bot, at('16:00'), { key, sender: 12345 }), committed);
        });
    } finally {
        await Promise.allSettled(clients.map((client) => client.end()));
        if (running) await instance.stop();
        const resolved = await realpath(cluster);
        const name = relative(tempRoot, resolved);
        assert.ok(name.startsWith('dental-clinic-phase1-') && !name.includes(sep));
        await rm(resolved, { recursive: true, force: true, maxRetries: 3 });
    }
});
