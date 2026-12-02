alter table dental_clinic.telegram_sessions
  add column managed_appointment_id uuid references public.clinic_appointments(id),
  add column managed_original_start timestamptz,
  add column managed_revision integer,
  drop constraint telegram_sessions_stage_check,
  drop constraint telegram_sessions_offer_by_stage,
  add constraint telegram_sessions_stage_check check (stage in ('name','phone','treatment_service','day','slot','confirm','cancel_exam')),
  add constraint telegram_sessions_offer_by_stage check (
      (stage in ('day','slot','confirm') and offer_key is not null and offered_slots is not null and page>=0 and page is not null)
      or (stage in ('name','phone','day') and offer_key is null and offered_slots is null and page is null)
      or (stage in ('treatment_service','cancel_exam') and offer_key is not null and offered_slots is null and page>=0 and page is not null)),
  add constraint telegram_managed_examination_context check (
      (managed_appointment_id is null and managed_original_start is null and managed_revision is null)
      or (managed_appointment_id is not null and managed_original_start is not null
          and managed_revision is not null and stage in ('day','slot','confirm','cancel_exam')));

create function dental_clinic.telegram_date_label(p_day date) returns text
language sql stable set search_path = '' as $$
  select (array['الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت','الأحد'])[extract(isodow from p_day)::int]
      || ' ' || to_char(p_day,'DD/MM/YYYY')
$$;

create function dental_clinic.telegram_time_label(p_local timestamp) returns text
language sql immutable set search_path = '' as $$
  select to_char(p_local,'FMHH12:MI') || case when extract(hour from p_local)<12 then ' ص' else ' م' end
$$;

create function dental_clinic.telegram_when(p_time timestamptz,p_zone text) returns text
language sql stable set search_path = '' as $$
  select dental_clinic.telegram_date_label((p_time at time zone p_zone)::date) || '، ' ||
    dental_clinic.telegram_time_label(p_time at time zone p_zone)
$$;


-- Keep standalone notices on the same Cairo-local clock as booking screens.
create or replace function dental_clinic.materialize_notice(p_integration uuid,p_now timestamptz) returns void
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
    cross join lateral (select dental_clinic.telegram_when(a.starts_at,s.timezone) || ' بتوقيت العيادة.' label) stamp
    where n.integration_id=p_integration and n.state='pending' and n.due_at<=p_now and destination.chat is not null
      and (n.event<>'appointment_confirmed' or a.source_appointment_id is not null
        or r.telegram_origin_integration_id=p_integration)
      and not exists(select 1 from dental_clinic.telegram_outbox o where o.booking_notification_id=n.id)
    order by n.due_at,n.id limit 1 on conflict (booking_notification_id) do nothing;
$$;

create function dental_clinic.telegram_button(p_text text,p_callback text) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('text',p_text,'callback_data',p_callback)
$$;

create function dental_clinic.telegram_selection_keyboard(
    p_values timestamptz[],p_page integer,p_offer text,p_zone text,p_dates boolean
) returns jsonb language sql stable set search_path = '' as $$
  with context as (
    select cardinality(p_values) total,p_page*2+1 first_choice,p_page*2+2 second_choice,
      case when p_dates then 'date:' else 'slot:' end || p_offer || ':' choice,
      case when p_dates then 'date-page:' else 'page:' end || p_offer || ':' paging,
      dental_clinic.telegram_button('خروج من خطوات الحجز','leave:' || p_offer) exit_btn,
      dental_clinic.telegram_button('رجوع للتواريخ','back:' || p_offer) back_btn
  ), buttons as (
    select *,
      dental_clinic.telegram_button(case when p_dates then dental_clinic.telegram_date_label((p_values[first_choice] at time zone 'UTC')::date)
        else dental_clinic.telegram_time_label(p_values[first_choice] at time zone p_zone) end,choice || first_choice) a,
      dental_clinic.telegram_button(case when p_dates then dental_clinic.telegram_date_label((p_values[second_choice] at time zone 'UTC')::date)
        else dental_clinic.telegram_time_label(p_values[second_choice] at time zone p_zone) end,choice || second_choice) b,
      dental_clinic.telegram_button('السابق',paging || (p_page-1)) prev,
      dental_clinic.telegram_button('التالي',paging || (p_page+1)) next_btn
    from context
  )
  -- The existing native worker sends [1,1,1] or [2,2,1] keyboards.
  select case
    when second_choice>total then jsonb_build_array(jsonb_build_array(a),
        jsonb_build_array(case when p_page>0 then prev when not p_dates then back_btn else exit_btn end),
        jsonb_build_array(case when p_page>0 or not p_dates then exit_btn
          else dental_clinic.telegram_button('مساعدة','help') end))
    when p_page=0 and second_choice=total then jsonb_build_array(jsonb_build_array(a),jsonb_build_array(b),
        jsonb_build_array(case when p_dates then exit_btn else back_btn end))
    else jsonb_build_array(jsonb_build_array(a,b),
      jsonb_build_array(case when p_page>0 then prev when not p_dates then back_btn else exit_btn end,
        case when second_choice<total then next_btn
             when not p_dates and p_page>0 then back_btn else dental_clinic.telegram_button('مساعدة','help') end),
      jsonb_build_array(case when p_dates and p_page=0 then dental_clinic.telegram_button('مساعدة','help') else exit_btn end))
  end
  from buttons
$$;

create or replace function dental_clinic.telegram_date_keyboard(p_days timestamptz[],p_page integer,p_offer text)
returns jsonb language sql stable set search_path = '' as $$
  select dental_clinic.telegram_selection_keyboard(p_days,p_page,p_offer,'UTC',true)
$$;

create or replace function dental_clinic.telegram_slot_keyboard(p_slots timestamptz[],p_page integer,p_offer text,p_timezone text)
returns jsonb language sql stable set search_path = '' as $$
  select dental_clinic.telegram_selection_keyboard(p_slots,p_page,p_offer,p_timezone,false)
$$;

create function dental_clinic.telegram_exam_card(p_patient uuid,p_id uuid,p_now timestamptz,p_zone text)
returns table (message text,buttons jsonb) language sql stable set search_path = '' as $$
  select E'<b>موعد الكشف</b>\n' || dental_clinic.telegram_escape(left(s.name,100)) || ' · '
    || dental_clinic.telegram_when(a.starts_at,p_zone) || ' · '
    || case a.status when 'confirmed' then 'مؤكد' when 'checked_in' then 'تم تسجيل الوصول' else 'قيد الزيارة' end,
    case when dental_clinic.examination_change_allowed(a.status,a.starts_at,p_now) then
      jsonb_build_array(
        jsonb_build_array(dental_clinic.telegram_button('تغيير الموعد','xr:' || token)),
        jsonb_build_array(dental_clinic.telegram_button('إلغاء الموعد','xc:' || token)),
        jsonb_build_array(dental_clinic.telegram_button('حجوزاتي وطلباتي','bookings')))
    else dental_clinic.telegram_navigation('معلومات العيادة','clinic_info') end
  from public.clinic_appointments a join public.clinic_services s on s.id=a.service_id
  cross join lateral (select replace(a.id::text,'-','') || ':' || a.schedule_revision as token) k
  where a.patient_id=p_patient and a.id=p_id and a.source_appointment_id is null and s.kind='examination'
    and a.status in ('confirmed','checked_in','in_progress')
$$;

create function dental_clinic.telegram_bookings(p_patient uuid,p_zone text,p_at timestamptz,p_page integer)
returns table (message text,buttons jsonb) language sql stable set search_path = '' as $$
  with data as (
    select a.id,a.starts_at as at_slot,0 as group_no,s.name,
      case a.status when 'confirmed' then 'مؤكد' when 'checked_in' then 'تم تسجيل الوصول'
        when 'in_progress' then 'قيد الزيارة' when 'cancelled' then 'ملغي'
        when 'completed' then 'مكتمل' else 'عدم حضور' end status,
      case when s.kind='examination' and a.source_appointment_id is null and
          a.status in ('confirmed','checked_in','in_progress') then
        'xm:' || replace(a.id::text,'-','') || ':' || a.schedule_revision end manage,
      dental_clinic.examination_change_allowed(a.status,a.starts_at,p_at) as change_allowed,
      a.status in ('confirmed','checked_in','in_progress') as active
    from public.clinic_appointments a join public.clinic_services s on s.id=a.service_id
    where a.patient_id=p_patient
    union all
    select r.id,r.requested_start,1,s.name,
      case when r.status='rejected' then 'لم يتم التأكيد'
        when r.status='expired' or r.created_at<=p_at-interval '24 hours' then 'انتهت المهلة'
        else 'في انتظار تأكيد الاستقبال' end,
      null,false,r.status='pending_approval' and r.created_at>p_at-interval '24 hours'
    from public.clinic_treatment_requests r join public.clinic_services s on s.id=r.service_id
    where r.patient_id=p_patient and r.status<>'approved'
  ), paginated as (
    select * from data order by active desc,group_no,at_slot desc nulls last,id offset (p_page*6) limit 7
  ), visible as (
    select * from paginated order by active desc,group_no,at_slot desc nulls last,id limit 6
  ), blocks as (
    select group_no,string_agg(dental_clinic.telegram_escape(left(name,100)) || ' · '
      || coalesce(dental_clinic.telegram_when(at_slot,p_zone),'الموعد غير محدد') || ' · ' || status,
      E'\n' order by active desc,at_slot desc nulls last,id) as lines
    from visible group by group_no
  ), actions as (
    select (select manage from visible where manage is not null order by change_allowed desc,at_slot,id limit 1) manage,
      (select count(*)>6 from paginated) has_next
  )
  select coalesce((select string_agg(
        case when group_no=0 then '<b>المواعيد</b>' else '<b>طلبات العلاج</b>' end || E'\n' || lines,
        E'\n\n' order by group_no) from blocks), 'مفيش حجوزات أو طلبات في الصفحة دي.'),
    case when manage is null and not has_next and p_page=0 then dental_clinic.telegram_navigation()
      else jsonb_build_array(
        jsonb_build_array(case when manage is not null then dental_clinic.telegram_button('إدارة موعد الكشف',manage)
          else dental_clinic.telegram_button('المساعدة','help') end),
        jsonb_build_array(case when has_next then dental_clinic.telegram_button('المزيد','bookings:' || (p_page+1))
          when p_page>0 then dental_clinic.telegram_button('أول صفحة','bookings')
          else dental_clinic.telegram_button('معلومات العيادة','clinic_info') end),
        jsonb_build_array(dental_clinic.telegram_button('القائمة الرئيسية','start'))) end
  from actions
$$;

revoke all on function dental_clinic.telegram_date_label(date),dental_clinic.telegram_time_label(timestamp),
  dental_clinic.telegram_when(timestamptz,text),dental_clinic.telegram_button(text,text),
  dental_clinic.telegram_selection_keyboard(timestamptz[],integer,text,text,boolean),
  dental_clinic.telegram_exam_card(uuid,uuid,timestamptz,text),
  dental_clinic.telegram_bookings(uuid,text,timestamptz,integer)
  from public,anon,authenticated,service_role,clinic_telegram_worker;

create or replace function dental_clinic.telegram_public_clinic_info()
returns text language sql stable set search_path = '' as $$
  with facts as (
    select f->>'id' id,f->>'value' value from dental_clinic.admin_knowledge k
    cross join lateral jsonb_array_elements(k.facts) f
    where k.singleton and f->>'id' in ('address.clinic','contact.reception')
  ), hours as (
    select string_agg(
      (array['الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت','الأحد'])[iso_day] ||
      ' · ' || dental_clinic.telegram_time_label(date '2000-01-01' + opens_at) ||
      ' – ' || dental_clinic.telegram_time_label(date '2000-01-01' + closes_at),
      E'\n' order by iso_day,opens_at) label from public.clinic_working_hours
  ), services as (
    select string_agg(dental_clinic.telegram_escape(left(name,100)), '، ' order by kind,name) label
    from (select s.name,s.kind from public.clinic_services s where s.active and
      (s.telegram_treatment_enabled or exists(select 1 from dental_clinic.telegram_settings t where t.exam_service_id=s.id))
      order by s.kind,s.name limit 12) listed
  )
  select coalesce((
    select concat_ws(E'\n\n',
      '<b>' || dental_clinic.telegram_escape(left(cs.name,120)) || '</b>',
      E'<b>مواعيد العمل</b>\n' || hours.label,
      E'<b>الخدمات المتاحة على تيليجرام</b>\n' || services.label,
      'العنوان: ' || dental_clinic.telegram_escape(left((select value from facts where id='address.clinic'),180)),
      'رقم الاستقبال: ' || dental_clinic.telegram_escape(left(coalesce(cs.recovery_phone,
        (select value from facts where id='contact.reception')),30)))
    from public.clinic_settings cs cross join hours cross join services where cs.singleton
  ),'معلومات العيادة مش متاحة دلوقتي.')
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
    return_day date;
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
    existing_id uuid;
    managed_id uuid;
    managed_start timestamptz;
    managed_version integer;
    target_appointment public.clinic_appointments%rowtype;
    management text[];
    preserve_session boolean := false;
    menu constant jsonb := '[[{"text":"📅 حجز كشف","callback_data":"exam"},{"text":"🦷 طلب جلسة علاج","callback_data":"treatment"}],[{"text":"📋 حجوزاتي وطلباتي","callback_data":"bookings"},{"text":"معلومات العيادة","callback_data":"clinic_info"}],[{"text":"المساعدة","callback_data":"help"}]]';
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
        if action = 'callback' and value in ('start','help','cancel','treatment_requests','clinic_info','bookings','faq_booking','faq_manage') then action := value; end if;
        if action = 'callback' and value ~ '^(bookings|appointments):[0-9]{1,5}$' then action := 'bookings'; end if;
        if action='callback' then management := regexp_match(value,'^(x[mrc]):([0-9a-f]{32}):([0-9]{1,9})$'); end if;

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
            managed_id := current_session.managed_appointment_id;
            managed_start := current_session.managed_original_start;
            managed_version := current_session.managed_revision;

            if action = 'start' then
                if patient is null then
                    next_stage := 'name';
                    reply := 'أهلًا بك. اكتب اسمك عشان نقدر نحجز لك كشف.';
                elsif not exists (select 1 from public.clinic_patients p
                    where p.id=patient and dental_clinic.contact_key(p.contact_phone) is not null) then
                    next_stage := 'phone';
                    reply := phone_prompt;
                    keyboard := contact_keyboard;
                else
                    reply := 'أهلًا بك. اختر حجز كشف أو طلب جلسة علاج.';
                    keyboard := menu;
                end if;
            elsif action in ('help','faq_booking','faq_manage') then
                preserve_session := true;
                if action='help' then
                    reply := E'<b>مساعدة العيادة</b>
اختار الموضوع اللي محتاج تعرفه.';
                    keyboard := jsonb_build_array(
                      jsonb_build_array(dental_clinic.telegram_button('الحجز وأول زيارة','faq_booking')),
                      jsonb_build_array(dental_clinic.telegram_button('متابعة أو تغيير موعد','faq_manage')),
                      jsonb_build_array(dental_clinic.telegram_button('القائمة الرئيسية','start')));
                elsif action='faq_booking' then
                    reply := E'<b>الحجز وأول زيارة</b>
سجّل اسمك ورقم التواصل. اختار اليوم والوقت وراجع البيانات قبل التأكيد. حجز الكشف بيتأكد فورًا لو الموعد متاح. طلب العلاج يحتاج تأكيد الاستقبال.';
                    reply := reply || E'\nلو أكتر من شخص بيستخدم نفس حساب تيليجرام، كلم الاستقبال عشان نرتّب الحجز لكل شخص.';
                    keyboard := dental_clinic.telegram_navigation('رجوع للمساعدة','help');
                else
                    reply := E'<b>متابعة وتغيير الموعد</b>
افتح حجوزاتي وطلباتي. تقدر تغيّر أو تلغي الكشف قبل الموعد بساعتين على الأقل وقبل تسجيل الوصول. لو محتاج مساعدة بعد كده، تواصل مع الاستقبال من معلومات العيادة لو الرقم متاح.';
                    keyboard := dental_clinic.telegram_navigation('معلومات العيادة','clinic_info');
                end if;
            elsif action = 'cancel' then
                reply := 'تم إنهاء خطوات الحجز الحالية. أي موعد مؤكد يظل كما هو.';
                if patient is not null then keyboard := menu; end if;
            elsif action = 'clinic_info' then
                reply := dental_clinic.telegram_public_clinic_info();
                keyboard := dental_clinic.telegram_navigation('مساعدة', 'help');
            elsif action in ('bookings','treatment_requests') then
                appointments_page := coalesce(substring(value from ':([0-9]{1,5})$')::integer,0);
                select b.message,b.buttons into reply,keyboard
                    from dental_clinic.telegram_bookings(patient,timezone,at_time,appointments_page) b;
            elsif management is not null then
                select a.* into target_appointment from public.clinic_appointments a
                join public.clinic_services s on s.id=a.service_id and s.kind='examination'
                where a.id=management[2]::uuid and a.patient_id=patient and a.source_appointment_id is null
                    and a.status in ('confirmed','checked_in','in_progress') and a.schedule_revision=management[3]::int;
                if not found then
                    reply := 'الاختيار ده مش متاح دلوقتي. افتح حجوزاتي وطلباتي وشوف الحالة الحالية.';
                    keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                elsif management[1]='xm' then
                    select c.message,c.buttons into reply,keyboard from
                      dental_clinic.telegram_exam_card(patient,target_appointment.id,at_time,timezone) c;
                    if not dental_clinic.examination_change_allowed(target_appointment.status,target_appointment.starts_at,at_time) then
                        reply := reply || E'
لأي تغيير كلم الاستقبال.';
                    end if;
                elsif not dental_clinic.examination_change_allowed(target_appointment.status,target_appointment.starts_at,at_time) then
                    reply := 'تغيير أو إلغاء الموعد دلوقتي عن طريق الاستقبال.';
                    keyboard := dental_clinic.telegram_navigation('معلومات العيادة','clinic_info');
                elsif management[1]='xr' then
                    managed_id := target_appointment.id;
                    managed_start := target_appointment.starts_at;
                    managed_version := target_appointment.schedule_revision;
                    treatment_service := null;
                    show_dates := true;
                    reply := '<b>تغيير موعد الكشف</b>';
                elsif management[1]='xc' then
                    managed_id := target_appointment.id;
                    managed_start := target_appointment.starts_at;
                    managed_version := target_appointment.schedule_revision;
                    next_stage := 'cancel_exam';
                    offer := replace(receipt.action_key::text,'-','');
                    page := 0;
                    reply := '<b>تأكيد إلغاء الكشف</b>' || E'\n' ||
                      dental_clinic.telegram_when(target_appointment.starts_at,timezone) || E'\nعايز تلغي الموعد؟';
                    keyboard := jsonb_build_array(jsonb_build_array(
                      dental_clinic.telegram_button('أيوه، ألغِ الموعد','xy:' || offer),
                      dental_clinic.telegram_button('احتفظ بالموعد','xm:' || management[2] || ':' || management[3])));
                end if;
            elsif action='callback' and value like 'xy:%' then
                if current_session.stage='cancel_exam' and not expired and value='xy:' || current_session.offer_key then
                    begin
                        perform dental_clinic.change_patient_examination(receipt.action_key,receipt.sender_id,
                          managed_id,managed_start,managed_version,null);
                        reply := 'تم إلغاء موعد الكشف.';
                    exception when sqlstate 'P2203' or sqlstate 'P2204' or insufficient_privilege then
                        reply := 'اتغيّرت حالة الموعد. افتح حجوزاتي وطلباتي أو كلم الاستقبال.';
                    end;
                else
                    preserve_session := not expired;
                    reply := 'مراجعة الإلغاء انتهت أو اتغيرت. راجع حجوزاتي وطلباتي.';
                end if;
                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
            elsif expired and (action<>'callback' or value not in ('exam','treatment')) then
                reply := 'الاختيار القديم انتهى. افتح حجوزاتي وطلباتي أو ابدأ اختيار موعد جديد من القائمة.';
                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
            elsif action='callback' and value='leave:' || current_session.offer_key then
                reply := 'تخرج من خطوات الاختيار؟ أي حجز مؤكد هيفضل زي ما هو.';
                preserve_session := true;
                keyboard := jsonb_build_array(jsonb_build_array(
                    dental_clinic.telegram_button('كمّل الاختيار','resume:' || current_session.offer_key),
                    dental_clinic.telegram_button('خروج','exit:' || current_session.offer_key)));
            elsif action='callback' and value='exit:' || current_session.offer_key then
                reply := 'تم إنهاء خطوات الاختيار.';
                keyboard := menu;
            elsif action='callback' and current_session.stage in ('day','slot','confirm') and
                value='resume:' || current_session.offer_key then
                offer := current_session.offer_key;
                slots := current_session.offered_slots;
                page := current_session.page;
                next_stage := case when current_session.stage='day' then 'day' else 'slot' end;
                reply := 'كمّل اختيار اليوم أو الموعد.';
                keyboard := case when next_stage='day' then dental_clinic.telegram_date_keyboard(slots,page,offer)
                  else dental_clinic.telegram_slot_keyboard(slots,page,offer,timezone) end;
            elsif action='callback' and current_session.stage in ('slot','confirm') and
                value='back:' || current_session.offer_key then
                return_day := (current_session.offered_slots[1] at time zone timezone)::date;
                show_dates := true;
            elsif action = 'callback' and value = 'exam' then
                if patient is null then
                    next_stage := 'name';
                    reply := 'قبل الحجز، اكتب اسمك.';
                elsif not exists (select 1 from public.clinic_patients p
                    where p.id=patient and dental_clinic.contact_key(p.contact_phone) is not null) then
                    next_stage := 'phone';
                    reply := phone_prompt;
                    keyboard := contact_keyboard;
                else
                    select id into existing_id from dental_clinic.active_obligations(at_time)
                      where patient_id=patient and kind='examination' order by starts_at,id limit 1;
                    if existing_id is not null then
                        select c.message,c.buttons into reply,keyboard
                          from dental_clinic.telegram_exam_card(patient,existing_id,at_time,timezone) c;
                        reply := 'عندك بالفعل موعد كشف قائم.' || E'
' || reply;
                    else
                        treatment_service := null;
                        managed_id := null;
                        show_dates := true;
                    end if;
                end if;
            elsif action = 'callback' and value = 'treatment' then
                if patient is null then
                    next_stage := 'name';
                    reply := 'قبل إرسال طلب العلاج، اكتب اسمك.';
                elsif not exists (select 1 from public.clinic_patients p
                    where p.id=patient and dental_clinic.contact_key(p.contact_phone) is not null) then
                    next_stage := 'phone';
                    reply := phone_prompt;
                    keyboard := contact_keyboard;
                elsif exists(select 1 from dental_clinic.active_obligations(at_time)
                      where patient_id=patient and kind='treatment') then
                    reply := 'عندك بالفعل طلب علاج أو موعد علاج قائم. تابع حالته من حجوزاتي وطلباتي.';
                    keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                else
                    managed_id := null;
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
                    perform dental_clinic.lock_schedule();
                    phone := dental_clinic.normalize_phone(case when action='contact' then value::jsonb->>'phone' else value end);
                    if phone is null then
                        reply := 'الرقم غير صالح. ' || phone_prompt;
                    else
                        begin
                            update public.clinic_patients set contact_phone=phone,
                                contact_phone_source=case when action='contact' then 'telegram_contact' else 'patient_entered' end
                                where id=patient and dental_clinic.contact_key(contact_phone) is null;
                            reply := 'رقم التواصل محفوظ. اختار حجز كشف أو طلب جلسة علاج.';
                            keyboard := menu;
                        exception when sqlstate 'P2202' then
                            phone := null;
                            reply := 'كلم الاستقبال عشان نساعدك في تسجيل رقم التواصل.';
                        end;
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
                    and abs(target_index-page)=1 and target_index>=0 and target_index*2<cardinality(slots) then
                    page := target_index;
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                    reply := '<b>١. اختار اليوم</b>';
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
                        reply := '<b>٢. اختار الساعة</b>' || E'\n' || dental_clinic.telegram_date_label(day);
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
                    preserve_session := true;
                    reply := 'الاختيار ده قديم أو غير صالح. اختر من مواعيد الجلسة الحالية.';
                    keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                elsif selection[1] = 'page' and target_index >= 0 and target_index * 2 < cardinality(slots) then
                    page := target_index;
                    keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                    reply := 'مواعيد متاحة أخرى بتوقيت العيادة.';
                elsif selection[1] = 'slot' and target_index between page*2+1 and least(page*2+2,cardinality(slots)) then
                    next_stage := 'confirm';
                    offer := replace(receipt.action_key::text, '-', '');
                    selected_index := target_index;
                    select p.name, p.contact_phone, s.name into strict review_name, review_phone, review_service
                    from public.clinic_patients p
                    join public.clinic_services s on s.id = coalesce(treatment_service, p_config.exam_service_id)
                    where p.id = patient;
                    reply := concat_ws(E'\n',
                        case when managed_id is not null then '<b>٣. راجع تغيير موعد الكشف</b>'
                            when treatment_service is null then '<b>٣. راجع حجز الكشف</b>' else '<b>٣. راجع طلب العلاج</b>' end,
                        'الاسم: ' || dental_clinic.telegram_escape(left(review_name,120)),
                        'رقم التواصل: ' || coalesce(dental_clinic.telegram_escape(left(review_phone,30)), 'غير مسجل'),
                        'الخدمة: ' || dental_clinic.telegram_escape(left(review_service,100)),
                        'الموعد: ' || dental_clinic.telegram_when(slots[target_index],timezone));
                    keyboard := jsonb_build_array(
                        jsonb_build_array(jsonb_build_object('text',case when managed_id is not null then 'تأكيد تغيير الموعد'
                            when treatment_service is null then 'تأكيد الحجز' else 'إرسال طلب العلاج' end,
                            'callback_data','confirm:' || offer || ':' || target_index)),
                        jsonb_build_array(jsonb_build_object('text','اختيار موعد آخر',
                            'callback_data','page:' || offer || ':' || page)),
                        jsonb_build_array(dental_clinic.telegram_button('خروج من خطوات الحجز','leave:' || offer)));
                elsif selection[1] = 'confirm' and current_session.stage = 'confirm'
                    and target_index = current_session.selected_index then
                    if slots[target_index] < at_time then
                        reply := 'الموعد ده فات.';
                        show_dates := true;
                    else
                        begin
                            if managed_id is not null then
                                perform dental_clinic.change_patient_examination(receipt.action_key,receipt.sender_id,
                                    managed_id,managed_start,managed_version,slots[target_index]);
                                reply := E'<b>تم تغيير موعد الكشف</b>
' || dental_clinic.telegram_when(slots[target_index],timezone);
                                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                            elsif treatment_service is not null then
                                perform dental_clinic.telegram_request_treatment(p_config.integration_id,
                                    receipt.sender_id, receipt.action_key, treatment_service, slots[target_index]);
                                select name into treatment_name from public.clinic_services where id=treatment_service;
                                reply := E'<b>استلمنا طلب العلاج</b>
' || dental_clinic.telegram_escape(left(treatment_name,100))
                                    || ' · ' || dental_clinic.telegram_when(slots[target_index],timezone)
                                    || E'
في انتظار تأكيد الاستقبال. الموعد بيتأكد بعد مراجعة الاستقبال.';
                                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                            else
                                appointment := public.clinic_book_examination(receipt.action_key, p_config.exam_service_id,
                                slots[target_index], p_telegram_user_id => receipt.sender_id);
                                select n.id, 'تم تأكيد حجز الكشف يوم ' ||
                                    dental_clinic.telegram_when(a.starts_at,timezone) ||
                                    E'.\nالخدمة: ' || dental_clinic.telegram_escape(left(s.name,100))
                                    into strict notification, reply
                                from public.clinic_appointments a
                                join public.clinic_services s on s.id = a.service_id
                                join public.clinic_notifications n on n.appointment_id = a.id
                                where a.id = appointment and a.status = 'confirmed'
                                  and n.integration_id = p_config.integration_id and n.event = 'appointment_confirmed';
                                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي', 'bookings');
                            end if;
                            next_stage := null;
                        exception
                            when sqlstate 'P2201' then
                                next_stage := null;
                                if treatment_service is null then
                                    select id into existing_id from dental_clinic.active_obligations(clock_timestamp())
                                      where patient_id=patient and kind='examination' order by starts_at,id limit 1;
                                    select c.message,c.buttons into reply,keyboard
                                      from dental_clinic.telegram_exam_card(patient,existing_id,clock_timestamp(),timezone) c;
                                    reply := 'عندك بالفعل موعد كشف قائم.' || E'
' || coalesce(reply,'');
                                    keyboard := coalesce(keyboard,dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings'));
                                else
                                    reply := 'عندك طلب علاج أو موعد علاج قائم. تابع حالته من حجوزاتي وطلباتي.';
                                    keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                                end if;
                            when sqlstate 'P2202' then
                                next_stage := null;
                                reply := 'مش ممكن نكمّل حجز جديد بالرقم ده حاليًا. كلم الاستقبال عشان نساعدك.';
                                keyboard := dental_clinic.telegram_navigation('معلومات العيادة','clinic_info');
                            when sqlstate 'P2205' then
                                next_stage := 'phone';
                                reply := phone_prompt;
                                keyboard := contact_keyboard;
                            when sqlstate 'P2203' or sqlstate 'P2204' or insufficient_privilege then
                                if managed_id is null then raise; end if;
                                next_stage := null;
                                reply := 'اتغيّرت حالة الموعد أو وقت التغيير انتهى. راجع حجوزاتي وطلباتي أو كلم الاستقبال.';
                                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                            when exclusion_violation or invalid_parameter_value then
                            if sqlerrm = 'telegram_treatment_service_unavailable' then
                                next_stage := null;
                                reply := 'الخدمة دي لم تعد متاحة للطلب.';
                                keyboard := menu;
                            else
                                if sqlstate = '22023' and sqlerrm <> 'invalid_appointment_start' then raise; end if;
                                reply := case when managed_id is null then 'الموعد ده لم يعد متاحًا.'
                                    else 'الوقت الجديد مش متاح. موعدك الأصلي لسه مؤكد.' end;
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
                    page := coalesce((array_position(slots,return_day::timestamp at time zone 'UTC')-1)/2,0);
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                    reply := concat_ws(' ', reply,
                        '<b>١. اختار اليوم</b>');
                end if;
            end if;

            if preserve_session or action in ('bookings','treatment_requests','clinic_info') then
                -- Listing must not reset, extend, or replace a booking offer.
                null;
            elsif next_stage is null then
                delete from dental_clinic.telegram_sessions
                    where integration_id = p_config.integration_id and sender_id = receipt.sender_id;
            elsif action <> 'help'
                and (action <> 'unsupported' or show_dates or current_session.stage is distinct from next_stage) then
                insert into dental_clinic.telegram_sessions(integration_id,sender_id,stage,expires_at,offer_key,offered_slots,page,selected_index,
                    treatment_service_id,offered_treatment_services,managed_appointment_id,managed_original_start,managed_revision)
                    values (p_config.integration_id, receipt.sender_id, next_stage,
                        at_time + make_interval(secs => p_config.session_ttl_seconds),
                        case when next_stage in ('treatment_service','day','slot','confirm','cancel_exam') then offer end,
                        case when next_stage in ('day','slot','confirm') then slots end,
                        case when next_stage in ('treatment_service','day','slot','confirm','cancel_exam') then page end,
                        case when next_stage = 'confirm' then selected_index end,
                        case when next_stage in ('day','slot','confirm') then treatment_service end,
                        case when next_stage = 'treatment_service' then treatment_services end,
                        case when next_stage in ('day','slot','confirm','cancel_exam') then managed_id end,
                        case when next_stage in ('day','slot','confirm','cancel_exam') and managed_id is not null then managed_start end,
                        case when next_stage in ('day','slot','confirm','cancel_exam') and managed_id is not null then managed_version end)
                    on conflict (integration_id,sender_id) do update
                    set stage=excluded.stage, expires_at=excluded.expires_at,
                        offer_key=excluded.offer_key, offered_slots=excluded.offered_slots, page=excluded.page,
                        selected_index=excluded.selected_index, treatment_service_id=excluded.treatment_service_id,
                        offered_treatment_services=excluded.offered_treatment_services,
                        managed_appointment_id=excluded.managed_appointment_id,
                        managed_original_start=excluded.managed_original_start,
                        managed_revision=excluded.managed_revision;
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
        if receipt.attempts+1>=5 and chat=receipt.sender_id and action<>'ignore' then
            insert into dental_clinic.telegram_outbox(integration_id,update_id,chat_id,answer_id,message_text,keyboard)
            values(p_config.integration_id,receipt.update_id,chat,answer_id,
                'الخدمة اتعطلت مؤقتًا. راجع حجوزاتي وطلباتي قبل ما تحاول تاني.',
                dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings'))
            on conflict do nothing;
        end if;
        return 'processing_failed';
    end;
end
$$;
