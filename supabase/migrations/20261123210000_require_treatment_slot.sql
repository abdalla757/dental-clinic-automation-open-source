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
    perform dental_clinic.release_expired_holds(at_time);
    minutes := dental_clinic.service_duration(p_service, 'treatment');
    slot := dental_clinic.require_slot(p_start, minutes, at_time, null);
    insert into public.clinic_treatment_requests(patient_id, service_id, requested_start)
        values (patient, p_service, p_start) returning id into request_id;
    insert into dental_clinic.chair_claims(slot, treatment_request_id, hold_expires_at)
        values (slot, request_id, at_time + interval '10 minutes');
    return dental_clinic.finish_operation('request_treatment', p_key, request_id);
end
$$;
