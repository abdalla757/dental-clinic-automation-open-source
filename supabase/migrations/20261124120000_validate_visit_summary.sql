-- Validate existing rows before changing the RPC. PostgreSQL aborts if any
-- stored summary is whitespace-only; historical records are left untouched.
alter table public.clinic_visit_records
    add constraint clinic_visit_records_summary_nonblank
        check (medical_summary collate pg_catalog."default" ~ '[^[:space:]]'),
    drop constraint clinic_visit_records_medical_summary_check;

create or replace function dental_clinic.transition_appointment(p_key uuid, p_appt uuid, p_status text, p_summary text)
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
    previous := dental_clinic.begin_operation('transition_appointment', p_key, jsonb_build_array(p_appt, p_status, p_summary));
    if previous is not null then
        return previous;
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
    if p_status = 'completed' then
        insert into public.clinic_visit_records(appointment_id, doctor_id, medical_summary, completed_at)
            values (p_appt, auth.uid(), p_summary, at_time);
    elsif p_status in ('cancelled', 'no_show') then
        update dental_clinic.chair_claims set released_at = at_time where appointment_id = p_appt and released_at is null;
        if p_status = 'cancelled' then
            perform dental_clinic.queue_notification(p_appt, appt.patient_id, 'appointment_cancelled');
        end if;
    end if;
    update public.clinic_appointments set status = p_status where id = p_appt;
    return dental_clinic.finish_operation('transition_appointment', p_key, p_appt);
end
$$;
