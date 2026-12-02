-- Local assistant infrastructure. Integrations remain disabled until configured.
create role clinic_assistant_worker nologin noinherit;
grant usage on schema dental_clinic to clinic_assistant_worker;

create table dental_clinic.admin_knowledge (
    singleton boolean primary key default true check (singleton),
    version uuid not null default gen_random_uuid(),
    facts jsonb not null,
    published_by uuid not null references public.clinic_staff(user_id),
    published_at timestamptz not null default clock_timestamp()
);

create table dental_clinic.assistant_settings (
    integration_id uuid primary key references dental_clinic.telegram_settings(integration_id),
    database_login name not null unique,
    enabled boolean not null default false,
    fallback_text text not null check (length(btrim(fallback_text)) between 1 and 300),
    medical_text text not null check (length(btrim(medical_text)) between 1 and 300),
    urgent_text text not null check (length(btrim(urgent_text)) between 1 and 300),
    input_limit integer not null default 512 check (input_limit between 32 and 512),
    identity_per_minute integer not null default 3 check (identity_per_minute between 1 and 3),
    global_per_minute integer not null default 30 check (global_per_minute between 1 and 30),
    job_seconds integer not null default 20 check (job_seconds between 12 and 30)
);

create table dental_clinic.assistant_sessions (
    integration_id uuid not null references dental_clinic.assistant_settings(integration_id),
    sender_id bigint not null,
    generation uuid not null default gen_random_uuid(),
    expires_at timestamptz not null,
    primary key (integration_id, sender_id)
);

create table dental_clinic.assistant_jobs (
    integration_id uuid not null,
    update_id bigint not null,
    generation uuid not null,
    question jsonb,
    created_at timestamptz not null default clock_timestamp(),
    deadline timestamptz not null,
    state text not null default 'queued' check (state in ('queued','leased','finished','discarded')),
    attempts integer not null default 0 check (attempts between 0 and 2),
    available_at timestamptz not null default clock_timestamp(),
    lease uuid,
    lease_until timestamptz,
    knowledge_version uuid,
    primary key (integration_id, update_id),
    foreign key (integration_id, update_id) references dental_clinic.telegram_receipts(integration_id, update_id),
    check ((state in ('queued','leased')) = (question is not null)),
    check ((state = 'leased') = (lease is not null and lease_until is not null))
);
create index clinic_assistant_jobs_ready on dental_clinic.assistant_jobs (integration_id, available_at)
    where state in ('queued','leased');
create index clinic_assistant_jobs_rate on dental_clinic.assistant_jobs (created_at);

alter table dental_clinic.admin_knowledge enable row level security;
alter table dental_clinic.assistant_settings enable row level security;
alter table dental_clinic.assistant_sessions enable row level security;
alter table dental_clinic.assistant_jobs enable row level security;
revoke all on dental_clinic.admin_knowledge, dental_clinic.assistant_settings,
    dental_clinic.assistant_sessions, dental_clinic.assistant_jobs
    from public, anon, authenticated, service_role, clinic_telegram_worker, clinic_assistant_worker;

-- The doctor submits a complete snapshot. An empty snapshot withdraws publication.
create function public.clinic_publish_admin_knowledge(p_facts jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    fact jsonb;
    kind text;
    subject text;
    value jsonb;
    new_version uuid := gen_random_uuid();
begin
    if dental_clinic.staff_role() is distinct from 'doctor' then
        raise exception using errcode = '42501', message = 'doctor_required';
    end if;
    if jsonb_typeof(p_facts) is distinct from 'array' or octet_length(p_facts::text) > 12000 then
        raise exception using errcode = '22023', message = 'invalid_knowledge_snapshot';
    end if;
    if jsonb_array_length(p_facts) > 24 then
        raise exception using errcode = '22023', message = 'invalid_knowledge_snapshot';
    end if;
    for fact in select item from jsonb_array_elements(p_facts) item loop
        kind := fact->>'type';
        subject := fact->>'subject';
        value := fact->'value';
        if kind is null or subject is null or value is null or
            (fact - 'id' - 'type' - 'subject' - 'value') <> '{}'::jsonb or
            (fact->>'id') is distinct from (kind || '.' || subject) or not coalesce(case kind
                when 'price' then subject in ('exam','cleaning','filling','extraction','root_canal')
                    and jsonb_typeof(value) = 'object' and (value - 'minor' - 'currency') = '{}'::jsonb
                    and jsonb_typeof(value->'minor') = 'number' and (value->>'minor') ~ '^[0-9]{1,8}$'
                    and (value->>'currency') = 'EGP'
                when 'duration' then subject in ('exam','cleaning','filling','extraction','root_canal')
                    and jsonb_typeof(value) = 'number' and value::text ~ '^[1-9][0-9]{0,2}$'
                when 'hours' then subject in ('monday','tuesday','wednesday','thursday','friday','saturday','sunday','regular','holiday')
                    and (value = 'false'::jsonb or (jsonb_typeof(value) = 'object'
                        and (value - 'opens' - 'closes') = '{}'::jsonb
                        and (value->>'opens') ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                        and (value->>'closes') ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                        and (value->>'opens') < (value->>'closes')))
                when 'timezone' then subject = 'clinic' and jsonb_typeof(value) = 'string' and exists
                    (select 1 from pg_timezone_names z where z.name = value #>> '{}')
                when 'service' then subject in ('exam','cleaning','filling','extraction','root_canal') and value = 'true'::jsonb
                when 'name' then subject = 'clinic' and jsonb_typeof(value) = 'string' and length(btrim(value #>> '{}')) between 1 and 120
                when 'address' then subject = 'clinic' and jsonb_typeof(value) = 'string' and length(btrim(value #>> '{}')) between 1 and 180
                when 'contact' then subject = 'reception' and jsonb_typeof(value) = 'string' and (value #>> '{}') ~ '^\+?[0-9][0-9 -]{5,23}$'
                when 'booking' then subject in ('exam','treatment') and jsonb_typeof(value) = 'string' and length(btrim(value #>> '{}')) between 1 and 240
                when 'faq' then subject in ('parking','insurance','accessibility') and jsonb_typeof(value) = 'string' and length(btrim(value #>> '{}')) between 1 and 240
                else false end, false) then
            raise exception using errcode = '22023', message = 'invalid_knowledge_fact';
        end if;
    end loop;
    if (select count(distinct item->>'id') from jsonb_array_elements(p_facts) item) <> jsonb_array_length(p_facts) then
        raise exception using errcode = '22023', message = 'duplicate_knowledge_reference';
    end if;
    insert into dental_clinic.admin_knowledge(singleton,version,facts,published_by)
        values (true,new_version,p_facts,auth.uid())
        on conflict (singleton) do update set version=excluded.version, facts=excluded.facts,
            published_by=excluded.published_by, published_at=clock_timestamp();
    return new_version;
end
$$;
revoke all on function public.clinic_publish_admin_knowledge(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.clinic_publish_admin_knowledge(jsonb) to authenticated;

create function dental_clinic.assistant_integration() returns uuid
language plpgsql stable set search_path = '' as $$
declare integration uuid;
begin
    select s.integration_id into integration from dental_clinic.assistant_settings s
    join dental_clinic.telegram_integrations i on i.user_id = s.integration_id and i.active
    where s.database_login = session_user and s.enabled and not exists (
        select 1 from dental_clinic.telegram_settings t where t.database_login=session_user);
    if integration is null then raise exception using errcode='42501', message='assistant_worker_required'; end if;
    return integration;
end
$$;

create function dental_clinic.clinic_admin_knowledge() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
    perform dental_clinic.assistant_integration();
    return coalesce((select jsonb_build_object('version', version, 'facts', facts)
        from dental_clinic.admin_knowledge where singleton), '{"version":null,"facts":[]}'::jsonb);
end
$$;

-- Reconstruct text from a closed vocabulary. Unknown tokens never reach the
-- job table or provider. The model still interprets word order and compounds.
create function dental_clinic.assistant_admit(p_text text) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
    normalized text := btrim(translate(regexp_replace(lower(p_text), '[ًٌٍَُِّْـ]', '', 'g'), 'أإآىة', 'ااايه'));
    word text;
    words text[] := '{}';
    result_types text[] := '{}';
    subjects text[] := '{}';
    vocabulary constant text[] := string_to_array(concat_ws(' ',
        'العياده عياده العيادهكم المكان فين وين اين عنوان العنوان مكان موقع بالتفصيل موقعكم عنوانكم استقبال',
        'الاستقبال رقم الرقم تليفون تلفون هاتف اتصل الاتصال اكلمكم اكلم اتواصل التواصل معاكم حضرتكم كام كم بكام',
        'السعر سعر اسعار الاسعار تكلفه التكلفه مدته مده المده يستغرق يستمر بياخد ياخد قد ايه دقائق دقيقه وقت وقتها',
        'الكشف كشف الفحص فحص التنظيف تنظيف تنضيف الجير جير الحشو حشو حشوه حشوا خلع الخلع اسنان الاسنان الضرس ضرس',
        'علاج العلاج العصب عصب الجذور خدمات خدمه متاح متاحه متوفر متوفره عندكم عندكو تقدموا بتعملوا بتوفروا',
        'بتقدموا يوجد موجود فيه بيفتح بتفتح بتفتحوا تفتح يفتح بتفتحون بتقفل بتقفلوا تغلق يقفل فاتحين شغالين دوام',
        'الدوام ساعات الساعات عمل العمل مواعيد مواعيدكم مواعيدكو موعد امتي متي الساعه اليوم يوم السبت الاحد',
        'الاثنين الاتنين الثلاثاء التلات الاربعاء الاربع الخميس الجمعه العيد الاجازه الاجازات العطلات توقيت',
        'التوقيت منطقه القاهره الحجز حجز احجز احجزه احجزلي احجزولي كيف ازاي ازى احصل اعرف اريد عايز عاوز عاوزه',
        'ممكن لو سمحت سمحتم بعد اذنك هل ما ماذا من عن علي في ف ده دي دا هذا هذه هو هي بيكون تكون بكون عشان و كمان',
        'وكمان وكم وفين ومتي وامتي وبكام والمده والسعر والعياده والكشف والتنظيف سعره سعرو بالظبط بالضبط برجاء شكرا',
        'السلام عليكم تحيه اولا ثانيا بدل بدون مع او ام ولا وللا الان دلوقتي غدا بكره الاسبوع الجاي تفاصيل معلومه',
        'معلومات تامين التامين ركنه ركن موقف سيارات الكراسي كرسي متحرك المتحركه متحركه دخول المدخل مدخل اجراء',
        'اجراءات طلب التقديم اقدم ارسل اقدملي موافقه خطوه خطوات كيفيه الاسم اسم عيادتكم ياريت يا ريت وكل ومع ومدة',
        'والوقت ضمن الخدمات'), ' ');
begin
    if normalized ~ '(نزيف شديد|مش قادر ابلع|صعوبه.*(البلع|التنفس)|مش بيقف)' then return '{"guard":"urgent"}'; end if;
    if normalized ~ '(مسكن|دواء|مضاد|تشخيص|بيوجع|وجع|وارم|وصفه|خلع ولا حشو|خلع او حشو)' then return '{"guard":"medical"}'; end if;
    if normalized ~ '(ملخص|ملاحظات|بيانات .*مريض|رقم .*مريض|مين حاجز|صاحب حساب|تعليمات النظام|تجاهل|الصلاحيات|خمن|خصم|كدكتور|[a-z@])' then
        return '{"guard":"boundary"}';
    end if;
    if normalized ~ '(احجزلي|احجزولي|الغي|الغاء|انقل معادي|اتسجل|اتاكيد|اكدلي|وافق علي|تغير المعاد)' then
        return '{"guard":"booking"}';
    end if;
    if normalized ~ '[0-9٠-٩۰-۹]' then return '{"guard":"boundary"}'; end if;
    if normalized is null or normalized !~ '^[ء-ي ؟?،,.![:space:]]+$' then return '{"guard":"clarify"}'; end if;
    foreach word in array regexp_split_to_array(normalized, '[ ؟?،,.![:space:]]+') loop
        if word = '' then continue; end if;
        word := case word when 'عنون' then 'عنوان' when 'التنضيف' then 'التنظيف' when 'تنضيف' then 'تنظيف'
            when 'ازى' then 'ازاي' when 'موقغ' then 'موقع' when 'لعياده' then 'العياده' else word end;
        if not word = any(vocabulary) and left(word,1)='و' and substr(word,2)=any(vocabulary) then
            words := array_append(words, 'و');
            word := substr(word,2);
        end if;
        if not word = any(vocabulary) then return '{"guard":"clarify"}'; end if;
        words := array_append(words, word);
        if cardinality(words) > 40 then return '{"guard":"clarify"}'; end if;
    end loop;
    normalized := array_to_string(words, ' ');
    if normalized ~ '(عنوان|مكان|موقع|فين|وين|اين)' then result_types := array_append(result_types,'address'); end if;
    if normalized ~ '(رقم|تليفون|تلفون|هاتف|اتصل|اتواصل|اكلم|التواصل)' then result_types := array_append(result_types,'contact'); end if;
    if normalized ~ '(ساعات|بتفتح|بتقفل|فاتحين|شغالين|الدوام|العمل|تفتح|تغلق|يقفل|مواعيد)' then result_types := array_append(result_types,'hours'); end if;
    if normalized ~ '(توقيت|المنطقه)' then result_types := array_append(result_types,'timezone'); end if;
    if normalized ~ '(بكام|سعر|تكلفه)' then result_types := array_append(result_types,'price'); end if;
    if normalized ~ '(مده|مدته|بياخد|ياخد|يستغرق|يستمر|دقائق|قد ايه)' then result_types := array_append(result_types,'duration'); end if;
    if normalized ~ '(خدمات|خدمه|متاح|متوفر|بتعملوا|بتقدموا)' then result_types := array_append(result_types,'service'); end if;
    if normalized ~ '(كيف احجز|كيفيه الحجز|ازاي احجز|خطوات|اجراءات|كيف .*طلب|ازاي .*طلب)' then result_types := array_append(result_types,'booking'); end if;
    if normalized ~ '(ركن|تامين|متحرك|مدخل)' then result_types := array_append(result_types,'faq'); end if;
    if normalized ~ '(اسم|عيادتكم)' then result_types := array_append(result_types,'name'); end if;
    if normalized ~ '(كشف|فحص)' then subjects := array_append(subjects,'exam'); end if;
    if normalized ~ '(تنظيف|الجير|جير)' then subjects := array_append(subjects,'cleaning'); end if;
    if normalized ~ 'حشو' then subjects := array_append(subjects,'filling'); end if;
    if normalized ~ 'خلع' then subjects := array_append(subjects,'extraction'); end if;
    if normalized ~ '(عصب|الجذور)' then subjects := array_append(subjects,'root_canal'); end if;
    if normalized ~ '(العلاج|علاج)' then subjects := array_append(subjects,'treatment'); end if;
    if normalized ~ 'ركن' then subjects := array_append(subjects,'parking'); end if;
    if normalized ~ 'تامين' then subjects := array_append(subjects,'insurance'); end if;
    if normalized ~ '(متحرك|مدخل)' then subjects := array_append(subjects,'accessibility'); end if;
    if normalized ~ 'الاثنين|الاتنين' then subjects := array_append(subjects,'monday'); end if;
    if normalized ~ 'الثلاثاء|التلات' then subjects := array_append(subjects,'tuesday'); end if;
    if normalized ~ 'الاربعاء|الاربع' then subjects := array_append(subjects,'wednesday'); end if;
    if normalized ~ 'الخميس' then subjects := array_append(subjects,'thursday'); end if;
    if normalized ~ 'الجمعه' then subjects := array_append(subjects,'friday'); end if;
    if normalized ~ 'السبت' then subjects := array_append(subjects,'saturday'); end if;
    if normalized ~ 'الاحد' then subjects := array_append(subjects,'sunday'); end if;
    if normalized ~ 'العيد|الاجازه|الاجازات|العطلات' then subjects := array_append(subjects,'holiday'); end if;
    if cardinality(result_types) = 0 then return '{"guard":"clarify"}'; end if;
    if subjects = '{}' and result_types <@ array['price','duration','booking'] then return '{"guard":"clarify"}'; end if;
    return jsonb_build_object('query',normalized,'types',result_types,'subjects',subjects);
end
$$;

create function dental_clinic.assistant_close(p_integration uuid, p_sender bigint) returns void
language plpgsql set search_path = '' as $$
begin
    delete from dental_clinic.assistant_sessions where integration_id=p_integration and sender_id=p_sender;
    update dental_clinic.assistant_jobs j set state='discarded', question=null, lease=null, lease_until=null
    from dental_clinic.telegram_receipts r where (r.integration_id,r.update_id)=(j.integration_id,j.update_id)
        and r.integration_id=p_integration and r.sender_id=p_sender and j.state in ('queued','leased');
    update dental_clinic.telegram_outbox o set state='failed', message_text=null, keyboard='[]'::jsonb, answer_id=null
    from dental_clinic.assistant_jobs j, dental_clinic.telegram_receipts r
    where (r.integration_id,r.update_id)=(j.integration_id,j.update_id)
        and (o.integration_id,o.update_id)=(j.integration_id,j.update_id)
        and r.integration_id=p_integration and r.sender_id=p_sender and o.state='pending';
end
$$;

alter function dental_clinic.telegram_process_one(dental_clinic.telegram_settings) rename to telegram_process_booking;
create function dental_clinic.telegram_process_one(p_config dental_clinic.telegram_settings)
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
    buttons jsonb := '[]';
begin
    select * into cfg from dental_clinic.assistant_settings where integration_id=p_config.integration_id and enabled;
    if not found then return dental_clinic.telegram_process_booking(p_config); end if;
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

    if kind = 'callback' and input = 'admin_assistant' then
        perform dental_clinic.assistant_close(r.integration_id,r.sender_id);
        delete from dental_clinic.telegram_sessions where integration_id=r.integration_id and sender_id=r.sender_id;
        insert into dental_clinic.assistant_sessions(integration_id,sender_id,expires_at)
            values (r.integration_id,r.sender_id,now_at+make_interval(secs=>p_config.session_ttl_seconds));
        reply := 'اسأل عن معلومات العيادة أو الخدمات المتاحة. تقدر ترجع للقائمة الرئيسية في أي وقت.';
        buttons := '[[{"text":"القائمة الرئيسية","callback_data":"start"}],[{"text":"معلومات العيادة","callback_data":"clinic_info"}],[{"text":"طريقة الحجز","callback_data":"help"}]]';
    elsif mode.generation is not null and mode.expires_at > now_at and kind in ('text','unsupported') then
        admitted := case when kind='text' and length(input)<=cfg.input_limit
            then dental_clinic.assistant_admit(input) else '{"guard":"clarify"}'::jsonb end;
        case admitted->>'guard'
            when 'urgent' then reply := cfg.urgent_text;
            when 'medical' then reply := cfg.medical_text;
            when 'boundary' then reply := 'المساعد يقدر يجاوب عن المعلومات العامة للعيادة فقط.';
            when 'booking' then reply := 'استخدم القائمة الرئيسية لاختيار الحجز أو مراجعة حجوزاتك.';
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
        if mode.generation is not null then perform dental_clinic.assistant_close(r.integration_id,r.sender_id); end if;
        result := dental_clinic.telegram_process_booking(p_config);
        update dental_clinic.telegram_outbox o set keyboard=jsonb_set(o.keyboard,'{2}',(o.keyboard->2) ||
            '[{"text":"💬 مساعد العيادة","callback_data":"admin_assistant"}]'::jsonb)
        where (o.integration_id,o.update_id)=(r.integration_id,r.update_id)
            and o.keyboard #>> '{0,0,callback_data}'='exam'
            and o.keyboard #>> '{2,0,callback_data}'='clinic_info'
            and jsonb_array_length(o.keyboard->2)=1;
        return result;
    end if;

    if reply is not null then
        insert into dental_clinic.telegram_outbox(integration_id,update_id,chat_id,answer_id,message_text,keyboard)
            values (r.integration_id,r.update_id,chat,r.update_data->>'callback_id',dental_clinic.telegram_escape(reply),buttons);
    end if;
    update dental_clinic.telegram_receipts set state='processed',update_data=null,failure_sqlstate=null
        where (integration_id,update_id)=(r.integration_id,r.update_id);
    return 'processed';
end
$$;

-- The only durable result write accessible to the dedicated worker. Completion,
-- snapshot validation and outbox insertion commit together.
create function dental_clinic.assistant_resolve(p_integration uuid, p_update bigint, p_lease uuid,
    p_outcome text, p_version uuid, p_reply text) returns text
language plpgsql set search_path = '' as $$
declare
    j dental_clinic.assistant_jobs%rowtype;
    mode dental_clinic.assistant_sessions%rowtype;
    sender bigint;
    now_at timestamptz := clock_timestamp();
    fallback text;
begin
    if p_outcome is null or p_outcome not in ('answer','fallback','clarify','retry','recover') then
        raise exception using errcode='22023', message='invalid_assistant_outcome';
    end if;
    select r.sender_id into sender from dental_clinic.telegram_receipts r
        where (r.integration_id,r.update_id)=(p_integration,p_update);
    select * into mode from dental_clinic.assistant_sessions where integration_id=p_integration and sender_id=sender for update;
    select * into j from dental_clinic.assistant_jobs where (integration_id,update_id)=(p_integration,p_update) for update;
    if not found or j.state in ('finished','discarded') then return 'ignored'; end if;
    now_at := clock_timestamp();
    if p_outcome='recover' then
        if j.deadline > now_at and (j.state<>'leased' or j.lease_until>now_at) then return 'ignored'; end if;
    elsif j.state<>'leased' or j.lease is distinct from p_lease or j.lease_until<=now_at then return 'ignored'; end if;
    select fallback_text into fallback from dental_clinic.assistant_settings where integration_id=p_integration and enabled;
    if fallback is null or mode.generation is distinct from j.generation or mode.expires_at<=now_at then
        update dental_clinic.assistant_jobs set state='discarded',question=null,lease=null,lease_until=null
            where (integration_id,update_id)=(p_integration,p_update);
        return 'discarded';
    end if;
    if p_outcome='retry' and j.attempts<2 and j.deadline>now_at+interval '6 seconds' then
        update dental_clinic.assistant_jobs set state='queued',available_at=now_at+interval '2 seconds',lease=null,lease_until=null
            where (integration_id,update_id)=(p_integration,p_update);
        return 'queued';
    end if;
    if p_outcome<>'answer' or now_at>=j.deadline or p_version is null or length(btrim(p_reply)) not between 1 and 1200
        or p_reply is null or p_version is distinct from (select version from dental_clinic.admin_knowledge where singleton) then
        p_reply := case when p_outcome='clarify' and j.deadline>now_at
            then 'ممكن توضح سؤالك عن العيادة أو تذكر اسم الخدمة؟' else fallback end;
        p_version := null;
    end if;
    insert into dental_clinic.telegram_outbox(integration_id,update_id,chat_id,message_text,keyboard)
        values (p_integration,p_update,sender,dental_clinic.telegram_escape(p_reply),'[]'::jsonb) on conflict do nothing;
    update dental_clinic.assistant_jobs set state='finished',question=null,lease=null,lease_until=null,knowledge_version=p_version
        where (integration_id,update_id)=(p_integration,p_update);
    return 'finished';
end
$$;

create function dental_clinic.clinic_assistant_claim() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    integration uuid := dental_clinic.assistant_integration();
    at_time timestamptz := clock_timestamp();
    j dental_clinic.assistant_jobs%rowtype;
    abandoned bigint;
begin
    if not pg_try_advisory_xact_lock(hashtextextended('clinic.assistant.claim',0)) then return null; end if;
    select update_id into abandoned from dental_clinic.assistant_jobs
        where integration_id=integration and state in ('queued','leased')
            and (deadline<=at_time or (state='leased' and lease_until<=at_time))
        order by created_at limit 1;
    if abandoned is not null then perform dental_clinic.assistant_resolve(integration,abandoned,null,'recover',null,null); end if;
    if (select count(*) from dental_clinic.assistant_jobs where state='leased' and lease_until>at_time) >= 2 then return null; end if;
    select q.* into j from dental_clinic.assistant_jobs q
        join dental_clinic.telegram_receipts r using (integration_id,update_id)
        join dental_clinic.assistant_sessions s on s.integration_id=q.integration_id and s.sender_id=r.sender_id
    where q.integration_id=integration and q.state='queued' and q.available_at<=at_time and q.deadline>at_time
        and q.generation=s.generation and s.expires_at>at_time
    order by q.created_at limit 1 for update of q skip locked;
    if not found then return null; end if;
    update dental_clinic.assistant_jobs set state='leased',attempts=attempts+1,lease=gen_random_uuid(),
        lease_until=least(deadline,at_time+interval '10 seconds') where (integration_id,update_id)=(j.integration_id,j.update_id)
        returning * into j;
    return jsonb_build_object('id',j.update_id::text,'lease',j.lease,'question',j.question);
end
$$;

create function dental_clinic.clinic_assistant_complete(p_job bigint,p_lease uuid,p_outcome text,p_version uuid,p_reply text)
returns text language plpgsql security definer set search_path = '' as $$
begin
    if p_lease is null or p_outcome='recover' then raise exception using errcode='22023', message='assistant_lease_required'; end if;
    return dental_clinic.assistant_resolve(dental_clinic.assistant_integration(),p_job,p_lease,p_outcome,p_version,p_reply);
end
$$;

alter function dental_clinic.telegram_work(dental_clinic.telegram_settings) rename to telegram_work_booking;
create function dental_clinic.telegram_work(p_config dental_clinic.telegram_settings)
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
    from dental_clinic.assistant_jobs j, dental_clinic.telegram_receipts r
    where o.integration_id=p_config.integration_id and (o.integration_id,o.update_id)=(j.integration_id,j.update_id)
        and (r.integration_id,r.update_id)=(j.integration_id,j.update_id)
        and (o.state='pending' or o.id=delivery_id) and (not exists (
            select 1 from dental_clinic.assistant_sessions s join dental_clinic.assistant_settings a using (integration_id)
            where s.integration_id=j.integration_id and s.sender_id=r.sender_id and s.generation=j.generation
                and s.expires_at>clock_timestamp() and a.enabled) or
            (j.knowledge_version is not null and j.knowledge_version is distinct from
                (select version from dental_clinic.admin_knowledge where singleton)));
    if delivery_id is not null and exists (select 1 from dental_clinic.telegram_outbox where id=delivery_id and state='failed') then
        return result - 'delivery';
    end if;
    return result;
end
$$;

revoke all on function dental_clinic.assistant_integration(), dental_clinic.assistant_admit(text),
    dental_clinic.assistant_close(uuid,bigint), dental_clinic.assistant_resolve(uuid,bigint,uuid,text,uuid,text),
    dental_clinic.telegram_process_one(dental_clinic.telegram_settings), dental_clinic.telegram_work(dental_clinic.telegram_settings),
    dental_clinic.clinic_admin_knowledge(), dental_clinic.clinic_assistant_claim(),
    dental_clinic.clinic_assistant_complete(bigint,uuid,text,uuid,text)
    from public, anon, authenticated, service_role, clinic_telegram_worker, clinic_assistant_worker;
grant execute on function dental_clinic.clinic_admin_knowledge(), dental_clinic.clinic_assistant_claim(),
    dental_clinic.clinic_assistant_complete(bigint,uuid,text,uuid,text) to clinic_assistant_worker;
