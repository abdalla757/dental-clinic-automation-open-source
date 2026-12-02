alter table public.clinic_settings add column recovery_phone text
    check (recovery_phone ~ '^\+?[0-9][0-9 -]{5,23}$');
alter table public.clinic_schedule_blocks add column reopened_at timestamptz;
alter table public.clinic_appointments add column unavailability_id uuid references public.clinic_schedule_blocks(id);
alter table public.clinic_appointments alter column created_at set default clock_timestamp();
alter table public.clinic_treatment_requests alter column created_at set default clock_timestamp();
alter table dental_clinic.chair_claims add column unavailability_id uuid references public.clinic_schedule_blocks(id);

alter table public.clinic_treatment_requests
    drop constraint clinic_treatment_requests_status_check,
    drop constraint clinic_treatment_requests_check,
    add column closed_at timestamptz,
    add column rejected_by uuid references public.clinic_staff(user_id),
    add column rejection_reason text,
    add constraint clinic_treatment_request_state check (
        (status='approved' and approved_at is not null and approved_by is not null
             and closed_at is null and rejected_by is null and rejection_reason is null) or
        (status='pending_approval' and approved_at is null and approved_by is null
             and closed_at is null and rejected_by is null and rejection_reason is null) or
        (status='expired' and approved_at is null and approved_by is null
             and closed_at is not null and rejected_by is null and rejection_reason is null) or
        (status='rejected' and approved_at is null and approved_by is null and closed_at is not null
             and rejected_by is not null and rejection_reason is not null and length(rejection_reason) <= 500
             and rejection_reason ~ '[^[:space:]]'));

alter table public.clinic_notifications alter column appointment_id drop not null,
    add column treatment_request_id uuid references public.clinic_treatment_requests(id),
    add column unavailability_id uuid references public.clinic_schedule_blocks(id),
    add column due_at timestamptz not null default clock_timestamp(),
    drop constraint clinic_notifications_event_check,
    drop constraint clinic_notifications_state_check,
    add constraint clinic_notification_source_and_event check (
        (appointment_id is not null and treatment_request_id is null and unavailability_id is null
             and event in ('appointment_confirmed','appointment_cancelled','appointment_reminder')) or
        (appointment_id is null and treatment_request_id is not null and (
             (unavailability_id is null and event in ('treatment_rejected','treatment_expired')) or
             (unavailability_id is not null and event='treatment_hold_released')))),
    add constraint clinic_notification_state check (state in ('pending','sent','failed','uncertain','suppressed'));
create unique index clinic_request_notice_once on public.clinic_notifications
    (treatment_request_id,integration_id,event,unavailability_id) nulls not distinct
    where treatment_request_id is not null;

create or replace function dental_clinic.slot_is_free(p_slot tstzrange, p_now timestamptz, p_own_request uuid)
returns boolean language sql stable set search_path = '' as $$
    select not exists (select 1 from public.clinic_schedule_blocks where slot && p_slot and reopened_at is null)
    and not exists (select 1 from dental_clinic.chair_claims where released_at is null and slot && p_slot
        and (hold_expires_at is null or hold_expires_at > p_now)
        and (p_own_request is null or treatment_request_id is distinct from p_own_request));
$$;

create function dental_clinic.queue_request_notice(p_id uuid,p_event text,p_block uuid default null) returns void
language sql set search_path = '' as $$
    insert into public.clinic_notifications(treatment_request_id,integration_id,telegram_user_id,event,unavailability_id)
    select r.id,i.integration_id,i.telegram_user_id,p_event,p_block
    from public.clinic_treatment_requests r join dental_clinic.telegram_identities i on i.patient_id=r.patient_id
    join dental_clinic.telegram_integrations g on g.user_id=i.integration_id and g.active
    where r.id=p_id on conflict do nothing;
$$;

create function dental_clinic.expire_requests(p_now timestamptz,p_limit integer) returns integer
language plpgsql set search_path = '' as $$
declare
    request_id uuid;
    changed integer := 0;
begin
    for request_id in select id from public.clinic_treatment_requests
        where status='pending_approval' and created_at <= p_now-interval '24 hours'
        order by created_at,id limit p_limit for update
    loop
        update public.clinic_treatment_requests set status='expired',closed_at=p_now where id=request_id;
        update dental_clinic.chair_claims set released_at=p_now where treatment_request_id=request_id and released_at is null;
        perform dental_clinic.queue_request_notice(request_id,'treatment_expired');
        changed := changed+1;
    end loop;
    return changed;
end
$$;

-- Existing overdue requests take effect immediately, including their patient notice intents.
do $$ begin
    if exists (select 1 from public.clinic_treatment_requests where status='pending_approval') then
        perform dental_clinic.expire_requests(dental_clinic.lock_schedule(),null);
    end if;
end $$;

create function public.clinic_reject_treatment(p_request_id uuid,p_treatment_request_id uuid,p_reason text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    result uuid;
    at_time timestamptz;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if p_reason is null or length(p_reason)>500 or p_reason !~ '[^[:space:]]' then
        raise exception using errcode='22023',message='rejection_reason_required';
    end if;
    result := dental_clinic.begin_operation('reject_treatment',p_request_id,jsonb_build_array(p_treatment_request_id,p_reason));
    if result is not null then return result; end if;
    at_time := dental_clinic.lock_schedule();
    update public.clinic_treatment_requests set status='rejected',closed_at=at_time,rejected_by=auth.uid(),rejection_reason=p_reason
        where id=p_treatment_request_id and status='pending_approval' and created_at>at_time-interval '24 hours';
    if not found then raise exception using errcode='22023',message='pending_treatment_request_required'; end if;
    update dental_clinic.chair_claims set released_at=at_time where treatment_request_id=p_treatment_request_id and released_at is null;
    perform dental_clinic.queue_request_notice(p_treatment_request_id,'treatment_rejected');
    return dental_clinic.finish_operation('reject_treatment',p_request_id,p_treatment_request_id);
end
$$;

create function dental_clinic.unavailability_impact(p_slot tstzrange,p_now timestamptz) returns jsonb
language sql stable set search_path = '' as $$
    select jsonb_build_object('appointments',coalesce((select jsonb_agg(jsonb_build_object(
        'id',a.id,'status',a.status,'start',a.starts_at,'name',p.name,'phone',p.contact_phone) order by a.id)
        from public.clinic_appointments a join public.clinic_patients p on p.id=a.patient_id
        where a.status in ('confirmed','checked_in','in_progress') and tstzrange(a.starts_at,a.ends_at,'[)') && p_slot), '[]'::jsonb),
        'requests',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'start',r.requested_start,
            'name',p.name,'phone',p.contact_phone) order by r.id)
        from dental_clinic.chair_claims c join public.clinic_treatment_requests r on r.id=c.treatment_request_id
        join public.clinic_patients p on p.id=r.patient_id where c.released_at is null and c.hold_expires_at>p_now
            and r.status='pending_approval' and r.created_at>p_now-interval '24 hours' and c.slot && p_slot), '[]'::jsonb));
$$;

create function public.clinic_preview_unavailability(p_start timestamptz,p_end timestamptz) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
    target_slot tstzrange;
    impact jsonb;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if p_start is null or p_end is null or not isfinite(p_start) or not isfinite(p_end)
       or p_end<=p_start or p_end<=statement_timestamp() then
        raise exception using errcode='22023',message='invalid_unavailability_period';
    end if;
    target_slot := tstzrange(p_start,p_end,'[)');
    impact := dental_clinic.unavailability_impact(target_slot,statement_timestamp());
    return impact || jsonb_build_object('token',encode(sha256(convert_to(jsonb_build_array(extract(epoch from p_start),
        extract(epoch from p_end),impact)::text,'UTF8')),'hex'));
end
$$;

create function public.clinic_apply_unavailability(p_request_id uuid,p_start timestamptz,p_end timestamptz,p_reason text,p_token text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    block_id uuid;
    at_time timestamptz;
    target_slot tstzrange;
    impact jsonb;
    changed record;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    if p_reason is null or length(p_reason)>500 or p_reason !~ '[^[:space:]]' then
        raise exception using errcode='22023',message='unavailability_reason_required';
    end if;
    block_id := dental_clinic.begin_operation('apply_unavailability',p_request_id,jsonb_build_array(
        extract(epoch from p_start),extract(epoch from p_end),p_reason,p_token));
    if block_id is not null then return block_id; end if;
    at_time := dental_clinic.lock_schedule();
    if p_start is null or p_end is null or not isfinite(p_start) or not isfinite(p_end) or p_end<=p_start or p_end<=at_time then
        raise exception using errcode='22023',message='invalid_unavailability_period';
    end if;
    target_slot := tstzrange(p_start,p_end,'[)');
    impact := dental_clinic.unavailability_impact(target_slot,at_time);
    if p_token is distinct from encode(sha256(convert_to(jsonb_build_array(extract(epoch from p_start),
        extract(epoch from p_end),impact)::text,'UTF8')),'hex') then
        raise exception using errcode='22023',message='unavailability_preview_stale';
    end if;
    if exists (select 1 from public.clinic_schedule_blocks b where b.reopened_at is null and b.slot && target_slot) then
        raise exception using errcode='23P01',message='overlapping_unavailability';
    end if;
    insert into public.clinic_schedule_blocks(slot,reason) values (target_slot,p_reason) returning id into block_id;
    for changed in update public.clinic_appointments a set status='cancelled',unavailability_id=block_id
        where a.status='confirmed' and a.id in (select (item->>'id')::uuid from jsonb_array_elements(impact->'appointments') item)
        returning a.id,a.patient_id loop
        update dental_clinic.chair_claims set released_at=at_time where appointment_id=changed.id and released_at is null;
        perform dental_clinic.queue_notification(changed.id,changed.patient_id,'appointment_cancelled');
    end loop;
    for changed in update dental_clinic.chair_claims c set released_at=at_time,unavailability_id=block_id
        where c.released_at is null and c.treatment_request_id in
            (select (item->>'id')::uuid from jsonb_array_elements(impact->'requests') item)
        returning c.treatment_request_id loop
        perform dental_clinic.queue_request_notice(changed.treatment_request_id,'treatment_hold_released',block_id);
    end loop;
    return dental_clinic.finish_operation('apply_unavailability',p_request_id,block_id);
end
$$;

create function public.clinic_reopen_unavailability(p_request_id uuid,p_block_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
    result uuid;
    at_time timestamptz;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    result := dental_clinic.begin_operation('reopen_unavailability',p_request_id,jsonb_build_array(p_block_id));
    if result is not null then return result; end if;
    at_time := dental_clinic.lock_schedule();
    update public.clinic_schedule_blocks set reopened_at=at_time where id=p_block_id and reopened_at is null;
    if not found then raise exception using errcode='22023',message='active_unavailability_required'; end if;
    return dental_clinic.finish_operation('reopen_unavailability',p_request_id,p_block_id);
end
$$;

revoke all on function dental_clinic.queue_request_notice(uuid,text,uuid),dental_clinic.expire_requests(timestamptz,integer),
    dental_clinic.unavailability_impact(tstzrange,timestamptz) from public,anon,authenticated,service_role,clinic_telegram_worker;
revoke all on function public.clinic_reject_treatment(uuid,uuid,text),public.clinic_preview_unavailability(timestamptz,timestamptz),
    public.clinic_apply_unavailability(uuid,timestamptz,timestamptz,text,text),public.clinic_reopen_unavailability(uuid,uuid)
    from public,anon,authenticated,service_role;
grant execute on function public.clinic_reject_treatment(uuid,uuid,text),public.clinic_preview_unavailability(timestamptz,timestamptz),
    public.clinic_apply_unavailability(uuid,timestamptz,timestamptz,text,text),public.clinic_reopen_unavailability(uuid,uuid) to authenticated;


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

create or replace function public.clinic_pending_treatment_requests(p_offset integer default 0)
returns table (
    id uuid, patient_name text, contact_phone text, service_name text, duration_minutes smallint,
    requested_start timestamptz, created_at timestamptz, status text, hold_expires_at timestamptz, hold_active boolean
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
        r.created_at, r.status, h.expires_at, coalesce(h.active, false)
    from public.clinic_treatment_requests r
    join public.clinic_patients p on p.id = r.patient_id
    join public.clinic_services s on s.id = r.service_id
    left join lateral public.clinic_treatment_hold(r.id) h on true
    where r.status = 'pending_approval' and r.created_at > statement_timestamp() - interval '24 hours'
    order by r.created_at, r.id offset p_offset limit 26;
end
$$;

create or replace function dental_clinic.treatment_alternative_slots(p_request uuid, p_day date, p_step integer)
returns setof timestamptz language plpgsql stable security definer set search_path = '' as $$
declare
    request_row public.clinic_treatment_requests%rowtype;
    duration interval;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode = '42501', message = 'receptionist_required';
    end if;
    if p_day is null or not isfinite(p_day) or p_step is null or p_step not between 1 and 1440 then
        raise exception using errcode = '22023', message = 'invalid_availability_arguments';
    end if;
    select * into request_row from public.clinic_treatment_requests r
        where r.id = p_request and r.status = 'pending_approval' and r.created_at > statement_timestamp() - interval '24 hours';
    if not found then
        raise exception using errcode = '22023', message = 'pending_treatment_request_required';
    end if;
    if request_row.requested_start is null then
        raise exception using errcode = '22023', message = 'original_treatment_slot_required';
    end if;
    duration := make_interval(mins => dental_clinic.service_duration(request_row.service_id, 'treatment'));
    return query select distinct candidate.start_at
        from dental_clinic.working_windows(p_day) w(slot)
        cross join lateral generate_series(lower(w.slot), upper(w.slot)-duration,
            make_interval(mins => p_step)) candidate(start_at)
        where candidate.start_at >= statement_timestamp() and candidate.start_at <> request_row.requested_start
            and dental_clinic.slot_is_free(tstzrange(candidate.start_at, candidate.start_at+duration, '[)'),
                statement_timestamp(), p_request)
        order by candidate.start_at;
end
$$;
