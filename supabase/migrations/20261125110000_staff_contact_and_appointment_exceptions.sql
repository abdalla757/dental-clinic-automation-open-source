alter table public.clinic_patients add column contact_phone_source text
    check (contact_phone_source in ('telegram_contact','patient_entered','reception'));
alter table public.clinic_appointments add column cancellation_reason text
    check (cancellation_reason is null or (status='cancelled' and length(cancellation_reason)<=500
        and cancellation_reason ~ '[^[:space:]]'));

create function dental_clinic.normalize_phone(p_phone text) returns text
language sql immutable set search_path='' as $$
    select case when candidate ~ '^\+?[1-9][0-9]{6,14}$' or candidate ~ '^0[0-9]{6,14}$'
        then candidate end
    from (select regexp_replace(translate(p_phone,'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹',
        '01234567890123456789'),'[[:space:]().-]','','g') candidate
        where length(p_phone)<=64) phone
$$;
revoke all on function dental_clinic.normalize_phone(text) from public,anon,authenticated,service_role;

create function public.clinic_correct_patient_phone(p_request_id uuid,p_patient_id uuid,p_phone text)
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
    update public.clinic_patients set contact_phone=phone,contact_phone_source='reception' where id=p_patient_id;
    if not found then raise exception using errcode='22023',message='patient_not_found'; end if;
    return dental_clinic.finish_operation('correct_patient_phone',p_request_id,p_patient_id);
end
$$;
revoke all on function public.clinic_correct_patient_phone(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.clinic_correct_patient_phone(uuid,uuid,text) to authenticated;

create function dental_clinic.transition_appointment_with_reason(p_key uuid, p_appt uuid, p_status text, p_summary text, p_reason text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    actor_role text := dental_clinic.staff_role();
    appt public.clinic_appointments%rowtype;
    previous uuid;
    at_time timestamptz;
begin
    if p_status in ('checked_in', 'cancelled', 'no_show') then
        if actor_role is distinct from 'receptionist' then
            raise exception using errcode = '42501', message = 'receptionist_required';
        end if;
    elsif p_status in ('in_progress', 'completed') then
        if actor_role is distinct from 'doctor' then
            raise exception using errcode = '42501', message = 'doctor_required';
        end if;
    else
        raise exception using errcode = '22023', message = 'invalid_appointment_transition';
    end if;
    if p_status = 'completed' and (p_summary is null or p_summary collate pg_catalog."default" !~ '[^[:space:]]') then
        raise exception using errcode = '22023', message = 'medical_summary_required';
    elsif p_status <> 'completed' and p_summary is not null then
        raise exception using errcode = '22023', message = 'summary_only_on_completion';
    end if;
    previous := dental_clinic.begin_operation('transition_appointment', p_key, case when p_reason is null then jsonb_build_array(p_appt,p_status,p_summary) else jsonb_build_array(p_appt,p_status,p_summary,p_reason) end);
    if previous is not null then
        return previous;
    end if;
    if p_status='cancelled' and (p_reason is null or length(p_reason)>500 or p_reason !~ '[^[:space:]]') then
        raise exception using errcode='22023',message='cancellation_reason_required';
    elsif p_status<>'cancelled' and p_reason is not null then
        raise exception using errcode='22023',message='reason_only_on_cancellation';
    end if;
    at_time := dental_clinic.lock_schedule();
    select * into appt from public.clinic_appointments where id = p_appt for update;
    if not found or not (
        (appt.status = 'confirmed' and p_status in ('checked_in', 'cancelled', 'no_show')) or
        (appt.status = 'checked_in' and p_status = 'in_progress') or
        (appt.status = 'in_progress' and p_status = 'completed')
    ) then
        raise exception using errcode = '22023', message = 'invalid_appointment_transition';
    end if;
    if p_status='no_show' and at_time<=appt.starts_at then
        raise exception using errcode='22023',message='appointment_has_not_started';
    end if;
    if p_status = 'completed' then
        insert into public.clinic_visit_records(appointment_id, doctor_id, medical_summary, completed_at)
            values (p_appt, auth.uid(), p_summary, at_time);
    elsif p_status in ('cancelled', 'no_show') then
        update dental_clinic.chair_claims set released_at = at_time where appointment_id = p_appt and released_at is null;
        if p_status = 'cancelled' then
            perform dental_clinic.queue_notification(p_appt, appt.patient_id, 'appointment_cancelled');
        end if;
    end if;
    update public.clinic_appointments set status=p_status,cancellation_reason=case when p_status='cancelled' then p_reason else cancellation_reason end where id=p_appt;
    return dental_clinic.finish_operation('transition_appointment', p_key, p_appt);
end
$$;

revoke all on function dental_clinic.transition_appointment_with_reason(uuid,uuid,text,text,text) from public,anon,authenticated,service_role;

create or replace function dental_clinic.transition_appointment(p_key uuid,p_appt uuid,p_status text,p_summary text)
returns uuid language sql security definer set search_path='' as $$
    select dental_clinic.transition_appointment_with_reason(p_key,p_appt,p_status,p_summary,null)
$$;

-- Keep the old four-argument RPC, including exact replay of historical operations.
create function public.clinic_record_appointment_exception(p_request_id uuid,p_appointment_id uuid,p_status text,p_reason text default null)
returns uuid language plpgsql security definer set search_path='' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if p_status is null or p_status not in ('cancelled','no_show') then
        raise exception using errcode='22023',message='invalid_appointment_transition';
    end if;
    return dental_clinic.transition_appointment_with_reason(p_request_id,p_appointment_id,p_status,null,p_reason);
end
$$;
revoke all on function public.clinic_record_appointment_exception(uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.clinic_record_appointment_exception(uuid,uuid,text,text) to authenticated;

create or replace function public.clinic_exception_cases(p_offset integer default 0)
returns table(kind text,id uuid,name text,phone text,service text,starts_at timestamptz,status text,reason text)
language plpgsql stable security definer set search_path='' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if p_offset is null or p_offset<0 then raise exception using errcode='22023',message='invalid_offset'; end if;
    return query select e.* from (
        select 'appointment'::text kind,a.id,p.name,p.contact_phone,s.name service,a.starts_at,a.status,coalesce(a.cancellation_reason,b.reason)
        from public.clinic_appointments a join public.clinic_patients p on p.id=a.patient_id
        join public.clinic_services s on s.id=a.service_id left join public.clinic_schedule_blocks b on b.id=a.unavailability_id
        where a.status in ('cancelled','no_show')
        union all
        select 'treatment',r.id,p.name,p.contact_phone,s.name,r.requested_start,
            case when r.status='pending_approval' and r.created_at<=statement_timestamp()-interval '24 hours'
                 then 'expired' else r.status end,coalesce(r.rejection_reason,b.reason)
        from public.clinic_treatment_requests r join public.clinic_patients p on p.id=r.patient_id
        join public.clinic_services s on s.id=r.service_id left join dental_clinic.chair_claims c on c.treatment_request_id=r.id
        left join public.clinic_schedule_blocks b on b.id=c.unavailability_id
        where r.status in ('rejected','expired') or (r.status='pending_approval' and
            (b.id is not null or r.created_at<=statement_timestamp()-interval '24 hours'))
        union all
        select 'notification',n.id,p.name,p.contact_phone,s.name,coalesce(a.starts_at,r.requested_start),n.state,n.event
        from public.clinic_notifications n left join public.clinic_appointments a on a.id=n.appointment_id
        left join public.clinic_treatment_requests r on r.id=n.treatment_request_id
        join public.clinic_patients p on p.id=coalesce(a.patient_id,r.patient_id)
        join public.clinic_services s on s.id=coalesce(a.service_id,r.service_id)
        where n.state in ('failed','uncertain')
    ) e order by e.starts_at desc nulls last,e.kind,e.id offset p_offset limit 26;
end
$$;

-- Attach the existing patient ID to each authorized queue row.
drop function public.clinic_pending_treatment_requests(integer);
create function public.clinic_pending_treatment_requests(p_offset integer default 0)
returns table (
    id uuid, patient_name text, contact_phone text, service_name text, duration_minutes smallint,
    requested_start timestamptz, created_at timestamptz, status text, hold_expires_at timestamptz, hold_active boolean, patient_id uuid
)
language plpgsql stable security invoker set search_path = '' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode = '42501', message = 'receptionist_required';
    end if;
    if p_offset is null or p_offset < 0 then
        raise exception using errcode = '22023', message = 'invalid_request_offset';
    end if;
    return query select r.id, p.name, p.contact_phone, s.name, s.duration_minutes, r.requested_start,
        r.created_at, r.status, h.expires_at, coalesce(h.active, false), p.id
    from public.clinic_treatment_requests r
    join public.clinic_patients p on p.id = r.patient_id
    join public.clinic_services s on s.id = r.service_id
    left join lateral public.clinic_treatment_hold(r.id) h on true
    where r.status = 'pending_approval' and r.created_at > statement_timestamp() - interval '24 hours'
    order by r.created_at, r.id offset p_offset limit 26;
end
$$;
revoke all on function public.clinic_pending_treatment_requests(integer) from public,anon,authenticated,service_role;
grant execute on function public.clinic_pending_treatment_requests(integer) to authenticated;
