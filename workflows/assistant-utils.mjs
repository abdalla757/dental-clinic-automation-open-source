export const assistantSystemPrompt = [
    'Interpret Arabic administrative questions for a dental clinic, including Egyptian Arabic.',
    'Select only catalog references matching the requested administrative topics and subjects.',
    'Select every requested topic and subject. A reference ID does not contain the clinic value.',
    'If the question is unclear or facts are missing, select fallback. Never infer clinic facts.',
    'Do not handle medical questions, booking actions or private records. Return the requested JSON object only.',
].join(' ');

export const assistantOutputSchema = {
    type: 'object', additionalProperties: false, required: ['category', 'template_id', 'ref_ids'],
    properties: {
        category: { type: 'string', enum: ['answer', 'fallback'] },
        template_id: { type: 'string', enum: ['facts', 'clarify', 'reception'] },
        ref_ids: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string' } },
    },
};

export function buildAssistantContext(question, knowledge) {
    const serviceWords = {
        exam: /كشف|فحص/, cleaning: /تنظيف|جير/, filling: /حشو/, extraction: /خلع/,
        root_canal: /عصب|جذور/,
    };
    const typeWords = {
        price: /بكام|سعر|تكلفه/, duration: /مده|بياخد|ياخد|يستغرق|يستمر|دقائق|قد ايه/,
        service: /خدم|متاح|متوفر|بتعملوا|بتقدموا/,
    };
    const hours = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'holiday'];
    const services = Object.keys(serviceWords);
    const allowed = {
        price: services, duration: services, service: services, hours: [...hours, 'regular'],
        contact: ['reception'], booking: ['exam', 'treatment'],
        faq: ['parking', 'insurance', 'accessibility'], address: ['clinic'], name: ['clinic'], timezone: ['clinic'],
    };
    if (typeof question?.query !== 'string' || !question.query.trim() || question.query.length > 512 ||
        !/^[ء-ي ]+$/.test(question.query) || !Array.isArray(question.types) || !question.types.length ||
        question.types.some((type) => typeof type !== 'string' || !Object.hasOwn(allowed, type)) ||
        new Set(question.types).size !== question.types.length || !Array.isArray(question.subjects) ||
        question.subjects.some((subject) => typeof subject !== 'string' ||
            !Object.values(allowed).some((subjects) => subjects.includes(subject)))) return { status: 'fallback' };
    const subjects = question.subjects;
    const facts = Array.isArray(knowledge?.facts) ? knowledge.facts.filter((fact) =>
        fact && typeof fact.type === 'string' && Object.hasOwn(allowed, fact.type) &&
        allowed[fact.type].includes(fact.subject) && fact.id === `${fact.type}.${fact.subject}`) : [];
    const serviceSubjects = subjects.filter((subject) => subject in serviceWords);
    const serviceTypes = question.types.filter((type) => type in typeWords);
    const expected = [];
    for (const type of question.types) {
        let relevant;
        switch (type) {
        case 'price': case 'duration': case 'service':
            relevant = serviceSubjects;
            if (serviceTypes.length > 1 && serviceSubjects.length > 1) {
                // Tie each requested fact to its own clause. Ambiguous mixes ask for clarification.
                const clauses = question.query.split(/ (?:و|وكمان|كمان) /);
                const matching = clauses.filter((clause) => typeWords[type].test(clause));
                if (!matching.length || matching.some((clause) => !serviceSubjects.some((subject) => serviceWords[subject].test(clause)))) {
                    return { status: 'clarify' };
                }
                relevant = serviceSubjects.filter((subject) => matching.some((clause) => serviceWords[subject].test(clause)));
            }
            if (!relevant.length && type === 'service') relevant = facts.filter((fact) => fact.type === type).map((fact) => fact.subject);
            break;
        case 'hours':
            relevant = subjects.filter((subject) => hours.includes(subject));
            if (!relevant.length) relevant = ['regular'];
            break;
        case 'contact': relevant = ['reception']; break;
        case 'booking': relevant = subjects.filter((subject) => ['exam', 'treatment'].includes(subject)); break;
        case 'faq': relevant = subjects.filter((subject) => ['parking', 'insurance', 'accessibility'].includes(subject)); break;
        case 'address': case 'name': case 'timezone': relevant = ['clinic']; break;
        default: return { status: 'fallback' };
        }
        if (!relevant.length) return { status: 'clarify' };
        for (const subject of relevant) expected.push(`${type}.${subject}`);
    }
    if (!knowledge?.version || !expected.length || expected.length > 8 ||
        expected.some((id) => !facts.some((fact) => fact.id === id && `${fact.type}.${fact.subject}` === id))) {
        return { status: 'fallback' };
    }
    // Send canonical topic/subject pairs, even when admission received otherwise safe text.
    // The provider sees neither that wording nor the locally rendered values.
    const requested = expected.map((id) => {
        const [type, subject] = id.split('.');
        return { type, subject };
    });
    const references = facts.filter((fact) => question.types.includes(fact.type))
        .map(({ id, type, subject }) => ({ id, type, subject }));
    const prompt = JSON.stringify({ requested, references });
    // Conservative bound alongside the database's character and vocabulary limits.
    if (encodeURIComponent(prompt).replace(/%[0-9A-F]{2}/g, 'x').length > 1600) return { status: 'fallback' };
    return { status: 'ready', version: knowledge.version, expected, facts, prompt };
}

export function validateAssistantAnswer(output, context) {
    const serviceNames = {
        exam: 'الكشف', cleaning: 'تنظيف الأسنان', filling: 'الحشو',
        extraction: 'الخلع', root_canal: 'علاج العصب',
    };
    const dayNames = {
        sunday: 'الأحد', monday: 'الاثنين', tuesday: 'الثلاثاء', wednesday: 'الأربعاء',
        thursday: 'الخميس', friday: 'الجمعة', saturday: 'السبت', regular: 'المواعيد المعتادة', holiday: 'العطلات',
    };
    if (!output || typeof output !== 'object' || Array.isArray(output) ||
        Object.keys(output).sort().join(',') !== 'category,ref_ids,template_id' || !Array.isArray(output.ref_ids) ||
        !context.version || context.status !== 'ready') return { outcome: 'fallback' };
    if (output.category === 'fallback' && output.ref_ids.length === 0) {
        return { outcome: output.template_id === 'clarify' ? 'clarify' : 'fallback' };
    }
    const ids = new Set(output.ref_ids);
    if (output.category !== 'answer' || output.template_id !== 'facts' || ids.size !== output.ref_ids.length ||
        ids.size !== context.expected.length || context.expected.some((id) => !ids.has(id))) return { outcome: 'fallback' };

    const lines = [];
    for (const id of context.expected) {
        const fact = context.facts.find((item) => item.id === id);
        if (!fact || fact.id !== `${fact.type}.${fact.subject}`) return { outcome: 'fallback' };
        const { type, subject, value } = fact;
        const service = serviceNames[subject];
        const day = dayNames[subject];
        const validText = typeof value === 'string' && value.trim().length > 0 && value.length <= 240;
        switch (type) {
        case 'price':
            if (!service || !Number.isSafeInteger(value?.minor) || value.minor < 0 || value.currency !== 'EGP') return { outcome: 'fallback' };
            lines.push(`سعر ${service}: ${(value.minor / 100).toFixed(value.minor % 100 ? 2 : 0)} جنيه مصري.`);
            break;
        case 'duration':
            if (!service || !Number.isInteger(value) || value < 1 || value > 999) return { outcome: 'fallback' };
            lines.push(`مدة ${service}: ${value} دقيقة.`);
            break;
        case 'hours': {
            const time = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
            if (!day || (value !== false && (!time.test(value?.opens) || !time.test(value?.closes) || value.opens >= value.closes))) {
                return { outcome: 'fallback' };
            }
            lines.push(value === false ? `${day}: العيادة مغلقة.` : `${day}: من ${value.opens} إلى ${value.closes} بتوقيت العيادة.`);
            break;
        }
        case 'service':
            if (!service || value !== true) return { outcome: 'fallback' };
            lines.push(`من خدمات العيادة: ${service}.`);
            break;
        case 'contact':
            if (!validText || !/^\+?[0-9][0-9 -]{5,23}$/.test(value)) return { outcome: 'fallback' };
            lines.push(`رقم الاستقبال: ${value}`);
            break;
        case 'name': case 'address': case 'timezone': case 'booking': case 'faq':
            if (!validText) return { outcome: 'fallback' };
            lines.push(value);
            break;
        default: return { outcome: 'fallback' };
        }
    }
    return { outcome: 'answer', version: context.version, reply: lines.join('\n') };
}

export function assistantFailure(error) {
    const status = error?.statusCode ?? error?.httpCode ?? error?.status ??
        error?.response?.status ?? error?.cause?.statusCode ?? error?.cause?.httpCode ?? error?.cause?.status;
    if (status != null) return Number(status) === 429 ? 'retry' : 'fallback';
    // n8n's native OpenRouter handler can emit only the fixed rate-limit label.
    // An arbitrary provider message or an ambiguous timeout cannot schedule a retry.
    const message = typeof error === 'string' ? error : error?.message;
    if (typeof message !== 'string') return 'fallback';
    const label = message.trim();
    return label === 'OpenAI: Rate limit reached' || label === 'The service is receiving too many requests from you' ||
        /^429(?:[: ]|$)/.test(label) ? 'retry' : 'fallback';
}
