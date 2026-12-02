-- TASK 22K-A. This migration does not enable or configure the assistant.
-- The bridge, booking processor and released Telegram worker keep their contracts.
alter table dental_clinic.telegram_outbox add column assistant_generation uuid;

create function dental_clinic.assistant_question(p_text text) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
    admitted jsonb := dental_clinic.assistant_admit(p_text);
    normalized text := translate(regexp_replace(lower(p_text), '[ًٌٍَُِّْـ]', '', 'g'), 'أإآىة', 'ااايه');
begin
    if normalized ~ 'مش (قادر|عارف) اتنفس' then
        return '{"guard":"urgent"}';
    end if;
    if admitted->>'guard' in ('urgent','medical','boundary') then return admitted; end if;
    if admitted->'types' ? 'booking' or normalized ~
        '(احجز|حجز|الغا|معادي|حجوزاتي|مواعيدي|(موعد|معاد|ميعاد|مواعيد).*متاح|متاح.*(موعد|معاد|ميعاد|مواعيد|بكره|غدا|اليوم|النهارده)|(فيه|في|اقرب) (موعد|معاد|ميعاد|مواعيد)|امتي.*(كشف|فحص)|معاد.*(كشف|فحص))'
    then return '{"guard":"booking"}'; end if;
    return admitted;
end
$$;

create function dental_clinic.assistant_help_buttons(p_buttons jsonb) returns jsonb
language sql immutable set search_path = '' as $$
    -- Widen the third FAQ row; the 22J sender supports 22211.
    select jsonb_set(p_buttons, '{2}', (p_buttons->2) ||
        jsonb_build_array(dental_clinic.telegram_button('💬 بدء محادثة مع المساعد','admin_assistant')))
$$;

create or replace function dental_clinic.telegram_process_one(p_config dental_clinic.telegram_settings)
returns text language plpgsql set search_path = '' as $$
declare
    cfg dental_clinic.assistant_settings%rowtype;
    r dental_clinic.telegram_receipts%rowtype;
    mode dental_clinic.assistant_sessions%rowtype;
    now_at timestamptz := clock_timestamp();
    chat bigint;
    kind text;
    input text;
    admitted jsonb;
    reply text;
    result text;
    resume_offer text;
    reply_generation uuid;
    exit_button constant jsonb := '[[{"text":"إنهاء المحادثة","callback_data":"assistant_exit"}]]';
    buttons jsonb := '[]';
begin
    select * into cfg from dental_clinic.assistant_settings where integration_id=p_config.integration_id and enabled;
    if not found and not exists (select 1 from dental_clinic.assistant_sessions
        where integration_id=p_config.integration_id) then
        return dental_clinic.telegram_process_booking(p_config);
    end if;
    select q.* into r from dental_clinic.telegram_receipts q
    where q.integration_id=p_config.integration_id and q.state='pending' and q.retry_at<=now_at and not exists (
        select 1 from dental_clinic.telegram_receipts prior where prior.integration_id=q.integration_id
            and prior.sender_id=q.sender_id and prior.state='pending' and prior.ordinal<q.ordinal)
    order by q.ordinal limit 1 for update;
    if not found then return 'idle'; end if;
    chat := (r.update_data->>'chat_id')::bigint;
    kind := r.update_data->>'kind';
    input := r.update_data->>'value';
    if kind = 'ignore' or chat <> r.sender_id then return dental_clinic.telegram_process_booking(p_config); end if;
    select * into mode from dental_clinic.assistant_sessions
        where integration_id=r.integration_id and sender_id=r.sender_id for update;

    select offer_key into resume_offer from dental_clinic.telegram_sessions
        where integration_id=r.integration_id and sender_id=r.sender_id and expires_at>now_at;

    if cfg.enabled and kind='callback' and input='admin_assistant' then
        perform dental_clinic.assistant_close(r.integration_id,r.sender_id);
        insert into dental_clinic.assistant_sessions(integration_id,sender_id,expires_at)
            values (r.integration_id,r.sender_id,now_at+make_interval(secs=>p_config.session_ttl_seconds))
            returning generation into reply_generation;
        reply := 'اسأل عن معلومات العيادة أو الخدمات. اختار إنهاء المحادثة للرجوع للأسئلة السريعة.';
        buttons := exit_button;
    elsif (kind='callback' and input='assistant_exit') or
        (mode.generation is not null and (kind in ('start','cancel') or
            (kind='callback' and input in ('start','cancel')) or
            ((not coalesce(cfg.enabled,false) or mode.expires_at<=now_at) and kind in ('text','unsupported','contact')))) then
        perform dental_clinic.assistant_close(r.integration_id,r.sender_id);
        reply := 'المحادثة منتهية. تقدر تستخدم الأسئلة السريعة أو تكمل خطواتك السابقة.';
        select h.buttons into buttons from dental_clinic.telegram_ui_help('help',resume_offer) h;
        if cfg.enabled then buttons := dental_clinic.assistant_help_buttons(buttons); end if;
    elsif cfg.enabled and mode.generation is not null and mode.expires_at>now_at
        and kind in ('text','unsupported','contact') then
        reply_generation := mode.generation;
        buttons := exit_button;
        admitted := case when kind='text' and length(input)<=cfg.input_limit
            then dental_clinic.assistant_question(input) else '{"guard":"clarify"}'::jsonb end;
        case admitted->>'guard'
            when 'urgent' then reply := cfg.urgent_text;
            when 'medical' then reply := cfg.medical_text;
            when 'boundary' then reply := 'المساعد يقدر يجاوب عن المعلومات العامة للعيادة فقط.';
            when 'booking' then
                reply := 'استخدم خطوات الحجز لمعرفة المواعيد المتاحة أو مراجعة حجوزاتك.';
                if resume_offer is not null then
                    buttons := buttons || jsonb_build_array(jsonb_build_array(
                        dental_clinic.telegram_button('رجوع لاختيار الموعد','resume:' || resume_offer)));
                else
                    buttons := buttons || '[[{"text":"حجز كشف","callback_data":"exam"}],[{"text":"طلب جلسة علاج","callback_data":"treatment"}],[{"text":"حجوزاتي وطلباتي","callback_data":"bookings"}]]'::jsonb;
                end if;
            when 'clarify' then reply := 'ممكن توضح سؤالك عن العيادة أو تذكر اسم الخدمة؟';
            else
                -- Serialize the minute-budget check, without waiting on inference.
                if not pg_try_advisory_xact_lock(hashtextextended('clinic.assistant.admit',0)) or
                    (select count(*) from dental_clinic.assistant_jobs j where j.created_at>now_at-interval '1 minute') >=
                        (select min(global_per_minute) from dental_clinic.assistant_settings where enabled) or
                    (select count(*) from dental_clinic.assistant_jobs j join dental_clinic.telegram_receipts q
                        using (integration_id,update_id) where q.integration_id=r.integration_id and q.sender_id=r.sender_id
                        and j.created_at>now_at-interval '1 minute') >= cfg.identity_per_minute or exists (
                            select 1 from dental_clinic.assistant_jobs j where j.integration_id=r.integration_id
                            and j.generation=mode.generation and j.state in ('queued','leased')) then
                    reply := 'في طلب قيد المعالجة أو وصلت للحد المؤقت. جرّب بعد شوية.';
                else
                    insert into dental_clinic.assistant_jobs(integration_id,update_id,generation,question,deadline)
                        values (r.integration_id,r.update_id,mode.generation,admitted,now_at+make_interval(secs=>cfg.job_seconds))
                        on conflict do nothing;
                end if;
        end case;
    else
        result := dental_clinic.telegram_process_booking(p_config);
        -- A prior delayed receipt may become eligible during delegation.
        -- Apply assistant changes only to the receipt actually processed.
        if exists (select 1 from dental_clinic.telegram_receipts processed
            where (processed.integration_id,processed.update_id)=(r.integration_id,r.update_id)
                and processed.state='processed') then
            if mode.generation is not null then perform dental_clinic.assistant_close(r.integration_id,r.sender_id); end if;
            if cfg.enabled and (kind='help' or (kind='callback' and input='help')) then
                update dental_clinic.telegram_outbox o set
                    keyboard=dental_clinic.assistant_help_buttons(o.keyboard),
                    message_text=replace(o.message_text,
                        'المحادثة الذكية هتكون متاحة قريبًا. تقدر تستخدم الأسئلة السريعة حاليًا.',
                        'استخدم الأسئلة السريعة أو اختار بدء محادثة مع المساعد.')
                where (o.integration_id,o.update_id)=(r.integration_id,r.update_id)
                    and o.keyboard #>> '{2,0,callback_data}'='faq_manage';
            end if;
        end if;
        return result;
    end if;

    if reply is not null then
        insert into dental_clinic.telegram_outbox(integration_id,update_id,chat_id,answer_id,message_text,keyboard,assistant_generation)
            values (r.integration_id,r.update_id,chat,r.update_data->>'callback_id',dental_clinic.telegram_escape(reply),buttons,reply_generation);
    end if;
    update dental_clinic.telegram_receipts set state='processed',update_data=null,failure_sqlstate=null
        where (integration_id,update_id)=(r.integration_id,r.update_id);
    return 'processed';
end
$$;

create or replace function dental_clinic.telegram_work(p_config dental_clinic.telegram_settings)
returns jsonb language plpgsql set search_path = '' as $$
declare
    result jsonb;
    delivery_id bigint;
begin
    if not pg_try_advisory_xact_lock(hashtextextended('clinic.telegram:' || p_config.integration_id,0)) then
        return '{"status":"busy"}';
    end if;
    -- The legacy worker claims under the same transaction lock. If the reply
    -- has gone stale, revoke that claim before it can be observed by n8n.
    result := dental_clinic.telegram_work_booking(p_config);
    delivery_id := (result #>> '{delivery,id}')::bigint;
    update dental_clinic.telegram_outbox o set state='failed',lease_until=null,message_text=null,answer_id=null,keyboard='[]'::jsonb
    from dental_clinic.telegram_receipts r
    left join dental_clinic.assistant_jobs j using (integration_id,update_id)
    where o.integration_id=p_config.integration_id and (o.integration_id,o.update_id)=(r.integration_id,r.update_id)
        and (o.state='pending' or o.id=delivery_id)
        and coalesce(o.assistant_generation,j.generation) is not null and (not exists (
            select 1 from dental_clinic.assistant_sessions s join dental_clinic.assistant_settings a using (integration_id)
            where s.integration_id=r.integration_id and s.sender_id=r.sender_id
                and s.generation=coalesce(o.assistant_generation,j.generation)
                and s.expires_at>clock_timestamp() and a.enabled) or
            (j.knowledge_version is not null and j.knowledge_version is distinct from
                (select version from dental_clinic.admin_knowledge where singleton)));
    if delivery_id is not null and exists (select 1 from dental_clinic.telegram_outbox where id=delivery_id and state='failed') then
        return result - 'delivery';
    end if;
    return result;
end
$$;

revoke all on function dental_clinic.assistant_question(text), dental_clinic.assistant_help_buttons(jsonb)
    from public, anon, authenticated, service_role, clinic_telegram_worker, clinic_assistant_worker;
