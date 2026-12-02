alter table dental_clinic.telegram_sessions
    drop constraint telegram_sessions_stage_check,
    drop constraint telegram_sessions_offer_by_stage,
    add constraint telegram_sessions_stage_check check (stage in ('name','phone','treatment_service','day','slot','confirm')),
    add constraint telegram_sessions_offer_by_stage check (
        (stage in ('day','slot','confirm') and offer_key is not null and offered_slots is not null and page >= 0 and page is not null)
        or (stage in ('name','phone','day') and offer_key is null and offered_slots is null and page is null)
        or (stage='treatment_service' and offer_key is not null and offered_slots is null and page >= 0 and page is not null)
    );

alter table dental_clinic.telegram_outbox
    drop constraint telegram_outbox_keyboard_check,
    add constraint telegram_outbox_keyboard_check check (
        jsonb_typeof(keyboard)='array' and (
            jsonb_array_length(keyboard) in (0,3) or (
                jsonb_array_length(keyboard)=1
                and coalesce(keyboard #> '{0,0,request_contact}'='true'::jsonb,false)
            )
        )
    );

create or replace function dental_clinic.telegram_receive(p_integration uuid, p_update jsonb)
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
        or coalesce(p_update->>'kind', '') not in ('start','help','cancel','text','contact','callback','unsupported','ignore')
        or coalesce(p_update->>'update_id', '') !~ '^[0-9]{1,16}$'
        or coalesce(p_update->>'sender_id', '') !~ '^[1-9][0-9]{0,15}$'
        or coalesce(p_update->>'chat_id', '') !~ '^[1-9][0-9]{0,15}$'
        or length(coalesce(p_update->>'value', '')) > 4096
        or length(coalesce(p_update->>'callback_id', '')) > 128
        or (p_update->>'kind'='contact' and (p_update->>'value' is null
            or length(p_update->>'value')>170 or not pg_input_is_valid(p_update->>'value','jsonb')))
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

create or replace function dental_clinic.telegram_process_booking(p_config dental_clinic.telegram_settings)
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
    contact_keyboard constant jsonb := '[[{"text":"مشاركة رقم التواصل","request_contact":true}]]';
    phone_prompt constant text := 'الاستقبال يحتاج رقمك للتواصل بخصوص موعدك. شارك رقمك بالزر أو اكتبه بنفسك.';
    phone text;
    treatment_service uuid;
    treatment_services uuid[];
    treatment_name text;
    request_status_text text;
    hold_expiry timestamptz;
    menu constant jsonb := '[[{"text":"🗓️ حجز كشف","callback_data":"exam"},{"text":"🦷 طلب جلسة علاج","callback_data":"treatment"}],[{"text":"📋 حجوزاتي","callback_data":"appointments:0"},{"text":"📩 طلبات العلاج","callback_data":"treatment_requests"}],[{"text":"ℹ️ معلومات العيادة","callback_data":"clinic_info"}]]';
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
        if action = 'callback' and value in ('start','help','cancel','treatment_requests','clinic_info') then action := value; end if;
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
            treatment_service := current_session.treatment_service_id;
            treatment_services := current_session.offered_treatment_services;

            if action = 'start' then
                if patient is null then
                    next_stage := 'name';
                    reply := 'أهلًا بك. اكتب اسمك عشان نقدر نحجز لك كشف.';
                elsif not exists (select 1 from public.clinic_patients p where p.id=patient and p.contact_phone is not null) then
                    next_stage := 'phone';
                    reply := phone_prompt;
                    keyboard := contact_keyboard;
                else
                    reply := 'أهلًا بك. اختر حجز كشف أو طلب جلسة علاج.';
                    keyboard := menu;
                end if;
            elsif action = 'help' then
                reply := 'ابدأ بـ /start لحجز كشف أو طلب جلسة علاج. استخدم /cancel لإنهاء الخطوات الحالية. الطلب المرسل يظل في انتظار تأكيد الاستقبال.';
                if not expired then
                    next_stage := current_session.stage;
                    offer := current_session.offer_key;
                    slots := current_session.offered_slots;
                    page := current_session.page;
                end if;
            elsif action = 'cancel' then
                reply := 'تم إنهاء خطوات الحجز الحالية. أي موعد مؤكد يظل كما هو.';
                if patient is not null then keyboard := menu; end if;
            elsif action = 'clinic_info' then
                select 'العيادة: ' || dental_clinic.telegram_escape(left(cs.name,100)) || E'\nالتوقيت: ' ||
                    dental_clinic.telegram_escape(cs.timezone) into reply from public.clinic_settings cs where cs.singleton;
                select concat_ws(E'\n',reply,case when recovery_phone is not null then
                    'رقم الاستقبال: ' || dental_clinic.telegram_escape(recovery_phone) end)
                    into reply from public.clinic_settings where singleton;
                reply := reply || E'\nلحجز موعد أو عرض طلباتك استخدم /start. للمساعدة استخدم /help.';
            elsif action = 'treatment_requests' then
                request_status_text := dental_clinic.telegram_treatment_requests(patient, timezone);
                reply := coalesce('طلبات العلاج بتوقيت العيادة:' || E'\n' || request_status_text, 'لا توجد طلبات علاج مرتبطة بحسابك.');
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
                    treatment_service := null;
                    show_dates := true;
                end if;
            elsif action = 'callback' and value = 'treatment' then
                if patient is null then
                    next_stage := 'name';
                    reply := 'قبل إرسال طلب العلاج، اكتب اسمك.';
                else
                    select array_agg(id order by name,id) into treatment_services from public.clinic_services
                        where active and telegram_treatment_enabled;
                    if treatment_services is null then
                        reply := 'لا توجد خدمات علاج متاحة للطلب من Telegram حاليًا.';
                        keyboard := menu;
                    else
                        next_stage := 'treatment_service';
                        offer := replace(receipt.action_key::text, '-', '');
                        page := 0;
                        reply := 'اختر الخدمة التي ترغب في طلبها. الاستقبال يؤكد الموعد.';
                        keyboard := dental_clinic.telegram_treatment_keyboard(treatment_services, page, offer);
                    end if;
                end if;
            elsif current_session.stage = 'treatment_service' and patient is not null then
                next_stage := 'treatment_service';
                offer := current_session.offer_key;
                page := current_session.page;
                if action = 'callback' then
                    selection := regexp_match(value, '^(service|services):([0-9a-f]{32}):([0-9]{1,5})$');
                end if;
                target_index := selection[3]::integer;
                reply := 'الاختيار قديم أو غير صالح. اختر من الأزرار الحالية.';
                if selection[2] = offer and selection[1] = 'services' and cardinality(treatment_services)>4
                    and target_index = (page+1) % ((cardinality(treatment_services)+3)/4) then
                    page := target_index;
                    reply := 'اختر خدمة علاج من الأزرار.';
                elsif selection[2] = offer and selection[1] = 'service'
                    and target_index between page*4+1 and least(page*4+4,cardinality(treatment_services)) then
                    select name into treatment_name from public.clinic_services
                        where id = treatment_services[target_index] and active and telegram_treatment_enabled;
                    if found then
                        treatment_service := treatment_services[target_index];
                        reply := null;
                        show_dates := true;
                    else
                        reply := 'الخدمة دي لم تعد متاحة للطلب. افتح القائمة الرئيسية لاختيار خدمة أخرى.';
                    end if;
                end if;
                if not show_dates then
                    keyboard := dental_clinic.telegram_treatment_keyboard(treatment_services, page, offer);
                end if;
            elsif treatment_service is not null and (patient is null or not exists (
                select 1 from public.clinic_services where id=treatment_service and active and telegram_treatment_enabled
            )) then
                reply := 'الخدمة دي لم تعد متاحة للطلب. افتح القائمة الرئيسية لاختيار خدمة أخرى.';
                if patient is not null then keyboard := menu; end if;
            elsif current_session.stage = 'name' and action = 'text' then
                if length(btrim(coalesce(value, ''))) between 1 and 120 then
                    perform public.clinic_register_patient(receipt.action_key, btrim(value),
                        p_telegram_user_id => receipt.sender_id);
                    next_stage := 'phone';
                    reply := 'تم تسجيلك. ' || phone_prompt;
                    keyboard := contact_keyboard;
                else
                    reply := 'اكتب اسمًا صالحًا لإكمال التسجيل.';
                    next_stage := 'name';
                end if;
            elsif current_session.stage='phone' and patient is not null and action in ('contact','text') then
                if action='contact' and (value::jsonb->>'owner' is distinct from receipt.sender_id::text or chat<>receipt.sender_id) then
                    reply := 'شارك رقم حسابك من الزر أو اكتب رقمك بنفسك. لا تشارك رقم شخص آخر.';
                else
                    phone := dental_clinic.normalize_phone(case when action='contact' then value::jsonb->>'phone' else value end);
                    if phone is null then
                        reply := 'الرقم غير صالح. ' || phone_prompt;
                    else
                        update public.clinic_patients set contact_phone=phone,
                            contact_phone_source=case when action='contact' then 'telegram_contact' else 'patient_entered' end
                            where id=patient and contact_phone is null;
                        reply := 'رقم التواصل محفوظ. اختر حجز كشف أو طلب جلسة علاج.';
                        keyboard := menu;
                    end if;
                end if;
                if phone is null then
                    next_stage := 'phone';
                    keyboard := contact_keyboard;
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
                        from public.clinic_available_slots(coalesce(treatment_service,p_config.exam_service_id), day, p_config.slot_step_minutes) as candidate;
                    end if;
                    if slots is null then
                        reply := case when treatment_service is null then 'مفيش مواعيد كشف متاحة في اليوم ده.' else 'لا توجد مواعيد علاج متاحة في اليوم ده.' end;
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
                    select name into treatment_name from public.clinic_services where id=treatment_service;
                    reply := case when treatment_service is null then 'راجع الموعد المختار: ' else 'راجع طلب ' || dental_clinic.telegram_escape(left(treatment_name,100)) || ': ' end ||
                        to_char(slots[target_index] at time zone timezone,'YYYY-MM-DD HH24:MI') ||
                        ' بتوقيت العيادة. اضغط للتأكيد.';
                    keyboard := jsonb_build_array(
                        jsonb_build_array(jsonb_build_object('text',case when treatment_service is null then 'تأكيد الحجز' else 'إرسال طلب العلاج' end,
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
                            if treatment_service is not null then
                                hold_expiry := dental_clinic.telegram_request_treatment(p_config.integration_id,
                                    receipt.sender_id, offer::uuid, treatment_service, slots[target_index]);
                                reply := 'تم إرسال طلب العلاج. في انتظار تأكيد الاستقبال. الحجز المؤقت حتى ' ||
                                    to_char(hold_expiry at time zone timezone,'YYYY-MM-DD HH24:MI:SS') ||
                                    ' بتوقيت العيادة. الطلب يظل معلقًا بعد انتهاء الحجز المؤقت.';
                                keyboard := menu;
                            else
                                appointment := public.clinic_book_examination(receipt.action_key, p_config.exam_service_id,
                                slots[target_index], p_telegram_user_id => receipt.sender_id);
                            select id into strict notification from public.clinic_notifications
                                where appointment_id = appointment and integration_id = p_config.integration_id
                                and event = 'appointment_confirmed';
                            reply := 'تم تأكيد حجز الكشف يوم ' ||
                                to_char(slots[target_index] at time zone timezone,'YYYY-MM-DD HH24:MI') || ' بتوقيت العيادة.';
                            end if;
                            next_stage := null;
                        exception when exclusion_violation or invalid_parameter_value then
                            if sqlerrm = 'telegram_treatment_service_unavailable' then
                                next_stage := null;
                                reply := 'الخدمة دي لم تعد متاحة للطلب.';
                                keyboard := menu;
                            else
                                if sqlstate = '22023' and sqlerrm <> 'invalid_appointment_start' then raise; end if;
                                reply := 'الموعد ده لم يعد متاحًا.';
                                show_dates := true;
                            end if;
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
                    reply := concat_ws(' ', reply,
                        case when treatment_service is null then 'مفيش مواعيد كشف متاحة خلال فترة الحجز الحالية.' else 'لا توجد مواعيد علاج متاحة خلال فترة الحجز الحالية.' end);
                else
                    next_stage := 'day';
                    offer := replace(receipt.action_key::text, '-', '');
                    page := 0;
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                    reply := concat_ws(' ', reply,
                        case when treatment_service is null then 'اختر تاريخ الكشف من الأزرار.' else 'اختر تاريخ جلسة العلاج من الأزرار.' end);
                end if;
            end if;

            if action in ('appointments','treatment_requests','clinic_info') then
                -- Listing must not reset, extend, or replace a booking offer.
                null;
            elsif next_stage is null then
                delete from dental_clinic.telegram_sessions
                    where integration_id = p_config.integration_id and sender_id = receipt.sender_id;
            elsif action <> 'help'
                and (action <> 'unsupported' or show_dates or current_session.stage is distinct from next_stage) then
                insert into dental_clinic.telegram_sessions(integration_id,sender_id,stage,expires_at,offer_key,offered_slots,page,selected_index,
                    treatment_service_id,offered_treatment_services)
                    values (p_config.integration_id, receipt.sender_id, next_stage,
                        at_time + make_interval(secs => p_config.session_ttl_seconds),
                        case when next_stage in ('treatment_service','day','slot','confirm') then offer end,
                        case when next_stage in ('day','slot','confirm') then slots end,
                        case when next_stage in ('treatment_service','day','slot','confirm') then page end,
                        case when next_stage = 'confirm' then selected_index end,
                        case when next_stage in ('day','slot','confirm') then treatment_service end,
                        case when next_stage = 'treatment_service' then treatment_services end)
                    on conflict (integration_id,sender_id) do update
                    set stage=excluded.stage, expires_at=excluded.expires_at,
                        offer_key=excluded.offer_key, offered_slots=excluded.offered_slots, page=excluded.page,
                        selected_index=excluded.selected_index, treatment_service_id=excluded.treatment_service_id,
                        offered_treatment_services=excluded.offered_treatment_services;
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
