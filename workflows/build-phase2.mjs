import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import {
    normalizeTelegramUpdate, receiptHttpStatus, telegramDeliveryOutcome, telegramInlineKeyboard,
} from './telegram-utils.mjs';
import {
    assistantSystemPrompt, assistantOutputSchema, buildAssistantContext, validateAssistantAnswer, assistantFailure,
} from './assistant-utils.mjs';
import { formatClinicError } from './clinic-error-utils.mjs';

export const errorWorkflowId = 'ClinicDemoError001';

const credentials = {
    postgres: { postgres: { name: 'Demo Telegram — Restricted PostgreSQL' } },
    webhook: { httpHeaderAuth: { name: 'Demo Telegram — Webhook Header Auth' } },
    telegram: { telegramApi: { name: 'Demo Telegram — API Credential' } },
    assistantDatabase: { postgres: { name: 'Demo Assistant — Restricted PostgreSQL' } },
    assistantModel: { openRouterApi: { name: 'Demo Assistant — OpenRouter' } },
};
const settings = {
    executionOrder: 'v1',
    saveManualExecutions: false,
    saveDataSuccessExecution: 'none',
    saveDataErrorExecution: 'none',
    saveExecutionProgress: false,
    executionTimeout: 60,
    errorWorkflow: errorWorkflowId,
};
const expr = (body) => '={{ ' + body + ' }}';
const code = (name, position, jsCode) =>
    [name, 'code', 2, position, { mode: 'runOnceForAllItems', jsCode }];
const response = (name, position, responseCode) =>
    [name, 'respondToWebhook', 1.5, position, { respondWith: 'noData', options: { responseCode } }];
const condition = (name, position, expression) => [name, 'if', 2.3, position, {
    conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: 'condition', leftValue: expr(expression), rightValue: '',
            operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
    },
    options: {},
}];
function postgres(name, position, action, argument, extra = {}) {
    const query = "select dental_clinic.telegram_bridge('" + action + "', " +
        (argument ? '$1::jsonb' : "'{}'::jsonb") + ') as result;';
    const options = { connectionTimeout: 5 };
    if (argument) options.queryReplacement = expr('[JSON.stringify(' + argument + ')]');
    return [name, 'postgres', 2.7, position, { resource: 'database', operation: 'executeQuery', query, options },
        { credentials: credentials.postgres, ...extra }];
}
function workflow(name, specs, edges) {
    const nodes = specs.map(([nodeName, type, typeVersion, position, parameters, extra], index) => ({
        id: '7e629633-8200-4fc3-86aa-' + String(index + 1).padStart(12, '0'),
        name: nodeName, type: type.startsWith('@') ? type : 'n8n-nodes-base.' + type,
        typeVersion, position, parameters, ...extra,
    }));
    const connections = {};
    for (const [source, outputs] of Object.entries(edges)) {
        connections[source] = {
            main: outputs.map((target) => target ? [{ node: target, type: 'main', index: 0 }] : []),
        };
    }
    return { name, active: false, nodes, connections, pinData: {}, settings };
}

const safeRetry = { retryOnFail: true, maxTries: 2, waitBetweenTries: 500 };

export const ingress = workflow('Dental Phase 2 | Telegram Ingress', [
    ['Telegram HTTPS POST', 'webhook', 2.1, [0, 160], {
        httpMethod: 'POST', path: 'clinic-demo-telegram-ingress', authentication: 'headerAuth',
        responseMode: 'responseNode', options: {},
    }, { webhookId: '00000000-0000-4000-8000-000000000021', credentials: credentials.webhook }],
    code('Normalize private update', [220, 160], normalizeTelegramUpdate.toString() +
        '\nreturn [{json: normalizeTelegramUpdate($input.first().json.body)}];'),
    condition('Valid update', [440, 160], "$json.status === 'valid'"),
    postgres('Commit durable receipt', [660, 60], 'receive', '$json.update',
        { ...safeRetry, onError: 'continueErrorOutput' }),
    code('Choose receipt response', [880, 0], receiptHttpStatus.toString() +
        '\nreturn [{json: {statusCode: receiptHttpStatus($input.first().json.result)}}];'),
    response('Reply after receipt', [1100, 0], expr('$json.statusCode')),
    response('Reject malformed update', [660, 280], 400),
    response('Receipt unavailable', [880, 180], 503),
], {
    'Telegram HTTPS POST': ['Normalize private update'],
    'Normalize private update': ['Valid update'],
    'Valid update': ['Commit durable receipt', 'Reject malformed update'],
    'Commit durable receipt': ['Choose receipt response', 'Receipt unavailable'],
    'Choose receipt response': ['Reply after receipt'],
});

const source = "$('Process and claim').first().json.result.delivery";
const messageOptions = { appendAttribution: false, parse_mode: 'HTML', disable_web_page_preview: true };
function telegramSend(name, position, widths) {
    const inlineKeyboard = widths && telegramInlineKeyboard(widths.map((width, row) =>
        Array.from({ length: width }, (_, column) => ({
            text: expr(source + '.keyboard[' + row + '][' + column + '].text'),
            callback_data: expr(source + '.keyboard[' + row + '][' + column + '].callback_data'),
        }))));
    return [name, 'telegram', 1.2, position, {
        resource: 'message', operation: 'sendMessage', chatId: expr(source + '.chat_id'),
        text: expr(source + '.text'),
        replyMarkup: widths ? 'inlineKeyboard' : 'none',
        ...(inlineKeyboard ? { inlineKeyboard } : {}),
        additionalFields: messageOptions,
    }, { credentials: credentials.telegram, onError: 'continueRegularOutput' }];
}

// Telegram 1.2 normalizes fixed collections before evaluating expressions.
// Match the actual SQL layout, then evaluate only supported scalar button fields.
const keyboardLayouts = new Set(['1', '2', '221', '222', '22111']);
for (const { limit, width, footer } of [
    { limit: 8, width: 2, footer: '1' },  // Dates
    { limit: 24, width: 3, footer: '11' }, // Times
    { limit: 6, width: 1, footer: '11' }, // Current records and history
]) {
    const min = width === 1 ? 0 : 1;
    for (let choices = min; choices <= limit; choices++) {
        const remainder = choices % width;
        const rows = String(width).repeat(Math.floor(choices / width)) + (remainder || '');
        for (const navigation of width === 1 || choices === limit ? ['', '1', '2'] : ['', '1']) {
            keyboardLayouts.add(rows + navigation + footer);
        }
    }
}
const inlineLayouts = [...keyboardLayouts].sort((a, b) => a.length - b.length || a.localeCompare(b));
const layoutSenders = inlineLayouts.map((layout) => 'Send Telegram keyboard ' + layout);
const rejectLayout = 'Reject unsupported Telegram keyboard';
const inlineSelector = expr(JSON.stringify(inlineLayouts) + '.indexOf(' + source + ".keyboard.map(row => row.length).join('')) + 1");

export const worker = workflow('Dental Phase 2 | Process Updates and Deliver Replies', [
    ['Check for work', 'scheduleTrigger', 1.4, [0, 160], {
        rule: { interval: [{ field: 'seconds', secondsInterval: 3 }] },
    }],
    postgres('Process and claim', [220, 160], 'work'),
    condition('Reply was claimed', [440, 160], "Boolean($json.result?.delivery)"),
    condition('Has a callback to acknowledge', [660, 60], 'Boolean($json.result.delivery.answer_id)'),
    ['Acknowledge button', 'telegram', 1.2, [880, 0], {
        resource: 'callback', operation: 'answerQuery', queryId: expr(source + '.answer_id'), additionalFields: {},
    }, { credentials: credentials.telegram, onError: 'continueRegularOutput', alwaysOutputData: true }],
    condition('Reply requests patient contact', [1050, 350], source + '.keyboard[0]?.[0]?.request_contact === true'),
    ['Ask for Telegram contact', 'telegram', 1.2, [1450, 400], {
        resource: 'message', operation: 'sendMessage', chatId: expr(source + '.chat_id'), text: expr(source + '.text'),
        replyMarkup: 'replyKeyboard',
        replyKeyboard: { rows: [{ row: { buttons: [{
            text: expr(source + '.keyboard[0][0].text'), additionalFields: { request_contact: true },
        }] } }] },
        replyKeyboardOptions: { resize_keyboard: true, one_time_keyboard: true },
        additionalFields: messageOptions,
    }, { credentials: credentials.telegram, onError: 'continueRegularOutput' }],
    condition('Reply includes buttons', [1100, 150], 'Boolean(' + source + '.keyboard.length)'),
    ['Route Telegram keyboard', 'switch', 3.2, [1300, 80], {
        mode: 'expression', numberOutputs: inlineLayouts.length + 1, output: inlineSelector,
    }],
    ...inlineLayouts.map((layout, index) => telegramSend(layoutSenders[index],
        [1540 + 220 * Math.floor(index / 15), -1000 + 150 * (index % 15)], [...layout].map(Number))),
    code(rejectLayout, [1510, 1360], 'return [{json: {ok: false, error_code: 400}}];'),
    telegramSend('Send Telegram reply', [1450, 220]),
    code('Classify Telegram result', [1750, 150], telegramDeliveryOutcome.toString() +
        '\nreturn [{json: telegramDeliveryOutcome($input.first().json, ' + source + ')}];'),
    postgres('Record delivery outcome', [1970, 150], 'finish', '$json', safeRetry),
], {
    'Check for work': ['Process and claim'],
    'Process and claim': ['Reply was claimed'],
    'Reply was claimed': ['Has a callback to acknowledge', null],
    'Has a callback to acknowledge': ['Acknowledge button', 'Reply requests patient contact'],
    'Acknowledge button': ['Reply requests patient contact'],
    'Reply requests patient contact': ['Ask for Telegram contact', 'Reply includes buttons'],
    'Ask for Telegram contact': ['Classify Telegram result'],
    'Reply includes buttons': ['Route Telegram keyboard', 'Send Telegram reply'],
    'Route Telegram keyboard': [rejectLayout, ...layoutSenders],
    ...Object.fromEntries([rejectLayout, ...layoutSenders].map((name) => [name, ['Classify Telegram result']])),
    'Send Telegram reply': ['Classify Telegram result'],
    'Classify Telegram result': ['Record delivery outcome'],
});

export const assistantModelIds = ['openai/gpt-4o-mini-2024-07-18', 'anthropic/claude-haiku-5.5'];

export function buildAssistantWorker({ modelId = assistantModelIds[0], provider, timeout = 5000 } = {}) {
    if (!assistantModelIds.includes(modelId)) throw new Error('Use an approved benchmark candidate ID');
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 5000) throw new Error('Invalid local inference timeout');
    const native = '@n8n/n8n-nodes-langchain.';
    const job = "$('Claim assistant job').first().json.result";
    const context = "$('Build minimized context').first().json";
    const sql = (name, position, query, replacements) => [name, 'postgres', 2.7, position, {
        resource: 'database', operation: 'executeQuery', query,
        options: { connectionTimeout: 5, ...(replacements && { queryReplacement: expr(replacements) }) },
    }, { credentials: credentials.assistantDatabase }];
    const worker = workflow('Dental Clinic | Administrative Assistant Worker', [
        ['Poll assistant jobs', 'scheduleTrigger', 1.4, [0, 120], {
            rule: { interval: [{ field: 'seconds', secondsInterval: 2 }] },
        }],
        sql('Claim assistant job', [220, 120], 'select dental_clinic.clinic_assistant_claim() as result;'),
        condition('Job claimed', [440, 120], 'Boolean($json.result)'),
        sql('Read published knowledge', [660, 50], 'select dental_clinic.clinic_admin_knowledge() as result;'),
        code('Build minimized context', [880, 50], buildAssistantContext.toString() +
            '\nreturn [{json: buildAssistantContext(' + job + '.question, $input.first().json.result)}];'),
        condition('Published facts are available', [1100, 50], "$json.status === 'ready'"),
        ['Select administrative facts', native + 'chainLlm', 1.7, [1330, 0], {
            promptType: 'define', text: expr('$json.prompt'), hasOutputParser: true, needsFallback: false,
            messages: { messageValues: [{ type: 'SystemMessagePromptTemplate', message: assistantSystemPrompt }] },
        }, { onError: 'continueErrorOutput' }],
        ['OpenRouter Chat Model', native + 'lmChatOpenRouter', 1, [1260, 240], {
            model: modelId, options: {
                ...(modelId === assistantModelIds[0] && { temperature: 0.2 }),
                maxTokens: 300, timeout, maxRetries: 0, responseFormat: 'json_object',
                providerRouting: {
                    requireParameters: true, dataCollection: 'deny', zdr: true, allowFallbacks: false,
                    ...(provider && { only: provider }),
                },
            },
        }, { credentials: credentials.assistantModel }],
        ['Structured Output Parser', native + 'outputParserStructured', 1.3, [1460, 240], {
            schemaType: 'manual', inputSchema: JSON.stringify(assistantOutputSchema), autoFix: false,
        }],
        code('Validate and render facts', [1640, 0], validateAssistantAnswer.toString() + '\n' + assistantFailure.toString() +
            '\nconst item = $input.first();\nconst input = item.json;\nconst error = item.error ?? input.error;' +
            '\nreturn [{json: error ? {outcome: assistantFailure(error)}' +
            ' : validateAssistantAnswer(input.output ?? input, ' + context + ')}];'),
        code('Classify inference failure', [1640, 155], assistantFailure.toString() +
            '\nconst item = $input.first();\nreturn [{json: {outcome: assistantFailure(item.error ?? item.json.error ?? item.json)}}];'),
        code('Choose deterministic fallback', [1320, 400],
            "return [{json: {outcome: $input.first().json.status === 'clarify' ? 'clarify' : 'fallback'}}];"),
        sql('Complete assistant job', [1870, 80], `select dental_clinic.clinic_assistant_complete(
            ($1::jsonb->>'id')::bigint, ($1::jsonb->>'lease')::uuid, $1::jsonb->>'outcome',
            ($1::jsonb->>'version')::uuid, $1::jsonb->>'reply') as result;`,
        '[JSON.stringify({id: ' + job + '.id, lease: ' + job + '.lease, ...$json})]'),
    ], {
        'Poll assistant jobs': ['Claim assistant job'], 'Claim assistant job': ['Job claimed'],
        'Job claimed': ['Read published knowledge', null], 'Read published knowledge': ['Build minimized context'],
        'Build minimized context': ['Published facts are available'],
        'Published facts are available': ['Select administrative facts', 'Choose deterministic fallback'],
        'Select administrative facts': ['Validate and render facts', 'Classify inference failure'],
        'Validate and render facts': ['Complete assistant job'], 'Classify inference failure': ['Complete assistant job'],
        'Choose deterministic fallback': ['Complete assistant job'],
    });
    for (const [node, type] of [['OpenRouter Chat Model', 'ai_languageModel'], ['Structured Output Parser', 'ai_outputParser']]) {
        worker.connections[node] = { [type]: [[{ node: 'Select administrative facts', type, index: 0 }]] };
    }
    worker.settings = {
        ...worker.settings,
        saveManualExecutions: true,
        saveDataSuccessExecution: 'all',
        saveDataErrorExecution: 'all',
    };
    return worker;
}

export const assistantWorker = buildAssistantWorker();

export function buildErrorWorkflow({ operatorChatId = '', editorBaseUrl = '' } = {}) {
    const config = {
        operatorChatId, editorBaseUrl,
        workflows: [ingress, worker, assistantWorker].map(({ name, nodes }) => ({
            name, nodes: nodes.map((node) => node.name),
        })),
    };
    const result = workflow('Dental Clinic | Operator Error Alerts', [
        ['Unexpected workflow failure', 'errorTrigger', 1, [0, 0], {}],
        code('Format safe error metadata', [240, 0], formatClinicError.toString() +
            '\nconst alert = formatClinicError($input.first().json, ' + JSON.stringify(config) + ');\nreturn alert ? [{json: alert}] : [];'),
        ['Notify authorized operator', 'telegram', 1.2, [480, 0], {
            resource: 'message', operation: 'sendMessage', chatId: expr('$json.chat'), text: expr('$json.text'),
            replyMarkup: 'none', additionalFields: { appendAttribution: false, disable_web_page_preview: true },
        }, { credentials: { telegramApi: { name: 'Demo Alerts — Telegram API' } } }],
    ], {
        'Unexpected workflow failure': ['Format safe error metadata'],
        'Format safe error metadata': ['Notify authorized operator'],
    });
    result.id = errorWorkflowId;
    result.settings = { ...result.settings };
    delete result.settings.errorWorkflow;
    return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    await Promise.all([
        writeFile(new URL('./telegram-ingress.json', import.meta.url), JSON.stringify(ingress, null, 2) + '\n'),
        writeFile(new URL('./telegram-worker.json', import.meta.url), JSON.stringify(worker, null, 2) + '\n'),
        writeFile(new URL('./telegram-assistant-worker.json', import.meta.url), JSON.stringify(assistantWorker, null, 2) + '\n'),
        writeFile(new URL('./clinic-error-workflow.json', import.meta.url), JSON.stringify(buildErrorWorkflow(), null, 2) + '\n'),
    ]);
}
