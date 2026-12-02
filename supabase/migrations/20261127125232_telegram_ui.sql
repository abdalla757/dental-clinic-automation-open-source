-- TASK 22J. Deploy the variable-keyboard worker with this migration.
alter table dental_clinic.telegram_sessions
  add column presentation_revision smallint not null default 1;

create function dental_clinic.telegram_ui_heading(p_title text)
returns text language sql immutable set search_path = '' as $$
  select '<b>' || dental_clinic.telegram_escape(p_title) || '</b>'
$$;

create function dental_clinic.telegram_ui_field(p_label text,p_value text)
returns text language sql immutable set search_path = '' as $$
  select dental_clinic.telegram_ui_heading(p_label || ':') || ' ' ||
    chr(8296) || dental_clinic.telegram_escape(translate(coalesce(p_value,'غير متاح'),
      chr(8234)||chr(8235)||chr(8236)||chr(8237)||chr(8238)||chr(8294)||chr(8295)||chr(8296)||chr(8297),'')) || chr(8297)
$$;

create function dental_clinic.telegram_ui_menu()
returns jsonb language sql immutable set search_path = '' as $$
  select '[[{"text":"📅 حجز كشف أسنان","callback_data":"exam"}],
           [{"text":"🦷 طلب جلسة علاج","callback_data":"treatment"}],
           [{"text":"📋 حجوزاتي وطلباتي","callback_data":"bookings"}],
           [{"text":"✨ اسأل مساعد العيادة","callback_data":"help"}],
           [{"text":"ℹ️ معلومات العيادة","callback_data":"clinic_info"}]]'::jsonb
$$;

create function dental_clinic.telegram_ui_title()
returns text language sql immutable set search_path = '' as $$
  select '🦷 عيادة دكتور أحمد عدلو للأسنان'::text
$$;

create function dental_clinic.telegram_ui_welcome()
returns text language sql immutable set search_path = '' as $$
  select dental_clinic.telegram_ui_heading(dental_clinic.telegram_ui_title()) ||
    E'\n\nأهلاً بيك في عيادتنا 👋\n\nصحة أسنانك وراحتك تهمنا. دلوقتي تقدر تحجز وتتابع مواعيدك بكل سهولة.\n\nتحب نساعدك في إيه النهارده؟'
$$;

create function dental_clinic.telegram_ui_registration()
returns text language sql immutable set search_path = '' as $$
  select E'<b>تسجيل بياناتك</b>\n\nاكتب اسمك عشان الاستقبال يعرف حجز مين. بعدها هنطلب رقم للتواصل معاك بخصوص الموعد.'
$$;

create or replace function dental_clinic.telegram_navigation(p_text text default null,p_callback text default null)
returns jsonb language sql immutable set search_path = '' as $$
  select case when p_callback is null then '[]'::jsonb
    else jsonb_build_array(jsonb_build_array(dental_clinic.telegram_button(p_text,p_callback))) end
    || '[[{"text":"🏠 القائمة الرئيسية","callback_data":"start"}]]'::jsonb
$$;

create function dental_clinic.telegram_ui_keyboard_valid(p_keyboard jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  button_row jsonb;
  button jsonb;
  button_text text;
begin
  if jsonb_typeof(p_keyboard) is distinct from 'array' then
    return false;
  end if;
  if jsonb_array_length(p_keyboard)>12 then
    return false;
  end if;
  if jsonb_array_length(p_keyboard)=1 and p_keyboard #> '{0,0,request_contact}'='true'::jsonb then
    return jsonb_array_length(p_keyboard->0)=1
      and coalesce(char_length(p_keyboard #>> '{0,0,text}'),0) between 1 and 100
      and not (p_keyboard #> '{0,0}' ? 'callback_data');
  end if;
  for button_row in select jsonb_array_elements(p_keyboard) loop
    if jsonb_typeof(button_row) is distinct from 'array' then
      return false;
    end if;
    if jsonb_array_length(button_row) not between 1 and 3 then
      return false;
    end if;
    for button in select jsonb_array_elements(button_row) loop
      button_text := button->>'text';
      if jsonb_typeof(button) is distinct from 'object'
          or jsonb_typeof(button->'text') is distinct from 'string'
          or coalesce(char_length(btrim(button_text)),0) not between 1 and 100
          or jsonb_typeof(button->'callback_data') is distinct from 'string'
          or coalesce(octet_length(button->>'callback_data'),0) not between 1 and 64
          or button ? 'url' or button ? 'request_contact' then
        return false;
      end if;
    end loop;
  end loop;
  return true;
end
$$;

alter table dental_clinic.telegram_outbox
  drop constraint telegram_outbox_keyboard_check,
  add constraint telegram_outbox_keyboard_check check (dental_clinic.telegram_ui_keyboard_valid(keyboard));

create function dental_clinic.telegram_ui_page_size(p_dates boolean)
returns integer language sql immutable set search_path = '' as $$
  select case when p_dates then 8 else 24 end
$$;

create function dental_clinic.telegram_ui_step(p_step integer)
returns text language sql immutable set search_path = '' as $$
  select dental_clinic.telegram_ui_heading(case p_step
    when 1 then 'الخطوة 1 من 3 — اختيار اليوم'
    when 2 then 'الخطوة 2 من 3 — اختيار الساعة'
    else 'الخطوة 3 من 3 — مراجعة البيانات' end)
$$;

create or replace function dental_clinic.telegram_selection_keyboard(
    p_values timestamptz[],p_page integer,p_offer text,p_zone text,p_dates boolean
) returns jsonb language sql stable set search_path = '' as $$
  with config as (
    select dental_clinic.telegram_ui_page_size(p_dates) size,case when p_dates then 2 else 3 end width,
      (case when p_dates then 'date:' else 'slot:' end) || p_offer || ':' choice,
      (case when p_dates then 'date-page:' else 'page:' end) || p_offer || ':' paging
  ), choices as (
    select (i-c.size*p_page-1)/c.width row_no,
      jsonb_agg(dental_clinic.telegram_button(
        case when p_dates then dental_clinic.telegram_date_label((p_values[i] at time zone 'UTC')::date)
          else dental_clinic.telegram_time_label(p_values[i] at time zone p_zone) end,c.choice || i) order by i) buttons
    from config c cross join lateral generate_series(c.size*p_page+1,least(c.size*(p_page+1),cardinality(p_values))) i
    group by (i-c.size*p_page-1)/c.width
  ), navigation as (
    select
      case when p_page>0 then jsonb_build_array(dental_clinic.telegram_button(
        case when p_dates then 'الأيام السابقة' else 'المواعيد السابقة' end,c.paging || (p_page-1))) else '[]'::jsonb end
      || case when c.size*(p_page+1)<cardinality(p_values) then jsonb_build_array(dental_clinic.telegram_button(
        case when p_dates then 'عرض أيام أخرى' else 'عرض مواعيد أخرى' end,c.paging || (p_page+1))) else '[]'::jsonb end buttons
    from config c
  )
  select coalesce((select jsonb_agg(buttons order by row_no) from choices),'[]'::jsonb)
    || case when jsonb_array_length(n.buttons)>0 then jsonb_build_array(n.buttons) else '[]'::jsonb end
    || case when not p_dates then jsonb_build_array(jsonb_build_array(
        dental_clinic.telegram_button('اختيار يوم آخر','back:' || p_offer))) else '[]'::jsonb end
    || jsonb_build_array(jsonb_build_array(dental_clinic.telegram_button('إلغاء خطوات الحجز','leave:' || p_offer)))
  from navigation n
$$;

create function dental_clinic.telegram_ui_clinic_section(p_section text)
returns text language sql stable set search_path = '' as $$
  with hours_grouped as (
    select opens_at,closes_at,array_agg(iso_day::integer order by (iso_day+1)%7) days
    from public.clinic_working_hours group by opens_at,closes_at
  ), hours as (
    select string_agg(
      case when days=array[6,7,1,2,3,4]::integer[] then 'من السبت للخميس' else
        (select string_agg(names[d],'، ' order by i) from unnest(days) with ordinality x(d,i)) end
      || ': ' || dental_clinic.telegram_time_label(date '2000-01-01'+opens_at)
      || ' – ' || dental_clinic.telegram_time_label(date '2000-01-01'+closes_at),
      E'\n' order by (days[1]+1)%7,opens_at) label
    from hours_grouped cross join lateral (
      select array['الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت','الأحد'] names
    ) d
  ), services as (
    select string_agg('• ' || dental_clinic.telegram_escape(
      case when length(s.name)>48 then left(s.name,47) || '…' else s.name end),E'\n' order by s.kind,s.name,s.id) label
    from (select id,name,kind from public.clinic_services s where s.active and
      (s.telegram_treatment_enabled or exists(select 1 from dental_clinic.telegram_settings t where t.exam_service_id=s.id))
      order by kind,name,id limit 12) s
  )
  select case p_section
    when 'hours' then concat_ws(E'\n','<b>🕒 مواعيد العمل</b>',coalesce(hours.label,'مواعيد العمل مش متاحة دلوقتي.'),
      case when not exists(select 1 from public.clinic_working_hours where iso_day=5) then 'الجمعة: مغلق' end,
      case when exists(select 1 from public.clinic_settings where timezone='Africa/Cairo') then 'بتوقيت القاهرة' end)
    when 'services' then E'<b>🦷 الخدمات المتاحة على تيليجرام</b>\n' || coalesce(services.label,'مفيش خدمات متاحة للطلب حاليًا.')
    when 'address' then E'<b>📍 بيانات تجريبية للعرض فقط</b>\nالعنوان (DEMO): الإسماعيلية، شارع تجريبي، مبنى 10\nالهاتف (DEMO): <code>01000000000</code>\nالموقع (DEMO): <code>https://example.com/clinic-location</code>'
  end
  from hours cross join services
$$;

create or replace function dental_clinic.telegram_public_clinic_info()
returns text language sql stable set search_path = '' as $$
  select concat_ws(E'\n\n',dental_clinic.telegram_ui_heading(dental_clinic.telegram_ui_title()),
    dental_clinic.telegram_ui_clinic_section('hours'),dental_clinic.telegram_ui_clinic_section('services'),
    dental_clinic.telegram_ui_clinic_section('address'))
$$;

create function dental_clinic.telegram_ui_help(p_action text,p_offer text)
returns table (message text,buttons jsonb) language sql stable set search_path = '' as $$
  select case p_action
    when 'faq_hours' then dental_clinic.telegram_ui_clinic_section('hours')
    when 'faq_services' then dental_clinic.telegram_ui_clinic_section('services')
    when 'faq_address' then dental_clinic.telegram_ui_clinic_section('address')
    when 'faq_booking' then E'<b>📅 طريقة الحجز</b>\n\nاختار حجز كشف أو طلب جلسة علاج. لو أول مرة، اكتب اسمك ورقم التواصل. اختار اليوم والساعة وراجع البيانات. حجز الكشف بيتأكد لو الموعد متاح، وطلب العلاج بيستنى تأكيد الاستقبال.'
    when 'faq_manage' then E'<b>تغيير أو إلغاء موعد</b>\n\nافتح حجوزاتي وطلباتي. تقدر تغيّر أو تلغي الكشف قبل الموعد بساعتين على الأقل وقبل تسجيل الوصول. للمواعيد التانية، كلم الاستقبال.'
    when 'faq_other' then E'<b>الحجز لشخص آخر</b>\n\nلو بتحجز لشخص تاني، خلّيه يحجز من حسابه على تيليجرام، أو اطلب مساعدة الاستقبال. مشاركة نفس رقم التواصل ما بتدمجش التسجيلات.'
    else E'<b>✨ مساعد العيادة الذكي</b>\n\nأهلاً بيك في مساعد عيادة دكتور أحمد عدلو للأسنان.\nتقدر تعرف معلومات عن العيادة والخدمات وطريقة الحجز ومتابعة مواعيدك.\n\nالمحادثة الذكية هتكون متاحة قريبًا. تقدر تستخدم الأسئلة السريعة حاليًا.'
  end,
  case when p_action in ('help','text') then
    '[[{"text":"🕒 مواعيد العمل","callback_data":"faq_hours"},{"text":"🦷 خدمات العيادة","callback_data":"faq_services"}],
      [{"text":"📅 طريقة الحجز","callback_data":"faq_booking"},{"text":"📍 عنوان العيادة","callback_data":"faq_address"}],
      [{"text":"تغيير أو إلغاء موعد","callback_data":"faq_manage"}],
      [{"text":"الحجز لشخص آخر","callback_data":"faq_other"}]]'::jsonb
    || case when p_offer is not null then jsonb_build_array(jsonb_build_array(
      dental_clinic.telegram_button('رجوع لاختيار الموعد','resume:' || p_offer))) else dental_clinic.telegram_navigation() end
  when p_offer is not null then '[[{"text":"رجوع للأسئلة السريعة","callback_data":"help"}]]'::jsonb
  else dental_clinic.telegram_navigation('رجوع للأسئلة السريعة','help') end
$$;

create function dental_clinic.telegram_ui_review(
    p_name text,p_phone text,p_service text,p_selected timestamptz,p_previous timestamptz,p_zone text
) returns text language sql stable set search_path = '' as $$
  select concat_ws(E'\n',dental_clinic.telegram_ui_step(3),'',
    dental_clinic.telegram_ui_field('الاسم',left(p_name,120)),
    dental_clinic.telegram_ui_field('رقم التواصل',left(p_phone,30)),
    dental_clinic.telegram_ui_field('الخدمة',left(p_service,100)),
    case when p_previous is not null then dental_clinic.telegram_ui_field('الموعد الحالي',dental_clinic.telegram_when(p_previous,p_zone)) end,
    case when p_previous is not null then '<b>الموعد المقترح</b>' end,
    dental_clinic.telegram_ui_field('اليوم',dental_clinic.telegram_date_label((p_selected at time zone p_zone)::date)),
    dental_clinic.telegram_ui_field('الساعة',dental_clinic.telegram_time_label(p_selected at time zone p_zone)))
$$;

create function dental_clinic.telegram_ui_records(
    p_patient uuid,p_zone text,p_now timestamptz,p_page integer,p_history boolean
) returns table(message text,buttons jsonb) language sql stable set search_path = '' as $$
  with records as (
    select a.id,a.starts_at stamp,s.name,false is_request,
      case a.status when 'confirmed' then 'مؤكد' when 'checked_in' then 'تم تسجيل الوصول'
        when 'in_progress' then 'الزيارة جارية' when 'completed' then 'مكتمل'
        when 'cancelled' then 'ملغي' when 'no_show' then 'لم يحضر' end label,
      case when not p_history and s.kind='examination' and a.source_appointment_id is null
        then 'xm:' || replace(a.id::text,'-','') || ':' || a.schedule_revision end manage
    from public.clinic_appointments a join public.clinic_services s on s.id=a.service_id
    where a.patient_id=p_patient and p_history=(a.status in ('completed','cancelled','no_show'))
    union all
    select r.id,r.requested_start,s.name,true,
      case r.status when 'pending_approval' then 'في انتظار تأكيد الاستقبال'
        when 'rejected' then 'الطلب مرفوض' when 'expired' then 'انتهت مهلة الطلب'
        when 'approved' then 'تمت الموافقة على الطلب' end,null
    from public.clinic_treatment_requests r join public.clinic_services s on s.id=r.service_id
    where r.patient_id=p_patient and (
      (not p_history and r.status='pending_approval') or
      (p_history and (r.status in ('rejected','expired') or (r.status='approved' and not exists (
        select 1 from public.clinic_appointments a where a.treatment_request_id=r.id and a.patient_id=p_patient)))))
  ), numbered as (
    select *,row_number() over (order by
      case when not p_history then is_request end,
      case when not p_history then stamp end asc nulls last,
      case when p_history then stamp end desc nulls last,id) number
    from records where p_history or not is_request
  ), visible as (
    select * from numbered where number between p_page*6+1 and p_page*6+6
    union all
    select *,0::bigint from records where not p_history and is_request
  ), lines as (
    select is_request,string_agg('• ' || dental_clinic.telegram_escape(left(name,100)) || ' · ' ||
      coalesce(dental_clinic.telegram_when(stamp,p_zone),'الوقت غير محدد') || E'\n  ' || label,
      E'\n' order by number,stamp,id) line
    from visible group by is_request
  ), pagination as (
    select
      case when p_page>0 then jsonb_build_array(dental_clinic.telegram_button('السابق',
        (case when p_history then 'history:' else 'bookings:' end) || (p_page-1))) else '[]'::jsonb end
      || case when exists(select 1 from numbered where number>p_page*6+6) then
        jsonb_build_array(dental_clinic.telegram_button('عرض المزيد',
          (case when p_history then 'history:' else 'bookings:' end) || (p_page+1))) else '[]'::jsonb end buttons
  )
  select concat_ws(E'\n\n',
    case when p_history then '<b>السجل السابق</b>' else '<b>📋 حجوزاتي وطلباتي</b>' end,
    (case when p_history then E'<b>المواعيد السابقة</b>\n' else E'<b>المواعيد القائمة والقادمة</b>\n' end) ||
      coalesce((select line from lines where not is_request),'مفيش مواعيد في الصفحة دي.'),
    (case when p_history then E'<b>طلبات العلاج السابقة</b>\n' else E'<b>طلبات العلاج المعلقة</b>\n' end) ||
      coalesce((select line from lines where is_request),'مفيش طلبات في الصفحة دي.')),
    coalesce((select jsonb_agg(jsonb_build_array(dental_clinic.telegram_button(
      'إدارة كشف ' || dental_clinic.telegram_date_label((stamp at time zone p_zone)::date),manage)) order by number)
      from visible where manage is not null),'[]'::jsonb)
    || case when jsonb_array_length(p.buttons)>0 then jsonb_build_array(p.buttons) else '[]'::jsonb end
    || dental_clinic.telegram_navigation(case when p_history then 'الحجوزات والطلبات الحالية' else 'عرض السجل السابق' end,
      case when p_history then 'bookings' else 'history' end)
  from pagination p
$$;

create or replace function dental_clinic.telegram_bookings(p_patient uuid,p_zone text,p_at timestamptz,p_page integer)
returns table(message text,buttons jsonb) language sql stable set search_path = '' as $$
  select * from dental_clinic.telegram_ui_records(p_patient,p_zone,p_at,p_page,false)
$$;

create or replace function dental_clinic.telegram_exam_card(p_patient uuid,p_id uuid,p_now timestamptz,p_zone text)
returns table(message text,buttons jsonb) language sql stable set search_path = '' as $$
  select concat_ws(E'\n','<b>📅 موعد الكشف</b>','',
    dental_clinic.telegram_ui_field('الخدمة',left(s.name,100)),
    dental_clinic.telegram_ui_field('الموعد',dental_clinic.telegram_when(a.starts_at,p_zone)),
    dental_clinic.telegram_ui_field('الحالة',case a.status
      when 'confirmed' then 'مؤكد' when 'checked_in' then 'تم تسجيل الوصول' else 'الزيارة جارية' end)),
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

revoke all on function dental_clinic.telegram_ui_heading(text),dental_clinic.telegram_ui_field(text,text),
  dental_clinic.telegram_ui_menu(),dental_clinic.telegram_ui_title(),dental_clinic.telegram_ui_welcome(),
  dental_clinic.telegram_ui_registration(),dental_clinic.telegram_ui_keyboard_valid(jsonb),
  dental_clinic.telegram_ui_page_size(boolean),dental_clinic.telegram_ui_step(integer),
  dental_clinic.telegram_ui_clinic_section(text),dental_clinic.telegram_ui_help(text,text),
  dental_clinic.telegram_ui_review(text,text,text,timestamptz,timestamptz,text),
  dental_clinic.telegram_ui_records(uuid,text,timestamptz,integer,boolean)
  from public,anon,authenticated,service_role,clinic_telegram_worker;

create or replace function dental_clinic.telegram_treatment_keyboard(p_ids uuid[],p_page integer,p_offer text)
returns jsonb language sql stable set search_path = '' as $$
  with options as (
    select i, dental_clinic.telegram_button(left(s.name,56),'service:' || p_offer || ':' || i) button
    from generate_series(p_page*4+1,least(p_page*4+4,cardinality(p_ids))) i
    join public.clinic_services s on s.id=p_ids[i] and s.active and s.telegram_treatment_enabled
  )
  select coalesce((select jsonb_agg(jsonb_build_array(button) order by i) from options),'[]'::jsonb)
    || case when cardinality(p_ids)>4 then jsonb_build_array(jsonb_build_array(dental_clinic.telegram_button(
      'عرض خدمات أخرى','services:' || p_offer || ':' || ((p_page+1) % ((cardinality(p_ids)+3)/4)))))
      else '[]'::jsonb end
    || jsonb_build_array(jsonb_build_array(dental_clinic.telegram_button('إلغاء خطوات الحجز','leave:' || p_offer)))
$$;

create or replace function dental_clinic.materialize_notice(p_integration uuid,p_now timestamptz) returns void
language sql set search_path = '' as $$
    insert into dental_clinic.telegram_outbox(integration_id,chat_id,message_text,keyboard,booking_notification_id,next_attempt_at)
    select p_integration, destination.chat,
        case n.event
          when 'appointment_confirmed' then concat_ws(E'\n\n',
            dental_clinic.telegram_ui_heading(case
              when a.source_appointment_id is not null then '✅ تم تأكيد موعد المتابعة'
              when a.treatment_request_id is not null then '✅ الاستقبال أكد موعد العلاج'
              else '✅ تم تأكيد الموعد' end),
            dental_clinic.telegram_ui_field('الخدمة',left(service.name,100)),
            dental_clinic.telegram_ui_field('الموعد',stamp.label))
          when 'appointment_reminder' then E'<b>⏰ تذكير بموعدك</b>\n\n' || dental_clinic.telegram_ui_field('الموعد',stamp.label)
          when 'appointment_cancelled' then E'<b>تم إلغاء الموعد</b>\n\n' || dental_clinic.telegram_ui_field('الموعد',stamp.label)
            || E'\nكلم الاستقبال لترتيب موعد بديل أو افتح حجوزاتي وطلباتي.'
          when 'treatment_rejected' then E'<b>طلب العلاج لم يتم تأكيده</b>\n\nتقدر تبعت طلب جديد أو تتواصل مع الاستقبال لترتيب بديل.'
          when 'treatment_expired' then E'<b>انتهت مهلة طلب العلاج</b>\n\nتقدر تبعت طلب جديد.'
          when 'treatment_hold_released' then E'<b>تم تحرير الحجز المؤقت</b>\n\nطلب العلاج لسه في انتظار مراجعة الاستقبال.'
        end,
        case when n.event in ('appointment_cancelled','treatment_rejected','treatment_expired','treatment_hold_released') then
            '[[{"text":"📅 حجز كشف أسنان","callback_data":"exam"}],[{"text":"🦷 طلب جلسة علاج","callback_data":"treatment"}],[{"text":"📋 حجوزاتي وطلباتي","callback_data":"bookings"}]]'::jsonb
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
    active_booking boolean;
    date_page_size constant integer := dental_clinic.telegram_ui_page_size(true);
    slot_page_size constant integer := dental_clinic.telegram_ui_page_size(false);
    keyboard jsonb := '[]'::jsonb;
    contact_keyboard constant jsonb := '[[{"text":"مشاركة رقم التواصل","request_contact":true}]]';
    phone_prompt constant text := E'<b>رقم التواصل</b>\n\nرقمك بيساعد الاستقبال يتواصل معاك بخصوص موعدك. شاركه من الزر أو اكتبه بنفسك.';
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
    menu constant jsonb := dental_clinic.telegram_ui_menu();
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
        if action = 'callback' and value in ('start','help','cancel','treatment_requests','clinic_info','bookings','history',
            'faq_hours','faq_services','faq_address','faq_booking','faq_manage','faq_other') then action := value; end if;
        if action = 'callback' and value ~ '^(bookings|appointments|history):[0-9]{1,5}$' then
            action := case when value like 'history:%' then 'history' else 'bookings' end;
        end if;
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

            active_booking := not expired and current_session.offer_key is not null;
            if action = 'start' and active_booking then
                action := 'callback';
                value := 'leave:' || current_session.offer_key;
            end if;

            if active_booking and current_session.presentation_revision=1 and action='callback'
                and coalesce(value,'') ~ ('^(date|date-page|slot|page|confirm|back|resume):'
                    || current_session.offer_key || '(:[0-9]+)?$') then
                -- Old keyboards used two choices per page. Reissue from authoritative availability
                -- with a fresh token instead of interpreting an old selection under new bounds.
                show_dates := true;
                reply := 'حدّثنا شاشة المواعيد. اختار من الأزرار الجديدة.';
            elsif action = 'start' then
                if patient is null then
                    next_stage := 'name';
                    reply := dental_clinic.telegram_ui_registration();
                elsif not exists (select 1 from public.clinic_patients p
                    where p.id=patient and dental_clinic.contact_key(p.contact_phone) is not null) then
                    next_stage := 'phone';
                    reply := phone_prompt;
                    keyboard := contact_keyboard;
                else
                    reply := dental_clinic.telegram_ui_welcome();
                    keyboard := menu;
                end if;
            elsif action in ('help','faq_hours','faq_services','faq_address','faq_booking','faq_manage','faq_other')
                or (action='text' and (coalesce(current_session.stage,'') not in ('name','phone') or expired)) then
                preserve_session := true;
                select h.message,h.buttons into reply,keyboard
                from dental_clinic.telegram_ui_help(action,case when active_booking then current_session.offer_key end) h;
            elsif action = 'cancel' then
                reply := 'تم إنهاء خطوات الحجز الحالية. أي موعد مؤكد يظل كما هو.';
                if patient is not null then keyboard := menu; end if;
            elsif action = 'clinic_info' then
                reply := dental_clinic.telegram_public_clinic_info();
                keyboard := dental_clinic.telegram_navigation('مساعدة', 'help');
            elsif action in ('bookings','treatment_requests','history') then
                appointments_page := coalesce(substring(value from ':([0-9]{1,5})$')::integer,0);
                select b.message,b.buttons into reply,keyboard
                    from dental_clinic.telegram_ui_records(patient,timezone,at_time,appointments_page,action='history') b;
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
                    reply := E'<b>تأكيد إلغاء الكشف</b>\n\n' ||
                      dental_clinic.telegram_ui_field('الموعد',dental_clinic.telegram_when(target_appointment.starts_at,timezone))
                      || E'\n\nعايز تلغي الموعد ده؟';
                    keyboard := jsonb_build_array(jsonb_build_array(
                      dental_clinic.telegram_button('أيوه، ألغِ الموعد','xy:' || offer),
                      dental_clinic.telegram_button('احتفظ بالموعد','xm:' || management[2] || ':' || management[3])));
                end if;
            elsif action='callback' and value like 'xy:%' then
                if current_session.stage='cancel_exam' and not expired and value='xy:' || current_session.offer_key then
                    begin
                        perform dental_clinic.change_patient_examination(receipt.action_key,receipt.sender_id,
                          managed_id,managed_start,managed_version,null);
                        reply := E'<b>تم إلغاء موعد الكشف</b>\n\n' ||
                          dental_clinic.telegram_ui_field('الموعد',dental_clinic.telegram_when(managed_start,timezone));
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
                reply := E'<b>إلغاء خطوات الحجز</b>\n\nتخرج من الاختيار؟ أي حجز مؤكد هيفضل زي ما هو.';
                preserve_session := true;
                keyboard := jsonb_build_array(jsonb_build_array(
                    dental_clinic.telegram_button('كمّل الاختيار','resume:' || current_session.offer_key),
                    dental_clinic.telegram_button('أيوه، اخرج','exit:' || current_session.offer_key)));
            elsif action='callback' and value='exit:' || current_session.offer_key then
                reply := 'تم إنهاء خطوات الاختيار.';
                keyboard := menu;
            elsif action='callback' and current_session.stage in ('day','slot','confirm','treatment_service','cancel_exam') and
                value='resume:' || current_session.offer_key then
                offer := replace(receipt.action_key::text,'-','');
                slots := current_session.offered_slots;
                page := current_session.page;
                next_stage := case when current_session.stage='confirm' then 'slot' else current_session.stage end;
                if next_stage='day' then
                    reply := dental_clinic.telegram_ui_step(1);
                    keyboard := dental_clinic.telegram_date_keyboard(slots,page,offer);
                elsif next_stage='slot' then
                    reply := dental_clinic.telegram_ui_step(2);
                    keyboard := dental_clinic.telegram_slot_keyboard(slots,page,offer,timezone);
                elsif next_stage='treatment_service' then
                    reply := '<b>اختيار خدمة العلاج</b>';
                    keyboard := dental_clinic.telegram_treatment_keyboard(treatment_services,page,offer);
                else
                    reply := E'<b>تأكيد إلغاء الكشف</b>\n\n' ||
                      dental_clinic.telegram_ui_field('الموعد',dental_clinic.telegram_when(managed_start,timezone));
                    keyboard := jsonb_build_array(jsonb_build_array(
                      dental_clinic.telegram_button('أيوه، ألغِ الموعد','xy:' || offer),
                      dental_clinic.telegram_button('احتفظ بالموعد','xm:' || replace(managed_id::text,'-','') || ':' || managed_version)));
                end if;
            elsif action='callback' and current_session.stage in ('slot','confirm') and
                value='back:' || current_session.offer_key then
                return_day := (current_session.offered_slots[1] at time zone timezone)::date;
                show_dates := true;
            elsif action = 'callback' and value = 'exam' then
                if patient is null then
                    next_stage := 'name';
                    reply := dental_clinic.telegram_ui_registration();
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
                    reply := dental_clinic.telegram_ui_registration();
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
                        reply := E'<b>اختيار خدمة العلاج</b>\n\nاختار الخدمة اللي محتاجها. الحجز بيتأكد بعد مراجعة الاستقبال.';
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
                    reply := phone_prompt || E'\n\nحفظنا اسمك.';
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
                            reply := E'<b>حفظنا رقم التواصل ✅</b>\n\nتقدر دلوقتي تختار الخدمة من القائمة.';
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
                    and abs(target_index-page)=1 and target_index>=0 and target_index*date_page_size<cardinality(slots) then
                    page := target_index;
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                    reply := dental_clinic.telegram_ui_step(1);
                elsif selection[2] = offer and selection[1] = 'date'
                    and target_index between page * date_page_size + 1 and least((page+1) * date_page_size,cardinality(slots)) then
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
                        reply := dental_clinic.telegram_ui_step(2) || E'\n\n' || dental_clinic.telegram_date_label(day);
                    end if;
                else
                    preserve_session := true;
                    reply := 'اختيار اليوم ده قديم. استخدم أزرار الشاشة الحالية.';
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
                elsif selection[1] = 'page' and target_index >= 0 and target_index * slot_page_size < cardinality(slots)
                    and (abs(target_index-page)=1 or (current_session.stage='confirm' and target_index=page)) then
                    page := target_index;
                    offer := replace(receipt.action_key::text,'-','');
                    keyboard := dental_clinic.telegram_slot_keyboard(slots, page, offer, timezone);
                    reply := dental_clinic.telegram_ui_step(2);
                elsif selection[1] = 'slot' and target_index between page*slot_page_size+1 and least((page+1)*slot_page_size,cardinality(slots)) then
                    next_stage := 'confirm';
                    offer := replace(receipt.action_key::text, '-', '');
                    selected_index := target_index;
                    select p.name, p.contact_phone, s.name into strict review_name, review_phone, review_service
                    from public.clinic_patients p
                    join public.clinic_services s on s.id = coalesce(treatment_service, p_config.exam_service_id)
                    where p.id = patient;
                    reply := dental_clinic.telegram_ui_review(review_name,review_phone,review_service,slots[target_index],managed_start,timezone);
                    keyboard := jsonb_build_array(
                        jsonb_build_array(jsonb_build_object('text',case when managed_id is not null then 'تأكيد تغيير الموعد'
                            when treatment_service is null then 'تأكيد الحجز' else 'إرسال طلب العلاج' end,
                            'callback_data','confirm:' || offer || ':' || target_index)),
                        jsonb_build_array(jsonb_build_object('text','اختيار ساعة أخرى',
                            'callback_data','page:' || offer || ':' || page)),
                        jsonb_build_array(dental_clinic.telegram_button('اختيار يوم آخر','back:' || offer)),
                        jsonb_build_array(dental_clinic.telegram_button('إلغاء خطوات الحجز','leave:' || offer)));
                elsif selection[1] = 'confirm' and current_session.stage = 'confirm'
                    and target_index = current_session.selected_index then
                    if slots[target_index] < at_time then
                        reply := 'الموعد ده فات. اختار موعد تاني.';
                        show_dates := true;
                    else
                        begin
                            if managed_id is not null then
                                perform dental_clinic.change_patient_examination(receipt.action_key,receipt.sender_id,
                                    managed_id,managed_start,managed_version,slots[target_index]);
                                reply := E'<b>✅ تم تغيير موعد الكشف</b>\n\n'
                                  || dental_clinic.telegram_ui_field('الموعد الجديد',dental_clinic.telegram_when(slots[target_index],timezone));
                                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                            elsif treatment_service is not null then
                                perform dental_clinic.telegram_request_treatment(p_config.integration_id,
                                    receipt.sender_id, receipt.action_key, treatment_service, slots[target_index]);
                                select name into treatment_name from public.clinic_services where id=treatment_service;
                                reply := concat_ws(E'\n', '<b>استلمنا طلب العلاج</b>','',
                                  dental_clinic.telegram_ui_field('الخدمة',left(treatment_name,100)),
                                  dental_clinic.telegram_ui_field('الوقت المطلوب',dental_clinic.telegram_when(slots[target_index],timezone)),
                                  '', 'طلبك لسه في انتظار تأكيد الاستقبال. الحجز المؤقت مدته 10 دقايق، والطلب بيفضل للمراجعة بعد انتهاء الحجز المؤقت.');
                                keyboard := dental_clinic.telegram_navigation('حجوزاتي وطلباتي','bookings');
                            else
                                appointment := public.clinic_book_examination(receipt.action_key, p_config.exam_service_id,
                                slots[target_index], p_telegram_user_id => receipt.sender_id);
                                select n.id, concat_ws(E'\n','<b>✅ تم تأكيد حجز الكشف</b>','',
                                    dental_clinic.telegram_ui_field('الخدمة',left(s.name,100)),
                                    dental_clinic.telegram_ui_field('الموعد',dental_clinic.telegram_when(a.starts_at,timezone)))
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
                                reply := case when managed_id is null then 'الموعد ده بقى غير متاح. اختار يوم أو ساعة تانية.'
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
                reply := 'استخدم أزرار الشاشة الحالية عشان تكمّل.';
                keyboard := case when active_booking then jsonb_build_array(jsonb_build_array(
                    dental_clinic.telegram_button('إلغاء خطوات الحجز','leave:' || current_session.offer_key)))
                  else dental_clinic.telegram_navigation('الأسئلة السريعة','help') end;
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
                    page := coalesce((array_position(slots,return_day::timestamp at time zone 'UTC')-1)/date_page_size,0);
                    keyboard := dental_clinic.telegram_date_keyboard(slots, page, offer);
                    reply := concat_ws(E'\n\n', reply,dental_clinic.telegram_ui_step(1));
                end if;
            end if;

            if preserve_session or action in ('bookings','treatment_requests','history','clinic_info') then
                -- Listing must not reset, extend, or replace a booking offer.
                null;
            elsif next_stage is null then
                delete from dental_clinic.telegram_sessions
                    where integration_id = p_config.integration_id and sender_id = receipt.sender_id;
            elsif action <> 'help'
                and (action <> 'unsupported' or show_dates or current_session.stage is distinct from next_stage) then
                insert into dental_clinic.telegram_sessions(integration_id,sender_id,stage,expires_at,offer_key,offered_slots,page,selected_index,
                    treatment_service_id,offered_treatment_services,managed_appointment_id,managed_original_start,managed_revision,presentation_revision)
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
                        case when next_stage in ('day','slot','confirm','cancel_exam') and managed_id is not null then managed_version end,2)
                    on conflict (integration_id,sender_id) do update
                    set stage=excluded.stage, expires_at=excluded.expires_at,
                        offer_key=excluded.offer_key, offered_slots=excluded.offered_slots, page=excluded.page,
                        selected_index=excluded.selected_index, treatment_service_id=excluded.treatment_service_id,
                        offered_treatment_services=excluded.offered_treatment_services,
                        managed_appointment_id=excluded.managed_appointment_id,
                        managed_original_start=excluded.managed_original_start,
                        managed_revision=excluded.managed_revision,presentation_revision=excluded.presentation_revision;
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
