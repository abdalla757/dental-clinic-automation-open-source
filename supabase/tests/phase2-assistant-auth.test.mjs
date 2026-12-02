import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { syntheticKnowledge } from './assistant-benchmark.mjs';
import { verifyClinicBrowserJourneys } from './phase2-browser.mjs';
import { buildAssistantContext, validateAssistantAnswer } from '../../workflows/assistant-utils.mjs';

const statusFile = process.env.CLINIC_TEST_SUPABASE_STATUS_FILE;

test('Genuine local Supabase Auth and PostgREST enforce clinic publication', { skip: !statusFile }, async (t) => {
    const devices = process.platform === 'linux' && await readFile('/proc/net/dev','utf8');
    assert.deepEqual(devices && devices.split('\n').slice(2).filter(Boolean).map((line) => line.split(':')[0].trim()), ['lo']);
    const config = JSON.parse(await readFile(statusFile, 'utf8'));
    const endpoint = new URL(config.API_URL);
    const databaseUrl = new URL(config.DB_URL);
    const loopback = (host) => ['localhost','127.0.0.1'].includes(host);
    assert.ok(endpoint.protocol === 'http:' && loopback(endpoint.hostname) && loopback(databaseUrl.hostname),
        'the Auth and database endpoints must be local');
    const anonKey = config.ANON_KEY ?? config.PUBLISHABLE_KEY;
    const serviceKey = config.SERVICE_ROLE_KEY ?? config.SECRET_KEY;
    assert.ok(anonKey && serviceKey,'disposable API credentials are required');
    const pg = createRequire(join(process.env.CLINIC_TEST_NODE_MODULES,'prepare.cjs'))('pg');
    const db = new pg.Client({connectionString: databaseUrl.href, connectionTimeoutMillis: 5000});
    const password = randomUUID();
    const users = {};
    const authHeaders = (key, token = key) => ({apikey:key, authorization:`Bearer ${token}`, 'content-type':'application/json'});
    const request = (path, headers, body) => fetch(new URL(path,endpoint), { headers,
        ...(body !== undefined && {method:'POST', body:JSON.stringify(body)}), redirect:'error', signal:AbortSignal.timeout(8000) });
    const publish = (user, facts = syntheticKnowledge.facts) => request('/rest/v1/rpc/clinic_publish_admin_knowledge',
        authHeaders(anonKey,user), {p_facts:facts});
    const staffRequest = (actor, path, body) => request('/rest/v1/' + path,authHeaders(anonKey,users[actor].token),body);
    async function rpc(actor,name,args) {
        const response = await staffRequest(actor,'rpc/' + name,args);
        assert.ok(response.ok,`${name} returned HTTP ${response.status}`);
        return response.json();
    }
    await db.connect();
    try {
        for (const actor of ['doctor','receptionist','inactive','unassigned']) {
            const email = `${actor}.${randomUUID()}@example.invalid`;
            const created = await request('/auth/v1/admin/users',authHeaders(serviceKey),{email,password,email_confirm:true});
            assert.ok(created.ok, `could not create synthetic Auth ${actor}: HTTP ${created.status}`);
            const {id} = await created.json();
            const session = await request('/auth/v1/token?grant_type=password',authHeaders(anonKey),{email,password});
            assert.ok(session.ok, `could not authenticate synthetic ${actor}: HTTP ${session.status}`);
            const {access_token:token} = await session.json();
            assert.equal(token.split('.').length,3);
            users[actor] = {id, token, email};
            if (actor !== 'unassigned') {
                await db.query('insert into public.clinic_staff (user_id,role,active) values ($1,$2,$3)',
                    [id,actor==='doctor'?'doctor':'receptionist',actor!=='inactive']);
            }
        }
        await t.test('A real doctor JWT can publish a typed snapshot', async () => {
            const success = await publish(users.doctor.token);
            assert.ok(success.ok, `doctor publication returned HTTP ${success.status}`);
            const version = await success.json();
            const {rows:[knowledge]} = await db.query('select version,facts from dental_clinic.admin_knowledge');
            assert.equal(knowledge.version,version);
            assert.deepEqual(knowledge.facts,syntheticKnowledge.facts);
            const context = buildAssistantContext({query:'الكشف بكام و مدته', types:['price','duration'], subjects:['exam']},knowledge);
            const output = validateAssistantAnswer({category:'answer', template_id:'facts', ref_ids:['price.exam','duration.exam']},context);
            assert.match(output.reply,/250\.50 جنيه مصري/);
            assert.match(output.reply,/30 دقيقة/);
        });
        await t.test('Real receptionist, inactive and unassigned JWTs receive authorization denial', async () => {
            for (const actor of ['receptionist','inactive','unassigned']) {
                const denied = await publish(users[actor].token,[]);
                assert.equal(denied.status,403);
                assert.equal((await denied.json()).code,'42501');
            }
            const hidden = await request('/rest/v1/admin_knowledge?select=version',
                {...authHeaders(anonKey,users.receptionist.token), 'accept-profile':'dental_clinic'});
            assert.equal(hidden.ok,false);
        });
        await t.test('Doctor withdrawal clears the published knowledge version', async () => {
            const withdrawn = await publish(users.doctor.token,[]);
            assert.ok(withdrawn.ok, `doctor withdrawal returned HTTP ${withdrawn.status}`);
            const version = await withdrawn.json();
            const {rows:[saved]} = await db.query('select version,facts from dental_clinic.admin_knowledge');
            assert.deepEqual(saved,{version,facts:[]});
        });

        await t.test('Existing staff RPCs and medical confidentiality work through genuine Auth and PostgREST', async () => {
            const examination = randomUUID();
            const treatment = randomUUID();
            await db.query("insert into public.clinic_settings(name,timezone) values ('Synthetic Auth clinic','UTC')");
            await db.query("insert into public.clinic_working_hours(iso_day,opens_at,closes_at) select d,'09:00','17:00' from generate_series(1,7) d");
            await db.query(`insert into public.clinic_services(id,name,kind,duration_minutes) values
                ($1,'Synthetic examination','examination',30),($2,'Synthetic cleaning','treatment',45)`,[examination,treatment]);
            const start = (day,hour) => new Date(Date.parse(new Date().toISOString().slice(0,10)+'T'+hour+':00:00Z')+day*86_400_000).toISOString();
            const key = () => ({p_request_id:randomUUID()});
            const patient = await rpc('receptionist','clinic_register_patient',{...key(),p_name:'Synthetic patient'});
            const exam = await rpc('receptionist','clinic_book_examination',{...key(),p_service_id:examination,
                p_starts_at:start(1,'10'),p_patient_id:patient});
            for (const [actor,status] of [['receptionist','checked_in'],['doctor','in_progress'],['doctor','completed']]) {
                await rpc(actor,'clinic_transition_appointment',{...key(),p_appointment_id:exam,p_status:status,
                    ...(status==='completed' && {p_medical_summary:'Synthetic doctor-only summary'})});
            }
            const followPayload = {...key(),p_source_appointment_id:exam,p_service_id:treatment,p_starts_at:start(2,'10')};
            const follow = await rpc('receptionist','clinic_book_follow_up',followPayload);
            assert.equal(await rpc('receptionist','clinic_book_follow_up',followPayload),follow);
            assert.equal((await staffRequest('doctor','rpc/clinic_book_follow_up',followPayload)).status,403);
            const route = 'clinic_visit_records?select=medical_summary&appointment_id=eq.'+exam;
            const reception = await staffRequest('receptionist',route);
            assert.ok(reception.ok);
            assert.deepEqual(await reception.json(),[{medical_summary:'Synthetic doctor-only summary'}]);
            const doctor = await staffRequest('doctor',route);
            assert.deepEqual(await doctor.json(),[{medical_summary:'Synthetic doctor-only summary'}]);
            const correction = {...key(),p_appointment_id:exam,p_expected_revision:0,p_summary:'Synthetic corrected summary'};
            assert.equal((await staffRequest('receptionist','rpc/clinic_correct_visit_summary',correction)).status,403);
            const unauthorizedWrite = await fetch(new URL('/rest/v1/clinic_visit_records?appointment_id=eq.'+exam,endpoint), {
                headers:authHeaders(anonKey,users.receptionist.token),method:'PATCH',
                body:JSON.stringify({medical_summary:'Synthetic unauthorized edit'}),redirect:'error',signal:AbortSignal.timeout(8000),
            });
            assert.equal(unauthorizedWrite.status,403);
            for (const actor of ['inactive','unassigned']) {
                assert.deepEqual(await (await staffRequest(actor,route)).json(),[]);
            }
            assert.equal(await rpc('doctor','clinic_correct_visit_summary',correction),exam);
            assert.equal(await rpc('doctor','clinic_correct_visit_summary',correction),exam);
            assert.deepEqual(await (await staffRequest('receptionist',route)).json(),[{medical_summary:'Synthetic corrected summary'}]);
            const {rows:[claim]} = await db.query(`select a.source_appointment_id, count(c.id)::int as claims
                from public.clinic_appointments a left join dental_clinic.chair_claims c
                on c.appointment_id=a.id and c.released_at is null where a.id=$1 group by a.id`,[follow]);
            assert.deepEqual(claim,{source_appointment_id:exam,claims:1});

            for (const [day,alter] of [[3,false],[4,true]]) {
                const original = start(day,'11');
                const treatmentRequest = await rpc('receptionist','clinic_request_treatment',{...key(),p_service_id:treatment,
                    p_starts_at:original,p_patient_id:patient});
                const requested = alter ? start(day+7,'11') : original;
                const args = {...key(),p_treatment_request_id:treatmentRequest,p_starts_at:requested,
                    ...(alter && {p_patient_agreed:true})};
                const decided = await rpc('receptionist',alter?'clinic_approve_treatment_alternative':'clinic_approve_treatment',args);
                const {rows:[row]} = await db.query('select status,starts_at from public.clinic_appointments where id=$1',[decided]);
                assert.equal(row.status,'confirmed');
                assert.equal(row.starts_at.toISOString(),requested);
            }
        });

        await t.test('TASK 13A browser, genuine database and n8n regression on one isolated stack', {
            skip: !process.env.CLINIC_TEST_BROWSER_MODULES || !process.env.CLINIC_TEST_N8N_BIN,
            timeout: 420_000,
        }, async (journeys) => {
            const integration = await request('/auth/v1/admin/users',authHeaders(serviceKey),{
                email:`browser-integration.${randomUUID()}@example.invalid`,password,email_confirm:true,
            });
            assert.ok(integration.ok, `synthetic Telegram integration setup returned HTTP ${integration.status}`);
            const {id:integrationId} = await integration.json();
            await verifyClinicBrowserJourneys(journeys,{db,databaseUrl,baseUrl:endpoint.href,users,password,integrationId,statusFile});
        });
    } finally {
        await db.end();
    }
});
