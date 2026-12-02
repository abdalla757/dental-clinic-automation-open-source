alter table dental_clinic.telegram_settings
    add column exam_booking_horizon_days integer not null default 14
        check (exam_booking_horizon_days between 1 and 30);

-- Keep pre-migration day sessions readable so they can receive a fresh offer.
alter table dental_clinic.telegram_sessions
    drop constraint telegram_sessions_check,
    add constraint telegram_sessions_offer_by_stage check (
        (stage in ('day','slot','confirm') and offer_key is not null
            and offered_slots is not null and page is not null and page >= 0)
        or (stage in ('name','day') and offer_key is null and offered_slots is null and page is null)
    );

create function dental_clinic.telegram_date_keyboard(
    p_days timestamptz[], p_page integer, p_offer text
) returns jsonb language sql stable set search_path = '' as $$
    with positions as (
        select 1 + p_page * 2 as first,
               2 + p_page * 2 as second,
               cardinality(p_days) as total,
               (p_page + 1) % ((cardinality(p_days) + 1) / 2) as next_page
    )
    select jsonb_build_array(
        jsonb_build_array(jsonb_build_object(
            'text', to_char(p_days[first] at time zone 'UTC', 'YYYY-MM-DD'),
            'callback_data', 'date:' || p_offer || ':' || first)),
        jsonb_build_array(case when second <= total then jsonb_build_object(
            'text', to_char(p_days[second] at time zone 'UTC', 'YYYY-MM-DD'),
            'callback_data', 'date:' || p_offer || ':' || second)
            else jsonb_build_object('text', 'القائمة الرئيسية', 'callback_data', 'start') end),
        jsonb_build_array(case when total > 2 then jsonb_build_object(
            'text', case when next_page = 0 then 'الأيام الأولى' else 'أيام أخرى' end,
            'callback_data', 'date-page:' || p_offer || ':' || next_page)
            when total = 2 then jsonb_build_object('text', 'القائمة الرئيسية', 'callback_data', 'start')
            else jsonb_build_object('text', 'إنهاء الخطوات', 'callback_data', 'cancel') end))
    from positions
$$;
revoke all on function dental_clinic.telegram_date_keyboard(timestamptz[], integer, text)
    from public, anon, authenticated, service_role, clinic_telegram_worker;

create or replace function dental_clinic.telegram_process_one(p_config dental_clinic.telegram_settings)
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
    today date;
    show_dates boolean := false;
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
            today := (at_time at time zone timezone)::date;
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
                    show_dates := true;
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
            elsif current_session.stage = 'day' then
                next_stage := 'day';
                slots := current_session.offered_slots;
                offer := current_session.offer_key;
                page := current_session.page;
                if action = 'callback' then
                    selection := regexp_match(value, '^(date|date-page):([0-9a-f]{32}):([0-9]{1,2})$');
                end if;
                target_index := selection[3]::integer;
                if offer is null then
                    -- A session opened before the date-button migration has no date offer.
                    show_dates := true;
                elsif selection[2] = offer and selection[1] = 'date-page'
                    and cardinality(slots) > 2 and target_index = (page + 1) % ((cardinality(slots) + 1) / 2) then
                    page := target_index;
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                    reply := 'اختر تاريخ الكشف من الأزرار.';
                elsif selection[2] = offer and selection[1] = 'date'
                    and target_index between page * 2 + 1 and least(page * 2 + 2, cardinality(slots)) then
                    day := (slots[target_index] at time zone 'UTC')::date;
                    slots := null;
                    if day between today and today + (p_config.exam_booking_horizon_days - 1) then
                        select array_agg(candidate order by candidate) into slots
                        from public.clinic_available_slots(p_config.exam_service_id, day, p_config.slot_step_minutes) as candidate;
                    end if;
                    if slots is null then
                        reply := 'مفيش مواعيد كشف متاحة في اليوم ده.';
                        show_dates := true;
                    else
                        next_stage := 'slot';
                        offer := replace(receipt.action_key::text, '-', '');
                        page := 0;
                        keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                        reply := 'المواعيد المتاحة يوم ' || to_char(day,'YYYY-MM-DD') || ' بتوقيت العيادة. اختر ميعادًا.';
                    end if;
                else
                    reply := 'اختيار التاريخ غير صالح أو قديم. اختر من الأزرار الحالية.';
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                end if;
            elsif current_session.stage is null and action = 'callback'
                and coalesce(value,'') ~ '^(date|date-page|slot|page|confirm):' then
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
                        reply := 'الموعد ده فات.';
                        show_dates := true;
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
                            reply := 'الموعد ده لم يعد متاحًا.';
                            show_dates := true;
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

            if show_dates then
                -- UTC encodes the calendar date in the existing offer array without a DST shift.
                select array_agg((today + candidate.day_offset)::timestamp at time zone 'UTC'
                    order by candidate.day_offset) into slots
                from generate_series(0, p_config.exam_booking_horizon_days - 1) as candidate(day_offset)
                where exists (
                    select 1 from public.clinic_available_slots(
                        p_config.exam_service_id, today + candidate.day_offset, p_config.slot_step_minutes)
                );
                if slots is null then
                    next_stage := null;
                    keyboard := menu;
                    reply := concat_ws(' ', reply, 'مفيش مواعيد كشف متاحة خلال فترة الحجز الحالية.');
                else
                    next_stage := 'day';
                    offer := replace(receipt.action_key::text, '-', '');
                    page := 0;
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                    reply := concat_ws(' ', reply, 'اختر تاريخ الكشف من الأزرار.');
                end if;
            end if;

            if next_stage is null then
                delete from dental_clinic.telegram_sessions
                    where integration_id = p_config.integration_id and sender_id = receipt.sender_id;
            elsif action <> 'help'
                and (action <> 'unsupported' or show_dates or current_session.stage is distinct from next_stage) then
                insert into dental_clinic.telegram_sessions(integration_id,sender_id,stage,expires_at,offer_key,offered_slots,page,selected_index)
                    values (p_config.integration_id, receipt.sender_id, next_stage,
                        at_time + make_interval(secs => p_config.session_ttl_seconds),
                        case when next_stage in ('day','slot','confirm') then offer end,
                        case when next_stage in ('day','slot','confirm') then slots end,
                        case when next_stage in ('day','slot','confirm') then page end,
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
