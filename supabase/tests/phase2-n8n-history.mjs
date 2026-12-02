import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyAssistantHistory({ base, workflowId, jobId, cli, logDir, readExecutions,
    withClaimFailure, secrets, until, diagnostic }) {
    const { parse } = createRequire(cli)('flatted');
    const ownerPassword = 'Local-history-' + randomUUID();
    const api = async (path, { body, cookie } = {}) => fetch(base + '/rest' + path, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error',
        headers: {
            origin: base, 'content-type': 'application/json',
            ...(cookie && { cookie }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const setup = await api('/owner/setup', { body: {
        email: 'history-owner@example.invalid', firstName: 'Local', lastName: 'History', password: ownerPassword,
    } });
    assert.ok(setup.ok, 'disposable n8n owner setup returned HTTP ' + setup.status);
    const cookie = setup.headers.getSetCookie().find((header) => header.startsWith('n8n-auth='))?.split(';')[0];
    assert.ok(cookie, 'n8n owner setup issued an authentication cookie');
    await setup.arrayBuffer();

    const output = (run, node) => run?.runData?.[node]?.[0]?.data?.main?.[0]?.[0]?.json;
    const history = async () => (await readExecutions(workflowId)).map(({ data, ...row }) => ({
        ...row, raw: data, result: parse(data).resultData,
    }));
    const success = await until(async () => (await history()).find((row) => row.status === 'success'
        && row.mode === 'trigger' && output(row.result, 'Claim assistant job')?.result?.id === String(jobId)),
    'the scheduled assistant reply to appear in execution history');

    const denied = await api('/executions/' + success.id);
    assert.ok([401, 403].includes(denied.status), 'execution details require authentication');
    await denied.arrayBuffer();

    const failed = await withClaimFailure(async () => {
        const before = new Set((await history()).map((row) => row.id));
        return until(async () => (await history()).find((row) => row.status === 'error'
            && row.mode === 'trigger' && !before.has(row.id)), 'a scheduled assistant error to appear in history');
    });
    const manualRequest = await api('/workflows/' + workflowId + '/run', {
        cookie, body: { triggerToStartFrom: { name: 'Poll assistant jobs' } },
    });
    assert.ok(manualRequest.ok, 'editor manual run returned HTTP ' + manualRequest.status);
    const { data: { executionId } } = await manualRequest.json();
    assert.ok(executionId, 'editor run supplied an execution ID');
    const manual = await until(async () => (await history()).find((row) => row.id === String(executionId)
        && row.mode === 'manual' && row.status === 'success'), 'the editor manual run to appear in history');

    const protectedValues = [...secrets, ownerPassword, cookie.slice(cookie.indexOf('=') + 1)];
    const assertNoSecrets = (raw, context) => {
        assert.ok(protectedValues.every((value) => value && !raw.includes(value)), context + ' contains credential material');
    };
    const details = [];
    for (const { id } of [success, failed, manual]) {
        const response = await api('/executions/' + id, { cookie });
        assert.ok(response.ok, 'authorized execution detail returned HTTP ' + response.status);
        const raw = await response.text();
        assertNoSecrets(raw, 'authorized execution detail');
        const saved = JSON.parse(raw).data;
        assert.equal(String(saved.id), id);
        assert.ok(saved.data, 'authorized execution detail includes node data');
        const execution = typeof saved.data === 'string' ? parse(saved.data) : saved.data;
        details.push(execution.resultData);
    }
    const [successDetail, failedDetail, manualDetail] = details;
    const contextRun = successDetail.runData['Build minimized context'][0];
    assert.equal(contextRun.source[0].previousNode, 'Read published knowledge');
    assert.ok(output(successDetail, 'Read published knowledge').result.facts.length > 0);
    assert.equal(output(successDetail, 'Validate and render facts').reply, 'عنوان تجريبي في حي الاختبار');
    assert.match(failedDetail.error.message, /permission denied.*clinic_assistant_claim/i);
    assert.ok(output(manualDetail, 'Claim assistant job'));
    for (const row of await history()) assertNoSecrets(row.raw, 'stored assistant execution data');

    const logs = (await readdir(logDir)).filter((name) => /^n8nEventLog.*\.log$/.test(name));
    let aiEventFound = false;
    for (const name of logs) {
        const raw = await readFile(join(logDir, name), 'utf8');
        assertNoSecrets(raw, 'n8n event log');
        aiEventFound ||= /address\.clinic/.test(raw);
    }
    assert.ok(aiEventFound, 'the normal n8n event log includes synthetic administrative AI data');
    diagnostic('Saved execution IDs ' + [success.id, failed.id, manual.id].join(', ') +
        ' verified as scheduled success, scheduled failure, and editor manual success. Authorized details exposed node data. Unauthenticated access and credential-value scans passed.');
}
