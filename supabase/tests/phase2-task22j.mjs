import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

export async function verifyTask22j(t, ctx) {
    const { admin, staff, scalar, exam, cleaning, exchange, button, text, contact, bookForPatient, native, getPort } = ctx;
    const sender = 86501;
    const other = 86502;
    const screens = [];
    const click = (chat, data) => exchange(button(chat, data));
    const say = (chat, value) => exchange(text(chat, value));
    const choices = (reply, prefix) => reply.keyboard.flat().filter((b) => b.callback_data?.startsWith(prefix));
    const key = (reply, prefix) => {
        const item = choices(reply, prefix)[0];
        assert.ok(item, 'Missing button ' + prefix + ': ' + JSON.stringify(reply.keyboard));
        return item.callback_data;
    };
    function preview(title, reply) {
        screens.push({ title, text: reply.text, keyboard: reply.keyboard.map((row) => row.map((item) => item.text)) });
    }
    const patientFor = (chat) => scalar(admin,
        'select patient_id from dental_clinic.telegram_identities where telegram_user_id=$1', [chat]);
    const activeExam = (id) => scalar(admin,
        "select count(*)::int from public.clinic_appointments where patient_id=$1 and service_id=$2 and status='confirmed'", [id, exam]);
    const session = async (chat) => {
        const { rows } = await admin.query(
            'select offer_key,page,stage,offered_slots,selected_index from dental_clinic.telegram_sessions where sender_id=$1', [chat]);
        return rows[0];
    };
    async function register(chat, name, phone) {
        await say(chat, '/start');
        await say(chat, name);
        return say(chat, phone);
    }
    async function openSlots(chat, dates, choice = 1) {
        return click(chat, choices(dates, 'date:')[choice].callback_data);
    }
    async function openReview(chat, times, choice = 0) {
        return click(chat, choices(times, 'slot:')[choice].callback_data);
    }
    const booking = async (patient) => {
        const { rows } = await admin.query(
            "select id,starts_at,status,schedule_revision from public.clinic_appointments where patient_id=$1 and service_id=$2 order by created_at desc limit 1",
            [patient, exam]);
        return rows[0];
    };

    await admin.query("update public.clinic_settings set timezone='Africa/Cairo' where singleton");
    await admin.query("delete from public.clinic_working_hours");
    await admin.query("insert into public.clinic_working_hours(iso_day,opens_at,closes_at) select d,time '14:00',time '21:00' from generate_series(1,7) d where d<>5");
    await admin.query("update dental_clinic.telegram_settings set exam_booking_horizon_days=21,slot_step_minutes=30");
    await admin.query("update public.clinic_services set name='كشف أسنان <A&B>' where id=$1", [exam]);
    await admin.query("update public.clinic_services set name='تنظيف الأسنان' where id=$1", [cleaning]);

    let patient, draft, examId, requestId;
    await t.test('UI-01 shared Arabic markup and safe demo facts', async () => {
        const sample = await scalar(admin, "select dental_clinic.telegram_ui_field('الاسم','سارة <Test & Admin> 21')");
        assert.match(sample, /<b>الاسم:<\/b> \u2068سارة &lt;Test &amp; Admin&gt; 21\u2069/);
        const info = await click(sender, 'clinic_info');
        assert.match(info.text, /من السبت للخميس: 2:00 م – 9:00 م/);
        assert.match(info.text, /الجمعة: مغلق/);
        assert.match(info.text, /بتوقيت القاهرة/);
        assert.match(info.text, /كشف أسنان &lt;A&amp;B&gt;/);
        assert.equal((info.text.match(/\(DEMO\)/g) ?? []).length, 3);
        assert.match(info.text, /<code>https:\/\/example\.com\/clinic-location<\/code>/);
        assert.doesNotMatch(info.text, /<a\b|tel:/);
        assert.ok(info.keyboard.flat().every((item) => item.callback_data && !item.url));
        preview('معلومات العيادة', info);
        assert.equal(await scalar(admin,
            "select dental_clinic.telegram_ui_keyboard_valid('[[{\"text\":\"x\",\"url\":\"https://example.com\"}]]')"), false);
        assert.equal(await scalar(admin,
            "select dental_clinic.telegram_ui_keyboard_valid(jsonb_build_array(jsonb_build_array(dental_clinic.telegram_button('x',repeat('أ',33)))))"), false);
    });

    await t.test('UI-02 registration validation, provenance, and existing patients', async () => {
        const registration = await say(sender, '/start');
        assert.match(registration.text, /الاستقبال يعرف حجز مين/);
        preview('تسجيل المريض', registration);
        const prompt = await say(sender, 'مريض <تجريبي & Test> 12');
        assert.equal(prompt.keyboard[0][0].request_contact, true);
        assert.match((await say(sender, 'not-a-phone')).text, /غير صالح/);
        assert.match((await exchange(contact(sender,'+1 202 555 0123',sender+1))).text, /شخص آخر/);
        const saved = await say(sender, '+1 202 555 0123');
        assert.match(saved.text, /حفظنا رقم التواصل/);
        patient = await patientFor(sender);
        const menu = await say(sender, '/start');
        assert.match(menu.text, /<b>🦷 عيادة دكتور أحمد عدلو للأسنان<\/b>/);
        assert.deepEqual(menu.keyboard.map((row)=>row.length), [1,1,1,1,1]);
        assert.deepEqual(menu.keyboard.flat().map((item)=>item.callback_data), ['exam','treatment','bookings','help','clinic_info']);
        preview('القائمة الرئيسية', menu);
        await register(other, 'مريض منفصل', '+1 202 555 0123');
        assert.notEqual(await patientFor(other), patient);
        assert.equal(await scalar(admin,'select contact_phone_source from public.clinic_patients where id=$1',[patient]),'patient_entered');
    });

    await t.test('UI-03 eight available dates, two per row, and bounded pagination', async () => {
        const dates = await click(sender, 'exam');
        assert.match(dates.text,/الخطوة 1 من 3/);
        assert.equal(choices(dates,'date:').length, 8);
        assert.deepEqual(dates.keyboard.slice(0,4).map(row=>row.length),[2,2,2,2]);
        assert.ok(choices(dates,'date:').every(button=>!button.text.includes('الجمعة')));
        assert.equal(choices(dates,'start').length,0);
        const more = await click(sender,key(dates,'date-page:'));
        assert.equal(choices(more,'date:').length,8);
        assert.equal((await session(sender)).page,1);
        const previous = choices(more,'date-page:').find(button=>button.callback_data.endsWith(':0'));
        assert.ok(previous);
        assert.deepEqual(choices(await click(sender,previous.callback_data),'date:').map(b=>b.text),choices(dates,'date:').map(b=>b.text));
        preview('اختيار اليوم', dates);
    });

    await t.test('UI-04 full-day slots match actual availability and use three buttons per row', async () => {
        const dates = await click(sender,'exam');
        const times = await openSlots(sender,dates);
        assert.match(times.text,/الخطوة 2 من 3/);
        const current = await session(sender);
        assert.equal(choices(times,'slot:').length,current.offered_slots.length);
        assert.ok(choices(times,'slot:').length>=12);
        assert.equal(times.keyboard[0].length,3);
        assert.ok(choices(times,'slot:')[0].text.startsWith('2:00'));
        assert.ok(!choices(times,'slot:').some(b=>b.text.startsWith('9:00')));
        assert.equal(choices(times,'page:').length,0);
        preview('اختيار الساعة', times);
    });

    await t.test('UI-05 safe back navigation and deliberate exit', async () => {
        const dates = await click(sender,'exam');
        const times = await openSlots(sender,dates);
        const back = await click(sender,key(times,'back:'));
        assert.match(back.text,/الخطوة 1 من 3/);
        assert.notEqual((await session(sender)).offer_key,key(times,'back:').split(':')[1]);
        const warning = await click(sender,key(back,'leave:'));
        assert.match(warning.text,/أي حجز مؤكد هيفضل زي ما هو/);
        const resume = await click(sender,key(warning,'resume:'));
        assert.match(resume.text,/الخطوة 1 من 3/);
        assert.notEqual(key(resume,'leave:').split(':')[1],key(warning,'exit:').split(':')[1]);
        await click(sender,key(warning,'exit:'));
        assert.equal((await session(sender)).stage,'day');
        const currentWarning = await click(sender,key(resume,'leave:'));
        await click(sender,key(currentWarning,'exit:'));
        assert.equal(await session(sender),undefined);
        assert.equal(await activeExam(patient),0);
    });

    await t.test('UI-06 review fields, invalidated tokens and committed confirmation', async () => {
        const times = await openSlots(sender,await click(sender,'exam'));
        const initial = await openReview(sender,times);
        assert.match(initial.text,/الخطوة 3 من 3/);
        assert.match(initial.text,/مريض &lt;تجريبي &amp; Test&gt; 12/);
        for (const field of ['الاسم','رقم التواصل','الخدمة','اليوم','الساعة']) assert.ok(initial.text.includes('<b>'+field+':</b>'));
        preview('مراجعة حجز الكشف', initial);
        const old = key(initial,'confirm:');
        const changed = await click(sender,key(initial,'page:'));
        draft = await openReview(sender,changed,1);
        assert.notEqual(key(draft,'confirm:'),old);
        assert.match((await click(sender,old)).text,/قديم|غير صالح/);
        assert.equal(await activeExam(patient),0);
        const result = await click(sender,key(draft,'confirm:'));
        assert.match(result.text,/تم تأكيد حجز الكشف/);
        preview('تأكيد حجز الكشف',result);
        assert.equal(await activeExam(patient),1);
        examId = (await booking(patient)).id;
    });

    await t.test('UI-07 duplicate exam and pending treatment guards', async () => {
        assert.match((await click(sender,'exam')).text,/بالفعل موعد كشف قائم/);
        const services = await click(sender,'treatment');
        const clean = choices(services,'service:').find(b=>b.text==='تنظيف الأسنان');
        assert.ok(clean);
        const dates = await click(sender,clean.callback_data);
        const times = await openSlots(sender,dates,2);
        draft = await openReview(sender,times);
        const result = await click(sender,key(draft,'confirm:'));
        assert.match(result.text,/استلمنا طلب العلاج/);
        assert.match(result.text,/في انتظار تأكيد الاستقبال/);
        assert.doesNotMatch(result.text,/تم تأكيد/);
        preview('استلام طلب العلاج',result);
        assert.match((await click(sender,'treatment')).text,/طلب علاج أو موعد علاج قائم/);
        requestId = await scalar(admin,"select id from public.clinic_treatment_requests where patient_id=$1 and status='pending_approval'",[patient]);
        assert.equal(await scalar(admin,"select count(*)::int from public.clinic_treatment_requests where patient_id=$1",[patient]),1);
        assert.equal(await scalar(admin,"select count(*)::int from dental_clinic.chair_claims where treatment_request_id=$1 and released_at is null and hold_expires_at between now()+interval '9 minutes' and now()+interval '10 minutes'",[requestId]),1);
    });

    await t.test('UI-08 active and pending sections are separate from history', async () => {
        const record = await click(sender,'bookings');
        assert.match(record.text,/المواعيد القائمة والقادمة/);
        assert.match(record.text,/طلبات العلاج المعلقة/);
        assert.match(record.text,/تنظيف الأسنان/);
        assert.doesNotMatch(record.text,/المواعيد السابقة/);
        preview('الحجوزات والطلبات الحالية',record);
        const history = await click(sender,key(record,'history'));
        assert.match(history.text,/السجل السابق/);
        assert.doesNotMatch(history.text,/تنظيف الأسنان|في انتظار تأكيد الاستقبال/);
    });

    await t.test('UI-09 authoritative statuses and expired hold does not expire request', async () => {
        await admin.query("update dental_clinic.chair_claims set hold_expires_at=now()-interval '1 second' where treatment_request_id=$1",[requestId]);
        assert.match(await scalar(admin,"select message from dental_clinic.telegram_ui_records($1,'Africa/Cairo',now(),0,false)",[patient]),
            /في انتظار تأكيد الاستقبال/);
        const terminal = await admin.query("select status from public.clinic_treatment_requests where id=$1",[requestId]);
        assert.equal(terminal.rows[0].status,'pending_approval');
        const old = await patientFor(other);
        await admin.query('begin');
        try {
            await admin.query("select set_config('request.jwt.claim.sub',(select user_id::text from public.clinic_staff where role='receptionist' and active),true)");
            await admin.query("insert into public.clinic_appointments(patient_id,service_id,starts_at,ends_at,status) select $1,$2,now()-interval '5 days'+n*interval '1 day',now()-interval '5 days'+n*interval '1 day'+interval '30 minutes',state from unnest(array['completed','cancelled','no_show']) with ordinality k(state,n)",[old,exam]);
            await admin.query("insert into public.clinic_appointments(patient_id,service_id,starts_at,ends_at,status) select $1,$2,now()-n*interval '1 hour',now()+interval '30 minutes',state from unnest(array['checked_in','in_progress']) with ordinality k(state,n)",[old,cleaning]);
            await admin.query("insert into public.clinic_treatment_requests(patient_id,service_id,status,closed_at) values($1,$2,'expired',now())",[old,cleaning]);
            await admin.query("insert into public.clinic_treatment_requests(patient_id,service_id,status,closed_at,rejected_by,rejection_reason) values($1,$2,'rejected',now(),auth.uid(),'Internal synthetic reason')",[old,cleaning]);
            await admin.query('commit');
        } catch (error) {
            await admin.query('rollback');
            throw error;
        }
        const history = await click(other,'history');
        for (const label of ['مكتمل','ملغي','لم يحضر','انتهت مهلة الطلب','الطلب مرفوض']) assert.ok(history.text.includes(label),label);
        assert.doesNotMatch(history.text,/Internal synthetic reason/);
        const current = await click(other,'bookings');
        assert.match(current.text,/تم تسجيل الوصول/);
        assert.match(current.text,/الزيارة جارية/);
        preview('السجل السابق',history);
    });

    await t.test('UI-10 atomic rescheduling preserves the original on a slot conflict', async () => {
        const before = await booking(patient);
        const card = await click(sender,key(await click(sender,'bookings'),'xm:'));
        let dates = await click(sender,key(card,'xr:'));
        let times = await openSlots(sender,dates,3);
        let review = await openReview(sender,times);
        assert.match(review.text,/الموعد الحالي/);
        assert.match(review.text,/الموعد المقترح/);
        preview('مراجعة تغيير الكشف',review);
        const selected = await session(sender);
        const blocker=86506;
        await register(blocker,'اختبار تعارض الموعد','+1 202 555 0140');
        await bookForPatient(staff,selected.offered_slots[selected.selected_index-1],await patientFor(blocker));
        const conflict = await click(sender,key(review,'confirm:'));
        assert.match(conflict.text,/موعدك الأصلي لسه مؤكد/);
        assert.equal((await booking(patient)).starts_at.toISOString(),before.starts_at.toISOString());
        assert.equal(await scalar(admin,"select count(*)::int from dental_clinic.chair_claims where appointment_id=$1 and released_at is null",[examId]),1);
        dates = conflict;
        times = await openSlots(sender,dates,3);
        review = await openReview(sender,times);
        assert.match((await click(sender,key(review,'confirm:'))).text,/تم تغيير موعد الكشف/);
        const after = await booking(patient);
        assert.equal(after.id,before.id);
        assert.notEqual(after.starts_at.toISOString(),before.starts_at.toISOString());
        assert.equal(after.schedule_revision,before.schedule_revision+1);
    });

    await t.test('UI-11 explicit cancellation and chair release', async () => {
        const card = await click(sender,key(await click(sender,'bookings'),'xm:'));
        const confirm = await click(sender,key(card,'xc:'));
        assert.match(confirm.text,/تأكيد إلغاء الكشف/);
        assert.match(confirm.text,/\d{2}\/\d{2}\/\d{4}/);
        assert.equal(await activeExam(patient),1);
        preview('مراجعة إلغاء الكشف',confirm);
        assert.match((await click(sender,key(confirm,'xy:'))).text,/تم إلغاء موعد الكشف/);
        assert.equal((await booking(patient)).status,'cancelled');
        assert.equal(await scalar(admin,"select count(*)::int from dental_clinic.chair_claims where appointment_id=$1 and released_at is null",[examId]),0);
        assert.equal(await scalar(admin,"select count(*)::int from dental_clinic.examination_changes where appointment_id=$1 and new_start is null",[examId]),1);
        assert.match((await click(sender,key(confirm,'xy:'))).text,/انتهت أو اتغيرت/);
    });

    await t.test('UI-12 deterministic assistant, six quick answers and no AI jobs', async () => {
        const help = await click(sender,'help');
        assert.match(help.text,/المحادثة الذكية هتكون متاحة قريبًا/);
        assert.equal(choices(help,'faq_').length,6);
        preview('واجهة المساعد والأسئلة السريعة',help);
        for (const question of choices(help,'faq_')) {
            const reply = await click(sender,question.callback_data);
            assert.ok(reply.text.startsWith('<b>'));
            assert.ok(choices(reply,'help').length===1);
        }
        assert.match((await say(sender,'سؤال عن طريقة الحجز')).text,/الأسئلة السريعة حاليًا/);
        const exit = await click(sender,key(help,'start'));
        assert.equal(choices(exit,'exam').length,1);
        const dates = await click(sender,'exam');
        const overBooking = await say(sender,'عندي سؤال وإحنا بنختار اليوم');
        assert.match(overBooking.text,/الأسئلة السريعة حاليًا/);
        assert.equal(choices(overBooking,'start').length,0);
        assert.equal((await session(sender)).offer_key,key(dates,'date:').split(':')[1]);
        assert.match((await click(sender,key(overBooking,'resume:'))).text,/الخطوة 1 من 3/);
        assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.assistant_jobs'),0);
        assert.equal(await activeExam(patient),0);
    });

    await t.test('UI-13 stale controls, exact repeated receipts and simultaneous chair requests', async () => {
        const a = 86503, b = 86504;
        await register(a,'اختبار تزامن أول','+1 202 555 0131');
        await register(b,'اختبار تزامن ثانٍ','+1 202 555 0132');
        const firstDates = await click(a,'exam');
        const firstReview = await openReview(a,await openSlots(a,firstDates,4));
        const oldDate = key(firstDates,'date:');
        assert.match((await click(a,oldDate)).text,/قديم|غير صالح/);
        const competing = await openReview(b,await openSlots(b,await click(b,'exam'),4));
        const first = button(a,key(firstReview,'confirm:'));
        const second = button(b,key(competing,'confirm:'));
        const selected = await session(b);
        const slot = selected.offered_slots[selected.selected_index-1];
        const races = await Promise.all([ctx.accept(first),ctx.accept(second,ctx.otherConnection)]);
        assert.deepEqual(races.map(item=>item.status),['received','received']);
        assert.equal((await ctx.accept(first)).status,'duplicate');
        const workerResults = await Promise.all([ctx.next(),ctx.nextOther()]);
        if (workerResults.some(result=>result.status==='busy')) workerResults.push(await ctx.next());
        assert.equal(workerResults.filter(result=>result.status==='processed').length,2);
        for (const work of workerResults) {
            if (work.delivery) await ctx.finish(work.delivery,'sent');
        }
        assert.equal(await scalar(admin,"select count(*)::int from public.clinic_appointments where starts_at=$1 and status='confirmed'",[slot]),1);
        assert.equal(await scalar(admin,"select count(*)::int from dental_clinic.chair_claims where lower(slot)=$1 and released_at is null",[slot]),1);
    });

    await t.test('UI-14 unavailable day recovery and backend receipt failure', async () => {
        const d = 86505;
        await register(d,'اختبار مواعيد مغلقة','+1 202 555 0133');
        await admin.query('update dental_clinic.telegram_settings set exam_booking_horizon_days=1');
        await admin.query('delete from public.clinic_working_hours');
        const missing = await click(d,'exam');
        assert.match(missing.text,/مفيش مواعيد كشف متاحة/);
        assert.equal(choices(missing,'date:').length,0);
        assert.equal(await session(d),undefined);
        await ctx.failReceipt(async () => {
            await assert.rejects(ctx.accept(text(d,'/start')));
        });
        assert.match((await say(d,'/start')).text,/أهلاً بيك/);
        await admin.query("insert into public.clinic_working_hours(iso_day,opens_at,closes_at) select d,time '14:00',time '21:00' from generate_series(1,7) d where d<>5");
        await admin.query('update dental_clinic.telegram_settings set exam_booking_horizon_days=21');
    });

    await t.test('UI-15 notification payloads, native variable keyboards and existing delivery retries',
        {skip: !native && 'CLINIC_TEST_N8N_BIN was not configured'}, async (test) => {
        const rejected = await scalar(staff,'select public.clinic_reject_treatment($1,$2,$3)',
            [randomUUID(),requestId,'Do not disclose this synthetic reason']);
        assert.equal(rejected,requestId);
        const rejection = await ctx.next();
        assert.match(rejection.delivery.text,/<b>طلب العلاج لم يتم تأكيده<\/b>/);
        assert.doesNotMatch(rejection.delivery.text,/Do not disclose|01000000000|example\.com/);
        assert.ok(rejection.delivery.keyboard.flat().every(item=>!item.url));
        await ctx.finish(rejection.delivery,'sent');
        await native({ test, port: await getPort(), brokerPort: await getPort(), exercise: async (driver) => {
            let id = 192001;
            const send = (text) => driver.exchange(driver.message(id++,text));
            const press = (data) => driver.exchange(driver.callback(id++,data));
            const reply = await send('/start');
            assert.match(reply.text,/<b>تسجيل بياناتك<\/b>/);
            const phonePrompt=await send('اختبار <n8n & Telegram>');
            assert.equal(phonePrompt.reply_markup.keyboard[0][0].request_contact,true);
            assert.equal(phonePrompt.parse_mode,'HTML');
            const share = driver.message(id++,undefined);
            share.message.contact = {phone_number:'+1 202 555 0195',user_id:share.message.from.id};
            const menu = await driver.exchange(share);
            assert.deepEqual(menu.reply_markup.inline_keyboard.map(row=>row.length),[1,1,1,1,1]);
            const dates = await press('exam');
            assert.deepEqual(dates.reply_markup.inline_keyboard.slice(0,4).map(row=>row.length),[2,2,2,2]);
            const times = await press(dates.reply_markup.inline_keyboard[0][1].callback_data);
            assert.equal(times.reply_markup.inline_keyboard[0].length,3);
            const review = await press(times.reply_markup.inline_keyboard[0][0].callback_data);
            assert.match(review.text,/اختبار &lt;n8n &amp; Telegram&gt;/);
            assert.match(review.text,/\u2068\+12025550195\u2069/);
            assert.equal(review.parse_mode,'HTML');
            assert.equal(review.disable_web_page_preview,true);
            const confirm = review.reply_markup.inline_keyboard[0][0].callback_data;
            const event = driver.callback(id++,confirm);
            const confirmation = await driver.exchange(event);
            assert.match(confirmation.text,/تم تأكيد حجز الكشف/);
            assert.equal((await driver.post(event)).status,200);
            const { rows } = await admin.query("select state,attempts,telegram_message_id is not null delivered from dental_clinic.telegram_outbox where update_id=$1",[event.update_id]);
            // The emulator returns the reply before the finish node commits.
            let outbox = rows[0];
            for (let i=0; outbox.state!=='sent' && i<30; i++) {
                await new Promise((resolve)=>setTimeout(resolve,100));
                ({rows:[outbox]}=await admin.query("select state,attempts,telegram_message_id is not null delivered from dental_clinic.telegram_outbox where update_id=$1",[event.update_id]));
            }
            assert.deepEqual(outbox,{state:'sent',attempts:2,delivered:true});
            assert.equal(await scalar(admin,'select count(*)::int from dental_clinic.assistant_jobs'),0);
            assert.ok(driver.callbacks()>=4);
        }});
    });
    if (process.env.CLINIC_TEST_22J_PREVIEWS) {
        const preview = screens.map((screen) => '## '+screen.title+'\n\n'+screen.text
            .replace(/<b>(.*?)<\/b>/g,'**$1**').replace(/<code>(.*?)<\/code>/g,'`$1`').replace(/\u2068|\u2069/g,'')
            .split('\n').join('  \n')+'\n\n'+(screen.keyboard.length
                ? screen.keyboard.map(row=>'− '+row.map(label=>'['+label+']').join('  ')).join('\n')+'\n\n' : '\n')).join('');
        await writeFile(process.env.CLINIC_TEST_22J_PREVIEWS,
            '# TASK 22J Telegram screen previews\n\nCaptured from the implementation with synthetic patients and an isolated database. Button rows are shown below each message.\n\n'+preview,
            'utf8');
    }
}
