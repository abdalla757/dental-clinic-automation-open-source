-- TASK 22B keeps booking mutations and timers in the existing router.
-- Accept one narrowly scoped inline row alongside the existing keyboards.
alter table dental_clinic.telegram_outbox
    drop constraint telegram_outbox_keyboard_check,
    add constraint telegram_outbox_keyboard_check check (
        case when jsonb_typeof(keyboard) = 'array' then
            case jsonb_array_length(keyboard)
                when 0 then true
                when 3 then true
                when 1 then case when jsonb_typeof(keyboard->0) = 'array' then
                    case when keyboard #> '{0,0,request_contact}' = 'true'::jsonb
                         then true
                         else jsonb_array_length(keyboard->0) in (1,2)
                            and coalesce(keyboard #>> '{0,0,callback_data}', '') <> ''
                            and (jsonb_array_length(keyboard->0) = 1 or coalesce(keyboard #>> '{0,1,callback_data}', '') <> '')
                    end
                else false end
                else false
            end
        else false end
    );

create function dental_clinic.telegram_navigation(p_text text default null, p_callback text default null)
returns jsonb language sql immutable set search_path = '' as $$
    select jsonb_build_array(
        case when p_callback is null then '[]'::jsonb else
            jsonb_build_array(jsonb_build_object('text',p_text,'callback_data',p_callback)) end
        || '[{"text":"القائمة الرئيسية","callback_data":"start"}]'::jsonb
    )
$$;

create function dental_clinic.telegram_public_clinic_info()
returns text language sql stable set search_path = '' as $$
    with published as (
        select f->>'id' as id, f->>'value' as value
        from dental_clinic.admin_knowledge k
        cross join lateral jsonb_array_elements(k.facts) f
        where k.singleton and f->>'id' in ('address.clinic','contact.reception')
    ), opening as (
        select string_agg(
            (array['الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت','الأحد'])[iso_day] ||
            ': ' || to_char(opens_at,'HH24:MI') || '–' || to_char(closes_at,'HH24:MI'),
            E'\n' order by iso_day, opens_at
        ) as hours
        from public.clinic_working_hours
    )
    select coalesce((
        select concat_ws(E'\n',
            'العيادة: ' || dental_clinic.telegram_escape(left(cs.name,120)),
            'العنوان: ' || dental_clinic.telegram_escape(left((select value from published where id='address.clinic'),180)),
            'رقم الاستقبال: ' || dental_clinic.telegram_escape(left(coalesce(
                cs.recovery_phone, (select value from published where id='contact.reception')),30)),
            E'مواعيد العمل بتوقيت العيادة:\n' || opening.hours)
        from public.clinic_settings cs cross join opening where cs.singleton
    ), 'معلومات العيادة غير متاحة حاليًا.')
$$;

revoke all on function dental_clinic.telegram_navigation(text,text), dental_clinic.telegram_public_clinic_info()
    from public, anon, authenticated, service_role, clinic_telegram_worker;

create or replace function dental_clinic.telegram_my_appointments(
    p_patient uuid, p_now timestamptz, p_timezone text, p_page integer
) returns table (message text, has_next boolean)
language sql stable set search_path = '' as $$
    with upcoming as (
        select a.id, a.starts_at, a.status, s.name from public.clinic_appointments a
        join public.clinic_services s on s.id = a.service_id
        where a.patient_id = p_patient and a.starts_at >= p_now
            and a.status in ('confirmed', 'checked_in', 'in_progress')
        order by starts_at, id offset (p_page * 8) limit 9
    ), visible as (
        select * from upcoming order by starts_at, id limit 8
    )
    select string_agg(
        dental_clinic.telegram_escape(left(name,100)) || ' · ' || to_char(starts_at at time zone p_timezone, 'YYYY-MM-DD HH24:MI') || ' · ' ||
        case status when 'confirmed' then 'مؤكد' when 'checked_in' then 'تم تسجيل الوصول'
            when 'in_progress' then 'قيد الزيارة' end, E'\n' order by starts_at, id
    ), (select count(*) > 8 from upcoming)
    from visible
$$;
create or replace function dental_clinic.telegram_treatment_requests(p_patient uuid, p_zone text)
returns text language sql stable set search_path = '' as $$
    select string_agg(dental_clinic.telegram_escape(left(r.name,100)) || ' · ' ||
        coalesce(to_char(r.requested_start at time zone p_zone,'YYYY-MM-DD HH24:MI'), 'لم يُحدد موعد') ||
        case when r.status='approved' and r.agreed_start is not null and r.agreed_start is distinct from r.requested_start
            then ' · الموعد المؤكد: ' || to_char(r.agreed_start at time zone p_zone,'YYYY-MM-DD HH24:MI') else '' end ||
        ' · ' || case r.status when 'approved' then concat('تم تأكيد الطلب',case r.appointment_status when 'cancelled' then '، أُلغي الموعد' when 'completed' then '، اكتملت الزيارة' when 'no_show' then '، لم يحضر المريض' when 'checked_in' then '، تم تسجيل الوصول' when 'in_progress' then '، الزيارة جارية' end) when 'rejected' then 'لم يتم تأكيد الطلب، تواصل مع الاستقبال' when 'expired' then 'انتهت مهلة الطلب' else 'في انتظار تأكيد الاستقبال' end,
        E'\n' order by r.created_at desc, r.id)
    from (
        select r.id, r.created_at,
            case when r.status='pending_approval' and r.created_at<=statement_timestamp()-interval '24 hours'
                then 'expired' else r.status end status,
            a.status appointment_status, s.name, r.requested_start, a.starts_at as agreed_start
        from public.clinic_treatment_requests r
        join public.clinic_services s on s.id = r.service_id
        left join public.clinic_appointments a on a.treatment_request_id = r.id
        where r.patient_id = p_patient order by r.created_at desc, r.id limit 8
    ) r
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
    review_name text;
    review_phone text;
    review_service text;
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

        if action <> 'ignore' and chat = receipt.sender_id then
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
                reply := 'اختار القائمة الرئيسية للحجز أو لمراجعة مواعيدك. طلب العلاج يظل في انتظار تأكيد الاستقبال. تقدر تستخدم /start لحجز كشف أو /cancel لإنهاء الخطوات عند الحاجة.';
                keyboard := dental_clinic.telegram_navigation();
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
                reply := dental_clinic.telegram_public_clinic_info();
                keyboard := dental_clinic.telegram_navigation('مساعدة', 'help');
            elsif action = 'treatment_requests' then
                request_status_text := dental_clinic.telegram_treatment_requests(patient, timezone);
                reply := coalesce('طلبات العلاج بتوقيت العيادة:' || E'\n' || request_status_text, 'لا توجد طلبات علاج مرتبطة بحسابك.');
                keyboard := dental_clinic.telegram_navigation();
            elsif action = 'appointments' then
                if patient is null then
                    reply := 'لا توجد مواعيد مرتبطة بحساب Telegram ده.';
                    keyboard := dental_clinic.telegram_navigation();
                else
                    appointments_page := coalesce(substring(value from '^appointments:([0-9]{1,5})$')::integer, 0);
                    select m.message, m.has_next into appointments_text, appointments_next
                        from dental_clinic.telegram_my_appointments(patient, at_time, timezone, appointments_page) m;
                    reply := case when appointments_text is null then 'لا توجد مواعيد قادمة في الصفحة دي.'
                        else 'حجوزاتي القادمة بتوقيت العيادة:' || E'\n' || appointments_text end;
                    keyboard := case when appointments_page = 0 and not appointments_next then dental_clinic.telegram_navigation() else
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
                reply := 'انتهت جلسة الحجز. ارجع للقائمة الرئيسية عشان تبدأ من جديد.';
                keyboard := dental_clinic.telegram_navigation('مساعدة', 'help');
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
                reply := 'جلسة الاختيار انتهت. ارجع للقائمة الرئيسية عشان تبدأ من جديد.';
                keyboard := dental_clinic.telegram_navigation();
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
                    select p.name, p.contact_phone, s.name into strict review_name, review_phone, review_service
                    from public.clinic_patients p
                    join public.clinic_services s on s.id = coalesce(treatment_service, p_config.exam_service_id)
                    where p.id = patient;
                    reply := concat_ws(E'\n',
                        case when treatment_service is null then 'راجع حجز الكشف' else 'راجع طلب العلاج' end,
                        'الاسم: ' || dental_clinic.telegram_escape(left(review_name,120)),
                        'رقم التواصل: ' || coalesce(dental_clinic.telegram_escape(left(review_phone,30)), 'غير مسجل'),
                        'الخدمة: ' || dental_clinic.telegram_escape(left(review_service,100)),
                        'الموعد: ' || to_char(slots[target_index] at time zone timezone,'YYYY-MM-DD HH24:MI') || ' بتوقيت العيادة.');
                    keyboard := jsonb_build_array(
                        jsonb_build_array(jsonb_build_object('text',case when treatment_service is null then 'تأكيد الحجز' else 'إرسال طلب العلاج' end,
                            'callback_data','confirm:' || offer || ':' || target_index)),
                        jsonb_build_array(jsonb_build_object('text','اختيار موعد آخر',
                            'callback_data','page:' || offer || ':' || page)),
                        jsonb_build_array(jsonb_build_object('text','القائمة الرئيسية','callback_data','start')));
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
                                    ' بتوقيت العيادة. بعد انتهاء الحجز المؤقت، يظل الطلب في انتظار الاستقبال لحد ما يتأكد أو تنتهي مهلة الطلب.';
                                keyboard := dental_clinic.telegram_navigation('طلبات العلاج', 'treatment_requests');
                            else
                                appointment := public.clinic_book_examination(receipt.action_key, p_config.exam_service_id,
                                slots[target_index], p_telegram_user_id => receipt.sender_id);
                                select n.id, 'تم تأكيد حجز الكشف يوم ' ||
                                    to_char(a.starts_at at time zone timezone,'YYYY-MM-DD HH24:MI') ||
                                    E' بتوقيت العيادة.\nالخدمة: ' || dental_clinic.telegram_escape(left(s.name,100))
                                    into strict notification, reply
                                from public.clinic_appointments a
                                join public.clinic_services s on s.id = a.service_id
                                join public.clinic_notifications n on n.appointment_id = a.id
                                where a.id = appointment and a.status = 'confirmed'
                                  and n.integration_id = p_config.integration_id and n.event = 'appointment_confirmed';
                                keyboard := dental_clinic.telegram_navigation('حجوزاتي', 'appointments:0');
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
                reply := 'الرسالة دي غير مدعومة. استخدم أزرار الموعد الحالي أو ارجع للقائمة الرئيسية.';
                keyboard := dental_clinic.telegram_navigation('مساعدة', 'help');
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
                        coalesce(treatment_service,p_config.exam_service_id),
                        today + candidate.day_offset, p_config.slot_step_minutes)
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
