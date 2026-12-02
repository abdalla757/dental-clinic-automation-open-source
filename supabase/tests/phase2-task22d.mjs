import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const buttons = (reply) => (reply.keyboard ?? reply.reply_markup.inline_keyboard).flat();
const action = (reply, prefix) => {
    const chosen = buttons(reply).find((item) => item.callback_data?.startsWith(prefix));
    assert.ok(chosen, 'missing action ' + prefix + ': ' + reply.text);
    assert.ok(Buffer.byteLength(chosen.callback_data, 'utf8') <= 64);
    return chosen.callback_data;
};

export async function verifyTask22d(t, context) {
    const { admin, staff, doctor, scalar, asStaff, bookForPatient, legacyPatient, start, complete,
        reserveFollowUp, exam, treatment, cleaning, exchange, accept, next, finish, button, text, contact, bot,
        connect, recipient, automation, native, getPort, legacyRequests } = context;
    const register = (name) => scalar(staff,'select public.clinic_register_patient($1,$2)',[randomUUID(),name]);
    const setPhone = (id, phone) => scalar(staff,'select public.clinic_correct_patient_phone($1,$2,$3)',[randomUUID(),id,phone]);
    const request = (id, service, when, client = staff) =>
        scalar(client,'select public.clinic_request_treatment($1,$2,$3,$4)',[randomUUID(),service,when,id]);
    const appointment = (id) => scalar(admin,'select to_jsonb(a) from public.clinic_appointments a where id=$1',[id]);
    const claim = (id) => scalar(admin,'select to_jsonb(c) from dental_clinic.chair_claims c where appointment_id=$1',[id]);
    const tap = (sender, value) => exchange(button(sender,value));
    const enlist = async (sender, number) => {
        assert.match((await exchange(text(sender,'/start'))).text,/اسمك/);
        assert.ok((await exchange(text(sender,'مريض & <تجريبي>'))).keyboard[0][0].request_contact);
        await exchange(contact(sender,number));
        return scalar(admin,'select patient_id from dental_clinic.telegram_identities where integration_id=$1 and telegram_user_id=$2',[bot,sender]);
    };
    const filling = '10000000-0000-4000-8000-000000000013';
    await t.test('Forward migration retains legacy duplicates and prevents new ones', async () => {
        assert.equal(await scalar(admin,'select count(*)::int from public.clinic_appointments where patient_id=$1',[legacyPatient]),2);
        await assert.rejects(bookForPatient(staff,start('16:00'),legacyPatient),{code:'P2201'});
        assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.chair_claims c join public.clinic_appointments a on a.id=c.appointment_id where a.patient_id=$1 and c.released_at is null',[legacyPatient]),2);
        const [original,other]=legacyRequests;
        const approve=() => scalar(staff,'select public.clinic_approve_treatment($1,$2,$3)',[randomUUID(),original.id,original.time]);
        await assert.rejects(approve(),{code:'P2201'});
        await admin.query("update public.clinic_treatment_requests set created_at=clock_timestamp()-interval '24 hours 1 second' where id=$1",[other.id]);
        assert.ok(await approve());
    });

    await t.test('Shared phone admits two obligations under concurrency, survives contact changes, and flags reception', async () => {
        const a = await register('Synthetic Family A');
        const b = await register('Synthetic Family B');
        const c = await register('Synthetic Family C');
        await setPhone(a,'01012345678');
        await setPhone(b,'+20 101 234 5678');
        await setPhone(c,'00201012345678');
        const key=randomUUID();
        const reserve=(time) => scalar(staff,'select public.clinic_book_examination($1,$2,$3,$4)',[key,exam,start(time),a]);
        const first=await reserve('09:00');
        assert.equal(await reserve('09:00'),first);
        await assert.rejects(reserve('10:00'),{code:'22023'});
        await assert.rejects(bookForPatient(staff,start('10:00'),a),{code:'P2201'});
        await setPhone(a,'+12025550190');
        const sessions=await Promise.all([asStaff(recipient),asStaff(recipient)]);
        const attempts=await Promise.allSettled([
            request(b,cleaning,start('10:00'),sessions[0]),
            request(c,cleaning,start('11:00'),sessions[1]),
        ]);
        const wins=attempts.filter((entry) => entry.status==='fulfilled');
        assert.equal(wins.length,1);
        assert.equal(attempts.find((entry) => entry.status==='rejected').reason.code,'P2202');
        const id=wins[0].value;
        const { patient_id:patient,requested_start:original }=await scalar(admin,
            'select to_jsonb(r) from public.clinic_treatment_requests r where id=$1',[id]);
        assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.chair_claims c join public.clinic_treatment_requests r on r.id=c.treatment_request_id where r.patient_id=any($1::uuid[])',[[b,c]]),1);
        await assert.rejects(request(patient,filling,start('12:00')),{code:'P2201'});
        const { rows:[flag] }=await staff.query('select * from public.clinic_contact_verification_queue()');
        assert.equal(flag.status,'verification_required');
        assert.deepEqual(new Set(flag.obligation_ids),new Set([first,id]));
        await assert.rejects(doctor.query('select * from public.clinic_contact_verification_queue()'),{code:'42501'});
        await assert.rejects(automation.query('select * from dental_clinic.contact_verifications'),{code:'42501'});
        const resolveKey=randomUUID();
        const resolve=() => scalar(staff,'select public.clinic_resolve_contact_verification($1,$2,$3,$4)',
            [resolveKey,flag.id,'unsuccessful_contact','Synthetic call unanswered']);
        assert.equal(await resolve(),flag.id);
        assert.equal(await resolve(),flag.id);
        assert.equal((await appointment(first)).status,'confirmed');
        const resolution=(await staff.query('select * from public.clinic_contact_verification_queue()')).rows[0];
        assert.equal(resolution.resolved_by,recipient);
        assert.equal(resolution.status,'unsuccessful_contact');
        assert.equal(resolution.active_obligations.length,2);
        assert.equal(await scalar(staff,'select public.clinic_resolve_contact_verification($1,$2,$3,$4)',
            [randomUUID(),flag.id,'verified','Synthetic reply received']),flag.id);
        assert.equal((await staff.query('select * from public.clinic_contact_verification_queue()')).rows[0].status,'verified');
        const hold=await scalar(admin,'select extract(epoch from c.hold_expires_at-r.created_at) from dental_clinic.chair_claims c join public.clinic_treatment_requests r on r.id=c.treatment_request_id where r.id=$1',[id]);
        assert.ok(Math.abs(Number(hold)-600)<1);
        await admin.query("update dental_clinic.chair_claims set hold_expires_at=clock_timestamp()-interval '1 second' where treatment_request_id=$1",[id]);
        await assert.rejects(request(patient,filling,start('12:00')),{code:'P2201'});
        const approveKey=randomUUID();
        const approve=() => scalar(staff,'select public.clinic_approve_treatment($1,$2,$3)',[approveKey,id,original]);
        const booked=await approve();
        assert.equal(await approve(),booked);
        await assert.rejects(request(patient,filling,start('12:00')),{code:'P2201'});
        assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.active_obligations(clock_timestamp()) where id=$1 and appointment_id=$2',[id,booked]),1);
        const outside=await register('Synthetic contact move');
        await bookForPatient(staff,start('13:30'),outside);
        await assert.rejects(setPhone(outside,'01012345678'),{code:'P2202'});
        await complete(booked);
        assert.ok(await reserveFollowUp(staff,randomUUID(),booked,treatment,start('16:00')));
        assert.ok(await request(patient,cleaning,start('12:30')));
        const third=await enlist(22103,'00201012345678');
        const dates=await tap(22103,'exam');
        const times=await tap(22103,action(dates,'date:'));
        const review=await tap(22103,action(times,'slot:'));
        const blocked=await tap(22103,action(review,'confirm:'));
        assert.match(blocked.text,/الرقم ده حاليًا/);
        assert.doesNotMatch(blocked.text,/Synthetic Family|مريض &amp;/);
        assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.active_obligations(clock_timestamp()) where patient_id=$1',[third]),0);
    });

    await t.test('Concurrent different-slot examinations and different-service requests each produce one obligation', async () => {
        const patient=await register('Synthetic concurrent patient');
        const clients=await Promise.all([asStaff(recipient),asStaff(recipient)]);
        const date=(await scalar(admin,"select (current_date+6)::text"))+'T';
        for (const run of [
            (client,i) => bookForPatient(client,date+(i ? '10:00' : '09:00')+':00Z',patient),
            (client,i) => request(patient,i ? filling : cleaning,date+(i ? '13:00' : '11:00')+':00Z',client),
        ]) {
            const results=await Promise.allSettled(clients.map(run));
            assert.equal(results.filter((r) => r.status==='fulfilled').length,1);
            assert.equal(results.find((r) => r.status==='rejected').reason.code,'P2201');
        }
    });
    await t.test('Concurrent contact correction and a booking cannot create a third shared obligation',async () => {
        const family=await register('Synthetic household');
        const incoming=await register('Synthetic incoming contact');
        const booking=await register('Synthetic booking with contact');
        const phone='+12025550188';
        await setPhone(family,phone);
        await setPhone(booking,phone);
        await setPhone(incoming,'+12025550187');
        const day=await scalar(admin,"select (current_date+10)::text");
        await bookForPatient(staff,day+'T09:00:00Z',family);
        await bookForPatient(staff,day+'T10:00:00Z',incoming);
        const other=await asStaff(recipient);
        const outcomes=await Promise.allSettled([
            setPhone(incoming,phone),
            request(booking,cleaning,day+'T11:00:00Z',other),
        ]);
        assert.equal(outcomes.filter((r) => r.status==='fulfilled').length,1);
        assert.equal(outcomes.find((r) => r.status==='rejected').reason.code,'P2202');
        assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.contact_obligations($1,clock_timestamp())',[phone]),2);
    });
    await verifyManagement(t,{admin,staff,doctor,scalar,bookForPatient,start,exchange,accept,button,tap,enlist,bot,
        connect,appointment,claim});
    await t.test('Concurrent moves share the schedule revision and a checked-in exam cannot change',async () => {
        const sender=22105;
        const patient=await enlist(sender,'+12025550165');
        const day=await scalar(admin,"select (current_date+12)::text");
        const date=(hour) => day+'T'+hour+':00Z';
        const id=await bookForPatient(staff,date('09:00'),patient);
        const clients=await Promise.all([connect(),connect()]);
        for (const client of clients) await client.query("select set_config('request.jwt.claim.sub',$1,false)",[bot]);
        const change=(client,prior,revision,target) => scalar(client,
            'select dental_clinic.change_patient_examination($1,$2,$3,$4,$5,$6)',
            [randomUUID(),sender,id,prior,revision,target]);
        const outcomes=await Promise.allSettled(clients.map((client,index) =>
            change(client,date('09:00'),0,date(index ? '10:00' : '11:00'))));
        assert.equal(outcomes.filter((r) => r.status==='fulfilled').length,1);
        assert.equal(outcomes.find((r) => r.status==='rejected').reason.code,'P2204');
        const moved=await appointment(id);
        assert.equal(moved.schedule_revision,1);
        assert.equal((await claim(id)).released_at,null);
        await scalar(staff,'select public.clinic_transition_appointment($1,$2,$3,$4)',[randomUUID(),id,'checked_in',null]);
        await assert.rejects(change(clients[0],moved.starts_at,1,null),{code:'P2203'});
        await assert.rejects(change(clients[1],moved.starts_at,1,date('15:00')),{code:'P2203'});
        assert.equal((await appointment(id)).status,'checked_in');
    });
    await t.test('Clinic facts, Cairo clock, no availability and exhausted processing retries',async () => {
        const sender=22102;
        const published=[
            {id:'address.clinic',type:'address',subject:'clinic',value:'Synthetic <street>'},
            {id:'contact.reception',type:'contact',subject:'reception',value:'+12025550191'},
        ];
        await scalar(doctor,'select public.clinic_publish_admin_knowledge($1::jsonb)',[JSON.stringify(published)]);
        try {
            const response=await tap(sender,'clinic_info');
            assert.match(response.text,/Synthetic &lt;street&gt;/);
            assert.match(response.text,/\+12025550191/);
        } finally {
            await admin.query('delete from dental_clinic.admin_knowledge where singleton');
        }
        assert.match(await scalar(admin,"select dental_clinic.telegram_when('2026-01-15 08:00Z','Africa/Cairo')"),
            /الخميس 15\/01\/2026، 10:00 ص/);
        assert.match(await scalar(admin,"select dental_clinic.telegram_when('2026-06-15 12:00Z','Africa/Cairo')"),
            /الاثنين 15\/06\/2026، 3:00 م/);
        assert.match((await tap(sender,'faq_booking')).text,/نفس حساب تيليجرام/);
        const hours=await scalar(admin,'select jsonb_agg(to_jsonb(h)) from public.clinic_working_hours h');
        await admin.query('delete from public.clinic_working_hours');
        try {
            assert.match((await tap(sender,'exam')).text,/مفيش مواعيد كشف متاحة/);
        } finally {
            await admin.query('insert into public.clinic_working_hours select * from jsonb_populate_recordset(null::public.clinic_working_hours,$1)',[JSON.stringify(hours)]);
        }
        const failed=button(sender,'exam');
        await admin.query('update public.clinic_services set active=false where id=$1',[exam]);
        try {
            assert.equal((await accept(failed)).status,'received');
            await admin.query('update dental_clinic.telegram_receipts set attempts=4 where update_id=$1',[failed.update_id]);
            const result=await next();
            assert.equal(result.status,'processing_failed');
            assert.match(result.delivery.text,/الخدمة اتعطلت مؤقتًا/);
            await finish(result.delivery);
            assert.equal(await scalar(admin,'select state from dental_clinic.telegram_receipts where update_id=$1',[failed.update_id]),'failed');
            assert.equal((await accept(failed)).status,'duplicate');
        } finally {
            await admin.query('update public.clinic_services set active=true where id=$1',[exam]);
        }
        assert.match((await tap(sender,'exam')).text,/اختار اليوم/);
    });
    await t.test('Native n8n runs both complete booking journeys and the unified history',
        {skip: !native},async (local) => native({test:local,port:await getPort(),brokerPort:await getPort(),
            exercise: (transport) => verifyNative(transport, {admin,scalar,bot})}));
}

async function verifyManagement(t, { admin, staff, doctor, scalar, bookForPatient, start, exchange, accept,
    button, tap, enlist, bot, connect, appointment, claim }) {
    const sender=22101;
    let examId;
    await t.test('Atomic examination move retains its identity and retires obsolete reminders',async () => {
        const patient=await enlist(sender,'+12025550133');
        examId=await bookForPatient(staff,start('13:00'),patient);
        const original=await appointment(examId);
        const oldClaim=await claim(examId);
        const integration=await connect();
        await integration.query("select set_config('request.jwt.claim.sub',$1,false)",[bot]);
        const manage=(key,user,target) => scalar(integration,
            'select dental_clinic.change_patient_examination($1,$2,$3,$4,$5,$6)',[key,user,examId,original.starts_at,0,target]);
        await enlist(22102,'+12025550134');
        await assert.rejects(manage(randomUUID(),22102,start('11:30')),{code:'42501'});
        await assert.rejects(manage(randomUUID(),sender,start('14:00')),{code:'23P01'});
        assert.deepEqual(await appointment(examId),original);
        assert.deepEqual(await claim(examId),oldClaim);
        const date=await scalar(admin,"select (current_date+5)::text");
        const moved=date+'T09:30:00Z';
        await admin.query("insert into public.clinic_notifications(appointment_id,integration_id,telegram_user_id,event,due_at) values($1,$2,$3,'appointment_reminder',clock_timestamp()+interval '1 day')",[examId,bot,sender]);
        const key=randomUUID();
        assert.equal(await manage(key,sender,moved),examId);
        assert.equal(await manage(key,sender,moved),examId);
        assert.equal(Date.parse((await appointment(examId)).starts_at),Date.parse(moved));
        assert.equal((await claim(examId)).id,oldClaim.id);
        assert.equal((await claim(examId)).released_at,null);
        assert.equal(await scalar(admin,"select state from public.clinic_notifications where appointment_id=$1 and event='appointment_reminder'",[examId]),'suppressed');
        await admin.query("select dental_clinic.queue_due_reminders($1,$2::timestamptz-interval '12 hours')",[bot,moved]);
        assert.equal(await scalar(admin,"select count(*)::int from public.clinic_notifications where appointment_id=$1 and event='appointment_reminder' and state='pending' and schedule_revision=1",[examId]),1);
        await assert.rejects(manage(randomUUID(),sender,start('16:30')),{code:'P2204'});
        await assert.rejects(bookForPatient(staff,start('16:30'),patient),{code:'P2201'});
        assert.equal((await staff.query('select * from public.clinic_examination_change_history($1)',[examId])).rowCount,1);
        await assert.rejects(doctor.query('select * from public.clinic_examination_change_history($1)',[examId]),{code:'42501'});
        const boundary=await scalar(admin,"select jsonb_agg(dental_clinic.examination_change_allowed(status,'2026-11-28 12:00Z',at_time) order by n) from (values (1,'confirmed','2026-11-28 09:59:59Z'::timestamptz),(2,'confirmed','2026-11-28 10:00Z'),(3,'confirmed','2026-11-28 10:00:01Z'),(4,'checked_in','2026-11-28 09:00Z'),(5,'in_progress','2026-11-28 09:00Z')) input(n,status,at_time)");
        assert.deepEqual(boundary,[true,true,false,false,false]);
    });

    await t.test('Telegram cancellation is private, explicitly confirmed and durable on a failed reply', async () => {
        const list=await tap(sender,'bookings');
        assert.match(list.text,/<b>المواعيد<\/b>/);
        const management=action(list,'xm:');
        const card=await tap(sender,management);
        assert.match((await tap(22102,management)).text,/مش متاح/);
        const cancel=action(card,'xc:');
        const review=await tap(sender,cancel);
        const commit=action(review,'xy:');
        await tap(sender,management);
        assert.match((await tap(sender,commit)).text,/انتهت أو اتغيرت/);
        assert.equal((await appointment(examId)).status,'confirmed');
        const newReview=await tap(sender,cancel);
        const event=button(sender,action(newReview,'xy:'));
        assert.match((await exchange(event,'failed')).text,/تم إلغاء/);
        assert.equal((await accept(event)).status,'duplicate');
        assert.equal((await appointment(examId)).status,'cancelled');
        assert.ok((await claim(examId)).released_at);
    });

    await t.test('Date paging, contextual back, deliberate exit, expiry, formatting and help',async () => {
        const dates=await tap(sender,'exam');
        assert.doesNotMatch(JSON.stringify(dates.keyboard),/"callback_data":"start"/);
        const paged=await tap(sender,action(dates,'date-page:'));
        const times=await tap(sender,action(paged,'date:'));
        assert.match(buttons(times)[0].text,/\d{1,2}:\d{2} [صم]/);
        const back=await tap(sender,action(times,'back:'));
        assert.match(back.text,/اختار اليوم/);
        const leaving=await tap(sender,action(back,'leave:'));
        const resumed=await tap(sender,action(leaving,'resume:'));
        const slot=await tap(sender,action(resumed,'date:'));
        const review=await tap(sender,action(slot,'slot:'));
        assert.match(review.text,/&amp; &lt;تجريبي&gt;/);
        assert.match(review.text,/رقم التواصل/);
        const previous=action(review,'confirm:');
        const alternate=await tap(sender,action(review,'page:'));
        const refreshed=await tap(sender,action(alternate,'slot:'));
        const current=action(refreshed,'confirm:');
        assert.notEqual(previous,current);
        assert.match((await tap(sender,previous)).text,/قديم أو غير صالح/);
        assert.equal(await scalar(admin,'select stage from dental_clinic.telegram_sessions where sender_id=$1',[sender]),'confirm');
        await admin.query("update dental_clinic.telegram_sessions set expires_at=clock_timestamp()-interval '1 second' where sender_id=$1",[sender]);
        assert.match((await tap(sender,current)).text,/الاختيار القديم انتهى/);
        const info=await tap(sender,'clinic_info');
        assert.match(info.text,/مواعيد العمل/);
        assert.doesNotMatch(info.text,/العنوان:|رقم الاستقبال:|السعر/);
        assert.match((await tap(sender,'faq_manage')).text,/ساعتين/);
        assert.match((await tap(22102,'bookings')).text,/مفيش حجوزات أو طلبات/);
    });
}

async function verifyNative({post,exchange,message,callback,day,callbacks}, {admin,scalar,bot}) {
    let sequence=120001;
    const sender=22901;
    const send=(value) => exchange(message(sequence++,value,sender));
    const click=(value) => exchange(callback(sequence++,value,sender));
    const futureSlot=async (dates) => {
        const label=day.split('-').reverse().join('/');
        for (let i=0;i<15;i++) {
            const choice=buttons(dates).find((b) => b.callback_data?.startsWith('date:') && b.text.endsWith(label));
            if (choice) return click(choice.callback_data);
            const next=buttons(dates).find((b) => b.text==='التالي');
            if (!next) break;
            dates=await click(next.callback_data);
        }
        assert.fail('Synthetic future date is missing from the offered dates');
    };
    await send('/start');
    const contactPrompt=await send('Synthetic & <care>');
    assert.ok(contactPrompt.reply_markup.keyboard[0][0].request_contact);
    const event=message(sequence++,undefined,sender);
    event.message.contact={phone_number:'+12025550177',user_id:sender};
    const menu=await exchange(event);
    assert.deepEqual(buttons(menu).map((b) => b.callback_data),['exam','treatment','bookings','clinic_info','help']);
    const dates=await click('exam');
    assert.doesNotMatch(JSON.stringify(dates.reply_markup),/"callback_data":"start"/);
    const times=await futureSlot(dates);
    assert.match(buttons(times)[0].text,/\d{1,2}:\d{2} [صم]/);
    const review=await click(action(times,'slot:'));
    assert.match(review.text,/Synthetic &amp; &lt;care&gt;/);
    const booking=callback(sequence++,action(review,'confirm:'),sender);
    assert.match((await exchange(booking)).text,/تم تأكيد حجز الكشف/);
    assert.equal((await post(booking)).status,200);
    const confirmed=await scalar(admin,'select jsonb_build_object(\'id\',a.id,\'start\',a.starts_at) from public.clinic_appointments a join dental_clinic.telegram_identities i on i.patient_id=a.patient_id where i.integration_id=$1 and i.telegram_user_id=$2',[bot,sender]);
    assert.match((await click('exam')).text,/عندك بالفعل موعد كشف قائم/);
    const card=await click(action(await click('bookings'),'xm:'));
    const move=await click(action(card,'xr:'));
    const options=await futureSlot(move);
    const moveReview=await click(action(options,'slot:'));
    assert.match(moveReview.text,/راجع تغيير موعد الكشف/);
    assert.match((await click(action(moveReview,'confirm:'))).text,/تم تغيير موعد الكشف/);
    const moved=await scalar(admin,'select jsonb_build_object(\'start\',starts_at,\'revision\',schedule_revision) from public.clinic_appointments where id=$1',[confirmed.id]);
    assert.equal(moved.revision,1);
    assert.notEqual(moved.start,confirmed.start);
    assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.chair_claims where appointment_id=$1 and released_at is null',[confirmed.id]),1);
    const catalog=await click('treatment');
    const treatmentDates=await click(action(catalog,'service:'));
    const treatmentTimes=await click(action(treatmentDates,'date:'));
    const treatmentReview=await click(action(treatmentTimes,'slot:'));
    const pending=await click(action(treatmentReview,'confirm:'));
    assert.match(pending.text,/في انتظار تأكيد الاستقبال/);
    assert.doesNotMatch(pending.text,/مؤقت|10 دقائق/);
    const listing=await click(action(pending,'bookings'));
    assert.match(listing.text,/<b>المواعيد<\/b>[\s\S]*<b>طلبات العلاج<\/b>/);
    assert.match((await click('treatment')).text,/عندك بالفعل/);
    assert.match((await click('clinic_info')).text,/الخدمات المتاحة/);
    assert.ok(callbacks()>5);
}
