import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { verifyAssistantHistory } from './phase2-n8n-history.mjs';
import { buildErrorWorkflow, errorWorkflowId } from '../../workflows/build-phase2.mjs';

const execFileAsync = promisify(execFile);
async function until(action, description, timeout = 20_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const value = await action();
        if (value) return value;
        await delay(150);
    }
    assert.fail('Timed out waiting for ' + description);
}
const ids = { header: 'dentalHeaderTest', database: 'dentalWorkerTest', telegram: 'dentalBotTest001' };

async function openRouterEmulator() {
    const calls = [];
    const arrivals = [];
    const behaviors = [];
    const canonical = [];
    const server = createServer(async (request, response) => {
        response.setHeader('Content-Type', 'application/json');
        arrivals.push({ method:request.method, pathMatches:request.url === '/api/v1/chat/completions',
            authMatches:request.headers.authorization === 'Bearer disposable-openrouter-test-key' });
        if (request.method !== 'POST' || request.url !== '/api/v1/chat/completions' ||
            request.headers.authorization !== 'Bearer disposable-openrouter-test-key') {
            response.writeHead(401).end('{"error":{"message":"Invalid synthetic route or token"}}');
            return;
        }
        try {
            const parts = [];
            for await (const chunk of request) parts.push(chunk);
            const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
            const prompt = body.messages?.find((message) => message.role === 'user')?.content;
            canonical.push(typeof prompt === 'string' && prompt.includes('"requested":[{"type":"address","subject":"clinic"}]') &&
                !/ما عنوان|العيادة فين|حي الاختبار|\b(?:chat_id|sender_id|lease|version)\b/.test(prompt));
            calls.push({
                model: body.model, temperature: body.temperature, maxTokens: body.max_tokens ?? body.max_completion_tokens,
                reasoning: body.reasoning, provider: body.provider, format: body.response_format?.type,
                tools: Boolean(body.tools || body.functions), roles: body.messages?.map((message) => message.role),
                safe: !/25050|202-555|اسم اختبار اصطناعي|990[0-9]|disposable-openrouter/.test(JSON.stringify(body.messages)),
            });
            const behavior = behaviors.shift() ?? {};
            if (behavior.wait) await behavior.wait;
            if (behavior.destroy) { response.destroy(); return; }
            if (behavior.status) {
                response.writeHead(behavior.status).end(JSON.stringify({ error: { code: behavior.status,
                    message: 'Synthetic provider HTTP ' + behavior.status } }));
                return;
            }
            const content = behavior.content ?? JSON.stringify({output:{category:'answer',template_id:'facts',ref_ids:['address.clinic']}});
            response.end(JSON.stringify({ id:'synthetic-response', object:'chat.completion', model:body.model, created:1,
                choices:[{ index:0, message:{ role:'assistant',content }, finish_reason:'stop' }],
                usage:{ prompt_tokens:100,completion_tokens:15,total_tokens:115 } }));
        } catch {
            response.writeHead(400).end('{"error":{"message":"Invalid synthetic request"}}');
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, calls, arrivals, behaviors, canonical, url: 'http://127.0.0.1:' + server.address().port + '/api/v1' };
}

export async function runN8nLoopback({
    baseDir, cli, port, brokerPort, dbPort, database, user, password, day,
    assertBooking, readReceipt, readDelivery, failReceipt, diagnostic, prepareFollowUps, readFollowUp, approveTreatment, assistant,
    reminderFixture, cancelFixture, task22d,
}) {
    const files = ['telegram-ingress.json', 'telegram-worker.json'];
    if (assistant) files.push('telegram-assistant-worker.json');
    const exports = await Promise.all(files.map(async (file) =>
        JSON.parse(await readFile(new URL('../../workflows/' + file, import.meta.url), 'utf8'))));
    const model = assistant ? await openRouterEmulator() : null;
    const secret = randomUUID();
    const sent = [];
    const operatorAlerts = [];
    const operatorChat = '9917';
    const sender = 9901;
    const ambiguousSender = 9902;
    const isConfirmation = (body) => /تم تأكيد/.test(body.text);
    const isPrimaryConfirmation = (body) => isConfirmation(body) && String(body.chat_id) === String(sender);
    let nextMessageId = 1;
    let rejected = 0;
    let ambiguousAttempts = 0;
    let callbacks = 0;
    const followAttempts = new Map();
    const treatmentOutcomes = new Map();
    const fakeTelegram = createServer(async (req, res) => {
        try {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            res.setHeader('Content-Type', 'application/json');
            if (req.method !== 'POST') {
                res.statusCode = 405;
                res.end('{"ok":false}');
            } else if (req.url === '/bot123456:disposable-test-token/answerCallbackQuery') {
                callbacks++;
                res.end('{"ok":true,"result":true}');
            } else if (req.url === '/bot123456:disposable-test-token/sendMessage') {
                if (String(body.chat_id) === operatorChat) {
                    operatorAlerts.push(body);
                    if (operatorAlerts.length === 2) {
                        res.writeHead(403).end(JSON.stringify({ok:false,error_code:403,description:'Synthetic alert denied'}));
                    } else {
                        res.end(JSON.stringify({ok:true,result:{message_id:nextMessageId++}}));
                    }
                    return;
                }
                const treatmentDate = /تم تأكيد موعد Synthetic cleaning يوم (\d{4}-\d{2}-\d{2})/.exec(body.text)?.[1];
                const treatment = treatmentOutcomes.get(treatmentDate);
                if (treatment) {
                    treatment.attempts++;
                    if (treatment.state === 'sent' && treatment.attempts === 1) {
                        res.statusCode = 429;
                        res.end(JSON.stringify({ ok:false, error_code:429, description:'Too Many Requests: retry after 1',
                            parameters:{retry_after:1} }));
                        return;
                    }
                    if (treatment.state === 'failed') {
                        res.statusCode = 403;
                        res.end(JSON.stringify({ok:false,error_code:403,description:'Forbidden: bot was blocked by the user'}));
                        return;
                    }
                    if (treatment.state === 'uncertain') {
                        sent.push(body);
                        res.destroy();
                        return;
                    }
                }
                if (/تم تأكيد موعد المتابعة/.test(body.text)) {
                    const time = /\b(10|11|12):00\b/.exec(body.text)?.[0];
                    const attempt = (followAttempts.get(time) ?? 0) + 1;
                    followAttempts.set(time, attempt);
                    if (time === '10:00' && attempt === 1) {
                        res.statusCode = 429;
                        res.end(JSON.stringify({ ok: false, error_code: 429,
                            description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } }));
                        return;
                    }
                    if (time === '11:00') {
                        res.statusCode = 403;
                        res.end(JSON.stringify({ ok: false, error_code: 403,
                            description: 'Forbidden: bot was blocked by the user' }));
                        return;
                    }
                    if (time === '12:00') {
                        sent.push(body);
                        res.destroy();
                        return;
                    }
                }
                if (isConfirmation(body) && String(body.chat_id) === String(ambiguousSender)) {
                    ambiguousAttempts++;
                    if (ambiguousAttempts === 1) {
                        // The emulator accepts the message, then loses the HTTP response.
                        sent.push(body);
                        res.destroy();
                        return;
                    }
                }
                if (isConfirmation(body) && String(body.chat_id) === String(sender) && rejected === 0) {
                    rejected++;
                    res.statusCode = 429;
                    res.end(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 1',
                        parameters: { retry_after: 1 } }));
                    return;
                }
                sent.push(body);
                res.end(JSON.stringify({ ok: true, result: { message_id: nextMessageId++ } }));
            } else {
                res.statusCode = 404;
                res.end('{"ok":false}');
            }
        } catch {
            res.statusCode = 400;
            res.end('{"ok":false}');
        }
    });
    fakeTelegram.listen(0, '127.0.0.1');
    await once(fakeTelegram, 'listening');
    let instance;
    let serverLog = '';

    try {
        const instanceDir = await mkdtemp(join(baseDir,'n8n-loopback-'));
        const base = 'http://127.0.0.1:' + port;
        const syntheticFailure = {
            id: 'clinicOpsFixture', name: exports[1].name, active: false,
            nodes: [
                {id:randomUUID(), webhookId:randomUUID(), name:'Synthetic failure endpoint',type:'n8n-nodes-base.webhook',typeVersion:2.1,
                    position:[0,0],parameters:{httpMethod:'POST',path:'clinic-operator-test',responseMode:'onReceived',options:{}}},
                {id:randomUUID(), name:'Process and claim',type:'n8n-nodes-base.code',typeVersion:2,
                    position:[200,0],parameters:{mode:'runOnceForAllItems',jsCode:"throw new Error('SYNTHETIC_PRIVATE_IN_ERROR');"}},
            ],
            connections:{'Synthetic failure endpoint':{main:[[{node:'Process and claim',type:'main',index:0}]]}},
            settings:{errorWorkflow:errorWorkflowId,saveDataErrorExecution:'all'}, pinData:{},
        };
        exports.push(buildErrorWorkflow({operatorChatId:operatorChat,editorBaseUrl:base}));
        if (!assistant?.task22k) exports.push(syntheticFailure);
        const env = {
            ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
                /^(PATH|SystemRoot|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(name))),
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            ALL_PROXY: '',
            NO_PROXY: '127.0.0.1,localhost',
            N8N_USER_FOLDER: instanceDir,
            N8N_ENCRYPTION_KEY: randomUUID(),
            N8N_HOST: '127.0.0.1',
            N8N_PORT: String(port),
            N8N_LISTEN_ADDRESS: '127.0.0.1',
            N8N_PROTOCOL: 'http',
            N8N_DISABLE_UI: 'true',
            N8N_PYTHON_ENABLED: 'false',
            WEBHOOK_URL: base + '/',
            N8N_DIAGNOSTICS_ENABLED: 'false',
            N8N_VERSION_NOTIFICATIONS_ENABLED: 'false',
            N8N_TEMPLATES_ENABLED: 'false',
            N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS: 'false',
            N8N_SECURE_COOKIE: 'false',
            N8N_LOG_LEVEL: 'info',
            N8N_COMMUNITY_PACKAGES_ENABLED: 'false',
            N8N_DISABLED_MODULES: 'mcp-registry',
            NODES_INCLUDE: JSON.stringify([...new Set(exports.flatMap((workflow) => workflow.nodes.map((node) => node.type)))]),
            DB_TYPE: 'postgresdb',
            DB_POSTGRESDB_HOST: '127.0.0.1',
            DB_POSTGRESDB_PORT: String(dbPort),
            DB_POSTGRESDB_DATABASE: 'clinic_n8n',
            DB_POSTGRESDB_USER: 'postgres',
            DB_POSTGRESDB_PASSWORD: password,
            ...(assistant?.task22k && { DB_POSTGRESDB_POOL_SIZE: '8', DB_POSTGRESDB_STATEMENT_TIMEOUT: '15000' }),
            N8N_RUNNERS_ENABLED: 'true',
            N8N_RUNNERS_MODE: 'internal',
            N8N_RUNNERS_BROKER_PORT: String(brokerPort),
            N8N_SSRF_PROTECTION_ENABLED: 'false',
        };
        const fixtures = [
            { id: ids.header, type: 'httpHeaderAuth', name: 'Synthetic Telegram secret',
                data: { name: 'X-Telegram-Bot-Api-Secret-Token', value: secret } },
            { id: ids.database, type: 'postgres', name: 'Loopback PostgreSQL worker',
                data: { host: '127.0.0.1', port: dbPort, database, user, password, ssl: 'disable' } },
            { id: ids.telegram, type: 'telegramApi', name: 'Synthetic Bot API',
                data: { baseUrl: 'http://127.0.0.1:' + fakeTelegram.address().port, accessToken: '123456:disposable-test-token' } },
        ];
        const credentials = Object.fromEntries(fixtures.map(({ id, name, type }) => [type, { id, name }]));
        exports[0].id = 'dentalPhase2In01';
        exports[1].id = 'dentalPhase2Wr01';
        if (assistant) {
            exports[2].id = 'dentalAssistant1';
            const assistantFixtures = [
                { id:'dentalAIWorker01', type:'postgres', name:'Synthetic assistant PostgreSQL',
                    data:{host:'127.0.0.1',port:dbPort,database,user:assistant.user,password,ssl:'disable'} },
                { id:'dentalAIModel001', type:'openRouterApi', name:'Synthetic provider',
                    data:{url:model.url,apiKey:'disposable-openrouter-test-key'} },
            ];
            for (const {id,name,type} of assistantFixtures) credentials['assistant:' + type] = {id,name};
            fixtures.push(...assistantFixtures);
        }
        for (const item of exports) {
            for (const node of item.nodes) {
                if (node.credentials) {
                    const namespace = assistant && item === exports[2] ? 'assistant:' : '';
                    node.credentials = Object.fromEntries(Object.keys(node.credentials).map((type) => [type, credentials[namespace + type]]));
                }
            }
        }
        const credFile = join(instanceDir, 'fixture-credentials.json');
        const wfFile = join(instanceDir, 'fixture-workflows.json');
        await writeFile(credFile, JSON.stringify(fixtures));
        await writeFile(wfFile, JSON.stringify(exports));
        const run = async (...args) => {
            try {
                await execFileAsync(process.execPath, [cli, ...args], {
                    cwd: instanceDir, env, windowsHide: true, timeout: 80_000, maxBuffer: 1024 * 1024,
                });
            } catch (error) {
                throw new Error('Disposable n8n CLI failed (' + args[0] + '): ' +
                    ((error.stdout || '') + (error.stderr || '') || error.message).slice(-4200), { cause: error });
            }
        };
        await run('import:credentials', '--input=' + credFile);
        await unlink(credFile);
        await run('import:workflow', '--input=' + wfFile);
        for (const item of exports) await run('publish:workflow', '--id=' + item.id);
        instance = spawn(process.execPath, [cli, 'start'], {
            cwd: instanceDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
        for (const pipe of [instance.stdout, instance.stderr]) {
            pipe.on('data', (chunk) => { serverLog = (serverLog + chunk).slice(-2500); });
        }
        await until(async () => {
            if (instance.exitCode !== null) throw new Error('Disposable n8n exited: ' + serverLog);
            return (await fetch(base + '/healthz/readiness').catch(() => null))?.ok;
        }, 'n8n to become ready', 75_000);

        const message = (id, text, from = sender) => ({ update_id: id,
            message: { from: { id: from }, chat: { id: from, type: 'private' }, text } });
        const callback = (id, data, from = sender) => ({ update_id: id, callback_query: { id: 'callback-' + id,
            from: { id: from }, message: { chat: { id: from, type: 'private' } }, data } });
        const post = (event, key = secret) => fetch(base + '/webhook/clinic-demo-telegram-ingress', {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': key },
            body: JSON.stringify(event),
            ...(assistant?.task22k && { signal: AbortSignal.timeout(30_000) }),
        });
        const exchange = async (event) => {
            const before = sent.length;
            try {
                const result = await post(event);
                if (!result.ok) assert.equal(result.status, 200, await result.text());
                await result.body?.cancel();
            } catch (error) {
                throw new Error('Ingress request failed for synthetic update ' + event.update_id, {cause:error});
            }
            return until(() => sent[before], 'reply to update ' + event.update_id);
        };
        const denied = await until(async () => {
            const response = await post(message(100001, '/start'), 'wrong-secret');
            if (![404, 503].includes(response.status)) return response;
            await response.text();
            return null;
        }, 'webhook registration in the disposable n8n instance', 30_000);
        assert.ok([401, 403].includes(denied.status),
            'wrong secret returned HTTP ' + denied.status + ': ' + await denied.text());
        assert.equal((await post({ update_id: 100002 })).status, 400);
        await failReceipt(async () => {
            assert.equal((await post(message(100000, '/start'))).status, 503);
        });
        const firstButton = (reply) => reply.reply_markup.inline_keyboard[0][0].callback_data;
        let update = 100003;
        const verifyOperatorAlerts = async () => {
            const sendFailure = () => fetch(base+'/webhook/clinic-operator-test',{method:'POST'});
            await until(async () => (await sendFailure()).ok,'synthetic operator failure trigger');
            const firstAlert = await until(() => operatorAlerts[0],'native Error Trigger and Telegram alert');
            assert.match(firstAlert.text,/Workflow: Dental Phase 2/);
            assert.match(firstAlert.text,/Node: Process and claim/);
            assert.match(firstAlert.text,/Execution: \d+/);
            assert.match(firstAlert.text,/Time \(UTC\): \d{4}-\d{2}-\d{2}T/);
            assert.doesNotMatch(firstAlert.text,/SYNTHETIC_PRIVATE_IN_ERROR|disposable-test-token/);
            assert.ok((await sendFailure()).ok);
            await until(() => operatorAlerts.length === 2,'second operator alert attempt');
            await delay(4000);
            assert.equal(operatorAlerts.length,2,'denied operator delivery should not recurse or retry');
            diagnostic('Native Error Trigger sent allowlisted metadata and did not retry or recurse after the emulator denied an operator alert.');
        };
        if (task22d) {
            await task22d({ post, exchange, message, callback, day, callbacks: () => callbacks, verifyOperatorAlerts });
            return;
        }
        if (!assistant?.task22k) await verifyOperatorAlerts();
        const addPhone = async (from, registration) => {
            assert.match(registration.text,assistant?.task22k ? /رقم التواصل/ : /للتواصل/);
            assert.equal(registration.reply_markup.keyboard[0][0].request_contact,true);
            const event = message(update++,undefined,from);
            event.message.contact = {phone_number:'+1 202 555 0142',user_id:from};
            const saved = await exchange(event);
            assert.match(saved.text,assistant?.task22k ? /حفظنا رقم التواصل/ : /رقم التواصل محفوظ/);
            assert.equal((await post(event)).status,200);
            return saved;
        };
        if (assistant) {
            const testSender = 9981;
            assert.match((await exchange(message(update++, '/start', testSender))).text,/اسمك/);
            const menu = await addPhone(testSender,await exchange(message(update++, 'اسم اختبار اصطناعي', testSender)));
            if (assistant.task22k) {
                assert.ok(menu.reply_markup.inline_keyboard.flat().some((button) => button.callback_data==='help'));
                const help=await exchange(message(update++,'/help',testSender));
                assert.deepEqual(help.reply_markup.inline_keyboard.map((row)=>row.length),[2,2,2,1,1]);
                assert.equal(help.reply_markup.inline_keyboard[2][1].callback_data,'admin_assistant');
            } else {
                assert.deepEqual(menu.reply_markup.inline_keyboard.map((row)=>row.length),[2,2,2]);
                assert.equal(menu.reply_markup.inline_keyboard[2][1].callback_data,'admin_assistant');
            }
            const entered = await exchange(callback(update++, 'admin_assistant', testSender));
            const exit = assistant.task22k ? 'assistant_exit' : 'start';
            assert.equal(firstButton(entered),exit);
            const ask = message(update++, 'ما عنوان العيادة؟', testSender);
            const answer = await exchange(ask);
            diagnostic('Native provider emulator arrivals: ' + JSON.stringify(model.arrivals));
            diagnostic('Native provider wire capture: ' + JSON.stringify(model.calls));
            assert.equal(answer.text,'عنوان تجريبي في حي الاختبار');
            assert.equal(String(answer.chat_id),String(testSender));
            let replay;
            try {
                replay = await post(ask);
            } catch (error) {
                throw new Error('Exact replay of the first assistant question failed at ingress', {cause:error});
            }
            assert.equal(replay.status,200);
            await replay.body?.cancel();
            assert.equal(await assistant.state(ask.update_id),'finished');
            assert.equal(model.calls.length,1);
            assert.deepEqual(model.calls[0], { model:'openai/gpt-4o-mini-2024-07-18', temperature:0.2, maxTokens:300,
                reasoning:undefined, provider:{allow_fallbacks:false,require_parameters:true,data_collection:'deny',zdr:true},
                format:'json_object', tools:false, roles:['system','user'], safe:true });
            if (assistant.task22k) {
                assert.equal(model.canonical[0],true);
                for (const input of ['نزيف شديد','العنوان Alice؟','موعد متاح بكرة؟']) {
                    assert.ok((await exchange(message(update++,input,testSender))).text);
                }
                assert.equal(model.calls.length,1);
            }
            const exited=await exchange(callback(update++,exit,testSender));
            assert.equal(firstButton(exited),assistant.task22k?'faq_hours':'exam');
            assert.match((await exchange(callback(update++,'exam',testSender))).text,
                assistant.task22k ? /اختيار اليوم/ : /تاريخ/);

            const failureSender = 9982;
            await exchange(callback(update++,'admin_assistant',failureSender));
            for (const behavior of [{ status:401 }, { status:503 }, { content:'malformed' }]) {
                model.behaviors.push(behavior);
                const result = await exchange(message(update++,'العيادة فين؟',failureSender));
                assert.equal(result.text,assistant.fallback);
            }
            const failureCalls = model.calls.length;
            assert.equal(failureCalls,4);
            const limitedSender = 9983;
            await exchange(callback(update++,'admin_assistant',limitedSender));
            model.behaviors.push({status:429});
            const limited = message(update++,'العيادة فين؟',limitedSender);
            const after429 = await exchange(limited);
            if (assistant.task22k && after429.text !== 'عنوان تجريبي في حي الاختبار') {
                const {parse} = createRequire(cli)('flatted');
                const attempts = (await assistant.readExecutions(exports[2].id))
                    .map(({data}) => parse(data).resultData.runData);
                const result = (run, name) => run?.[name]?.[0]?.data?.main?.[0]?.[0]?.json;
                const matching = attempts.filter((run) =>
                    result(run,'Claim assistant job')?.result?.id===String(limited.update_id));
                const rateLimitShape = (run) => {
                    const item=run?.['Select administrative facts']?.[0]?.data?.main?.[1]?.[0];
                    const structured=item?.error;
                    const message=item?.json?.error;
                    return {
                        structured:Boolean(structured), code:structured?.httpCode ?? structured?.statusCode ?? structured?.status,
                        causeCode:structured?.cause?.status ?? structured?.cause?.statusCode,
                        textOnly:typeof message==='string',
                        n8nRateLimit:typeof message==='string' && /^The service is receiving too many requests from you\.?$/.test(message),
                        prefixed429:typeof message==='string' && /^429(?:[: ]|$)/.test(message),
                        nativeOpenRouter429:message==='OpenAI: Rate limit reached',
                    };
                };
                diagnostic('Synthetic rate-limit disposition: ' + JSON.stringify({
                    job:await assistant.outcome(limited.update_id),
                    outboundAttempts:model.calls.length-failureCalls,
                    classifications:matching.map((run) => ({
                        outcome:result(run,'Classify inference failure')?.outcome ?? result(run,'Validate and render facts')?.outcome,
                        error:rateLimitShape(run),
                    })),
                }));
            }
            assert.equal(after429.text,'عنوان تجريبي في حي الاختبار');
            assert.equal(model.calls.length,failureCalls+2);

            const delayedSender = 9984;
            await exchange(callback(update++,'admin_assistant',delayedSender));
            const delayed = message(update++,'العيادة فين؟',delayedSender);
            const beforeDelay = model.calls.length;
            let release;
            model.behaviors.push({wait:new Promise((resolve)=>{release=resolve;})});
            try {
                assert.equal((await post(delayed)).status,200);
                await until(()=>model.calls.length>beforeDelay,'the isolated provider to receive delayed inference');
                await exchange(callback(update++,exit,delayedSender));
            } finally {
                release();
            }
            assert.equal(await assistant.state(delayed.update_id),'discarded');
            const timedOut = 9985;
            await exchange(callback(update++,'admin_assistant',timedOut));
            const priorTimeout = model.calls.length;
            const timeout = new Promise((resolve)=>setTimeout(resolve,6500));
            model.behaviors.push({wait:timeout,destroy:true});
            const timeoutReply = await exchange(message(update++,'العيادة فين؟',timedOut));
            assert.equal(timeoutReply.text,assistant.fallback);
            assert.equal(model.calls.length,priorTimeout+1);
            assert.equal(sent.filter((entry)=>String(entry.chat_id)===String(testSender) && entry.text===answer.text).length,1);
            assert.match((await exchange(message(update++,'/help',9904))).text,
                assistant.task22k ? /الأسئلة السريعة/ : /\/start لحجز كشف/);

            const bookingSender = 9979;
            const booking = await prepareConfirmation(bookingSender);
            const outageSender = 9986;
            await exchange(callback(update++,'admin_assistant',outageSender));
            const outage = message(update++,'العيادة فين؟',outageSender);
            const beforeOutage = model.calls.length;
            let endOutage;
            model.behaviors.push({ wait:new Promise((resolve)=>{endOutage=resolve;}), status:503 });
            try {
                assert.equal((await post(outage)).status,200);
                await until(()=>model.calls.length>beforeOutage,'the emulator to hold the model request');
                const firstAttempt = sent.length;
                assert.equal((await post(booking)).status,200);
                const booked = await until(()=>sent.slice(firstAttempt).find((entry)=>String(entry.chat_id)===String(bookingSender)),
                    'the examination confirmation during inference');
                assert.match(booked.text,/تم تأكيد حجز الكشف/);
                assert.equal(String(booked.chat_id),String(bookingSender));
                const appointment = await assertBooking(bookingSender,booking.update_id);
                if (!assistant.task22k) await assistant.completeVisit(appointment);
            } finally {
                endOutage();
            }
            await until(()=>sent.some((entry)=>String(entry.chat_id)===String(outageSender) && entry.text===assistant.fallback),
                'the failed model job to deliver its fallback');
            const { stdout } = await execFileAsync(process.execPath, ['-e', `
                const requireFromN8n = require('node:module').createRequire(process.argv[1]);
                requireFromN8n('reflect-metadata');
                const { GlobalConfig } = requireFromN8n('@n8n/config');
                const { Container } = requireFromN8n('@n8n/di');
                const e = Container.get(GlobalConfig).executions;
                console.log(JSON.stringify({ pruning:e.pruneData, maxAgeHours:e.pruneDataMaxAge,
                    maxCount:e.pruneDataMaxCount, hardDeleteBufferHours:e.pruneDataHardDeleteBuffer,
                    softDeleteIntervalMinutes:e.pruneDataIntervals.softDelete,
                    hardDeleteIntervalMinutes:e.pruneDataIntervals.hardDelete }));
            `, cli], { env, cwd: instanceDir, timeout: 10_000 });
            diagnostic('Effective disposable n8n retention: ' + JSON.stringify(JSON.parse(stdout)));
            await verifyAssistantHistory({ base, cli, workflowId: exports[2].id, jobId: ask.update_id,
                logDir: join(instanceDir, '.n8n'), readExecutions: assistant.readExecutions,
                withClaimFailure: assistant.withClaimFailure, until, diagnostic,
                secrets: [secret, password, env.N8N_ENCRYPTION_KEY, 'disposable-test-token', 'disposable-openrouter-test-key'],
            });
            if (assistant.task22k) return;
            diagnostic('Actual n8n assistant handled a duplicate, scoped reply, provider errors, one definite retry, timeout and stale session exit. Booking, Telegram confirmation and the staff visit RPCs completed while the model response was held.');
        }
        async function prepareConfirmation(from) {
            assert.match((await exchange(message(update++, '/start', from))).text, /اسمك/);
            const welcome = await addPhone(from,await exchange(message(update++, 'مريض تجريبي', from)));
            assert.equal(firstButton(welcome), 'exam');
            let dates = await exchange(callback(update++, 'exam', from));
            const displayedDay = assistant?.task22k ? day.split('-').reverse().join('/') : day;
            let dateButton;
            for (let page = 0; page < 15; page++) {
                const keyboard = dates.reply_markup.inline_keyboard;
                if (!assistant?.task22k) assert.deepEqual(keyboard.map((row) => row.length), [1, 1, 1]);
                assert.ok(keyboard.flat().every((item) => Buffer.byteLength(item.callback_data, 'utf8') <= 64));
                dateButton = keyboard.flat().find((item) =>
                    (assistant?.task22k ? item.text.endsWith(' ' + displayedDay) : item.text === displayedDay) &&
                    /^date:[0-9a-f]{32}:[0-9]{1,2}$/.test(item.callback_data));
                if (dateButton) break;
                const next = keyboard.flat().find((item) => item.callback_data.startsWith('date-page:'));
                if (!next || next.callback_data.endsWith(':0')) break;
                dates = await exchange(callback(update++, next.callback_data, from));
            }
            assert.ok(dateButton, 'emulator must receive the expected date button from the actual Telegram node');
            const times = await exchange(callback(update++, dateButton.callback_data, from));
            assert.match(firstButton(times), /^slot:/);
            const review = await exchange(callback(update++, firstButton(times), from));
            assert.match(firstButton(review), /^confirm:/);
            if (assistant?.task22k) return callback(update++, firstButton(review), from);
            assert.ok(review.text.includes('الاسم: مريض تجريبي'));
            assert.ok(review.text.includes('رقم التواصل: +12025550142'));
            assert.ok(review.text.includes('الخدمة: Test examination'));
            assert.match(review.text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
            const [commit, change, home] = review.reply_markup.inline_keyboard.flat();
            assert.match(change.callback_data, /^page:/);
            assert.equal(home.callback_data, 'start');
            const revisedTimes = await exchange(callback(update++, change.callback_data, from));
            const oldConfirm = await exchange(callback(update++, commit.callback_data, from));
            assert.doesNotMatch(oldConfirm.text, /تم تأكيد/);
            const revised = await exchange(callback(update++, firstButton(revisedTimes), from));
            return callback(update++, firstButton(revised), from);
        }

        const confirmation = await prepareConfirmation(sender);
        const confirmed = await exchange(confirmation);
        assert.match(confirmed.text, /تم تأكيد/);
        assert.equal((await post(confirmation)).status, 200);
        assert.match((await exchange(callback(update++, confirmation.callback_query.data))).text, /انتهت/);
        assert.equal(rejected, 1);
        assert.equal(sent.filter(isPrimaryConfirmation).length, 1);
        assert.ok(callbacks >= 5);
        const originalAppointmentId = await assertBooking(sender, confirmation.update_id);
        assert.deepEqual(confirmed.reply_markup.inline_keyboard.map(row=>row.map(b=>b.callback_data)), [['appointments:0','start']]);
        const immediate = await exchange(callback(update++, 'appointments:0', sender));
        assert.match(immediate.text, /Test examination · .* · مؤكد/);
        assert.equal(firstButton(immediate), 'start');
        assert.equal(firstButton(await exchange(callback(update++, firstButton(immediate), sender))), 'exam');
        const delivered = await until(async () => {
            const delivery = await readDelivery(confirmation.update_id);
            return delivery?.state === 'sent' && delivery;
        }, 'the n8n worker to record successful delivery after the 429');
        assert.equal(delivered.attempts, 2);
        diagnostic('Actual n8n exports: authenticated webhook, receipt failure HTTP 503, serialized date keyboard, callback acknowledgments, and one confirmation after a 429.');

        const receipt = await readReceipt(confirmation.update_id);
        assert.equal(receipt.state, 'processed');
        const conflict = await post(message(confirmation.update_id, '/cancel'));
        assert.equal(conflict.status, 409);
        const repliesBeforePoll = sent.length;
        assert.match((await exchange(message(update++, '/help'))).text, /\/start لحجز كشف/);
        assert.equal(sent.length, repliesBeforePoll + 1, 'Only the fresh help update should receive a reply');
        assert.deepEqual(await readReceipt(confirmation.update_id), receipt);
        assert.deepEqual(await readDelivery(confirmation.update_id), delivered);
        assert.equal(await assertBooking(sender, confirmation.update_id), originalAppointmentId);
        assert.equal(sent.filter(isPrimaryConfirmation).length, 1);
        diagnostic('Actual ingress returned HTTP 409 for a conflicting payload and preserved the original durable receipt, booking, and single confirmation.');

        const ambiguous = await prepareConfirmation(ambiguousSender);
        assert.equal((await post(ambiguous)).status, 200);
        const uncertain = await until(async () => {
            const delivery = await readDelivery(ambiguous.update_id);
            return delivery?.state === 'uncertain' && delivery;
        }, 'the n8n worker to record the dropped Telegram response as uncertain');
        const appointmentId = await assertBooking(ambiguousSender, ambiguous.update_id);
        assert.equal(uncertain.attempts, 1);
        assert.equal(uncertain.telegram_message_id, null);
        assert.equal(uncertain.lease_until, null);
        assert.ok(uncertain.lease_id);
        assert.ok(uncertain.notification_id);
        assert.equal(uncertain.notification_state, 'uncertain');
        assert.equal(uncertain.appointment_id, appointmentId);
        assert.equal(ambiguousAttempts, 1);

        // Let the ordinary retry interval elapse, then require a later real worker poll to deliver help.
        await delay(5000);
        assert.match((await exchange(message(update++, '/help', ambiguousSender))).text, /\/start لحجز كشف/);
        assert.equal(ambiguousAttempts, 1);
        assert.deepEqual(await readDelivery(ambiguous.update_id), uncertain);
        assert.equal(await assertBooking(ambiguousSender, ambiguous.update_id), appointmentId);
        diagnostic('Actual worker recorded one uncertain send after the emulator dropped the response. A later poll sent help without resending the confirmation.');

        const followUps = await prepareFollowUps(originalAppointmentId);
        const callbacksBefore = callbacks;
        const expected = [
            { state: 'sent', attempts: 2 }, { state: 'failed', attempts: 1 }, { state: 'uncertain', attempts: 1 },
        ];
        for (const [index, followUp] of followUps.entries()) {
            const result = await until(async () => {
                const booking = await readFollowUp(followUp.id);
                return booking.outbox[0]?.state === expected[index].state && booking;
            }, 'standalone follow-up delivery to reach ' + expected[index].state, 30_000);
            assert.deepEqual(result, { state: 'confirmed',
                outbox: [{ ...expected[index], update_id: null, answer_id: null }] });
        }
        assert.equal(callbacks, callbacksBefore, 'standalone messages must not acknowledge a callback');
        const welcome = await exchange(message(update++, '/start'));
        const mine = welcome.reply_markup.inline_keyboard.flat().find((entry) => entry.callback_data === 'appointments:0');
        assert.equal(mine?.callback_data, 'appointments:0');
        const listing = await exchange(callback(update++, mine.callback_data));
        for (const { time } of followUps) assert.ok(listing.text.includes(time + ' · مؤكد'));
        assert.doesNotMatch(listing.text, /doctor-only/);
        assert.equal(followAttempts.get('10:00'), 2);
        assert.equal(followAttempts.get('11:00'), 1);
        assert.equal(followAttempts.get('12:00'), 1);
        assert.equal(sent.filter((item) => /تم تأكيد موعد المتابعة/.test(item.text)).length, 2);
        diagnostic('Actual worker sent standalone follow-ups without receipts, retried one 429, and preserved confirmed bookings after terminal and ambiguous sends. My Appointments displayed all three.');

        assert.deepEqual(welcome.reply_markup.inline_keyboard.map((row) => row.length), assistant ? [2,2,2] : [2,2,1]);
        assert.deepEqual(welcome.reply_markup.inline_keyboard.flat().map((button) => button.callback_data),
            ['exam','treatment','appointments:0','treatment_requests','clinic_info',...(assistant ? ['admin_assistant'] : [])]);
        const info = await exchange(callback(update++, 'clinic_info'));
        assert.match(info.text, /العيادة:/);
        assert.match(info.text, /مواعيد العمل/);
        assert.doesNotMatch(info.text, /Africa\/Cairo|\bUTC\b/);
        if (assistant) {
            assert.match(info.text, /العنوان: عنوان تجريبي في حي الاختبار/);
        } else {
            assert.doesNotMatch(info.text, /العنوان:|رقم الاستقبال:/);
        }
        const help = await exchange(callback(update++, firstButton(info)));
        assert.match(help.text, /القائمة الرئيسية/);
        assert.equal(firstButton(await exchange(callback(update++, firstButton(help)))), 'exam');
        const treatmentSender = 9903;
        assert.match((await exchange(message(update++, '/start', treatmentSender))).text, /اسمك/);
        await addPhone(treatmentSender,await exchange(message(update++, 'مريض علاج تجريبي', treatmentSender)));
        for (const [index, state] of ['sent','failed','uncertain'].entries()) {
            const target = new Date(Date.parse(day+'T00:00:00Z')+(index+3)*86_400_000).toISOString().slice(0,10);
            const alternative = index === 2
                ? new Date(Date.parse(target+'T10:00:00Z')+7*86_400_000).toISOString()
                : null;
            treatmentOutcomes.set(alternative?.slice(0,10) ?? target, {state, attempts:0});
            const catalog = await exchange(callback(update++, 'treatment', treatmentSender));
            const service = catalog.reply_markup.inline_keyboard.flat().find((item) => item.text === 'Synthetic cleaning');
            assert.ok(service);
            let dates = await exchange(callback(update++, service.callback_data, treatmentSender));
            let chosen;
            for (let page=0; page<15; page++) {
                const choices = dates.reply_markup.inline_keyboard.flat();
                chosen = choices.find((item) => item.text === target);
                if (chosen) break;
                const next = choices.find((item) => item.callback_data.startsWith('date-page:') && !item.callback_data.endsWith(':0'));
                if (!next) break;
                dates = await exchange(callback(update++, next.callback_data, treatmentSender));
            }
            assert.ok(chosen, 'treatment target date is offered');
            const slots = await exchange(callback(update++, chosen.callback_data, treatmentSender));
            const review = await exchange(callback(update++, firstButton(slots), treatmentSender));
            assert.match(review.text, /الاسم: مريض علاج تجريبي/);
            assert.match(review.text, /رقم التواصل: \+12025550142/);
            assert.match(review.text, /الخدمة: Synthetic cleaning/);
            assert.equal(review.reply_markup.inline_keyboard[0][0].text, 'إرسال طلب العلاج');
            const final = callback(update++, firstButton(review), treatmentSender);
            const pending = await exchange(final);
            assert.match(pending.text, /في انتظار تأكيد الاستقبال/);
            assert.doesNotMatch(pending.text, /تم تأكيد/);
            assert.deepEqual(pending.reply_markup.inline_keyboard.map(row=>row.map(b=>b.callback_data)), [['treatment_requests','start']]);
            const requests = await exchange(callback(update++, firstButton(pending), treatmentSender));
            assert.match(requests.text, /Synthetic cleaning · .* · في انتظار تأكيد الاستقبال/);
            assert.equal(firstButton(await exchange(callback(update++, firstButton(requests), treatmentSender))), 'exam');
            assert.equal((await post(final)).status, 200);
            const callbackCount = callbacks;
            const appointment = await approveTreatment(treatmentSender,target,alternative);
            const booking = await until(async () => {
                const current = await readFollowUp(appointment);
                return current.outbox[0]?.state === state && current;
            }, 'standalone treatment confirmation ' + state, 30_000);
            assert.deepEqual(booking, {state:'confirmed',outbox:[
                {state,attempts:state === 'sent' ? 2 : 1,update_id:null,answer_id:null},
            ]});
            assert.equal(callbacks,callbackCount);
        }
        const decisions = await exchange(callback(update++,'treatment_requests', treatmentSender));
        assert.equal((decisions.text.match(/تم تأكيد الطلب/g)||[]).length,3);
        assert.doesNotMatch(decisions.text,/doctor-only/);
        const upcoming = await exchange(callback(update++,'appointments:0', treatmentSender));
        for (const [date, delivery] of treatmentOutcomes) {
            assert.ok(upcoming.text.includes(date));
            assert.equal(delivery.attempts, delivery.state === 'sent' ? 2 : 1);
        }
        assert.ok(sent.filter((event) => /تم تأكيد موعد Synthetic cleaning/.test(event.text))
            .every((event) => String(event.chat_id) === String(treatmentSender) && !/doctor-only/.test(event.text)));
        diagnostic('Actual n8n exports completed original and later-week alternative treatment approvals. No inbound update was required for delivery. Sent, failed, and uncertain outcomes preserved confirmed bookings.');
        if (reminderFixture && cancelFixture) {
            const [followUp] = followUps;
            await reminderFixture(followUp.id);
            await until(() => sent.find((event) => String(event.chat_id) === String(sender)
                && /^تذكير/.test(event.text) && event.text.includes(followUp.time)), 'a standalone reminder');
            await cancelFixture(followUp.id);
            const recovery = await until(() => sent.find((event) => String(event.chat_id) === String(sender)
                && /تم إلغاء موعدك/.test(event.text) && event.text.includes(followUp.time)), 'a standalone recovery notice');
            assert.deepEqual(recovery.reply_markup.inline_keyboard.flat().map((item) => item.callback_data),
                ['exam','treatment','clinic_info']);
            assert.doesNotMatch(recovery.text,/doctor-only|Synthetic internal/);
            assert.match((await exchange(callback(update++,'clinic_info'))).text,/01000000000/);
            diagnostic('Actual worker sent a standalone reminder and cancellation, rendered all three recovery buttons, and returned the configured synthetic contact through Telegram ingress.');
        }
    } catch (error) {
        if (serverLog) diagnostic('Disposable n8n log: ' + serverLog);
        throw error;
    } finally {
        if (instance && instance.exitCode === null) {
            const closed = once(instance, 'close');
            if (process.platform === 'win32') {
                try {
                    await execFileAsync('taskkill.exe', ['/PID', String(instance.pid), '/T', '/F'],
                        { windowsHide: true, timeout: 5000 });
                } catch {
                    instance.kill();
                }
            } else {
                instance.kill('SIGTERM');
            }
            await closed;
        }
        fakeTelegram.closeAllConnections();
        await new Promise((resolve) => fakeTelegram.close(resolve));
        if (model) {
            model.server.closeAllConnections();
            await new Promise((resolve) => model.server.close(resolve));
        }
    }
}
