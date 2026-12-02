export function normalizeTelegramUpdate(body) {
    const bad = { status: 'invalid' };
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad;
    const whole = (value, minimum) => Number.isSafeInteger(value) && value >= minimum;
    if (!whole(body.update_id, 0)) return bad;

    const callback = body.callback_query;
    const message = callback?.message ?? body.message;
    if (!message || typeof message !== 'object' || Array.isArray(message) || (callback && body.message)) return bad;
    const from = callback ? callback.from : message.from;
    const chat = message.chat;
    if (!whole(from?.id, 1) || typeof chat?.type !== 'string' || !Number.isSafeInteger(chat.id)) return bad;
    const update = {
        update_id: body.update_id,
        sender_id: from.id,
        chat_id: chat.type === 'private' ? chat.id : from.id,
        kind: 'unsupported',
        value: null,
        callback_id: null,
    };
    if (chat.type !== 'private' || from.is_bot === true) {
        update.kind = 'ignore';
    } else if (!whole(chat.id, 1)) {
        return bad;
    } else if (callback) {
        if (typeof callback.id !== 'string' || !callback.id || callback.id.length > 128
            || typeof callback.data !== 'string' || callback.data.length > 64) return bad;
        update.kind = 'callback';
        update.callback_id = callback.id;
        update.value = callback.data;
    } else if (message.contact && typeof message.contact === 'object') {
        update.kind = 'contact';
        update.value = JSON.stringify({
            phone: typeof message.contact.phone_number === 'string' ? message.contact.phone_number.slice(0, 65) : '',
            owner: whole(message.contact.user_id, 1) ? message.contact.user_id : null,
        });
    } else if (typeof message.text === 'string') {
        const text = message.text.trim();
        if (text.length > 4096) return bad;
        const command = /^\/(start|help|cancel)(?:@[a-z0-9_]+)?(?:\s|$)/i.exec(text);
        if (command) update.kind = command[1].toLowerCase();
        else if (text && !text.startsWith('/')) {
            update.kind = 'text';
            update.value = text;
        }
    }
    return { status: 'valid', update };
}

export function receiptHttpStatus(result) {
    if (result?.status === 'received' || result?.status === 'duplicate') return 200;
    if (result?.status === 'conflict') return 409;
    if (result?.status === 'invalid') return 400;
    return 503;
}

export function telegramDeliveryOutcome(response, delivery) {
    const result = { id: delivery.id, lease: delivery.lease, outcome: 'uncertain' };
    if (response?.ok === true && Number.isSafeInteger(response.result?.message_id)
        && response.result.message_id > 0) {
        return { ...result, outcome: 'sent', message_id: response.result.message_id };
    }
    const description = typeof response?.error === 'string' ? response.error : '';
    const confirmedRateLimit = /^Too Many Requests: retry after ([1-9][0-9]*)$/i.exec(description);
    if ((response?.ok === false && response.error_code === 429) || confirmedRateLimit) {
        const delay = confirmedRateLimit ? Number(confirmedRateLimit[1]) : response.parameters?.retry_after;
        if (typeof delay === 'number' && delay > 2147483647) return { ...result, outcome: 'failed' };
        return { ...result, outcome: 'retry', retry_after: Number.isSafeInteger(delay) && delay > 0 ? delay : 30 };
    }
    if ((response?.ok === false && [400, 401, 403].includes(response.error_code))
        || /^Forbidden: bot was blocked by the user$/i.test(description)) {
        result.outcome = 'failed';
    }
    return result;
}

export function telegramInlineKeyboard(rows) {
    return {
        rows: rows.map((buttons) => ({
            row: { buttons: buttons.map(({ text, callback_data }) => ({ text, additionalFields: { callback_data } })) },
        })),
    };
}
