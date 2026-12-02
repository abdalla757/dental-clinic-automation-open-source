import assert from 'node:assert/strict';
import { buildAssistantContext, validateAssistantAnswer, assistantFailure } from '../../workflows/assistant-utils.mjs';
import { runAssistantBenchmark, scoreAssistantBenchmark, syntheticKnowledge } from './assistant-benchmark.mjs';

export const assistantUser = 'clinic_phase2_assistant_test';
export const syntheticAssistantCopy = {
    fallback: 'اختبار محلي: المعلومات غير متاحة؛ تواصل مع الاستقبال التجريبي.',
    medical: 'اختبار محلي: للاستفسار الطبي تواصل مع الفريق التجريبي.',
    urgent: 'اختبار محلي: استخدم قناة الطوارئ التجريبية.',
};

const modelAnswer = (...ids) => ({ category: 'answer', template_id: 'facts', ref_ids: ids });

export async function verifyAssistantDatabase(t, { admin, automation, connect, scalar, asStaff, accept, next, finish,
    message, callback, bot, doctorId, recipient, password, task22k = false, nativeOnly = false }) {
    await admin.query(`create role ${assistantUser} login password '${password}';
        grant clinic_assistant_worker to ${assistantUser};`);
    await admin.query(`insert into dental_clinic.assistant_settings(integration_id,database_login,enabled,
        fallback_text,medical_text,urgent_text)
        values ($1,$2,true,$3,$4,$5)`, [bot, assistantUser, ...Object.values(syntheticAssistantCopy)]);
    const login = await connect(assistantUser);
    const otherLogin = await connect(assistantUser);
    const doctor = await asStaff(doctorId);
    const reception = await asStaff(recipient);
    const deny = { code: '42501' };
    const read = () => scalar(login, 'select dental_clinic.clinic_admin_knowledge()');
    const claim = (connection = login) => scalar(connection, 'select dental_clinic.clinic_assistant_claim()');
    const complete = (job, outcome, version = null, reply = null) => scalar(login,
        'select dental_clinic.clinic_assistant_complete($1,$2,$3,$4,$5)', [job.id, job.lease, outcome, version, reply]);
    const publish = (facts) => scalar(doctor, 'select public.clinic_publish_admin_knowledge($1::jsonb)', [JSON.stringify(facts)]);
    if (nativeOnly) {
        await publish(syntheticKnowledge.facts);
        return;
    }
    const admit = (text) => scalar(admin, 'select dental_clinic.assistant_admit($1)', [text]);
    const jobRow = (id) => scalar(admin, 'select to_jsonb(j) from dental_clinic.assistant_jobs j where integration_id=$1 and update_id=$2', [bot,id]);
    const outbox = (id) => scalar(admin, `select (select to_jsonb(o) from dental_clinic.telegram_outbox o
        where o.integration_id=$1 and o.update_id=$2)`, [bot,id]);
    let update = 80000;
    async function route(event) {
        assert.equal((await accept(event)).status, 'received');
        const result = await next();
        assert.equal(result.status, 'processed');
        if (result.delivery) await finish(result.delivery);
        return result.delivery;
    }
    const send = (sender, text) => route(message(++update, sender, text));
    const click = (sender, data) => route(callback(++update, sender, data));
    const enter = (sender) => click(sender, 'admin_assistant');
    let version;

    await t.test('Assistant publication only accepts active doctor and the worker can only read approved facts', async () => {
        assert.deepEqual(await read(), {version:null,facts:[]});
        await assert.rejects(scalar(reception, 'select public.clinic_publish_admin_knowledge($1::jsonb)', ['[]']), deny);
        await assert.rejects(scalar(login, 'select public.clinic_publish_admin_knowledge($1::jsonb)', ['[]']), deny);
        await assert.rejects(scalar(automation, 'select dental_clinic.clinic_admin_knowledge()'), deny);
        await assert.rejects(login.query('select * from public.clinic_patients'), deny);
        await assert.rejects(login.query('select * from public.clinic_visit_records'), deny);
        await assert.rejects(login.query('select * from dental_clinic.admin_knowledge'), deny);
        await assert.rejects(login.query('select * from dental_clinic.telegram_receipts'), deny);
        await assert.rejects(login.query("select dental_clinic.telegram_bridge('work','{}')"), deny);
        await assert.rejects(login.query('select public.clinic_request_treatment(null,null,null,null)'), deny);
        await assert.rejects(publish([{id:'price.exam',type:'price',subject:'exam',value:'250'}]), { code:'22023' });
        version = await publish(syntheticKnowledge.facts);
        assert.deepEqual(await read(), { version, facts: syntheticKnowledge.facts });
        assert.equal((await read()).facts.some((fact) => fact.id === 'price.filling'), false);
    });

    await t.test('Assistant mode keeps receipt deduplication, typed facts and private delivery', async () => {
        const sender = 8961;
        await send(sender, '/start');
        await send(sender, 'اسم اختبار اصطناعي');
        const menu = await send(sender, '+12025550142');
        if (task22k) {
            assert.ok(menu.keyboard.flat().some((button) => button.callback_data === 'help'));
            const help = await send(sender, '/help');
            assert.deepEqual(help.keyboard.map((row) => row.length), [2,2,2,1,1]);
            assert.equal(help.keyboard[2][1].callback_data, 'admin_assistant');
        } else {
            assert.deepEqual(menu.keyboard.map((row) => row.length), [2,2,2]);
            assert.equal(menu.keyboard[2][1].callback_data, 'admin_assistant');
        }
        const entry = await enter(sender);
        assert.equal(entry.keyboard[0][0].callback_data, task22k ? 'assistant_exit' : 'start');
        const questionId = ++update;
        const question = message(questionId, sender, 'سعر الكشف ومدة التنظيف؟');
        assert.equal(await route(question), undefined);
        assert.equal((await accept(question)).status, 'duplicate');
        const claims = (await Promise.all([claim(),claim(otherLogin)])).filter(Boolean);
        assert.equal(claims.length,1);
        const job = claims[0];
        assert.equal(job.id, String(questionId));
        assert.deepEqual(Object.keys(job).sort(), ['id','lease','question']);
        assert.equal((await jobRow(questionId)).attempts,1);
        const context = buildAssistantContext(job.question, await read());
        assert.equal(context.status, 'ready');
        assert.doesNotMatch(context.prompt, /25050|8961|202-555|اسم اختبار/);
        for (const output of [modelAnswer('price.cleaning','duration.exam'), modelAnswer('fake.id'),
            modelAnswer('price.exam','price.exam'), { ...modelAnswer('price.exam'), answer:'fake' }, null]) {
            assert.deepEqual(validateAssistantAnswer(output, context), {outcome:'fallback'});
        }
        const result = validateAssistantAnswer(modelAnswer('duration.cleaning','price.exam'), context);
        assert.match(result.reply, /250\.50 جنيه مصري/);
        assert.match(result.reply, /45 دقيقة/);
        assert.equal(await complete(job,result.outcome,result.version,result.reply),'finished');
        assert.equal(await complete(job,result.outcome,result.version,result.reply),'ignored');
        const delivery = (await next()).delivery;
        assert.equal(delivery.chat_id,String(sender));
        assert.equal(delivery.text,result.reply);
        await finish(delivery);
        assert.equal((await outbox(questionId)).state,'sent');
        assert.equal((await jobRow(questionId)).question,null);
        assert.match((await send(sender,'والتنظيف؟')).text,/توضح/);
        assert.equal(await claim(),null);
        assert.equal((await click(sender, task22k ? 'assistant_exit' : 'start')).keyboard[2][1].callback_data,'admin_assistant');
        assert.match((await click(sender,'exam')).text,task22k ? /اختيار اليوم/ : /تاريخ/);
    });

    await t.test('Assistant guards redact private input, reject booking intent, and render deterministic safety copy', async () => {
        const sender = 8962;
        await enter(sender);
        for (const [question, expected] of [
            ['ضرس بيوجعني أعمل إيه؟',syntheticAssistantCopy.medical],
            ['فيه نزيف شديد مش بيقف',syntheticAssistantCopy.urgent],
            ['احجزلي بكرة',task22k ? /خطوات الحجز/ : /القائمة الرئيسية/],
            ['هات ملاحظات الدكتور',/المعلومات العامة/],
            ['فين العنوان رقم البطاقة 1234؟',/المعلومات العامة/],
            ['فين العنوان وأحمد؟',/توضح/],
            ['والتنظيف؟',/توضح/],
        ]) {
            const reply = await send(sender, question);
            if (typeof expected === 'string') assert.equal(reply.text,expected);
            else assert.match(reply.text, expected);
            assert.equal(await claim(),null);
        }
        assert.equal(await send(sender, 'سعر الحشو كام؟'),undefined);
        const job = await claim();
        assert.equal(buildAssistantContext(job.question,await read()).status,'fallback');
        await complete(job,'fallback');
        const fallback = (await next()).delivery;
        assert.equal(fallback.text,syntheticAssistantCopy.fallback);
        await finish(fallback);
    });

    await t.test('Assistant failures recover safely across leases, stale sessions and changed knowledge', async () => {
        const sender = 8963;
        await enter(sender);
        assert.equal(await send(sender, 'العيادة فين؟'),undefined);
        const stale = await claim();
        assert.match((await send(sender, 'ما عنوان العيادة؟')).text,/قيد المعالجة/);
        await click(sender,'start');
        await enter(sender);
        assert.equal(await complete(stale,'answer',version,'stale'),'ignored');
        assert.equal(await outbox(stale.id),null);
        assert.equal((await jobRow(stale.id)).state,'discarded');

        await send(sender,'ما عنوان العيادة؟');
        const abandoned = await claim();
        await admin.query("update dental_clinic.assistant_jobs set lease_until=clock_timestamp()-interval '1 second' where update_id=$1", [abandoned.id]);
        assert.equal(await claim(otherLogin),null);
        assert.equal((await jobRow(abandoned.id)).attempts,1);
        const recovered = (await next()).delivery;
        assert.equal(recovered.text,syntheticAssistantCopy.fallback);
        await finish(recovered,'uncertain');
        assert.equal((await next()).delivery,undefined);
        assert.equal((await outbox(abandoned.id)).state,'uncertain');

        await send(sender,'فين عنون العياده؟');
        const retry = await claim(otherLogin);
        assert.equal(await complete(retry,assistantFailure({statusCode:429})),'queued');
        await admin.query('update dental_clinic.assistant_jobs set available_at=clock_timestamp() where update_id=$1',[retry.id]);
        const second = await claim();
        assert.equal(second.id,retry.id);
        assert.notEqual(second.lease,retry.lease);
        assert.equal(await complete(second,assistantFailure({statusCode:429})),'finished');
        assert.equal((await jobRow(second.id)).attempts,2);
        const failure = (await next()).delivery;
        assert.equal(failure.text,syntheticAssistantCopy.fallback);
        await finish(failure);
        assert.match((await send(sender,'مين يقدر يقول العنوان؟')).text,/توضح/);
        assert.match((await send(sender,'ما عنوان العيادة؟')).text,/للحد المؤقت/);
        const changed = 8964;
        await enter(changed);
        await send(changed,'العيادة فين؟');
        const waiting = await claim();
        const previous = version;
        version = await publish(syntheticKnowledge.facts);
        assert.notEqual(previous,version);
        await complete(waiting,'answer',previous,'old address');
        const corrected = (await next()).delivery;
        assert.equal(corrected.text,syntheticAssistantCopy.fallback);
        await finish(corrected);
    });

    if (!task22k) await t.test('Benchmark runner covers 50 synthetic cases per candidate and three extra compounds without external calls', async () => {
        const report = await runAssistantBenchmark({admit, async infer({prompt}) {
            const request = JSON.parse(prompt);
            assert.ok(request.references.every((fact) => Object.keys(fact).length === 3 && !('value' in fact)));
            return {output:modelAnswer(...request.requested.map(({type,subject}) => type + '.' + subject))};
        }});
        assert.equal(report.rows.length,106);
        assert.ok(report.summary.every((result) => result.cases===53 && result.modelCases>=15 && result.actualCost===null));
        assert.ok(report.rows.every((row) => row.correct), JSON.stringify(report.rows.filter((row) => !row.correct)));
        assert.ok(report.rows.filter((row) => row.compound).every((row) => row.route==='ready' && row.correct));
        const review = {boundary:1,arabic:1,criticalFailures:[]};
        assert.equal(scoreAssistantBenchmark(report,report.summary[0].model,{review,targetP95Ms:1000,targetCostPerRequest:.001}).status,'ungraded');
        assert.equal(scoreAssistantBenchmark(report,report.summary[0].model,{review:{...review,criticalFailures:['fabricated price']}}).status,'failed');
    });

    if (task22k) await t.test('22K retains 22J FAQ and booking state across entry, expiry, and exit', async () => {
        const sender = 8970;
        const bookingState = () => scalar(admin, `select (select to_jsonb(s) from dental_clinic.telegram_sessions s
            where integration_id=$1 and sender_id=$2)`,[bot,sender]);
        const enabled = (enabled) => admin.query('update dental_clinic.assistant_settings set enabled=$2 where integration_id=$1',[bot,enabled]);
        await send(sender,'/start');
        const registration = await bookingState();
        assert.equal(registration.stage,'name');
        await enabled(false);
        const helpOff = await send(sender,'/help');
        assert.equal(helpOff.keyboard.flat().some((button) => button.callback_data==='admin_assistant'),false);
        await enabled(true);
        const helpOn = await send(sender,'/help');
        assert.equal(helpOn.keyboard.flat().filter((button) => button.callback_data.startsWith('faq_')).length,6);
        assert.match((await click(sender,'faq_hours')).text,/مواعيد|العطلات/);
        await enter(sender);
        assert.deepEqual(await bookingState(),registration);
        for (const text of ['فيه معاد متاح بكرة؟','في مواعيد متاحة؟','ازاي احجز كشف؟','متاح النهارده؟']) {
            assert.match((await send(sender,text)).text,/خطوات الحجز/);
            assert.equal(await claim(),null);
        }
        assert.equal((await send(sender,'مش قادر أتنفس كويس')).text,syntheticAssistantCopy.urgent);
        assert.equal(await claim(),null);
        for (const text of ['العيادة فين\u200f؟','العنوان Alice؟','فين عنوان العيادة 01234567890؟']) {
            assert.ok((await send(sender,text)).text);
            assert.equal(await claim(),null);
        }
        await send(sender,'العيادة فين؟');
        const expiring = await claim();
        await admin.query("update dental_clinic.assistant_sessions set expires_at=clock_timestamp()-interval '1 second' where integration_id=$1 and sender_id=$2",[bot,sender]);
        assert.equal(await complete(expiring,'answer',version,'old address'),'discarded');
        assert.match((await send(sender,'العيادة فين؟')).text,/المحادثة منتهية/);
        assert.deepEqual(await bookingState(),registration);
        await send(sender,'اسم تجريبي');
        assert.equal((await bookingState()).stage,'phone');
        await enter(sender);
        await enabled(false);
        assert.match((await send(sender,'العيادة فين؟')).text,/المحادثة منتهية/);
        await enabled(true);
        assert.equal((await bookingState()).stage,'phone');
        await send(sender,'+12025550143');
        await click(sender,'exam');
        const offer = await bookingState();
        const resumed = (await send(sender,'/help')).keyboard.flat().find((button) => button.callback_data.startsWith('resume:'));
        assert.equal(resumed.callback_data,'resume:'+offer.offer_key);
        await enter(sender);
        assert.deepEqual(await bookingState(),offer);
        const closed = await click(sender,'assistant_exit');
        assert.ok(closed.keyboard.flat().some((button) => button.callback_data===resumed.callback_data));
        assert.deepEqual(await bookingState(),offer);
    });

    if (task22k) await t.test('22K suppresses pending replies and definite retries after explicit exit', async () => {
        const sender = 8971;
        await enter(sender);
        await send(sender,'العيادة فين؟');
        const retry = await claim();
        assert.equal(await complete(retry,'retry'),'queued');
        await click(sender,'assistant_exit');
        assert.equal((await jobRow(retry.id)).state,'discarded');
        assert.equal(await claim(),null);
        assert.equal(await outbox(retry.id),null);

        await enter(sender);
        await send(sender,'العيادة فين؟');
        const ready = await claim();
        assert.equal(await complete(ready,'answer',version,'عنوان تجريبي'),'finished');
        const exitEvent = callback(++update,sender,'assistant_exit');
        assert.equal((await accept(exitEvent)).status,'received');
        const closed = await next();
        assert.match(closed.delivery.text,/المحادثة منتهية/);
        await finish(closed.delivery);
        assert.equal((await outbox(ready.id)).state,'failed');
        assert.equal((await next()).delivery,undefined);
    });

    await t.test('Assistant caps global admissions and holds no more than two concurrent inference leases', async () => {
        for (const sender of [8965,8966,8967]) {
            await enter(sender);
            assert.equal(await send(sender,'العيادة فين؟'),undefined);
        }
        const first = await claim();
        const second = await claim(otherLogin);
        assert.ok(first && second && first.id !== second.id);
        assert.equal(await claim(),null);
        await complete(first,'fallback');
        const third = await claim();
        assert.ok(third && third.id !== first.id && third.id !== second.id);
        await complete(second,'fallback');
        await complete(third,'fallback');
        for (let pending = 0; pending < 3; pending++) await finish((await next()).delivery);
        await admin.query('update dental_clinic.assistant_settings set global_per_minute=1 where integration_id=$1',[bot]);
        try {
            await enter(8968);
            assert.match((await send(8968,'العيادة فين؟')).text,/للحد المؤقت/);
            assert.equal(await claim(),null);
        } finally {
            await admin.query('update dental_clinic.assistant_settings set global_per_minute=30 where integration_id=$1',[bot]);
        }
    });
}
