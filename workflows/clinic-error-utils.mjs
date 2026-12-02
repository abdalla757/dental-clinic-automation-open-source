export function formatClinicError(input, config) {
    const chat = String(config.operatorChatId ?? '');
    if (!/^-?[1-9][0-9]{0,15}$/.test(chat)) {
        throw new Error('Configure an authorized operator Telegram chat before enabling alerts');
    }
    const workflow = config.workflows.find(({ name }) => name === input?.workflow?.name);
    if (!workflow) return null;
    const error = input.execution?.error ?? input.trigger?.error;
    const node = input.execution?.lastNodeExecuted ?? error?.node?.name ?? input.trigger?.node?.name;
    const details = [
        'Dental clinic workflow failure',
        'Workflow: ' + workflow.name,
        ...(workflow.nodes.includes(node) ? ['Node: ' + node] : []),
        'Error: ' + (input.trigger ? 'Workflow trigger failed.' : 'Unexpected execution failure. Review the n8n execution.'),
        'Time (UTC): ' + new Date().toISOString(),
    ];
    const execution = String(input.execution?.id ?? '');
    if (/^[1-9][0-9]{0,19}$/.test(execution)) {
        details.push('Execution: ' + execution);
        try {
            const base = new URL(config.editorBaseUrl);
            const link = new URL(input.execution.url);
            const suffix = '/workflow/' + input.workflow.id + '/executions/' + execution;
            if (['http:', 'https:'].includes(base.protocol) && link.origin === base.origin
                && /^[A-Za-z0-9_-]{1,40}$/.test(input.workflow.id) &&
                link.pathname === base.pathname.replace(/\/$/, '') + suffix) {
                details.push('Execution URL: ' + link.origin + link.pathname);
            }
        } catch {
            // Trigger failures and unsaved executions may have no link.
        }
    }
    return { chat, text: details.join('\n') };
}
