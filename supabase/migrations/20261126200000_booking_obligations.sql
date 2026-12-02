-- A request keeps its reference when it becomes an appointment. A change of
-- contact retains prior associations until that obligation becomes terminal.
create table dental_clinic.obligation_contacts (
    obligation_id uuid not null,
    contact_key text not null,
    primary key (obligation_id, contact_key)
);
create index obligation_contacts_by_phone on dental_clinic.obligation_contacts(contact_key);

create table dental_clinic.contact_verifications (
    id uuid primary key default gen_random_uuid(),
    contact_key text not null,
    obligations uuid[] not null check (cardinality(obligations) = 2),
    created_at timestamptz not null default clock_timestamp(),
    outcome text check (outcome in ('verified', 'unsuccessful_contact')),
    resolved_by uuid references auth.users(id),
    resolved_at timestamptz,
    resolution_note text,
    unique (contact_key, obligations),
    check ((outcome is null and resolved_by is null and resolved_at is null and resolution_note is null)
        or (outcome is not null and resolved_by is not null and resolved_at is not null and resolution_note is not null))
);
alter table dental_clinic.obligation_contacts enable row level security;
alter table dental_clinic.contact_verifications enable row level security;

create function dental_clinic.contact_key(p_phone text) returns text
language sql immutable set search_path = '' as $$
    select case
        when n ~ '^01[0125][0-9]{8}$' then '+2' || n
        when n ~ '^(0020|20|[+]20)1[0125][0-9]{8}$' then '+20' || right(n,10)
        -- Egyptian geographic area codes and national lengths (NTRA, ITU OB 1058).
        when n ~ '^0(2[0-9]{8}|3[0-9]{7}|(15|57)[0-9]{6,7}|(13|40|45|46|47|48|50|55|62|64|65|66|68|69|82|84|86|88|92|93|95|96|97)[0-9]{7})$'
            then '+2' || n
        when n ~ '^00[1-9][0-9]+$' then '+' || substr(n,3)
        when n like '+%' then n
        when n ~ '^[1-9]' then '+' || n
        else n end
    from (select dental_clinic.normalize_phone(p_phone) n) phone
$$;

create function dental_clinic.active_obligations(p_at timestamptz)
returns table (id uuid, patient_id uuid, kind text, appointment_id uuid, service_id uuid, starts_at timestamptz, status text)
language sql stable set search_path = '' as $$
    select coalesce(a.treatment_request_id,a.id), a.patient_id, s.kind, a.id, a.service_id, a.starts_at, a.status
    from public.clinic_appointments a join public.clinic_services s on s.id=a.service_id
    where a.source_appointment_id is null and a.status in ('confirmed','checked_in','in_progress')
    union all
    select r.id,r.patient_id,'treatment',null::uuid,r.service_id,r.requested_start,r.status
    from public.clinic_treatment_requests r
    where r.status='pending_approval' and r.created_at>p_at-interval '24 hours'
$$;

create function dental_clinic.contact_obligations(p_phone text,p_at timestamptz)
returns setof uuid language sql stable set search_path = '' as $$
    select distinct o.id
    from dental_clinic.active_obligations(p_at) o
    join public.clinic_patients p on p.id=o.patient_id
    where dental_clinic.contact_key(p.contact_phone)=p_phone
       or exists(select 1 from dental_clinic.obligation_contacts c where c.obligation_id=o.id and c.contact_key=p_phone)
$$;

create function dental_clinic.check_booking_obligation(
    p_patient uuid,p_kind text,p_at timestamptz,p_existing uuid default null
) returns void language plpgsql set search_path = '' as $$
declare phone text;
begin
    if exists(select 1 from dental_clinic.active_obligations(p_at) o
        where o.patient_id=p_patient and o.kind=p_kind and o.id is distinct from p_existing) then
        raise exception using errcode='P2201', message='outstanding_booking_obligation';
    end if;
    if p_existing is not null then return; end if;
    select dental_clinic.contact_key(contact_phone) into phone from public.clinic_patients where id=p_patient;
    if phone is not null and (select count(*) from dental_clinic.contact_obligations(phone,p_at))>=2 then
        raise exception using errcode='P2202', message='shared_contact_limit';
    end if;
end
$$;

create function dental_clinic.record_contact_verification(p_contact text,p_at timestamptz)
returns void language sql set search_path = '' as $$
    insert into dental_clinic.contact_verifications(contact_key,obligations)
    select p_contact,array_agg(o order by o)
    from dental_clinic.contact_obligations(p_contact,p_at) o
    having count(*)=2
    on conflict (contact_key,obligations) do nothing
$$;

create function dental_clinic.associate_booking_contact(p_id uuid,p_patient uuid,p_at timestamptz)
returns void language plpgsql set search_path = '' as $$
declare phone text;
begin
    select dental_clinic.contact_key(contact_phone) into phone from public.clinic_patients where id=p_patient;
    if phone is not null then
        insert into dental_clinic.obligation_contacts values(p_id,phone) on conflict do nothing;
        perform dental_clinic.record_contact_verification(phone,p_at);
    end if;
end
$$;

-- The migration preserves existing appointments and requests, even if the
-- new policy would reject them today. Existing obligations count immediately.
insert into dental_clinic.obligation_contacts(obligation_id,contact_key)
select o.id,dental_clinic.contact_key(p.contact_phone)
from dental_clinic.active_obligations(statement_timestamp()) o
join public.clinic_patients p on p.id=o.patient_id
where dental_clinic.contact_key(p.contact_phone) is not null on conflict do nothing;

insert into dental_clinic.contact_verifications(contact_key,obligations)
select c.contact_key,array_agg(c.obligation_id order by c.obligation_id)
from dental_clinic.obligation_contacts c group by c.contact_key having count(*)=2
on conflict (contact_key,obligations) do nothing;

create function dental_clinic.booking_contact_change() returns trigger
language plpgsql set search_path = '' as $$
declare
    old_key text := dental_clinic.contact_key(old.contact_phone);
    new_key text := dental_clinic.contact_key(new.contact_phone);
    at_time timestamptz;
begin
    if new_key is not distinct from old_key then return new; end if;
    -- Both application writers already take this lock before updating the row.
    at_time := dental_clinic.lock_schedule();
    insert into dental_clinic.obligation_contacts(obligation_id,contact_key)
        select o.id, old_key from dental_clinic.active_obligations(at_time) o
        where o.patient_id=new.id and old_key is not null on conflict do nothing;
    if new_key is not null then
        if (select count(*) from (
            select c from dental_clinic.contact_obligations(new_key,at_time) c
            union select o.id from dental_clinic.active_obligations(at_time) o where o.patient_id=new.id
        ) contacts)>2 then
            raise exception using errcode='P2202',message='shared_contact_limit';
        end if;
        insert into dental_clinic.obligation_contacts(obligation_id,contact_key)
            select o.id,new_key from dental_clinic.active_obligations(at_time) o
            where o.patient_id=new.id on conflict do nothing;
        perform dental_clinic.record_contact_verification(new_key,at_time);
    end if;
    return new;
end
$$;
create trigger clinic_booking_contact_change before update of contact_phone on public.clinic_patients
for each row execute function dental_clinic.booking_contact_change();

create function public.clinic_contact_verification_queue(p_offset integer default 0)
returns table (id uuid, contact_phone text, obligation_ids uuid[], active_obligations jsonb, created_at timestamptz,
    status text, resolved_by uuid, resolved_at timestamptz, resolution_note text)
language plpgsql security definer set search_path = '' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    return query select v.id,v.contact_key,v.obligations,
        coalesce((select jsonb_agg(to_jsonb(o) order by o.id)
            from dental_clinic.active_obligations(statement_timestamp()) o where o.id=any(v.obligations)),'[]'::jsonb),
        v.created_at,
        coalesce(v.outcome,'verification_required'),v.resolved_by,v.resolved_at,v.resolution_note
        from dental_clinic.contact_verifications v
        order by (v.outcome is not null),v.created_at desc,v.id offset greatest(0,p_offset) limit 50;
end
$$;

create function public.clinic_resolve_contact_verification(
    p_request_id uuid,p_verification_id uuid,p_outcome text,p_note text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare replay uuid;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if p_outcome is null or p_outcome not in ('verified','unsuccessful_contact')
        or p_note is null or length(p_note)>500 or p_note !~ '[^[:space:]]' then
        raise exception using errcode='22023',message='invalid_contact_verification_outcome';
    end if;
    replay := dental_clinic.begin_operation('resolve_contact_verification',p_request_id,
        jsonb_build_array(p_verification_id,p_outcome,p_note));
    if replay is not null then return replay; end if;
    update dental_clinic.contact_verifications
       set outcome=p_outcome,resolved_by=auth.uid(),resolved_at=clock_timestamp(),resolution_note=p_note
     where id=p_verification_id and (outcome is null or (outcome='unsuccessful_contact' and p_outcome='verified'));
    if not found then raise exception using errcode='22023',message='pending_contact_verification_required'; end if;
    return dental_clinic.finish_operation('resolve_contact_verification',p_request_id,p_verification_id);
end
$$;

revoke all on dental_clinic.obligation_contacts,dental_clinic.contact_verifications
    from public,anon,authenticated,service_role,clinic_telegram_worker;
revoke all on function dental_clinic.contact_key(text),dental_clinic.active_obligations(timestamptz),
    dental_clinic.contact_obligations(text,timestamptz),dental_clinic.check_booking_obligation(uuid,text,timestamptz,uuid),
    dental_clinic.record_contact_verification(text,timestamptz),dental_clinic.associate_booking_contact(uuid,uuid,timestamptz),
    dental_clinic.booking_contact_change() from public,anon,authenticated,service_role,clinic_telegram_worker;
revoke all on function public.clinic_contact_verification_queue(integer),
    public.clinic_resolve_contact_verification(uuid,uuid,text,text) from public,anon,authenticated,service_role,clinic_telegram_worker;
grant execute on function public.clinic_contact_verification_queue(integer),
    public.clinic_resolve_contact_verification(uuid,uuid,text,text) to authenticated;


create or replace function dental_clinic.book_examination(
    p_key uuid, p_service uuid, p_start timestamptz, p_patient uuid, p_sender bigint
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
    patient uuid := dental_clinic.patient_for_booking(p_patient, p_sender);
    appointment uuid;
    at_time timestamptz;
    slot tstzrange;
begin
    appointment := dental_clinic.begin_operation('book_examination', p_key,
        jsonb_build_array(patient, p_service, extract(epoch from p_start)));
    if appointment is not null then
        return appointment;
    end if;
    at_time := dental_clinic.lock_schedule();
    if p_sender is not null and not exists (select 1 from public.clinic_patients
        where id=patient and dental_clinic.contact_key(contact_phone) is not null) then
        raise exception using errcode='P2205',message='valid_contact_required';
    end if;
    perform dental_clinic.check_booking_obligation(patient,'examination',at_time);
    perform dental_clinic.release_expired_holds(at_time);
    slot := dental_clinic.require_slot(p_start, dental_clinic.service_duration(p_service, 'examination'), at_time, null);
    appointment := dental_clinic.reserve_appointment(patient, p_service, null, slot);
    perform dental_clinic.associate_booking_contact(appointment,patient,at_time);
    return dental_clinic.finish_operation('book_examination', p_key, appointment);
end
$$;

create or replace function dental_clinic.request_treatment(
    p_key uuid, p_service uuid, p_start timestamptz, p_patient uuid, p_sender bigint
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
    patient uuid := dental_clinic.patient_for_booking(p_patient, p_sender);
    request_id uuid;
    at_time timestamptz;
    minutes integer;
    slot tstzrange;
begin
    request_id := dental_clinic.begin_operation('request_treatment', p_key,
        jsonb_build_array(patient, p_service, extract(epoch from p_start)));
    -- Preserve committed results, including requests created under the old contract.
    if request_id is not null then
        return request_id;
    end if;
    at_time := dental_clinic.lock_schedule();
    if p_sender is not null and not exists (select 1 from public.clinic_patients
        where id=patient and dental_clinic.contact_key(contact_phone) is not null) then
        raise exception using errcode='P2205',message='valid_contact_required';
    end if;
    perform dental_clinic.check_booking_obligation(patient,'treatment',at_time);
    perform dental_clinic.release_expired_holds(at_time);
    minutes := dental_clinic.service_duration(p_service, 'treatment');
    slot := dental_clinic.require_slot(p_start, minutes, at_time, null);
    insert into public.clinic_treatment_requests(patient_id, service_id, requested_start)
        values (patient, p_service, p_start) returning id into request_id;
    insert into dental_clinic.chair_claims(slot, treatment_request_id, hold_expires_at)
        values (slot, request_id, at_time + interval '10 minutes');
    perform dental_clinic.associate_booking_contact(request_id,patient,at_time);
    return dental_clinic.finish_operation('request_treatment', p_key, request_id);
end
$$;

create or replace function dental_clinic.confirm_treatment_approval(
    p_key uuid, p_request uuid, p_start timestamptz, p_alternative boolean, p_patient_agreed boolean
) returns uuid language plpgsql security invoker set search_path = '' as $$
declare
    request_row public.clinic_treatment_requests%rowtype;
    fingerprint jsonb := jsonb_build_array(p_request, extract(epoch from p_start));
    appointment uuid;
    at_time timestamptz;
    slot tstzrange;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode = '42501', message = 'receptionist_required';
    end if;
    if p_alternative then
        if p_patient_agreed is not true then
            raise exception using errcode = '22023', message = 'patient_agreement_required';
        end if;
        fingerprint := fingerprint || jsonb_build_array('agreed_alternative');
    end if;

    -- Use the same namespace for both paths and retain the original fingerprint.
    appointment := dental_clinic.begin_operation('approve_treatment', p_key, fingerprint);
    if appointment is not null then
        return appointment;
    end if;

    at_time := dental_clinic.lock_schedule();
    perform dental_clinic.release_expired_holds(at_time);
    select * into request_row from public.clinic_treatment_requests where id = p_request for update;
    if not found or request_row.status <> 'pending_approval' or request_row.created_at <= at_time - interval '24 hours' then
        raise exception using errcode = '22023', message = 'pending_treatment_request_required';
    end if;
    if request_row.requested_start is null then
        raise exception using errcode = '22023', message = 'original_treatment_slot_required';
    end if;
    if p_alternative then
        if p_start is not distinct from request_row.requested_start then
            raise exception using errcode = '22023', message = 'different_treatment_slot_required';
        end if;
    elsif p_start is distinct from request_row.requested_start then
        raise exception using errcode = '22023', message = 'original_treatment_slot_required';
    end if;

    perform dental_clinic.check_booking_obligation(request_row.patient_id,'treatment',at_time,p_request);
    slot := dental_clinic.require_slot(p_start, dental_clinic.service_duration(request_row.service_id, 'treatment'),
        at_time, p_request);
    -- Transfer the original hold only after validation, within the same transaction.
    update dental_clinic.chair_claims set released_at = at_time
        where treatment_request_id = p_request and released_at is null;
    appointment := dental_clinic.reserve_appointment(request_row.patient_id, request_row.service_id, p_request, slot);
    update public.clinic_treatment_requests set status = 'approved', approved_at = at_time, approved_by = auth.uid()
        where id = p_request;
    return dental_clinic.finish_operation('approve_treatment', p_key, appointment);
end
$$;

create or replace function public.clinic_correct_patient_phone(p_request_id uuid,p_patient_id uuid,p_phone text)
returns uuid language plpgsql security definer set search_path='' as $$
declare
    phone text := dental_clinic.normalize_phone(p_phone);
    previous uuid;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if phone is null then raise exception using errcode='22023',message='invalid_contact_phone'; end if;
    previous := dental_clinic.begin_operation('correct_patient_phone',p_request_id,jsonb_build_array(p_patient_id,p_phone));
    if previous is not null then return previous; end if;
    perform dental_clinic.lock_schedule();
    update public.clinic_patients set contact_phone=phone,contact_phone_source='reception' where id=p_patient_id;
    if not found then raise exception using errcode='22023',message='patient_not_found'; end if;
    return dental_clinic.finish_operation('correct_patient_phone',p_request_id,p_patient_id);
end
$$;
