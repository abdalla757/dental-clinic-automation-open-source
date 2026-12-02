-- Cancellation intents produced before this release were never sent by this worker.
update public.clinic_notifications set state='suppressed'
where event='appointment_cancelled' and state in ('pending','failed');

create function dental_clinic.notice_chat(p_id uuid,p_integration uuid,p_now timestamptz) returns bigint
language sql stable set search_path = '' as $$
    select i.private_chat_id from public.clinic_notifications n
    join dental_clinic.telegram_identities i using (integration_id,telegram_user_id)
    left join public.clinic_appointments a on a.id=n.appointment_id
    left join public.clinic_treatment_requests r on r.id=n.treatment_request_id
    where n.id=p_id and n.integration_id=p_integration and n.state='pending'
      and i.patient_id=coalesce(a.patient_id,r.patient_id) and case n.event
        when 'appointment_confirmed' then a.status='confirmed' and a.starts_at>p_now
        when 'appointment_cancelled' then a.status='cancelled' and a.ends_at>p_now
        when 'appointment_reminder' then a.status='confirmed' and a.starts_at>=p_now+interval '2 hours'
        when 'treatment_rejected' then r.status='rejected'
        when 'treatment_expired' then r.status='expired'
        when 'treatment_hold_released' then r.status='pending_approval' and r.created_at>p_now-interval '24 hours'
        else false end
$$;

create function dental_clinic.queue_due_reminders(p_integration uuid,p_now timestamptz) returns void
language sql set search_path = '' as $$
    insert into public.clinic_notifications(appointment_id,integration_id,telegram_user_id,event,due_at)
    select a.id,i.integration_id,i.telegram_user_id,'appointment_reminder',a.starts_at-interval '12 hours'
    from public.clinic_appointments a join dental_clinic.telegram_identities i on i.patient_id=a.patient_id
    where i.integration_id=p_integration and i.private_chat_id is not null and a.status='confirmed'
      and a.starts_at between p_now+interval '2 hours' and p_now+interval '12 hours'
      and a.created_at<=a.starts_at-interval '12 hours'
      and not exists(select 1 from public.clinic_notifications n where n.appointment_id=a.id
        and n.integration_id=p_integration and n.event='appointment_reminder')
    order by a.starts_at,a.id limit 25 on conflict (appointment_id,integration_id,event) do nothing;
$$;

create function dental_clinic.materialize_notice(p_integration uuid,p_now timestamptz) returns void
language sql set search_path = '' as $$
    insert into dental_clinic.telegram_outbox(integration_id,chat_id,message_text,keyboard,booking_notification_id,next_attempt_at)
    select p_integration, destination.chat,
        case n.event
          when 'appointment_confirmed' then (case when a.source_appointment_id is not null then 'تم تأكيد موعد المتابعة يوم '
              else 'تم تأكيد موعد ' || dental_clinic.telegram_escape(left(service.name,100)) || ' يوم ' end) || stamp.label
          when 'appointment_reminder' then 'تذكير بموعدك المؤكد يوم ' || stamp.label
          when 'appointment_cancelled' then 'نعتذر، تم إلغاء موعدك يوم ' || stamp.label || ' تواصل مع الاستقبال لترتيب موعد بديل.'
          when 'treatment_rejected' then 'نعتذر، لم نتمكن من تأكيد طلب العلاج. تواصل مع الاستقبال لترتيب بديل أو أرسل طلبًا جديدًا.'
          when 'treatment_expired' then 'انتهت مهلة طلب العلاج. يمكنك إرسال طلب جديد أو التواصل مع الاستقبال لترتيب موعد.'
          when 'treatment_hold_released' then 'نعتذر، تم تحرير الحجز المؤقت. طلب العلاج ما زال قيد المراجعة. تواصل مع الاستقبال لترتيب موعد.'
        end,
        case when n.event in ('appointment_cancelled','treatment_rejected','treatment_expired','treatment_hold_released') then
            '[[{"text":"حجز كشف","callback_data":"exam"}],[{"text":"طلب جلسة علاج","callback_data":"treatment"}],[{"text":"التواصل مع العيادة","callback_data":"clinic_info"}]]'::jsonb
            else '[]'::jsonb end, n.id,p_now
    from public.clinic_notifications n
    left join public.clinic_appointments a on a.id=n.appointment_id
    left join public.clinic_treatment_requests r on r.id=a.treatment_request_id
    left join public.clinic_services service on service.id=a.service_id
    cross join public.clinic_settings s
    cross join lateral (select dental_clinic.notice_chat(n.id,p_integration,p_now) chat) destination
    cross join lateral (select to_char(a.starts_at at time zone s.timezone,'YYYY-MM-DD HH24:MI') || ' بتوقيت العيادة.' label) stamp
    where n.integration_id=p_integration and n.state='pending' and n.due_at<=p_now and destination.chat is not null
      and (n.event<>'appointment_confirmed' or a.source_appointment_id is not null
        or r.telegram_origin_integration_id=p_integration)
      and not exists(select 1 from dental_clinic.telegram_outbox o where o.booking_notification_id=n.id)
    order by n.due_at,n.id limit 1 on conflict (booking_notification_id) do nothing;
$$;

revoke all on function dental_clinic.notice_chat(uuid,uuid,timestamptz),dental_clinic.queue_due_reminders(uuid,timestamptz),
    dental_clinic.materialize_notice(uuid,timestamptz) from public,anon,authenticated,service_role,clinic_telegram_worker;

create or replace function dental_clinic.telegram_work_booking(p_config dental_clinic.telegram_settings)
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
    at_time := dental_clinic.lock_schedule();
    perform dental_clinic.expire_requests(at_time,25);
    at_time := clock_timestamp();

    delete from dental_clinic.telegram_sessions where integration_id = p_config.integration_id
        and expires_at < at_time - interval '1 day';

    -- A timed-out lease could represent an already delivered message.
    update dental_clinic.telegram_outbox set state='uncertain', lease_until=null,
        message_text=null, answer_id=null, keyboard='[]'::jsonb
        where integration_id=p_config.integration_id and state='sending' and lease_until <= at_time;

    update public.clinic_notifications n set state='uncertain',attempts=o.attempts,last_attempt_at=at_time
    from dental_clinic.telegram_outbox o where o.booking_notification_id=n.id and o.integration_id=p_config.integration_id
      and o.state='uncertain' and n.state='pending';

    perform dental_clinic.queue_due_reminders(p_config.integration_id,at_time);
    perform dental_clinic.materialize_notice(p_config.integration_id,at_time);

    with obsolete as (
        update dental_clinic.telegram_outbox o set state='failed',message_text=null,answer_id=null,keyboard='[]'::jsonb
        where o.integration_id=p_config.integration_id and o.state='pending' and o.booking_notification_id is not null
          and o.chat_id is distinct from dental_clinic.notice_chat(o.booking_notification_id,p_config.integration_id,at_time)
        returning booking_notification_id
    )
    update public.clinic_notifications n set state='suppressed' from obsolete o
    where n.id=o.booking_notification_id and n.state='pending';

    update public.clinic_notifications n set state='suppressed'
    where n.integration_id=p_config.integration_id and n.state='pending' and (
        (n.event in ('appointment_reminder','appointment_cancelled') and exists (
            select 1 from public.clinic_appointments a where a.id=n.appointment_id and
            (case when n.event='appointment_reminder' then a.status<>'confirmed' or a.starts_at<at_time+interval '2 hours'
               else a.status<>'cancelled' or a.ends_at<=at_time end))) or
        (n.event='treatment_hold_released' and exists (
            select 1 from public.clinic_treatment_requests r where r.id=n.treatment_request_id
            and (r.status<>'pending_approval' or r.created_at<=at_time-interval '24 hours'))));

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

create or replace function dental_clinic.telegram_finish(p_integration uuid, p_result jsonb)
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
        delay_seconds := greatest(5, coalesce((p_result->>'retry_after')::integer,30));
    end if;
    if delivery.booking_notification_id is not null then
        update public.clinic_notifications set state=case outcome when 'retry' then 'pending' else outcome end,
            attempts=delivery.attempts,last_attempt_at=clock_timestamp()
            where id=delivery.booking_notification_id and integration_id=p_integration;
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

create or replace function dental_clinic.telegram_treatment_requests(p_patient uuid, p_zone text)
returns text language sql stable set search_path = '' as $$
    select string_agg(dental_clinic.telegram_escape(left(r.name,100)) || ' · ' ||
        coalesce(to_char(r.slot at time zone p_zone,'YYYY-MM-DD HH24:MI'), 'لم يُحدد موعد') ||
        ' · ' || case r.status when 'approved' then concat('تم تأكيد الطلب',case r.appointment_status when 'cancelled' then '، أُلغي الموعد' when 'completed' then '، اكتملت الزيارة' when 'no_show' then '، لم يحضر المريض' when 'checked_in' then '، تم تسجيل الوصول' when 'in_progress' then '، الزيارة جارية' end) when 'rejected' then 'لم يتم تأكيد الطلب، تواصل مع الاستقبال' when 'expired' then 'انتهت مهلة الطلب' else 'في انتظار تأكيد الاستقبال' end,
        E'\n' order by r.created_at desc, r.id)
    from (
        select r.id, r.created_at, case when r.status='pending_approval' and r.created_at<=statement_timestamp()-interval '24 hours' then 'expired' else r.status end status, a.status appointment_status, s.name, coalesce(a.starts_at,r.requested_start) as slot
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
                    reply := 'تم تسجيلك. اختر حجز كشف أو طلب جلسة علاج.';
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
