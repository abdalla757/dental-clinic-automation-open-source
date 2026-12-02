import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const action = (reply, prefix) => {
    const choice = reply.keyboard.flat().find((item) => item.callback_data?.startsWith(prefix));
    assert.ok(choice, 'missing action ' + prefix);
    return choice.callback_data;
};

export async function verifyTask22g(t, context) {
    const { admin, staff, scalar, asStaff, recipient, cleaning, bot, start, bookForPatient,
        exchange, accept, button, next, finish, native, getPort, connect } = context;
    const register = () => scalar(staff, 'select public.clinic_register_patient($1,$2)',
        [randomUUID(), 'Synthetic Task 22G patient']);
    const link = async (patient, sender) => {
        await scalar(staff, 'select public.clinic_correct_patient_phone($1,$2,$3)',
            [randomUUID(), patient, '+120255501' + String(sender).slice(-2)]);
        await admin.query(`
            insert into dental_clinic.telegram_identities(integration_id,telegram_user_id,patient_id,private_chat_id)
            values($1,$2,$3,$2)`, [bot,sender,patient]);
    };
    const request = (patient, when) => scalar(staff, 'select public.clinic_request_treatment($1,$2,$3,$4)',
        [randomUUID(), cleaning, when, patient]);
    const approve = (client, id, when) => scalar(client, 'select public.clinic_approve_treatment($1,$2,$3)',
        [randomUUID(), id, when]);
    const expire = (id) => admin.query(`
        update dental_clinic.chair_claims set hold_expires_at=clock_timestamp()-interval '1 second'
        where treatment_request_id=$1`, [id]);
    const cleanup = (client = staff) => scalar(client, 'select public.clinic_expire_treatment_holds()');
    const free = (when) => scalar(admin, `select dental_clinic.slot_is_free(
        tstzrange($1,$1::timestamptz+interval '30 min','[)'),clock_timestamp(),null)`, [when]);
    const requestState = (id) => scalar(admin,'select status from public.clinic_treatment_requests where id=$1',[id]);
    const holdReleased = (id) => scalar(admin,
        'select released_at is not null from dental_clinic.chair_claims where treatment_request_id=$1',[id]);
    const cancel = (id) => scalar(staff, 'select public.clinic_record_appointment_exception($1,$2,$3,$4)',
        [randomUUID(), id, 'cancelled', 'Synthetic acceptance record']);

    await t.test('An expired 10-minute hold stops blocking and cleanup preserves the pending request', async () => {
        const original = await register();
        const other = await register();
        const when = start('10:00');
        const id = await request(original, when);
        const seconds = await scalar(admin,`select extract(epoch from c.hold_expires_at-r.created_at)
            from dental_clinic.chair_claims c join public.clinic_treatment_requests r on r.id=c.treatment_request_id
            where r.id=$1`, [id]);
        assert.ok(Math.abs(Number(seconds)-600)<1);
        assert.equal(await free(when),false);
        await assert.rejects(bookForPatient(staff,when,other),{code:'23P01'});
        await expire(id);
        assert.equal(await holdReleased(id),false);
        assert.equal(await requestState(id),'pending_approval');
        assert.equal(await free(when),true);
        assert.ok(await bookForPatient(staff,when,other));
        assert.equal(await holdReleased(id),true);
        await assert.rejects(approve(staff,id,when),{code:'23P01'});
        assert.equal(await requestState(id),'pending_approval');
        assert.equal(await free(when),false);
        const extra = await request(await register(),start('11:00'));
        await expire(extra);
        assert.equal(await cleanup(),1);
        assert.equal(await cleanup(),0);
        assert.equal(await holdReleased(extra),true);
        assert.equal(await requestState(extra),'pending_approval');
    });

    await t.test('Cleanup, booking and approval can race an expired hold without overlapping chair claims', async () => {
        const original = await register();
        const other = await register();
        const when = start('12:00');
        const id = await request(original,when);
        await expire(id);
        const clients = await Promise.all(Array.from({length:3}, () => asStaff(recipient)));
        await admin.query('begin');
        let settled;
        try {
            await admin.query('select dental_clinic.lock_schedule()');
            settled = Promise.allSettled([
                cleanup(clients[0]), bookForPatient(clients[1],when,other), approve(clients[2],id,when),
            ]);
            let waiting = 0;
            for (let attempt=0; attempt<60 && waiting!==3; attempt++) {
                waiting = await scalar(admin,`select count(*)::int from unnest($1::int[]) pid
                    where cardinality(pg_blocking_pids(pid))>0`, [clients.map((client) => client.processID)]);
                if (waiting!==3) await delay(25);
            }
            assert.equal(waiting,3,'all three contenders should reach the shared schedule lock');
            await admin.query('commit');
        } catch (error) {
            await admin.query('rollback');
            if (settled) await settled;
            throw error;
        }
        const [cleaned,booked,approved] = await settled;
        assert.equal(cleaned.status,'fulfilled');
        assert.ok([0,1].includes(cleaned.value));
        const winner = booked.status==='fulfilled' ? booked : approved;
        const loser = booked.status==='fulfilled' ? approved : booked;
        assert.equal(winner.status,'fulfilled');
        assert.equal(loser.reason?.code,'23P01');
        assert.equal(await requestState(id),approved.status==='fulfilled' ? 'approved' : 'pending_approval');
        assert.equal(await holdReleased(id),true);
        const state = await scalar(admin,`select jsonb_build_object(
            'claims',count(*),'matches',bool_and(a.status='confirmed' and a.id=$2
                and c.slot=tstzrange(a.starts_at,a.ends_at,'[)')))
            from dental_clinic.chair_claims c left join public.clinic_appointments a on a.id=c.appointment_id
            where c.released_at is null and c.slot && tstzrange($1,$1::timestamptz+interval '30 min','[)')`,
        [when,winner.value]);
        assert.deepEqual(state,{claims:1,matches:true});
    });

    const confirmation = async (sender) => {
        const patient = await register();
        await link(patient,sender);
        const dates = await exchange(button(sender,'exam'));
        const slots = await exchange(button(sender,action(dates,'date:')));
        const review = await exchange(button(sender,action(slots,'slot:')));
        const update = button(sender,action(review,'confirm:'));
        const claim = await exchange(update,null);
        assert.match(claim.text,/تم تأكيد حجز الكشف/);
        return {patient,update,claim};
    };
    const deliveryState = (claim) => scalar(admin,`select jsonb_build_object(
        'state',o.state,'notice_state',n.state,'attempts',o.attempts,'notice_attempts',n.attempts,
        'retry_delay',extract(epoch from (o.next_attempt_at-clock_timestamp())),
        'has_lease',o.lease_until is not null,'has_payload',o.message_text is not null)
        from dental_clinic.telegram_outbox o join public.clinic_notifications n on n.id=o.booking_notification_id
        where o.id=$1`, [claim.id]);
    async function claimRetry(claim) {
        await admin.query('update dental_clinic.telegram_outbox set next_attempt_at=clock_timestamp() where id=$1',[claim.id]);
        const retry = (await next()).delivery;
        assert.equal(retry?.id,claim.id);
        assert.notEqual(retry.lease,claim.lease);
        return retry;
    }
    async function verifyBooking({patient,update}) {
        assert.equal((await accept(update)).status,'duplicate');
        const record = await scalar(admin,`select jsonb_build_object('bookings',count(*),
            'intact',bool_and(a.status='confirmed' and c.released_at is null
                and c.slot=tstzrange(a.starts_at,a.ends_at,'[)')))
            from public.clinic_appointments a join dental_clinic.chair_claims c on c.appointment_id=a.id
            where a.patient_id=$1`, [patient]);
        assert.deepEqual(record,{bookings:1,intact:true});
    }

    await t.test('Permanent, retryable, exhausted and ambiguous confirmation outcomes preserve one booking', async () => {
        const permanent = await confirmation(22701);
        assert.equal((await finish(permanent.claim,'failed')).status,'failed');
        assert.equal((await deliveryState(permanent.claim)).attempts,1);
        await verifyBooking(permanent);

        const recovery = await confirmation(22702);
        assert.equal((await finish(recovery.claim,'retry',{retry_after:30})).status,'retry');
        const pending = await deliveryState(recovery.claim);
        assert.equal(pending.state,'pending');
        assert.ok(pending.retry_delay>20);
        assert.notEqual((await next()).delivery?.id,recovery.claim.id);
        assert.equal((await finish(await claimRetry(recovery.claim))).status,'sent');
        assert.equal((await deliveryState(recovery.claim)).attempts,2);
        await verifyBooking(recovery);

        const exhausted = await confirmation(22703);
        let claim = exhausted.claim;
        for (let attempt=1; attempt<=5; attempt++) {
            assert.equal((await finish(claim,'retry',{retry_after:5})).status,attempt===5 ? 'failed' : 'retry');
            if (attempt<5) claim = await claimRetry(claim);
        }
        const failed = await deliveryState(claim);
        assert.deepEqual([failed.state,failed.notice_state,failed.attempts,failed.notice_attempts,failed.has_payload],
            ['failed','failed',5,5,false]);
        assert.notEqual((await next()).delivery?.id,claim.id);
        await verifyBooking(exhausted);

        const ambiguous = await confirmation(22704);
        assert.equal((await finish(ambiguous.claim,'uncertain')).status,'uncertain');
        assert.equal((await finish(ambiguous.claim,'retry')).status,'uncertain');
        const uncertain = await deliveryState(ambiguous.claim);
        assert.deepEqual([uncertain.state,uncertain.notice_state,uncertain.attempts,uncertain.has_payload,uncertain.has_lease],
            ['uncertain','uncertain',1,false,false]);
        assert.notEqual((await next()).delivery?.id,ambiguous.claim.id);
        await verifyBooking(ambiguous);
    });

    await t.test('Audited cancellation suppresses obsolete confirmation and reminder intents', async () => {
        const patient = await register();
        await link(patient,22705);
        const id = await bookForPatient(staff,start('16:00'),patient);
        await admin.query(`insert into public.clinic_notifications(appointment_id,integration_id,telegram_user_id,event,due_at)
            values($1,$2,22705,'appointment_reminder',clock_timestamp())`, [id,bot]);
        const {delivery} = await next();
        assert.match(delivery?.text,/تذكير/);
        await finish(delivery,'retry',{retry_after:30});
        assert.equal(await cancel(id),id);
        const retired = await scalar(admin,`select jsonb_object_agg(event,state) from public.clinic_notifications
            where appointment_id=$1 and event in ('appointment_confirmed','appointment_reminder')`, [id]);
        assert.deepEqual(retired,{appointment_confirmed:'suppressed',appointment_reminder:'suppressed'});
        const reply = (await next()).delivery;
        assert.match(reply?.text,/إلغاء/);
        await finish(reply);
        const notes = await scalar(admin,`select jsonb_object_agg(event,state) from public.clinic_notifications
            where appointment_id=$1`, [id]);
        assert.deepEqual(notes,{appointment_confirmed:'suppressed',appointment_reminder:'suppressed',appointment_cancelled:'sent'});
        assert.equal(await scalar(admin,'select released_at is not null from dental_clinic.chair_claims where appointment_id=$1',[id]),true);
        assert.notEqual((await next()).delivery?.id,delivery.id);
    });

    await t.test('Audited treatment rejection closes an expired hold and preserves registration', async () => {
        const patient = await register();
        await link(patient,22706);
        const id = await request(patient,start('16:00'));
        await expire(id);
        const key = randomUUID();
        const reject = () => scalar(staff,'select public.clinic_reject_treatment($1,$2,$3)',
            [key,id,'Synthetic acceptance record']);
        assert.equal(await reject(),id);
        assert.equal(await reject(),id);
        assert.equal(await holdReleased(id),true);
        const audit = await scalar(admin,`select jsonb_build_object('state',r.status,'closed',r.closed_at is not null,
            'receptionist',r.rejected_by=$2,'registered',exists(select 1 from public.clinic_patients p where p.id=r.patient_id),
            'notices',(select count(*) from public.clinic_notifications where treatment_request_id=r.id and event='treatment_rejected'))
            from public.clinic_treatment_requests r where r.id=$1`, [id,recipient]);
        assert.deepEqual(audit,{state:'rejected',closed:true,receptionist:true,registered:true,notices:1});
        const {delivery} = await next();
        assert.match(delivery?.text,/لم نتمكن من تأكيد طلب العلاج/);
        await finish(delivery);
    });

    await t.test('Patient moves and cancellations still retire only obsolete appointment deliveries', async () => {
        const sender = 22707;
        const patient = await register();
        await link(patient,sender);
        const original = start('16:00');
        const moved = start('16:30');
        const id = await bookForPatient(staff,original,patient);
        const queue = (revision) => admin.query(`insert into public.clinic_notifications(
            appointment_id,integration_id,telegram_user_id,event,due_at,schedule_revision)
            values($1,$2,$3,'appointment_reminder',clock_timestamp()+interval '1 day',$4)`, [id,bot,sender,revision]);
        await queue(0);
        const patientSession = await connect();
        await patientSession.query("select set_config('request.jwt.claim.sub',$1,false)",[bot]);
        assert.equal(await scalar(patientSession,'select dental_clinic.change_patient_examination($1,$2,$3,$4,$5,$6)',
            [randomUUID(),sender,id,original,0,moved]),id);
        await queue(1);
        const listing = await exchange(button(sender,'bookings'));
        const manage = await exchange(button(sender,action(listing,'xm:')));
        const confirm = await exchange(button(sender,action(manage,'xc:')));
        assert.match((await exchange(button(sender,action(confirm,'xy:')))).text,/تم إلغاء/);
        const state = await scalar(admin,`select jsonb_build_object('status',a.status,'revision',a.schedule_revision,
            'released',c.released_at is not null,'retired',(select count(*) from public.clinic_notifications n
                where n.appointment_id=a.id and n.state='suppressed'))
            from public.clinic_appointments a join dental_clinic.chair_claims c on c.appointment_id=a.id where a.id=$1`,[id]);
        assert.deepEqual(state,{status:'cancelled',revision:1,released:true,retired:3});
    });

    await t.test('Native n8n reports unexpected failures and a denied alert does not recurse',
        {skip: !native}, async (local) => native({test:local,port:await getPort(),brokerPort:await getPort(),
            exercise: ({verifyOperatorAlerts}) => verifyOperatorAlerts()}));
}
