-- Phase 2 Telegram transport. Deploy only to an approved environment.
create role clinic_telegram_worker nologin noinherit;
grant usage on schema dental_clinic to clinic_telegram_worker;

create table dental_clinic.telegram_settings (
    integration_id uuid primary key references dental_clinic.telegram_integrations(user_id),
    database_login name not null unique,
    exam_service_id uuid not null references public.clinic_services(id),
    session_ttl_seconds integer not null check (session_ttl_seconds > 0),
    slot_step_minutes integer not null check (slot_step_minutes between 1 and 1440)
);
create table dental_clinic.telegram_receipts (
    integration_id uuid not null references dental_clinic.telegram_integrations(user_id),
    update_id bigint not null check (update_id >= 0),
    ordinal bigint generated always as identity,
    action_key uuid not null default gen_random_uuid() unique,
    sender_id bigint not null check (sender_id > 0),
    fingerprint bytea not null,
    update_data jsonb,
    state text not null default 'pending' check (state in ('pending','processed','failed')),
    attempts integer not null default 0 check (attempts >= 0),
    retry_at timestamptz not null default clock_timestamp(),
    failure_sqlstate text,
    primary key (integration_id, update_id),
    check ((state = 'pending') = (update_data is not null))
);
create index clinic_telegram_pending_receipts
    on dental_clinic.telegram_receipts (integration_id, ordinal) where state = 'pending';

create table dental_clinic.telegram_sessions (
    integration_id uuid not null references dental_clinic.telegram_integrations(user_id),
    sender_id bigint not null,
    stage text not null check (stage in ('name','day','slot','confirm')),
    expires_at timestamptz not null,
    offer_key text,
    offered_slots timestamptz[],
    page integer,
    selected_index integer,
    primary key (integration_id,sender_id),
    check ((stage in ('slot','confirm') and offer_key is not null and offered_slots is not null and page is not null and page >= 0)
        or (stage in ('name','day') and offer_key is null and offered_slots is null and page is null)),
    check ((stage = 'confirm' and selected_index is not null and selected_index between 1 and cardinality(offered_slots))
        or (stage <> 'confirm' and selected_index is null))
);
create index clinic_telegram_session_expiry on dental_clinic.telegram_sessions (integration_id, expires_at);

create table dental_clinic.telegram_outbox (
    id bigint generated always as identity primary key,
    integration_id uuid not null,
    update_id bigint not null,
    chat_id bigint not null check (chat_id > 0),
    answer_id text,
    message_text text,
    keyboard jsonb not null,
    booking_notification_id uuid unique references public.clinic_notifications(id),
    state text not null default 'pending' check (state in ('pending','sending','sent','failed','uncertain')),
    next_attempt_at timestamptz not null default clock_timestamp(),
    lease_id uuid,
    lease_until timestamptz,
    attempts integer not null default 0 check (attempts >= 0),
    telegram_message_id bigint,
    unique (integration_id, update_id),
    foreign key (integration_id, update_id) references dental_clinic.telegram_receipts(integration_id,update_id),
    check ((state = 'sending') = (lease_until is not null)),
    check ((state in ('pending','sending')) = (message_text is not null)),
    check (jsonb_typeof(keyboard) = 'array' and jsonb_array_length(keyboard) in (0,3))
);
create index clinic_telegram_pending_outbox
    on dental_clinic.telegram_outbox (integration_id, id) where state in ('pending','sending');

do $policies$
declare
    rel text;
begin
    foreach rel in array array['telegram_settings','telegram_receipts','telegram_sessions','telegram_outbox'] loop
        execute format('alter table dental_clinic.%I enable row level security', rel);
        execute format('revoke all on dental_clinic.%I from public, anon, authenticated, service_role, clinic_telegram_worker', rel);
    end loop;
end
$policies$;

create function dental_clinic.telegram_receive(p_integration uuid, p_update jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
    update_no bigint;
    sender bigint;
    chat bigint;
    normalized jsonb;
    digest bytea;
    saved_digest bytea;
begin
    if jsonb_typeof(p_update) is distinct from 'object'
        or coalesce(p_update->>'kind', '') not in ('start','help','cancel','text','callback','unsupported','ignore')
        or coalesce(p_update->>'update_id', '') !~ '^[0-9]{1,16}$'
        or coalesce(p_update->>'sender_id', '') !~ '^[1-9][0-9]{0,15}$'
        or coalesce(p_update->>'chat_id', '') !~ '^[1-9][0-9]{0,15}$'
        or length(coalesce(p_update->>'value', '')) > 4096
        or length(coalesce(p_update->>'callback_id', '')) > 128
        or (p_update->>'kind' = 'callback' and (
            nullif(p_update->>'callback_id','') is null or length(coalesce(p_update->>'value','')) > 64
        ))
    then
        return jsonb_build_object('status', 'invalid');
    end if;
    update_no := (p_update->>'update_id')::bigint;
    sender := (p_update->>'sender_id')::bigint;
    chat := (p_update->>'chat_id')::bigint;
    normalized := jsonb_build_object('chat_id', chat, 'kind', p_update->>'kind',
        'value', p_update->>'value', 'callback_id', p_update->>'callback_id', 'sender_id', sender);
    digest := sha256(convert_to(normalized::text,'UTF8'));
    insert into dental_clinic.telegram_receipts(integration_id, update_id, sender_id, fingerprint, update_data)
        values (p_integration, update_no, sender, digest, normalized)
        on conflict (integration_id, update_id) do nothing;
    if found then
        return jsonb_build_object('status','received');
    end if;
    select fingerprint into strict saved_digest from dental_clinic.telegram_receipts
        where integration_id = p_integration and update_id = update_no;
    return jsonb_build_object('status', case when saved_digest = digest then 'duplicate' else 'conflict' end);
end
$$;

create function dental_clinic.telegram_slot_keyboard(
    p_slots timestamptz[], p_page integer, p_offer text, p_timezone text
) returns jsonb language sql stable set search_path = '' as $$
    with positions as (
        select 1 + p_page * 2 as first,
               2 + p_page * 2 as second,
               cardinality(p_slots) as total
    )
    select jsonb_build_array(
        jsonb_build_array(jsonb_build_object(
            'text',to_char(p_slots[first] at time zone p_timezone,'HH24:MI'),
            'callback_data','slot:' || p_offer || ':' || first)),
        jsonb_build_array(case when second <= total then jsonb_build_object(
            'text',to_char(p_slots[second] at time zone p_timezone,'HH24:MI'),
            'callback_data','slot:' || p_offer || ':' || second)
            when p_page > 0 then jsonb_build_object('text','مواعيد سابقة',
                'callback_data','page:' || p_offer || ':' || (p_page - 1))
            else jsonb_build_object('text','القائمة الرئيسية','callback_data','start') end),
        jsonb_build_array(case when second < total then jsonb_build_object('text','مواعيد أخرى',
            'callback_data','page:' || p_offer || ':' || (p_page + 1))
            else jsonb_build_object('text','تغيير التاريخ','callback_data','exam') end))
    from positions
$$;

create function dental_clinic.telegram_process_one(p_config dental_clinic.telegram_settings)
returns text language plpgsql set search_path = '' as $$
declare
    receipt dental_clinic.telegram_receipts%rowtype;
    current_session dental_clinic.telegram_sessions%rowtype;
    at_time timestamptz := clock_timestamp();
    patient uuid;
    appointment uuid;
    notification uuid;
    chat bigint;
    action text;
    value text;
    answer_id text;
    reply text;
    next_stage text;
    timezone text;
    day date;
    expired boolean;
    slots timestamptz[];
    offer text;
    page integer;
    target_index integer;
    selected_index integer;
    selection text[];
    keyboard jsonb := '[]'::jsonb;
    menu constant jsonb := '[[{"text":"حجز كشف","callback_data":"exam"}],[{"text":"مساعدة","callback_data":"help"}],[{"text":"إنهاء الخطوات","callback_data":"cancel"}]]';
begin
    select * into receipt from dental_clinic.telegram_receipts r
        where r.integration_id = p_config.integration_id and r.state = 'pending' and r.retry_at <= at_time
          and not exists (
              select 1 from dental_clinic.telegram_receipts prior
              where prior.integration_id = r.integration_id and prior.sender_id = r.sender_id
                and prior.state = 'pending' and prior.ordinal < r.ordinal
          )
        order by r.ordinal limit 1 for update;
    if not found then return 'idle'; end if;

    begin
        chat := (receipt.update_data->>'chat_id')::bigint;
        action := receipt.update_data->>'kind';
        value := receipt.update_data->>'value';
        answer_id := receipt.update_data->>'callback_id';
        if action = 'callback' and value in ('start','help','cancel') then action := value; end if;

        if action <> 'ignore' then
            select cs.timezone into timezone from public.clinic_settings cs where singleton;
            if timezone is null then
                raise exception using errcode = '55000', message = 'clinic_settings_required';
            end if;
            select patient_id into patient from dental_clinic.telegram_identities
                where integration_id = p_config.integration_id and telegram_user_id = receipt.sender_id;
            select * into current_session from dental_clinic.telegram_sessions
                where integration_id = p_config.integration_id and sender_id = receipt.sender_id;
            expired := coalesce(current_session.expires_at <= at_time, false);

            if action = 'start' then
                if patient is null then
                    next_stage := 'name';
                    reply := 'أهلًا بك. اكتب اسمك عشان نقدر نحجز لك كشف.';
                else
                    reply := 'أهلًا بك. اضغط «حجز كشف» للبدء.';
                    keyboard := menu;
                end if;
            elsif action = 'help' then
                reply := 'ابدأ بـ /start لحجز كشف. استخدم /cancel لإنهاء خطوات الحجز الحالية. إلغاء الخطوات لا يلغي موعدًا مؤكدًا.';
                if not expired then
                    next_stage := current_session.stage;
                    offer := current_session.offer_key;
                    slots := current_session.offered_slots;
                    page := current_session.page;
                end if;
            elsif action = 'cancel' then
                reply := 'تم إنهاء خطوات الحجز الحالية. أي موعد مؤكد يظل كما هو.';
                if patient is not null then keyboard := menu; end if;
            elsif expired then
                reply := 'انتهت جلسة الحجز. ابدأ من جديد باستخدام /start.';
            elsif action = 'callback' and value = 'exam' then
                if patient is null then
                    next_stage := 'name';
                    reply := 'قبل الحجز، اكتب اسمك.';
                else
                    next_stage := 'day';
                    reply := 'اكتب تاريخ الكشف المطلوب بصيغة YYYY-MM-DD، مثال: ' ||
                        to_char((at_time at time zone timezone)::date + 1,'YYYY-MM-DD') || '.';
                end if;
            elsif current_session.stage = 'name' and action = 'text' then
                if length(btrim(coalesce(value, ''))) between 1 and 120 then
                    perform public.clinic_register_patient(receipt.action_key, btrim(value),
                        p_telegram_user_id => receipt.sender_id);
                    reply := 'تم تسجيلك. اضغط «حجز كشف» للبدء.';
                    keyboard := menu;
                else
                    reply := 'اكتب اسمًا صالحًا لإكمال التسجيل.';
                    next_stage := 'name';
                end if;
            elsif current_session.stage = 'day' and action = 'text' then
                next_stage := 'day';
                value := translate(value, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789');
                if coalesce(value, '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
                    begin
                        day := value::date;
                    exception when datetime_field_overflow or invalid_datetime_format then
                        day := null;
                    end;
                end if;
                if day is null or day < (at_time at time zone timezone)::date then
                    reply := 'التاريخ غير صالح. اكتب تاريخًا من اليوم فصاعدًا بصيغة YYYY-MM-DD.';
                else
                    select array_agg(candidate order by candidate) into slots
                        from public.clinic_available_slots(p_config.exam_service_id, day, p_config.slot_step_minutes) as candidate;
                    if slots is null then
                        reply := 'مفيش مواعيد كشف متاحة في اليوم ده. اكتب تاريخًا آخر.';
                    else
                        next_stage := 'slot';
                        offer := replace(receipt.action_key::text, '-', '');
                        page := 0;
                        keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                        reply := 'المواعيد المتاحة يوم ' || to_char(day,'YYYY-MM-DD') || ' بتوقيت العيادة. اختر ميعادًا.';
                    end if;
                end if;
            elsif current_session.stage is null and action = 'callback' and coalesce(value,'') ~ '^(slot|page|confirm):' then
                reply := 'جلسة الاختيار انتهت. ابدأ من جديد باستخدام /start.';
            elsif current_session.stage in ('slot','confirm') and action = 'callback' then
                selection := regexp_match(value, '^(slot|page|confirm):([0-9a-f]{32}):([0-9]{1,4})$');
                slots := current_session.offered_slots;
                offer := current_session.offer_key;
                page := current_session.page;
                next_stage := 'slot';
                target_index := selection[3]::integer;
                if selection[2] is distinct from offer then
                    reply := 'الاختيار ده قديم أو غير صالح. اختر من مواعيد الجلسة الحالية.';
                    keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                elsif selection[1] = 'page' and target_index >= 0 and target_index * 2 < cardinality(slots) then
                    page := target_index;
                    keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                    reply := 'مواعيد متاحة أخرى بتوقيت العيادة.';
                elsif selection[1] = 'slot' and target_index between 1 and cardinality(slots) then
                    next_stage := 'confirm';
                    selected_index := target_index;
                    reply := 'راجع الموعد المختار: ' ||
                        to_char(slots[target_index] at time zone timezone,'YYYY-MM-DD HH24:MI') ||
                        ' بتوقيت العيادة. اضغط للتأكيد.';
                    keyboard := jsonb_build_array(
                        jsonb_build_array(jsonb_build_object('text','تأكيد الحجز',
                            'callback_data','confirm:' || offer || ':' || target_index)),
                        jsonb_build_array(jsonb_build_object('text','اختيار موعد آخر',
                            'callback_data','page:' || offer || ':' || page)),
                        jsonb_build_array(jsonb_build_object('text','إنهاء الخطوات','callback_data','cancel')));
                elsif selection[1] = 'confirm' and current_session.stage = 'confirm'
                    and target_index = current_session.selected_index then
                    if slots[target_index] < at_time then
                        reply := 'الموعد ده فات. اكتب تاريخًا لعرض المواعيد المتاحة.';
                        next_stage := 'day';
                    else
                        begin
                            appointment := public.clinic_book_examination(receipt.action_key, p_config.exam_service_id,
                                slots[target_index], p_telegram_user_id => receipt.sender_id);
                            select id into strict notification from public.clinic_notifications
                                where appointment_id = appointment and integration_id = p_config.integration_id
                                and event = 'appointment_confirmed';
                            reply := 'تم تأكيد حجز الكشف يوم ' ||
                                to_char(slots[target_index] at time zone timezone,'YYYY-MM-DD HH24:MI') || ' بتوقيت العيادة.';
                            next_stage := null;
                        exception when exclusion_violation or invalid_parameter_value then
                            if sqlstate = '22023' and sqlerrm <> 'invalid_appointment_start' then raise; end if;
                            reply := 'الموعد ده لم يعد متاحًا. اكتب التاريخ مرة أخرى لاختيار موعد آخر.';
                            next_stage := 'day';
                        end;
                    end if;
                else
                    reply := 'الاختيار غير صالح. اختر موعدًا من الأزرار.';
                    keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                end if;
            else
                reply := 'الرسالة دي غير مدعومة. استخدم /start للبدء أو /help للمساعدة.';
                next_stage := current_session.stage;
                offer := current_session.offer_key;
                slots := current_session.offered_slots;
                page := current_session.page;
                selected_index := current_session.selected_index;
            end if;

            if next_stage is null then
                delete from dental_clinic.telegram_sessions
                    where integration_id = p_config.integration_id and sender_id = receipt.sender_id;
            elsif action <> 'help' and (action <> 'unsupported' or current_session.stage is distinct from next_stage) then
                insert into dental_clinic.telegram_sessions(integration_id,sender_id,stage,expires_at,offer_key,offered_slots,page,selected_index)
                    values (p_config.integration_id, receipt.sender_id, next_stage,
                        at_time + make_interval(secs => p_config.session_ttl_seconds),
                        case when next_stage in ('slot','confirm') then offer end,
                        case when next_stage in ('slot','confirm') then slots end,
                        case when next_stage in ('slot','confirm') then page end,
                        case when next_stage = 'confirm' then selected_index end)
                    on conflict (integration_id,sender_id) do update
                    set stage=excluded.stage, expires_at=excluded.expires_at,
                        offer_key=excluded.offer_key, offered_slots=excluded.offered_slots, page=excluded.page,
                        selected_index=excluded.selected_index;
            end if;

            insert into dental_clinic.telegram_outbox(integration_id,update_id,chat_id,answer_id,message_text,keyboard,booking_notification_id)
                values (p_config.integration_id,receipt.update_id,chat,answer_id,reply,keyboard,notification);
        end if;

        update dental_clinic.telegram_receipts set state='processed', update_data=null, failure_sqlstate=null
            where integration_id=p_config.integration_id and update_id=receipt.update_id;
        return 'processed';
    exception when others then
        -- The exception block rolls back all business effects before requeueing.
        update dental_clinic.telegram_receipts set
            attempts=attempts+1, retry_at=at_time+make_interval(secs => power(2, attempts+1)::integer),
            state=case when attempts+1 >= 5 then 'failed' else 'pending' end,
            update_data=case when attempts+1 >= 5 then null else update_data end,
            failure_sqlstate=sqlstate
        where integration_id=p_config.integration_id and update_id=receipt.update_id;
        return 'processing_failed';
    end;
end
$$;

create function dental_clinic.telegram_work(p_config dental_clinic.telegram_settings)
returns jsonb language plpgsql set search_path = '' as $$
declare
    processed text;
    delivery dental_clinic.telegram_outbox%rowtype;
    at_time timestamptz;
begin
    -- Serialize processing and claiming for the same bot without blocking ingress.
    if not pg_try_advisory_xact_lock(hashtextextended('clinic.telegram:' || p_config.integration_id,0)) then
        return jsonb_build_object('status','busy');
    end if;
    processed := dental_clinic.telegram_process_one(p_config);
    at_time := clock_timestamp();

    delete from dental_clinic.telegram_sessions where integration_id = p_config.integration_id
        and expires_at < at_time - interval '1 day';

    -- A timed-out lease could represent an already delivered message.
    update dental_clinic.telegram_outbox set state='uncertain', lease_until=null,
        message_text=null, answer_id=null, keyboard='[]'::jsonb
        where integration_id=p_config.integration_id and state='sending' and lease_until <= at_time;

    select * into delivery from dental_clinic.telegram_outbox o
        where o.integration_id=p_config.integration_id and o.state='pending' and o.next_attempt_at <= at_time
          and not exists (
              select 1 from dental_clinic.telegram_outbox prior
                where prior.integration_id=o.integration_id and prior.chat_id=o.chat_id
                  and prior.id < o.id and prior.state in ('pending','sending')
          )
        order by o.id limit 1 for update;
    if not found then return jsonb_build_object('status',processed); end if;
    update dental_clinic.telegram_outbox set state='sending', lease_id=gen_random_uuid(),
        lease_until=at_time+interval '2 minutes', attempts=attempts+1
        where id=delivery.id returning * into delivery;

    return jsonb_build_object('status',processed,'delivery',jsonb_build_object(
        'id',delivery.id::text,'lease',delivery.lease_id,'chat_id',delivery.chat_id::text,
        'answer_id',delivery.answer_id,'text',delivery.message_text,'keyboard',delivery.keyboard
    ));
end
$$;

create function dental_clinic.telegram_finish(p_integration uuid, p_result jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare
    delivery dental_clinic.telegram_outbox%rowtype;
    target bigint := (p_result->>'id')::bigint;
    lease uuid := (p_result->>'lease')::uuid;
    outcome text := p_result->>'outcome';
    telegram_id bigint := (p_result->>'message_id')::bigint;
    delay_seconds integer;
begin
    if outcome is null or outcome not in ('sent','retry','failed','uncertain')
        or (outcome='sent' and (telegram_id is null or telegram_id <= 0))
    then
        raise exception using errcode='22023', message='invalid_delivery_result';
    end if;
    select * into delivery from dental_clinic.telegram_outbox
        where id=target and integration_id=p_integration for update;
    if not found or delivery.lease_id is distinct from lease or lease is null then
        return jsonb_build_object('status','stale');
    end if;
    -- Accept a matching late success after a lease expires. An uncertain
    -- delivery is never automatically claimed for sending again.
    if delivery.state <> 'sending' and not (delivery.state='uncertain' and outcome='sent') then
        return jsonb_build_object('status',delivery.state);
    end if;
    if outcome='retry' and delivery.attempts >= 5 then outcome := 'failed'; end if;
    if outcome='retry' then
        delay_seconds := greatest(5, least(86400, coalesce((p_result->>'retry_after')::integer,30)));
    end if;
    if delivery.booking_notification_id is not null and outcome <> 'uncertain' then
        perform public.clinic_record_notification_outcome(lease, delivery.booking_notification_id,
            case when outcome='sent' then 'sent' else 'failed' end);
    end if;
    update dental_clinic.telegram_outbox set
        state=case when outcome='retry' then 'pending' else outcome end,
        lease_until=null,
        next_attempt_at=case when outcome='retry' then clock_timestamp()+make_interval(secs=>delay_seconds)
                             else next_attempt_at end,
        telegram_message_id=case when outcome='sent' then telegram_id end,
        message_text=case when outcome='retry' then message_text end,
        answer_id=case when outcome='retry' then answer_id end,
        keyboard=case when outcome='retry' then keyboard else '[]'::jsonb end
        where id=target;
    return jsonb_build_object('status',outcome);
end
$$;

-- Resolve the dedicated worker by its authenticated database session login.
-- Only that mapping supplies the subject for the existing Phase 1 routines.
create function dental_clinic.telegram_bridge(p_action text, p_payload jsonb)
returns jsonb language plpgsql security definer
set search_path = ''
as $$
declare
    settings dental_clinic.telegram_settings%rowtype;
    prior_claims text := current_setting('request.jwt.claims', true);
    result jsonb;
begin
    select s.* into settings from dental_clinic.telegram_settings s
        join dental_clinic.telegram_integrations i on i.user_id=s.integration_id and i.active
        where s.database_login=session_user;
    if not found then
        raise exception using errcode='42501', message='telegram_database_login_not_authorized';
    end if;

    -- Legacy claim settings take precedence in auth.uid(). Reject that context
    -- rather than use or change a subject supplied by the caller.
    if nullif(current_setting('request.jwt.claim.sub', true), '') is not null then
        raise exception using errcode='42501', message='unexpected_legacy_auth_context';
    end if;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', settings.integration_id)::text, true);
    if not dental_clinic.is_telegram() then
        raise exception using errcode='42501', message='telegram_integration_required';
    end if;
    case p_action
        when 'receive' then result := dental_clinic.telegram_receive(settings.integration_id,p_payload);
        when 'work' then result := dental_clinic.telegram_work(settings);
        when 'finish' then result := dental_clinic.telegram_finish(settings.integration_id,p_payload);
        else raise exception using errcode='22023', message='unsupported_telegram_operation';
    end case;
    perform set_config('request.jwt.claims', coalesce(prior_claims, ''), true);
    return result;
end
$$;

revoke all on function dental_clinic.telegram_receive(uuid,jsonb)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
revoke all on function dental_clinic.telegram_slot_keyboard(timestamptz[],integer,text,text)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
revoke all on function dental_clinic.telegram_process_one(dental_clinic.telegram_settings)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
revoke all on function dental_clinic.telegram_work(dental_clinic.telegram_settings)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
revoke all on function dental_clinic.telegram_finish(uuid,jsonb)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
revoke all on function dental_clinic.telegram_bridge(text,jsonb)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
grant execute on function dental_clinic.telegram_bridge(text,jsonb) to clinic_telegram_worker;
