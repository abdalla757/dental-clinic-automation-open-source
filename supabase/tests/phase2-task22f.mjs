import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const buttons = (reply) => (reply.keyboard ?? reply.reply_markup.inline_keyboard).flat();
const action = (reply, prefix) => {
    const button = buttons(reply).find((item) => item.callback_data?.startsWith(prefix));
    assert.ok(button, 'missing action ' + prefix + ': ' + reply.text);
    return button.callback_data;
};

export async function verifyTask22f(t, context) {
    const { admin, staff, scalar, asStaff, bookForPatient, legacyPatient, start, exam, cleaning,
        exchange, next, finish, button, text, contact, bot, connect, recipient, native, getPort } = context;
    const register = () => scalar(staff, 'select public.clinic_register_patient($1,$2)',
        [randomUUID(), 'Synthetic patient']);
    const setPhone = (patient, phone) => scalar(staff, 'select public.clinic_correct_patient_phone($1,$2,$3)',
        [randomUUID(), patient, phone]);
    const request = (client, patient, when) => scalar(client, 'select public.clinic_request_treatment($1,$2,$3,$4)',
        [randomUUID(), cleaning, when, patient]);
    const tap = (sender, value) => exchange(button(sender,value));
    const link = (patient, sender) => admin.query(`
        insert into dental_clinic.telegram_identities(integration_id,telegram_user_id,patient_id,private_chat_id)
        values($1,$2,$3,$2)`, [bot,sender,patient]);
    const moveClient = async () => {
        const client = await connect();
        await client.query("select set_config('request.jwt.claim.sub',$1,false)", [bot]);
        return client;
    };
    const move = (client, sender, id, from, to) => scalar(client,
        'select dental_clinic.change_patient_examination($1,$2,$3,$4,$5,$6)',
        [randomUUID(), sender, id, from, 0, to]);
    const checkIn = (client, id) => scalar(client,
        'select public.clinic_transition_appointment($1,$2,$3,$4)', [randomUUID(), id, 'checked_in', null]);
    const verifyClaim = async (id, when, status, revision) => {
        const { rows } = await admin.query(`
            select a.status,a.schedule_revision,a.starts_at,c.released_at,
                c.slot=tstzrange(a.starts_at,a.ends_at,'[)') as matches
            from public.clinic_appointments a join dental_clinic.chair_claims c on c.appointment_id=a.id
            where a.id=$1`, [id]);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, status);
        assert.equal(rows[0].schedule_revision, revision);
        assert.equal(rows[0].starts_at.toISOString(), new Date(when).toISOString());
        assert.equal(rows[0].released_at, null);
        assert.equal(rows[0].matches, true);
    };
    async function finishAfterLeader(leader, follower, lead, follow) {
        await leader.query('begin');
        let outstanding;
        try {
            await lead();
            outstanding = follow().then(
                (value) => ({ value }), (error) => ({ error }),
            );
            let blocked = false;
            for (let attempt = 0; attempt < 60 && !blocked; attempt++) {
                blocked = await scalar(admin, 'select $1::int=any(pg_blocking_pids($2))',
                    [leader.processID, follower.processID]);
                if (!blocked) await delay(25);
            }
            assert.ok(blocked, 'the concurrent transaction did not wait on its peer');
            await leader.query('commit');
        } finally {
            await leader.query('rollback');
            if (outstanding) await outstanding;
        }
        return outstanding;
    }

    await t.test('Egyptian landline and mobile aliases retain unique canonical contact keys', async () => {
        const landlines = [
            '223450001', '32345001', '132345001', '15245001', '152345001',
            '57245001', '572345001',
            ...['40','45','46','47','48','50','55','62','64','65','66','68','69',
                '82','84','86','88','92','93','95','96','97'].map((area) => area + '2345001'),
        ];
        const mobiles = ['1010000001','1110000001','1210000001','1510000001'];
        const numbers = [...landlines, ...mobiles];
        const inputs = numbers.flatMap((suffix) => [
            '0' + suffix, '+20 (' + suffix.slice(0,2) + ') ' + suffix.slice(2),
            '0020' + suffix, '20' + suffix,
        ]);
        const keys = await scalar(admin, `select array_agg(dental_clinic.contact_key(phone) order by ord)
            from unnest($1::text[]) with ordinality as input(phone,ord)`, [inputs]);
        assert.deepEqual(keys, numbers.flatMap((suffix) => Array(4).fill('+20' + suffix)));
        assert.equal(new Set(keys).size, numbers.length);
        assert.equal(await scalar(admin, 'select dental_clinic.contact_key($1)', ['٠٣ ٢٣٤٥٠٠١']), '+2032345001');
        assert.equal(await scalar(admin, 'select dental_clinic.contact_key($1)', ['+1 202 555 0161']), '+12025550161');
    });

    await t.test('Equivalent shared landlines serialize concurrent admission and reject leftovers', async () => {
        const patients = [await register(), await register(), await register()];
        for (const [index, phone] of ['0642345001','+20 64 2345001','0020642345001'].entries()) {
            await setPhone(patients[index], phone);
        }
        assert.equal(new Set(patients).size, 3);
        await bookForPatient(staff, start('09:00'), patients[0]);
        const clients = await Promise.all([asStaff(recipient),asStaff(recipient)]);
        const outcome = await finishAfterLeader(clients[0], clients[1],
            () => request(clients[0], patients[1], start('10:00')),
            () => request(clients[1], patients[2], start('11:00')));
        assert.equal(outcome.error?.code, 'P2202');
        await assert.rejects(bookForPatient(staff,start('12:00'),patients[2]), {code:'P2202'});
        const record = await scalar(admin, `
            select jsonb_build_object(
                'obligations',(select count(*) from dental_clinic.contact_obligations('+20642345001',clock_timestamp())),
                'appointments',(select count(*) from public.clinic_appointments where patient_id=any($1::uuid[])),
                'requests',(select count(*) from public.clinic_treatment_requests where patient_id=any($1::uuid[])),
                'active_claims',(select count(*) from dental_clinic.chair_claims c
                    left join public.clinic_appointments a on a.id=c.appointment_id
                    left join public.clinic_treatment_requests r on r.id=c.treatment_request_id
                    where c.released_at is null and coalesce(a.patient_id,r.patient_id)=any($1::uuid[])),
                'rejected_claims',(select count(*) from dental_clinic.chair_claims c
                    where lower(c.slot)=any($2::timestamptz[])))`,
            [patients,[start('11:00'),start('12:00')]]);
        assert.deepEqual(record, {obligations:2,appointments:1,requests:1,active_claims:2,rejected_claims:0});
    });

    await t.test('Unified history manages the upcoming exam when a legacy confirmed duplicate is past', async () => {
        const sender = 22601;
        await link(legacyPatient, sender);
        const { rows: [past, upcoming] } = await admin.query(`
            select id,starts_at from public.clinic_appointments where patient_id=$1 order by starts_at`, [legacyPatient]);
        await admin.query(`
            with shifted as (
                update public.clinic_appointments set starts_at=starts_at-interval '8 days',ends_at=ends_at-interval '8 days'
                where id=$1 returning id,starts_at,ends_at
            )
            update dental_clinic.chair_claims c set slot=tstzrange(s.starts_at,s.ends_at,'[)')
            from shifted s where c.appointment_id=s.id`, [past.id]);
        const listing = await tap(sender, 'bookings');
        assert.match(listing.text, /المواعيد/);
        const manage = action(listing, 'xm:');
        assert.equal(manage, 'xm:' + upcoming.id.replaceAll('-','') + ':0');
        const card = await tap(sender, manage);
        assert.match(card.text, /مؤكد/);
        action(card, 'xr:');
        action(card, 'xc:');
        assert.equal(await scalar(admin, `select count(*)::int from public.clinic_appointments
            where patient_id=$1 and status='confirmed'`, [legacyPatient]), 2);
        await verifyClaim(upcoming.id, upcoming.starts_at, 'confirmed', 0);
    });

    await t.test('Reception check-in and an examination move serialize in both orders', async () => {
        const receptionist = await asStaff(recipient);
        const patientSession = await moveClient();
        const day = await scalar(admin, 'select (current_date+12)::text');
        for (const [sender, moveFirst, oldHour, newHour] of [
            [22602, false, '09:00', '10:00'], [22603, true, '11:00', '12:00'],
        ]) {
            const patient = await register();
            await link(patient, sender);
            const from = day + 'T' + oldHour + ':00Z';
            const to = day + 'T' + newHour + ':00Z';
            const id = await bookForPatient(staff, from, patient);
            const change = () => move(patientSession, sender, id, from, to);
            const check = () => checkIn(receptionist, id);
            const follower = moveFirst
                ? await finishAfterLeader(patientSession, receptionist, change, check)
                : await finishAfterLeader(receptionist, patientSession, check, change);
            if (moveFirst) assert.equal(follower.value, id);
            else assert.equal(follower.error?.code, 'P2203');
            const current = moveFirst ? to : from;
            await verifyClaim(id, current, 'checked_in', Number(moveFirst));
            await assert.rejects(scalar(patientSession,
                'select dental_clinic.change_patient_examination($1,$2,$3,$4,$5,$6)',
                [randomUUID(),sender,id,current,Number(moveFirst),null]), {code:'P2203'});
            assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.examination_changes where appointment_id=$1',
                [id]), Number(moveFirst));
        }
    });

    await t.test('Old reminder finishes racing a move, with honest uncertainty and no retry', async () => {
        const session = await moveClient();
        const day = await scalar(admin, 'select (current_date+16)::text');
        for (const [sender, result, oldHour, newHour] of [
            [22604, 'sent', '09:00','10:00'], [22605, 'retry', '11:00','12:00'],
            [22606, 'failed', '13:00','14:00'],
        ]) {
            const patient = await register();
            await link(patient, sender);
            const from = day + 'T' + oldHour + ':00Z';
            const to = day + 'T' + newHour + ':00Z';
            const id = await bookForPatient(staff, from, patient);
            const notice = await scalar(admin, `
                insert into public.clinic_notifications(appointment_id,integration_id,telegram_user_id,event,due_at)
                values($1,$2,$3,'appointment_reminder',clock_timestamp()) returning id`, [id,bot,sender]);
            const {delivery} = await next();
            assert.ok(delivery, 'worker did not claim the synthetic reminder');
            assert.match(delivery.text, /تذكير بموعدك المؤكد.*\d{1,2}:00 [صم]/);
            assert.equal(await scalar(admin,'select booking_notification_id from dental_clinic.telegram_outbox where id=$1',
                [delivery.id]), notice);
            const {value} = await finishAfterLeader(session, context.automation,
                () => move(session, sender, id, from, to), () => finish(delivery, result));
            const expected = result === 'sent' ? 'sent' : 'uncertain';
            assert.equal(value?.status, expected);
            const recorded = await scalar(admin, `
                select jsonb_build_object('notice_state',n.state,'outbox_state',o.state,'attempts',o.attempts,
                    'has_message_id',o.telegram_message_id is not null,'has_payload',o.message_text is not null,
                    'has_lease',o.lease_until is not null)
                from public.clinic_notifications n join dental_clinic.telegram_outbox o on o.booking_notification_id=n.id
                where n.id=$1`, [notice]);
            assert.deepEqual(recorded, {notice_state:expected,outbox_state:expected,attempts:1,
                has_message_id:result==='sent',has_payload:false,has_lease:false});
            await verifyClaim(id, to, 'confirmed', 1);
            assert.notEqual((await next()).delivery?.id, delivery.id);
            assert.equal(await scalar(admin, `select count(*)::int from public.clinic_notifications
                where appointment_id=$1 and event='appointment_confirmed' and schedule_revision=0 and state='suppressed'`, [id]),1);
            await admin.query("select dental_clinic.queue_due_reminders($1,$2::timestamptz-interval '12 hours')", [bot,to]);
            assert.equal(await scalar(admin, `select count(*)::int from public.clinic_notifications where appointment_id=$1
                and event='appointment_reminder' and schedule_revision=1 and state='pending'`, [id]),1);
        }
    });

    await t.test('Native n8n preserves the unified Arabic menu and approved Cairo availability',
        {skip: !native}, async (local) => {
            await admin.query(`
                update public.clinic_settings set timezone='Africa/Cairo';
                delete from public.clinic_working_hours;
                insert into public.clinic_working_hours(iso_day,opens_at,closes_at)
                select day,'14:00','21:00' from generate_series(1,7) day where day<>5;
            `);
            const {rows:[{open_day:openDay,closed_day:closedDay}]} = await admin.query(`
                select min(day) filter (where extract(isodow from day)=6)::date::text open_day,
                       min(day) filter (where extract(isodow from day)=5)::date::text closed_day
                from generate_series((clock_timestamp() at time zone 'Africa/Cairo')::date+3,
                    (clock_timestamp() at time zone 'Africa/Cairo')::date+9,interval '1 day') day`);
            assert.equal(await scalar(staff,'select count(*)::int from public.clinic_available_slots($1,$2,30)',[exam,closedDay]),0);
            assert.equal(await scalar(staff,`select count(*)::int from public.clinic_available_slots($1,$2,30) slot
                where (slot at time zone 'Africa/Cairo')::time<time '14:00'
                   or ((slot at time zone 'Africa/Cairo')+interval '30 minutes')::time>time '21:00'`,[exam,openDay]),0);
            await native({test:local,port:await getPort(),brokerPort:await getPort(),exercise: async (transport) => {
                let sequence = 126001;
                const sender = 22922;
                const send = (value) => transport.exchange(transport.message(sequence++,value,sender));
                const click = (value) => transport.exchange(transport.callback(sequence++,value,sender));
                await send('/start');
                const prompt = await send('Synthetic Cairo patient');
                assert.equal(prompt.reply_markup.keyboard[0][0].request_contact, true);
                const shared = transport.message(sequence++,undefined,sender);
                shared.message.contact = {phone_number:'+12025550179', user_id:sender};
                const menu = await transport.exchange(shared);
                assert.deepEqual(buttons(menu).map((item) => item.callback_data), ['exam','treatment','bookings','clinic_info','help']);
                assert.match(buttons(menu)[2].text, /حجوزاتي وطلباتي/);
                let dates = await click('exam');
                const label = openDay.split('-').reverse().join('/');
                let target;
                for (let page=0; page<15 && !target; page++) {
                    const choices = buttons(dates);
                    assert.doesNotMatch(JSON.stringify(choices), /الجمعة/);
                    target = choices.find((item) => item.callback_data?.startsWith('date:') && item.text.endsWith(label));
                    if (!target) {
                        const nextPage = choices.find((item) => item.text === 'التالي' && item.callback_data?.startsWith('date-page:'));
                        if (!nextPage) break;
                        dates = await click(nextPage.callback_data);
                    }
                }
                assert.ok(target, 'expected Saturday is missing');
                const slots = await click(target.callback_data);
                assert.equal(buttons(slots)[0].text, '2:00 م');
                const review = await click(action(slots,'slot:'));
                assert.match(review.text, /2:00 م/);
                const booked = await click(action(review,'confirm:'));
                assert.match(booked.text, /تم تأكيد حجز الكشف.*2:00 م/s);
                const history = await click('bookings');
                assert.match(history.text, /المواعيد.*2:00 م/s);
                action(history, 'xm:');
                const clinicInfo = await click('clinic_info');
                assert.match(clinicInfo.text, /2:00 م – 9:00 م/);
                local.diagnostic('Telegram emulator generated a Saturday 2:00 م slot, review, confirmation and history with Friday closed.');
            }});
        });
}
