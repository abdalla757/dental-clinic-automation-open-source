alter table public.clinic_visit_records add column revision integer not null default 0 check(revision>=0);
drop policy clinic_doctor_reads_visits on public.clinic_visit_records;
create policy clinic_staff_reads_visits on public.clinic_visit_records for select to authenticated
    using ((select dental_clinic.staff_role()) in ('doctor','receptionist'));

create table dental_clinic.visit_summary_corrections (
    appointment_id uuid not null references public.clinic_visit_records(appointment_id),
    revision integer not null check(revision>0),
    previous_summary text not null,
    new_summary text not null,
    actor_id uuid not null references public.clinic_staff(user_id),
    corrected_at timestamptz not null default clock_timestamp(),
    primary key(appointment_id,revision)
);
alter table dental_clinic.visit_summary_corrections enable row level security;
revoke all on dental_clinic.visit_summary_corrections from public,anon,authenticated,service_role,clinic_telegram_worker,clinic_assistant_worker;

create function public.clinic_correct_visit_summary(p_request_id uuid,p_appointment_id uuid,p_expected_revision integer,p_summary text)
returns uuid language plpgsql security definer set search_path='' as $$
declare
    visit public.clinic_visit_records%rowtype;
    result uuid;
begin
    if dental_clinic.staff_role() is distinct from 'doctor' then
        raise exception using errcode='42501',message='doctor_required';
    end if;
    if p_summary is null or p_summary collate pg_catalog."default" !~ '[^[:space:]]' then
        raise exception using errcode='22023',message='medical_summary_required';
    end if;
    result := dental_clinic.begin_operation('correct_visit_summary',p_request_id,jsonb_build_array(p_appointment_id,p_expected_revision,p_summary));
    select v.* into visit from public.clinic_visit_records v join public.clinic_appointments a on a.id=v.appointment_id
        where v.appointment_id=p_appointment_id and a.status='completed' and v.doctor_id=auth.uid() for update of v;
    if not found then raise exception using errcode='42501',message='own_completed_visit_required'; end if;
    if result is not null then return result; end if;
    if p_expected_revision is distinct from visit.revision then
        raise exception using errcode='22023',message='visit_summary_revision_changed';
    end if;
    insert into dental_clinic.visit_summary_corrections(appointment_id,revision,previous_summary,new_summary,actor_id)
        values(p_appointment_id,visit.revision+1,visit.medical_summary,p_summary,auth.uid());
    update public.clinic_visit_records set medical_summary=p_summary,revision=visit.revision+1 where appointment_id=p_appointment_id;
    return dental_clinic.finish_operation('correct_visit_summary',p_request_id,p_appointment_id);
end
$$;

create function public.clinic_exception_cases(p_offset integer default 0)
returns table(kind text,id uuid,name text,phone text,service text,starts_at timestamptz,status text,reason text)
language plpgsql stable security definer set search_path='' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if p_offset is null or p_offset<0 then raise exception using errcode='22023',message='invalid_offset'; end if;
    return query select e.* from (
        select 'appointment'::text kind,a.id,p.name,p.contact_phone,s.name service,a.starts_at,a.status,b.reason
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

create function public.clinic_active_unavailability() returns table(id uuid,starts_at timestamptz,ends_at timestamptz,reason text)
language plpgsql stable security definer set search_path='' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    return query select b.id,lower(b.slot),upper(b.slot),b.reason from public.clinic_schedule_blocks b
        where b.reopened_at is null and upper(b.slot)>statement_timestamp() order by lower(b.slot),b.id;
end
$$;

revoke all on function public.clinic_correct_visit_summary(uuid,uuid,integer,text),public.clinic_exception_cases(integer),
    public.clinic_active_unavailability() from public,anon,authenticated,service_role;
grant execute on function public.clinic_correct_visit_summary(uuid,uuid,integer,text),public.clinic_exception_cases(integer),
    public.clinic_active_unavailability() to authenticated;
