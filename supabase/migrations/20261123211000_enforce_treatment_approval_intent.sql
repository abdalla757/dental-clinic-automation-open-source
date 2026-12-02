create function dental_clinic.confirm_treatment_approval(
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
    if not found or request_row.status <> 'pending_approval' then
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
revoke all on function dental_clinic.confirm_treatment_approval(uuid, uuid, timestamptz, boolean, boolean)
    from public, anon, authenticated, service_role;

create or replace function dental_clinic.approve_treatment(p_key uuid, p_request uuid, p_start timestamptz)
returns uuid language sql security definer set search_path = '' as $$
    select dental_clinic.confirm_treatment_approval(p_key, p_request, p_start, false, false)
$$;

create function dental_clinic.approve_treatment_alternative(
    p_key uuid, p_request uuid, p_start timestamptz, p_patient_agreed boolean
) returns uuid language sql security definer set search_path = '' as $$
    select dental_clinic.confirm_treatment_approval(p_key, p_request, p_start, true, p_patient_agreed)
$$;
revoke all on function dental_clinic.approve_treatment_alternative(uuid, uuid, timestamptz, boolean)
    from public, anon, authenticated, service_role;
grant execute on function dental_clinic.approve_treatment_alternative(uuid, uuid, timestamptz, boolean)
    to authenticated;

create function public.clinic_approve_treatment_alternative(
    p_request_id uuid, p_treatment_request_id uuid, p_starts_at timestamptz, p_patient_agreed boolean
) returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.approve_treatment_alternative(
        p_request_id, p_treatment_request_id, p_starts_at, p_patient_agreed)
$$;
revoke all on function public.clinic_approve_treatment_alternative(uuid, uuid, timestamptz, boolean)
    from public, anon, authenticated, service_role;
grant execute on function public.clinic_approve_treatment_alternative(uuid, uuid, timestamptz, boolean)
    to authenticated;
