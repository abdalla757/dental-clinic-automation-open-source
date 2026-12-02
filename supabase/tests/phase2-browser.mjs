import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { runN8nLoopback } from './phase2-n8n.mjs';

async function freePort() {
    const server = createServer();
    await new Promise((resolve, reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const {port} = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

export async function verifyClinicBrowserJourneys(t, {db, databaseUrl, baseUrl, users, password, integrationId, statusFile}) {
    const local = new URL(baseUrl);
    assert.equal(local.hostname,'127.0.0.1');
    const require = createRequire(join(process.env.CLINIC_TEST_BROWSER_MODULES,'clinic-browser.cjs'));
    const { chromium } = require('playwright');
    const { expect } = require('@playwright/test');
    const login = 'clinic_browser_telegram_worker';
    const databasePassword = decodeURIComponent(databaseUrl.password);
    assert.match(databasePassword,/^[a-f\d]+$/);
    await db.query(`create database clinic_n8n`);
    await db.query(`create role ${login} login password '${databasePassword}'; grant clinic_telegram_worker to ${login}`);
    await db.query('insert into dental_clinic.telegram_integrations(user_id) values($1)',[integrationId]);
    await db.query(`update public.clinic_services set telegram_treatment_enabled=true where name='Synthetic cleaning'`);
    await db.query(`insert into dental_clinic.telegram_settings(integration_id,database_login,exam_service_id,session_ttl_seconds,slot_step_minutes)
        select $1,$2,id,900,30 from public.clinic_services where name='Synthetic examination'`,[integrationId,login]);
    const scalar = async (query,values) => {
        const {rows} = await db.query(query,values);
        assert.equal(rows.length,1);
        return Object.values(rows[0])[0];
    };
    const day = await scalar("select ((now() at time zone 'UTC')::date+5)::text");
    const browser = await chromium.launch({headless:true,env:Object.fromEntries(Object.entries(process.env)
        .filter(([key])=>/^(PATH|HOME|TMPDIR|LANG|LD_LIBRARY_PATH)$/i.test(key)))});

    async function signIn(actor) {
        const context = await browser.newContext({serviceWorkers:'block'});
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(local.href);
        await page.getByRole('heading',{name:'Staff sign-in'}).waitFor();
        await page.getByLabel('Email').fill(users[actor].email);
        await page.getByLabel('Password').fill(password);
        await page.getByRole('button',{name:'Sign in'}).click();
        await page.getByRole('heading',{name:'Today’s appointments'}).waitFor();
        return page;
    }

    async function postRpc(page,name,button) {
        const recorded = page.waitForResponse((response)=>response.url().includes('/rpc/'+name) && response.request().method()==='POST');
        await button.click();
        const response = await recorded;
        assert.ok(response.ok(),`browser ${name} returned HTTP ${response.status()}`);
        return response.json();
    }

    async function selectSlot(select, timestamp) {
        const target=Date.parse(timestamp);
        const options=select.getByRole('option');
        const find=()=>options.evaluateAll((nodes, instant)=>nodes.map((node)=>node.value)
            .find((value)=>Date.parse(value)===instant),target);
        await expect.poll(async ()=>Boolean(await find())).toBe(true);
        await select.selectOption(await find());
    }

    try {
        const reception = await signIn('receptionist');
        const doctor = await signIn('doctor');
        const detail = (id) => new URL('#/appointments/'+id,local).href;
        const button = (page,name) => page.getByRole('button',{name,exact:true});
        const readReceipt = (update) => scalar(`select to_jsonb(r) from dental_clinic.telegram_receipts r
            where integration_id=$1 and update_id=$2`,[integrationId,update]);
        const readFollowUp = (id) => scalar(`select jsonb_build_object('state',a.status,'outbox',coalesce(jsonb_agg(
            jsonb_build_object('state',o.state,'attempts',o.attempts,'update_id',o.update_id,'answer_id',o.answer_id))
            filter(where o.id is not null),'[]'::jsonb)) from public.clinic_appointments a
            left join public.clinic_notifications n on n.appointment_id=a.id and n.event='appointment_confirmed'
            left join dental_clinic.telegram_outbox o on o.booking_notification_id=n.id where a.id=$1 group by a.id`,[id]);
        await runN8nLoopback({
            baseDir:dirname(statusFile),cli:process.env.CLINIC_TEST_N8N_BIN,port:await freePort(),brokerPort:await freePort(),
            dbPort:Number(databaseUrl.port),database:databaseUrl.pathname.slice(1),user:login,password:databasePassword,day,
            diagnostic:(message)=>t.diagnostic(message),readReceipt,readFollowUp,
            async reminderFixture(id) {
                await db.query("update public.clinic_settings set recovery_phone='01000000000'");
                await db.query(`select dental_clinic.queue_due_reminders($1,starts_at-interval '12 hours')
                    from public.clinic_appointments where id=$2`, [integrationId,id]);
                await db.query(`update public.clinic_notifications set due_at=clock_timestamp()
                    where appointment_id=$1 and event='appointment_reminder'`, [id]);
            },
            async cancelFixture(id) {
                await reception.goto(detail(id));
                await reception.getByLabel('Internal cancellation reason').fill('Synthetic internal reason for manual cancellation');
                await postRpc(reception,'clinic_record_appointment_exception',button(reception,'Cancel appointment'));
                assert.equal(await scalar('select status from public.clinic_appointments where id=$1',[id]),'cancelled');
            },
            readDelivery:(update)=>scalar(`select (select jsonb_build_object('state',o.state,'attempts',o.attempts,
                'lease_id',o.lease_id,'lease_until',o.lease_until,'telegram_message_id',o.telegram_message_id,
                'notification_id',n.id,'notification_state',n.state,'appointment_id',n.appointment_id)
                from dental_clinic.telegram_outbox o join public.clinic_notifications n on n.id=o.booking_notification_id
                where o.integration_id=$1 and o.update_id=$2)`,[integrationId,update]),
            async assertBooking(sender,update) {
                const booked=await scalar(`select jsonb_build_object('id',a.id,'status',a.status,
                    'claims',(select count(*) from dental_clinic.chair_claims c where c.appointment_id=a.id and c.released_at is null))
                    from public.clinic_appointments a join dental_clinic.telegram_identities i on i.patient_id=a.patient_id
                    join public.clinic_notifications n on n.appointment_id=a.id
                    join dental_clinic.telegram_outbox o on o.booking_notification_id=n.id
                    where i.integration_id=$1 and i.telegram_user_id=$2 and o.update_id=$3`,[integrationId,sender,update]);
                assert.equal(booked.status,'confirmed');
                assert.equal(booked.claims,1);
                return booked.id;
            },
            async failReceipt(run) {
                await db.query(`create function dental_clinic.test_browser_receipt_failure() returns trigger language plpgsql
                    as $$ begin raise exception 'synthetic receipt failure'; end $$;
                    create trigger test_browser_receipt_failure before insert on dental_clinic.telegram_receipts
                    for each row execute function dental_clinic.test_browser_receipt_failure()`);
                try { await run(); } finally {
                    await db.query(`drop trigger test_browser_receipt_failure on dental_clinic.telegram_receipts;
                        drop function dental_clinic.test_browser_receipt_failure()`);
                }
            },
            async prepareFollowUps(source) {
                await reception.goto(detail(source));
                await postRpc(reception,'clinic_transition_appointment',button(reception,'Check in'));
                await doctor.goto(detail(source));
                await postRpc(doctor,'clinic_transition_appointment',button(doctor,'Start visit'));
                await doctor.getByLabel('Medical summary').fill('Synthetic doctor-only browser summary');
                await postRpc(doctor,'clinic_transition_appointment',button(doctor,'Complete visit'));
                await expect(doctor.getByText('Synthetic doctor-only browser summary',{exact:true})).toBeVisible();
                await button(doctor,'Correct medical summary').click();
                await doctor.getByLabel('Corrected summary').fill('Synthetic corrected browser summary');
                await postRpc(doctor,'clinic_correct_visit_summary',button(doctor,'Save correction'));
                await expect(doctor.getByText('Synthetic corrected browser summary',{exact:true})).toBeVisible();
                await reception.goto(detail(source));
                await button(reception,'Edit patient phone').click();
                await reception.getByLabel('Patient contact phone').fill('+1 (202) 555-0143');
                await postRpc(reception,'clinic_correct_patient_phone',button(reception,'Save phone'));
                await expect(reception.getByText('Patient phone saved.')).toBeVisible();
                const scheduled=new Date(Date.parse(day+'T00:00:00Z')+9*86_400_000).toISOString().slice(0,10);
                const bookings=[];
                for (const time of ['10:00','11:00','12:00']) {
                    await reception.goto(detail(source));
                    await reception.reload();
                    await expect(reception.getByText('Synthetic corrected browser summary',{exact:true})).toBeVisible();
                    await expect(button(reception,'Correct medical summary')).toHaveCount(0);
                    await button(reception,'Book follow-up').click();
                    await reception.getByLabel('Service',{exact:true}).selectOption({label:'Synthetic cleaning (45 min)'});
                    await reception.getByLabel('Date in UTC',{exact:true}).fill(scheduled);
                    await selectSlot(reception.getByLabel('Available time'),scheduled+'T'+time+':00Z');
                    const id=await postRpc(reception,'clinic_book_follow_up',button(reception,'Confirm follow-up'));
                    assert.equal(await scalar('select source_appointment_id from public.clinic_appointments where id=$1',[id]),source);
                    bookings.push({id,time:`${scheduled} ${time}`});
                }
                t.diagnostic('Browser: receptionist checked in, doctor completed, and receptionist read the summary without correction access and booked linked follow-ups.');
                return bookings;
            },
            async approveTreatment(sender,target,alternative) {
                assert.deepEqual(await scalar(`select jsonb_build_array(p.contact_phone,p.contact_phone_source)
                    from public.clinic_patients p join dental_clinic.telegram_identities i on i.patient_id=p.id
                    where i.integration_id=$1 and i.telegram_user_id=$2`,[integrationId,sender]),
                    ['+12025550142','telegram_contact']);
                await reception.goto(local.href);
                await reception.getByRole('button',{name:'مريض علاج تجريبي',exact:true}).click();
                if (!alternative) {
                    const id=await postRpc(reception,'clinic_approve_treatment',button(reception,'Confirm original appointment'));
                    t.diagnostic('Browser: receptionist confirmed the original requested treatment slot.');
                    return id;
                }
                assert.ok(alternative.slice(0,10)>target);
                await button(reception,'Choose alternative appointment').click();
                await reception.getByLabel('Alternative date in UTC').fill(alternative.slice(0,10));
                await selectSlot(reception.getByLabel('Alternative time',{exact:true}),alternative);
                const confirm=button(reception,'Confirm agreed alternative');
                await expect(confirm).toBeDisabled();
                await reception.getByRole('checkbox',{name:'The patient agreed to this alternative time by phone'}).check();
                const id=await postRpc(reception,'clinic_approve_treatment_alternative',confirm);
                t.diagnostic('Browser: receptionist attested patient agreement and confirmed the later-week alternative.');
                return id;
            },
        });
    } finally {
        await browser.close();
    }
}
