alter table public.clinic_appointments
    add column source_appointment_id uuid references public.clinic_appointments(id),
    add constraint clinic_follow_up_not_self check (source_appointment_id <> id);

create function dental_clinic.book_follow_up(
    p_key uuid, p_source uuid, p_service uuid, p_start timestamptz
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
    patient uuid;
    appointment uuid;
    at_time timestamptz;
    slot tstzrange;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode = '42501', message = 'receptionist_required';
    end if;
    appointment := dental_clinic.begin_operation('book_follow_up', p_key,
        jsonb_build_array(p_source, p_service, extract(epoch from p_start)));
    if appointment is not null then
        return appointment;
    end if;

    at_time := dental_clinic.lock_schedule();
    select a.patient_id into patient from public.clinic_appointments a
        where a.id = p_source and a.status = 'completed';
    if not found then
        raise exception using errcode = '22023', message = 'completed_source_appointment_required';
    end if;

    perform dental_clinic.release_expired_holds(at_time);
    slot := dental_clinic.require_slot(p_start, dental_clinic.service_duration(p_service, null), at_time, null);
    -- Reception's explicit submission approves this agreed session.
    appointment := dental_clinic.reserve_appointment(patient, p_service, null, slot);
    update public.clinic_appointments set source_appointment_id = p_source where id = appointment;
    return dental_clinic.finish_operation('book_follow_up', p_key, appointment);
end
$$;

create function public.clinic_book_follow_up(
    p_request_id uuid, p_source_appointment_id uuid, p_service_id uuid, p_starts_at timestamptz
) returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.book_follow_up(p_request_id, p_source_appointment_id, p_service_id, p_starts_at)
$$;
revoke all on function public.clinic_book_follow_up(uuid, uuid, uuid, timestamptz)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
revoke all on function dental_clinic.book_follow_up(uuid, uuid, uuid, timestamptz)
    from public, anon, authenticated, service_role, clinic_telegram_worker;
grant execute on function public.clinic_book_follow_up(uuid, uuid, uuid, timestamptz) to authenticated;
grant execute on function dental_clinic.book_follow_up(uuid, uuid, uuid, timestamptz) to authenticated;

alter table dental_clinic.telegram_identities
    add column private_chat_id bigint check (private_chat_id > 0),
    add constraint clinic_telegram_private_chat_unique unique (integration_id, private_chat_id);

-- An inbound reply keeps its receipt FK. A standalone confirmation has a
-- unique notification ID and no callback or receipt.
alter table dental_clinic.telegram_outbox
    alter column update_id drop not null,
    add constraint clinic_telegram_outbox_source check (
        update_id is not null or (booking_notification_id is not null and answer_id is null)
    );

create function dental_clinic.telegram_follow_up_chat(p_notification uuid, p_integration uuid, p_now timestamptz)
returns bigint language sql stable set search_path = '' as $$
    select i.private_chat_id
    from public.clinic_notifications n
    join public.clinic_appointments a on a.id = n.appointment_id
    join dental_clinic.telegram_identities i on i.integration_id = n.integration_id
        and i.telegram_user_id = n.telegram_user_id and i.patient_id = a.patient_id
    where n.id = p_notification and n.integration_id = p_integration
        and n.event = 'appointment_confirmed'
        and a.source_appointment_id is not null and a.status = 'confirmed' and a.starts_at > p_now
$$;
revoke all on function dental_clinic.telegram_follow_up_chat(uuid, uuid, timestamptz)
    from public, anon, authenticated, service_role, clinic_telegram_worker;

create function dental_clinic.telegram_my_appointments(
    p_patient uuid, p_now timestamptz, p_timezone text, p_page integer
) returns table (message text, has_next boolean)
language sql stable set search_path = '' as $$
    with upcoming as (
        select id, starts_at, status from public.clinic_appointments
        where patient_id = p_patient and starts_at >= p_now
            and status in ('confirmed', 'checked_in', 'in_progress')
        order by starts_at, id offset (p_page * 8) limit 9
    ), visible as (
        select * from upcoming order by starts_at, id limit 8
    )
    select string_agg(
        to_char(starts_at at time zone p_timezone, 'YYYY-MM-DD HH24:MI') || ' · ' ||
        case status when 'confirmed' then 'مؤكد' when 'checked_in' then 'تم تسجيل الوصول'
            when 'in_progress' then 'قيد الزيارة' end, E'\n' order by starts_at, id
    ), (select count(*) > 8 from upcoming)
    from visible
$$;
revoke all on function dental_clinic.telegram_my_appointments(uuid, timestamptz, text, integer)
    from public, anon, authenticated, service_role, clinic_telegram_worker;

-- Keep the proven examination flow and add the read-only appointment route.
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
    appointments_page integer;
    appointments_text text;
    appointments_next boolean;
    keyboard jsonb := '[]'::jsonb;
    menu constant jsonb := '[[{"text":"حجز كشف","callback_data":"exam"}],[{"text":"حجوزاتي","callback_data":"appointments:0"}],[{"text":"مساعدة","callback_data":"help"}]]';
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
        if action = 'callback' and value ~ '^appointments:[0-9]{1,5}$' then action := 'appointments'; end if;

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
            elsif action = 'appointments' then
                if patient is null then
                    reply := 'لا توجد مواعيد مرتبطة بحساب Telegram ده.';
                else
                    appointments_page := coalesce(substring(value from '^appointments:([0-9]{1,5})$')::integer, 0);
                    select m.message, m.has_next into appointments_text, appointments_next
                        from dental_clinic.telegram_my_appointments(patient, at_time, timezone, appointments_page) m;
                    reply := case when appointments_text is null then 'لا توجد مواعيد قادمة في الصفحة دي.'
                        else 'حجوزاتي القادمة بتوقيت العيادة:' || E'\n' || appointments_text end;
                    keyboard := case when appointments_page = 0 and not appointments_next then menu else
                        jsonb_build_array(
                            jsonb_build_array(jsonb_build_object('text','القائمة الرئيسية','callback_data','start')),
                            jsonb_build_array(case when appointments_page > 0 then
                                jsonb_build_object('text','السابق','callback_data','appointments:' || (appointments_page - 1))
                                else jsonb_build_object('text','تحديث','callback_data','appointments:0') end),
                            jsonb_build_array(case when appointments_next and appointments_page < 99999 then
                                jsonb_build_object('text','التالي','callback_data','appointments:' || (appointments_page + 1))
                                else jsonb_build_object('text','أول صفحة','callback_data','appointments:0') end))
                        end;
                end if;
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

            if action = 'appointments' then
                -- Listing must not reset, extend, or replace a booking offer.
                null;
            elsif next_stage is null then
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

            -- Only authenticated, non-ignored private Telegram activity can
            -- establish the destination. Include the registration reply.
            update dental_clinic.telegram_identities
                set private_chat_id = chat
                where integration_id = p_config.integration_id and telegram_user_id = receipt.sender_id
                    and private_chat_id is distinct from chat;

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

create or replace function dental_clinic.telegram_work(p_config dental_clinic.telegram_settings)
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

    -- The worker is the only sender. Materialize at most one new standalone
    -- confirmation per poll, after the staff booking has committed.
    insert into dental_clinic.telegram_outbox(
        integration_id, chat_id, message_text, keyboard, booking_notification_id, next_attempt_at
    )
    select p_config.integration_id, i.private_chat_id,
        'تم تأكيد موعد المتابعة يوم ' ||
            to_char(a.starts_at at time zone s.timezone, 'YYYY-MM-DD HH24:MI') || ' بتوقيت العيادة.',
        '[]'::jsonb, n.id, at_time
    from public.clinic_notifications n
    join public.clinic_appointments a on a.id = n.appointment_id
    join dental_clinic.telegram_identities i on i.integration_id = n.integration_id
        and i.telegram_user_id = n.telegram_user_id and i.patient_id = a.patient_id
    cross join public.clinic_settings s
    where n.integration_id = p_config.integration_id and n.state = 'pending'
        and n.event = 'appointment_confirmed' and a.source_appointment_id is not null
        and a.status = 'confirmed' and a.starts_at > at_time and i.private_chat_id is not null
        and not exists (select 1 from dental_clinic.telegram_outbox o where o.booking_notification_id = n.id)
    order by n.created_at, n.id limit 1
    on conflict (booking_notification_id) do nothing;

    -- Never retry a standalone confirmation whose appointment or recipient
    -- stopped being eligible before the claim. Already leased sends are
    -- resolved by the existing delivery protocol.
    update dental_clinic.telegram_outbox o
        set state='failed', message_text=null, answer_id=null, keyboard='[]'::jsonb
        where o.integration_id=p_config.integration_id and o.update_id is null and o.state='pending'
        and o.chat_id is distinct from dental_clinic.telegram_follow_up_chat(
            o.booking_notification_id, p_config.integration_id, at_time);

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
