import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function verifyExceptions(t, context) {
    const { admin, staff, doctor, scalar, asStaff, register, bookForPatient, complete, transition,
        exchange, button, next, finish, bot, doctorId, recipient, cleaning, manual } = context;
    const at = async (day, time) => (await scalar(admin, "select ((now() at time zone 'UTC')::date+$1::int)::text", [day])) + 'T' + time + ':00Z';
    const request = (start, patient) => scalar(staff, 'select public.clinic_request_treatment($1,$2,$3,$4)',
        [randomUUID(), cleaning, start, patient]);
    const patientFor = (sender) => scalar(admin, 'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=$2',
        [bot, sender]);
    const state = (id) => scalar(admin, 'select status from public.clinic_treatment_requests where id=$1', [id]);
    const reject = (client, args) => scalar(client, 'select public.clinic_reject_treatment($1,$2,$3)', args);
    const drain = async () => {
        const deliveries = [];
        for (let attempt = 0; attempt < 25; attempt++) {
            const { delivery } = await next();
            if (!delivery) return deliveries;
            deliveries.push(delivery);
            await finish(delivery);
        }
        assert.fail('Expected the synthetic outbox to drain');
    };

    await t.test('Request deadline, rejection, exact replay, ownership and atomic terminal state', async () => {
        const sender = 16101;
        await register(sender);
        const patient = await patientFor(sender);
        const start = await at(12, '10:00');
        const id = await request(start, patient);
        const args = [randomUUID(), id, 'Synthetic internal reason'];
        await assert.rejects(reject(doctor, args), { code: '42501' });
        await assert.rejects(reject(staff, [args[0], id, '\t\n']), { message: 'rejection_reason_required' });
        assert.equal(await reject(staff, args), id);
        assert.equal(await reject(staff, args), id);
        await assert.rejects(reject(staff, [args[0], id, 'Changed']));
        assert.equal(await state(id), 'rejected');
        assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.chair_claims where treatment_request_id=$1 and released_at is null', [id]), 0);
        const [notice] = await drain();
        assert.match(notice.text, /تواصل مع الاستقبال/);
        assert.doesNotMatch(notice.text, /Synthetic internal reason/);
        const own = await exchange(button(sender, 'treatment_requests'));
        assert.match(own.text, /لم يتم تأكيد الطلب/);
        assert.doesNotMatch(own.text, /Synthetic internal reason/);
        await register(16102);
        assert.doesNotMatch((await exchange(button(16102, 'treatment_requests'))).text, /لم يتم تأكيد الطلب/);
        await admin.query("update public.clinic_settings set recovery_phone='01000000000' where singleton");
        assert.match((await exchange(button(sender, 'clinic_info'))).text, /01000000000/);

        const overdue = await request(start, patient);
        await admin.query("update public.clinic_treatment_requests set created_at=clock_timestamp()-interval '24 hours' where id=$1", [overdue]);
        const other = await asStaff(recipient);
        const race = await Promise.allSettled([
            scalar(other, 'select public.clinic_approve_treatment($1,$2,$3)', [randomUUID(), overdue, start]),
            reject(staff, [randomUUID(), overdue, 'Synthetic denial attempt']),
            next(),
        ]);
        assert.deepEqual(race.slice(0, 2).map((result) => result.reason?.message),
            ['pending_treatment_request_required', 'pending_treatment_request_required']);
        assert.equal(await state(overdue), 'expired');
        assert.equal(await scalar(admin, "select count(*)::int from public.clinic_notifications where treatment_request_id=$1 and event='treatment_expired'", [overdue]), 1);
        const expired = race[2].value.delivery;
        assert.match(expired.text, /انتهت مهلة/);
        await finish(expired);
        const history = (await exchange(button(sender, 'treatment_requests'))).text;
        assert.match(history, /انتهت مهلة الطلب/);
        assert.doesNotMatch(history, /Synthetic internal reason|Synthetic denial attempt/);

        const current = await request(start, patient);
        const competing = await Promise.allSettled([
            scalar(other, 'select public.clinic_approve_treatment($1,$2,$3)', [randomUUID(), current, start]),
            reject(staff, [randomUUID(), current, 'Synthetic competing staff decision']),
        ]);
        assert.equal(competing.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal((await state(current)), competing[0].status === 'fulfilled' ? 'approved' : 'rejected');
        assert.equal(await scalar(admin, 'select count(*)::int from dental_clinic.chair_claims where treatment_request_id=$1 and released_at is null', [current]), 0);
        assert.equal(await scalar(staff, 'select reason from public.clinic_exception_cases(0) where id=$1', [id]), 'Synthetic internal reason');
        await assert.rejects(doctor.query('select * from public.clinic_exception_cases(0)'), { code:'42501' });
        await drain();
    });

    await t.test('Unavailability rejects stale previews, protects started visits and reopens without restoration', async () => {
        const sender = 16101;
        const patient = await patientFor(sender);
        const start = await at(13, '09:00');
        const end = await at(13, '13:00');
        const atTen = await at(13, '10:00');
        const atEleven = await at(13, '11:00');
        const atNoon = await at(13, '12:00');
        const preview = (client = staff) => scalar(client, 'select public.clinic_preview_unavailability($1,$2)', [start, end]);
        const apply = (key, token) => scalar(staff, 'select public.clinic_apply_unavailability($1,$2,$3,$4,$5)',
            [key, start, end, 'Synthetic private schedule reason', token]);
        await assert.rejects(preview(doctor), { code: '42501' });
        const empty = await preview();
        const toCancel = await bookForPatient(staff, start, patient);
        const underway = await bookForPatient(staff, atTen, manual);
        await transition(staff, underway, 'checked_in');
        await transition(doctor, underway, 'in_progress');
        const checkedIn = await bookForPatient(staff, atEleven, manual);
        await transition(staff, checkedIn, 'checked_in');
        const pending = await request(atNoon, patient);
        const key = randomUUID();
        await assert.rejects(apply(key, empty.token), { message: 'unavailability_preview_stale' });
        const stateOf = (id) => scalar(admin, 'select status from public.clinic_appointments where id=$1', [id]);
        assert.equal(await stateOf(toCancel), 'confirmed');
        const impact = await preview();
        assert.equal(impact.appointments.length, 3);
        assert.equal(impact.requests[0].id, pending);
        const block = await apply(key, impact.token);
        assert.equal(await apply(key, impact.token), block);
        assert.equal(await stateOf(toCancel), 'cancelled');
        assert.equal(await stateOf(underway), 'in_progress');
        assert.equal(await stateOf(checkedIn), 'checked_in');
        assert.equal(await state(pending), 'pending_approval');
        await assert.rejects(bookForPatient(staff, start, patient), { code: '23P01' });
        await assert.rejects(request(atNoon, patient), { code: '23P01' });
        const deliveries = await drain();
        assert.equal(deliveries.filter((delivery) => /تم إلغاء موعدك|تم تحرير الحجز المؤقت/.test(delivery.text)).length, 2);
        assert.ok(deliveries.every((delivery) => !delivery.text.includes('Synthetic private')));
        assert.equal(await scalar(admin, "select count(*)::int from public.clinic_appointment_events where appointment_id=$1 and to_status='cancelled'", [toCancel]), 1);
        await scalar(staff, 'select public.clinic_reopen_unavailability($1,$2)', [randomUUID(), block]);
        assert.equal(await stateOf(toCancel), 'cancelled');
        assert.ok(await bookForPatient(staff, start, patient));
    });

    await t.test('Independent sessions serialize schedule closure and booking, and notification write failure rolls back closure', async () => {
        const start = await at(20, '09:00');
        const end = await at(20, '10:00');
        const session = await asStaff(recipient);
        const prepare = () => scalar(staff, 'select public.clinic_preview_unavailability($1,$2)', [start,end]);
        const apply = (token, key = randomUUID()) => scalar(staff, 'select public.clinic_apply_unavailability($1,$2,$3,$4,$5)',
            [key,start,end,'Synthetic schedule reason',token]);
        const { token } = await prepare();
        const results = await Promise.allSettled([apply(token), bookForPatient(session,start,manual)]);
        assert.equal(results.filter((result) => result.status === 'fulfilled').length,1);
        if (results[0].status === 'fulfilled') {
            assert.equal(results[1].reason.code,'23P01');
            await scalar(staff, 'select public.clinic_reopen_unavailability($1,$2)', [randomUUID(),results[0].value]);
        } else {
            assert.equal(results[0].reason.message,'unavailability_preview_stale');
        }
        const patient = await patientFor(16101);
        const appointment = await bookForPatient(staff, await at(20,'09:30'), patient);
        const updated = await prepare();
        const key = randomUUID();
        await admin.query(`
            create function dental_clinic.test_reject_cancellation_intent() returns trigger
            language plpgsql as $test$ begin raise exception 'synthetic cancellation insert failure'; end $test$;
            create trigger test_reject_cancellation_intent before insert on public.clinic_notifications
            for each row when (new.event='appointment_cancelled') execute function dental_clinic.test_reject_cancellation_intent();
        `);
        try {
            await assert.rejects(apply(updated.token,key),{ message:'synthetic cancellation insert failure' });
            assert.equal(await scalar(admin,'select status from public.clinic_appointments where id=$1',[appointment]),'confirmed');
            assert.equal((await prepare()).token,updated.token);
        } finally {
            await admin.query('drop trigger test_reject_cancellation_intent on public.clinic_notifications; drop function dental_clinic.test_reject_cancellation_intent()');
        }
        assert.ok(await apply(updated.token,key));
        await drain();
    });

    await t.test('Reminder time gates, deduplication, five retries, and no ambiguous resend', async () => {
        const patient = await patientFor(16101);
        const [eligible, late, tooClose, boundary] = await Promise.all([24,25,26,27].map(async (day) =>
            bookForPatient(await asStaff(recipient), await at(day, '10:00'), patient)));
        await admin.query("update public.clinic_appointments set created_at=starts_at-interval '11 hours 59 minutes' where id=$1", [late]);
        const evaluate = (id, delta) => admin.query(
            'select dental_clinic.queue_due_reminders($1,starts_at-$2::interval) from public.clinic_appointments where id=$3',
            [bot, delta, id]);
        const count = (id) => scalar(admin, "select count(*)::int from public.clinic_notifications where appointment_id=$1 and event='appointment_reminder'", [id]);
        await evaluate(eligible, '12 hours 1 second');
        assert.equal(await count(eligible), 0);
        await evaluate(eligible, '12 hours');
        await evaluate(eligible, '12 hours');
        assert.equal(await count(eligible), 1);
        await evaluate(late, '11 hours');
        assert.equal(await count(late), 0);
        await evaluate(tooClose, '1 hour 59 minutes');
        assert.equal(await count(tooClose), 0);
        await evaluate(boundary, '2 hours');
        assert.equal(await count(boundary), 1);
        await admin.query("update public.clinic_notifications set due_at=clock_timestamp() where appointment_id=$1 and event='appointment_reminder'", [eligible]);
        let id;
        for (let attempt = 1; attempt <= 5; attempt++) {
            const { delivery } = await next();
            assert.match(delivery.text, /تذكير/);
            id ??= delivery.id;
            assert.equal(delivery.id, id);
            await finish(delivery, 'retry', { retry_after: 90 });
            assert.deepEqual(await next(), { status:'idle' });
            if (attempt < 5) {
                assert.equal(await scalar(admin, "select next_attempt_at>clock_timestamp()+interval '80 seconds' from dental_clinic.telegram_outbox where id=$1", [id]), true);
                await admin.query('update dental_clinic.telegram_outbox set next_attempt_at=clock_timestamp() where id=$1', [id]);
            }
        }
        assert.equal(await scalar(admin, 'select state from dental_clinic.telegram_outbox where id=$1', [id]), 'failed');
        await admin.query("update public.clinic_notifications set due_at=clock_timestamp() where appointment_id=$1 and event='appointment_reminder'", [boundary]);
        const { delivery } = await next();
        assert.match(delivery.text, /تذكير/);
        await finish(delivery, 'uncertain');
        assert.deepEqual(await next(), { status:'idle' });
        assert.equal(await scalar(admin, 'select status from public.clinic_appointments where id=$1', [boundary]), 'confirmed');
    });

    await t.test('Reception can read summaries; doctor corrections use compare and swap with private audit', async () => {
        const appointment = await bookForPatient(staff, await at(15, '09:00'), manual);
        await complete(appointment);
        const read = (client) => scalar(client, 'select medical_summary from public.clinic_visit_records where appointment_id=$1', [appointment]);
        const change = (client, args) => scalar(client, 'select public.clinic_correct_visit_summary($1,$2,$3,$4)', args);
        const summary = ' Revised synthetic summary ';
        const args = [randomUUID(), appointment, 0, summary];
        assert.equal(await read(staff), 'Synthetic doctor-only summary');
        await assert.rejects(staff.query('update public.clinic_visit_records set medical_summary=$1 where appointment_id=$2', [summary, appointment]), { code: '42501' });
        await assert.rejects(change(staff, args), { code: '42501' });
        await assert.rejects(change(doctor, [randomUUID(), appointment, 0, '\t\n']), { message: 'medical_summary_required' });
        assert.equal(await change(doctor, args), appointment);
        assert.equal(await change(doctor, args), appointment);
        await assert.rejects(change(doctor, [randomUUID(), appointment, 0, 'Stale synthetic edit']), { message: 'visit_summary_revision_changed' });
        assert.equal(await read(staff), summary);
        assert.deepEqual(await scalar(admin, "select jsonb_build_array(previous_summary,new_summary,actor_id,revision,corrected_at is not null) from dental_clinic.visit_summary_corrections where appointment_id=$1", [appointment]),
            ['Synthetic doctor-only summary', summary, doctorId, 1, true]);
        await assert.rejects(staff.query('select * from dental_clinic.visit_summary_corrections'), { code: '42501' });
        assert.equal(await scalar(admin, 'select status from public.clinic_appointments where id=$1', [appointment]), 'completed');
    });
}
