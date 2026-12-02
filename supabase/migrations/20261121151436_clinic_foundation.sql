-- The hosted migration runner applies this file as one transaction.
create schema dental_clinic;
revoke all on schema dental_clinic from public, anon, authenticated, service_role;

create table public.clinic_staff (
    user_id uuid primary key references auth.users(id),
    role text not null check (role in ('doctor', 'receptionist')),
    active boolean not null default true
);
create unique index clinic_one_active_doctor on public.clinic_staff (role)
    where active and role = 'doctor';

create table public.clinic_settings (
    singleton boolean primary key default true check (singleton),
    name text not null check (btrim(name) <> ''),
    timezone text not null check (btrim(timezone) <> '')
);
create table public.clinic_working_hours (
    iso_day smallint not null check (iso_day between 1 and 7),
    opens_at time not null,
    closes_at time not null,
    primary key (iso_day, opens_at),
    check (opens_at < closes_at)
);
create table public.clinic_schedule_blocks (
    id uuid primary key default gen_random_uuid(),
    slot tstzrange not null check (not isempty(slot) and not lower_inf(slot) and not upper_inf(slot)),
    reason text
);
create index clinic_schedule_blocks_slot on public.clinic_schedule_blocks using gist (slot);
create table public.clinic_services (
    id uuid primary key default gen_random_uuid(),
    name text not null check (btrim(name) <> ''),
    kind text not null check (kind in ('examination', 'treatment')),
    duration_minutes smallint not null check (duration_minutes between 1 and 1440),
    active boolean not null default true
);
create table public.clinic_patients (
    id uuid primary key default gen_random_uuid(),
    name text not null check (btrim(name) <> ''),
    contact_phone text,
    created_at timestamptz not null default now()
);

-- Auth identities in this allowlist are dedicated to trusted Telegram automation.
-- No patient identity is derived from a phone number or an untrusted client claim.
create table dental_clinic.telegram_integrations (
    user_id uuid primary key references auth.users(id),
    active boolean not null default true
);
create table dental_clinic.telegram_identities (
    integration_id uuid not null references dental_clinic.telegram_integrations(user_id),
    telegram_user_id bigint not null check (telegram_user_id > 0),
    patient_id uuid not null references public.clinic_patients(id),
    primary key (integration_id, telegram_user_id),
    unique (integration_id, patient_id)
);
create index clinic_telegram_identities_patient on dental_clinic.telegram_identities (patient_id);

create table public.clinic_treatment_requests (
    id uuid primary key default gen_random_uuid(),
    patient_id uuid not null references public.clinic_patients(id),
    service_id uuid not null references public.clinic_services(id),
    requested_start timestamptz,
    status text not null default 'pending_approval' check (status in ('pending_approval', 'approved')),
    created_at timestamptz not null default now(),
    approved_at timestamptz,
    approved_by uuid references public.clinic_staff(user_id),
    check ((status = 'approved' and approved_at is not null and approved_by is not null)
        or (status = 'pending_approval' and approved_at is null and approved_by is null))
);
create index clinic_treatment_requests_patient on public.clinic_treatment_requests (patient_id);
create index clinic_treatment_requests_status on public.clinic_treatment_requests (status, created_at);
create table public.clinic_appointments (
    id uuid primary key default gen_random_uuid(),
    patient_id uuid not null references public.clinic_patients(id),
    service_id uuid not null references public.clinic_services(id),
    treatment_request_id uuid unique references public.clinic_treatment_requests(id),
    starts_at timestamptz not null,
    ends_at timestamptz not null,
    status text not null default 'confirmed'
        check (status in ('confirmed', 'checked_in', 'in_progress', 'completed', 'cancelled', 'no_show')),
    created_at timestamptz not null default now(),
    check (ends_at > starts_at and isfinite(starts_at) and isfinite(ends_at))
);
create index clinic_appointments_schedule on public.clinic_appointments (starts_at);
create index clinic_appointments_patient on public.clinic_appointments (patient_id, starts_at);

-- Both holds and commitments use the same single-chair exclusion constraint.
-- A half-open range permits back-to-back appointments.
create table dental_clinic.chair_claims (
    id uuid primary key default gen_random_uuid(),
    slot tstzrange not null,
    treatment_request_id uuid unique references public.clinic_treatment_requests(id),
    appointment_id uuid unique references public.clinic_appointments(id),
    hold_expires_at timestamptz,
    released_at timestamptz,
    constraint clinic_chair_claim_kind check (
        (appointment_id is not null and treatment_request_id is null and hold_expires_at is null)
        or (appointment_id is null and treatment_request_id is not null and hold_expires_at is not null)
    ),
    check (not isempty(slot) and not lower_inf(slot) and not upper_inf(slot)
        and lower_inc(slot) and not upper_inc(slot)),
    constraint clinic_chair_no_overlap exclude using gist (slot with &&) where (released_at is null)
);
create index clinic_chair_expiring_holds on dental_clinic.chair_claims (hold_expires_at)
    where released_at is null and hold_expires_at is not null;

create table public.clinic_visit_records (
    appointment_id uuid primary key references public.clinic_appointments(id),
    doctor_id uuid not null references public.clinic_staff(user_id),
    medical_summary text not null check (btrim(medical_summary) <> ''),
    completed_at timestamptz not null default now()
);
create table public.clinic_appointment_events (
    id uuid primary key default gen_random_uuid(),
    appointment_id uuid not null references public.clinic_appointments(id),
    actor_id uuid not null references auth.users(id),
    from_status text,
    to_status text not null,
    occurred_at timestamptz not null default clock_timestamp()
);
create index clinic_appointment_events_appointment on public.clinic_appointment_events (appointment_id, occurred_at);

create table public.clinic_notifications (
    id uuid primary key default gen_random_uuid(),
    appointment_id uuid not null references public.clinic_appointments(id),
    integration_id uuid not null,
    telegram_user_id bigint not null,
    event text not null check (event in ('appointment_confirmed', 'appointment_cancelled')),
    state text not null default 'pending' check (state in ('pending', 'sent', 'failed')),
    attempts integer not null default 0 check (attempts >= 0),
    last_attempt_at timestamptz,
    created_at timestamptz not null default now(),
    foreign key (integration_id, telegram_user_id)
        references dental_clinic.telegram_identities(integration_id, telegram_user_id),
    unique (appointment_id, integration_id, event)
);
create index clinic_notifications_delivery on public.clinic_notifications (integration_id, state, created_at);
create table dental_clinic.operations (
    actor_id uuid not null references auth.users(id),
    operation text not null,
    request_id uuid not null,
    fingerprint bytea not null,
    result uuid,
    primary key (actor_id, operation, request_id)
);

-- Prevent Supabase default grants from exposing new tables or bypassing RPCs.
do $setup$
declare
    rel text;
begin
    foreach rel in array array[
        'clinic_staff', 'clinic_settings', 'clinic_working_hours', 'clinic_schedule_blocks',
        'clinic_services', 'clinic_patients', 'clinic_treatment_requests', 'clinic_appointments',
        'clinic_visit_records', 'clinic_appointment_events', 'clinic_notifications'
    ] loop
        execute format('alter table public.%I enable row level security', rel);
        execute format('revoke all on public.%I from public, anon, authenticated, service_role', rel);
    end loop;
    foreach rel in array array['telegram_integrations', 'telegram_identities', 'chair_claims', 'operations'] loop
        execute format('alter table dental_clinic.%I enable row level security', rel);
        execute format('revoke all on dental_clinic.%I from public, anon, authenticated, service_role', rel);
    end loop;
end
$setup$;

create function dental_clinic.staff_role() returns text
language sql stable security definer set search_path = '' as $$
    select role from public.clinic_staff where user_id = auth.uid() and active
$$;
create function dental_clinic.is_telegram() returns boolean
language sql stable security definer set search_path = '' as $$
    select exists (
        select 1 from dental_clinic.telegram_integrations where user_id = auth.uid() and active
    ) and dental_clinic.staff_role() is null
$$;

create policy clinic_read_own_staff on public.clinic_staff for select to authenticated
    using (active and user_id = (select auth.uid()));
grant select on public.clinic_staff to authenticated;
create policy clinic_doctor_reads_visits on public.clinic_visit_records for select to authenticated
    using ((select dental_clinic.staff_role()) = 'doctor');
grant select on public.clinic_visit_records to authenticated;

do $policies$
declare
    rel text;
begin
    foreach rel in array array[
        'clinic_settings', 'clinic_working_hours', 'clinic_schedule_blocks', 'clinic_services',
        'clinic_patients', 'clinic_treatment_requests', 'clinic_appointments', 'clinic_appointment_events',
        'clinic_notifications'
    ] loop
        execute format('create policy clinic_staff_read on public.%I for select to authenticated
            using ((select dental_clinic.staff_role()) in (''doctor'', ''receptionist''))', rel);
        if rel <> 'clinic_notifications' then
            execute format('grant select on public.%I to authenticated', rel);
        end if;
    end loop;
end
$policies$;
grant select (id, appointment_id, event, state, attempts, last_attempt_at, created_at)
    on public.clinic_notifications to authenticated;

-- Results are committed in the same transaction as their business effect. A failed
-- transaction leaves no key reservation. The fingerprint avoids copying PHI.
create function dental_clinic.begin_operation(p_operation text, p_key uuid, p_args jsonb) returns uuid
language plpgsql set search_path = '' as $$
declare
    actor uuid := auth.uid();
    wanted bytea := sha256(convert_to(p_args::text, 'UTF8'));
    prior dental_clinic.operations%rowtype;
begin
    if actor is null or p_key is null then
        raise exception using errcode = '22023', message = 'request_id_required';
    end if;
    insert into dental_clinic.operations(actor_id, operation, request_id, fingerprint)
        values (actor, p_operation, p_key, wanted)
        on conflict do nothing;
    select * into strict prior from dental_clinic.operations
        where actor_id = actor and operation = p_operation and request_id = p_key for update;
    if prior.fingerprint <> wanted then
        raise exception using errcode = '22023', message = 'idempotency_key_conflict';
    end if;
    return prior.result;
end
$$;
create function dental_clinic.finish_operation(p_operation text, p_key uuid, p_result uuid) returns uuid
language sql set search_path = '' as $$
    update dental_clinic.operations set result = p_result
    where actor_id = auth.uid() and operation = p_operation and request_id = p_key
    returning result
$$;

create function dental_clinic.patient_for_booking(p_patient uuid, p_telegram_user bigint) returns uuid
language plpgsql set search_path = '' as $$
declare
    resolved uuid;
begin
    if dental_clinic.staff_role() = 'receptionist' and p_patient is not null and p_telegram_user is null then
        select id into resolved from public.clinic_patients where id = p_patient;
    elsif dental_clinic.is_telegram() and p_patient is null and p_telegram_user > 0 then
        select patient_id into resolved from dental_clinic.telegram_identities
            where integration_id = auth.uid() and telegram_user_id = p_telegram_user;
    else
        raise exception using errcode = '42501', message = 'booking_actor_not_authorized';
    end if;
    if resolved is null then
        raise exception using errcode = '22023', message = 'patient_binding_required';
    end if;
    return resolved;
end
$$;

-- One row serializes writers for the one chair. Take the lock before reading the
-- clock so a waited-on transaction never approves a hold using a stale time.
create function dental_clinic.lock_schedule() returns timestamptz
language plpgsql set search_path = '' as $$
begin
    perform 1 from public.clinic_settings where singleton for update;
    if not found then
        raise exception using errcode = '55000', message = 'clinic_settings_required';
    end if;
    return clock_timestamp();
end
$$;
create function dental_clinic.release_expired_holds(p_now timestamptz) returns integer
language plpgsql set search_path = '' as $$
declare
    released integer;
begin
    update dental_clinic.chair_claims set released_at = p_now
        where released_at is null and hold_expires_at <= p_now;
    get diagnostics released = row_count;
    return released;
end
$$;
create function dental_clinic.service_duration(p_service uuid, p_kind text) returns integer
language plpgsql set search_path = '' as $$
declare
    minutes integer;
begin
    select duration_minutes into minutes from public.clinic_services
        where id = p_service and active and (p_kind is null or kind = p_kind);
    if not found then
        raise exception using errcode = '22023', message = 'service_unavailable';
    end if;
    return minutes;
end
$$;
create function dental_clinic.working_windows(p_date date) returns setof tstzrange
language sql stable set search_path = '' as $$
    select tstzrange(
        (p_date + hours.opens_at) at time zone settings.timezone,
        (p_date + hours.closes_at) at time zone settings.timezone, '[)')
    from public.clinic_working_hours hours cross join public.clinic_settings settings
    where hours.iso_day = extract(isodow from p_date)
       and (p_date + hours.opens_at) at time zone settings.timezone
           < (p_date + hours.closes_at) at time zone settings.timezone
$$;
create function dental_clinic.slot_is_free(p_slot tstzrange, p_now timestamptz, p_own_request uuid) returns boolean
language sql stable set search_path = '' as $$
    select not exists (
        select 1 from public.clinic_schedule_blocks where slot && p_slot
    ) and not exists (
        select 1 from dental_clinic.chair_claims
        where released_at is null and slot && p_slot
          and (hold_expires_at is null or hold_expires_at > p_now)
          and (p_own_request is null or treatment_request_id is distinct from p_own_request)
    )
$$;
create function dental_clinic.require_slot(p_start timestamptz, p_minutes integer, p_now timestamptz, p_own_request uuid)
returns tstzrange language plpgsql set search_path = '' as $$
declare
    local_day date;
    wanted tstzrange;
begin
    if p_start is null or not isfinite(p_start) or p_start < p_now then
        raise exception using errcode = '22023', message = 'invalid_appointment_start';
    end if;
    select (p_start at time zone timezone)::date into local_day from public.clinic_settings where singleton;
    wanted := tstzrange(p_start, p_start + make_interval(mins => p_minutes), '[)');
    if not exists (select 1 from dental_clinic.working_windows(local_day) as w(slot) where w.slot @> wanted)
       or not dental_clinic.slot_is_free(wanted, p_now, p_own_request) then
        raise exception using errcode = '23P01', message = 'slot_unavailable';
    end if;
    return wanted;
end
$$;

create function dental_clinic.audit_appointment() returns trigger
language plpgsql set search_path = '' as $$
begin
    if tg_op = 'INSERT' then
        insert into public.clinic_appointment_events(appointment_id, actor_id, to_status)
            values (new.id, auth.uid(), new.status);
    elsif old.status is distinct from new.status then
        insert into public.clinic_appointment_events(appointment_id, actor_id, from_status, to_status)
            values (new.id, auth.uid(), old.status, new.status);
    end if;
    return new;
end
$$;
create trigger clinic_audit_appointment
    after insert or update of status on public.clinic_appointments
    for each row execute function dental_clinic.audit_appointment();

create function dental_clinic.queue_notification(p_appt uuid, p_patient uuid, p_event text) returns void
language sql set search_path = '' as $$
    insert into public.clinic_notifications(appointment_id, integration_id, telegram_user_id, event)
    select p_appt, i.integration_id, i.telegram_user_id, p_event
    from dental_clinic.telegram_identities i
    join dental_clinic.telegram_integrations g on g.user_id = i.integration_id and g.active
    where i.patient_id = p_patient
$$;

create function dental_clinic.register_patient(
    p_key uuid, p_name text, p_phone text, p_sender bigint, p_contact_user bigint
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
    patient uuid;
    action constant text := case when p_sender is null then 'staff_patient' else 'telegram_patient' end;
begin
    if p_sender is null then
        if dental_clinic.staff_role() is distinct from 'receptionist' or p_contact_user is not null then
            raise exception using errcode = '42501', message = 'receptionist_required';
        end if;
    else
        if not dental_clinic.is_telegram() then
            raise exception using errcode = '42501', message = 'telegram_integration_required';
        end if;
        if p_sender <= 0 or (p_contact_user is not null and p_contact_user <> p_sender) then
            raise exception using errcode = '22023', message = 'telegram_contact_mismatch';
        end if;
    end if;
    if nullif(btrim(p_name), '') is null then
        raise exception using errcode = '22023', message = 'patient_name_required';
    end if;
    patient := dental_clinic.begin_operation(action, p_key,
        jsonb_build_array(btrim(p_name), nullif(btrim(p_phone), ''), p_sender, p_contact_user));
    if patient is not null then
        return patient;
    end if;
    if p_sender is not null then
        perform 1 from dental_clinic.telegram_integrations where user_id = auth.uid() and active for update;
        if not found then
            raise exception using errcode = '42501', message = 'telegram_integration_required';
        end if;
        select patient_id into patient from dental_clinic.telegram_identities
            where integration_id = auth.uid() and telegram_user_id = p_sender;
    end if;
    if patient is null then
        insert into public.clinic_patients(name, contact_phone)
            values (btrim(p_name), nullif(btrim(p_phone), '')) returning id into patient;
        if p_sender is not null then
            insert into dental_clinic.telegram_identities(integration_id, telegram_user_id, patient_id)
                values (auth.uid(), p_sender, patient);
        end if;
    end if;
    return dental_clinic.finish_operation(action, p_key, patient);
end
$$;

create function dental_clinic.available_slots(p_service uuid, p_day date, p_step integer)
returns setof timestamptz language plpgsql stable security definer set search_path = '' as $$
declare
    minutes integer;
    duration interval;
begin
    if dental_clinic.staff_role() is null and not dental_clinic.is_telegram() then
        raise exception using errcode = '42501', message = 'clinic_access_required';
    end if;
    if p_day is null or not isfinite(p_day) or p_step is null or p_step not between 1 and 1440 then
        raise exception using errcode = '22023', message = 'invalid_availability_arguments';
    end if;
    minutes := dental_clinic.service_duration(p_service, null);
    duration := make_interval(mins => minutes);
    return query
        select distinct candidate.start_at
        from dental_clinic.working_windows(p_day) as w(slot)
        cross join lateral generate_series(lower(w.slot), upper(w.slot) - duration,
            make_interval(mins => p_step)) as candidate(start_at)
        where candidate.start_at >= statement_timestamp()
          and dental_clinic.slot_is_free(tstzrange(candidate.start_at, candidate.start_at + duration, '[)'),
              statement_timestamp(), null)
        order by candidate.start_at;
end
$$;

create function dental_clinic.reserve_appointment(p_patient uuid, p_service uuid, p_request uuid, p_slot tstzrange)
returns uuid language plpgsql set search_path = '' as $$
declare
    appointment uuid;
begin
    insert into public.clinic_appointments(patient_id, service_id, treatment_request_id, starts_at, ends_at)
        values (p_patient, p_service, p_request, lower(p_slot), upper(p_slot)) returning id into appointment;
    insert into dental_clinic.chair_claims(slot, appointment_id) values (p_slot, appointment);
    perform dental_clinic.queue_notification(appointment, p_patient, 'appointment_confirmed');
    return appointment;
end
$$;
create function dental_clinic.book_examination(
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
    perform dental_clinic.release_expired_holds(at_time);
    slot := dental_clinic.require_slot(p_start, dental_clinic.service_duration(p_service, 'examination'), at_time, null);
    appointment := dental_clinic.reserve_appointment(patient, p_service, null, slot);
    return dental_clinic.finish_operation('book_examination', p_key, appointment);
end
$$;
create function dental_clinic.request_treatment(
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
    if request_id is not null then
        return request_id;
    end if;
    at_time := dental_clinic.lock_schedule();
    perform dental_clinic.release_expired_holds(at_time);
    minutes := dental_clinic.service_duration(p_service, 'treatment');
    if p_start is not null then
        slot := dental_clinic.require_slot(p_start, minutes, at_time, null);
    end if;
    insert into public.clinic_treatment_requests(patient_id, service_id, requested_start)
        values (patient, p_service, p_start) returning id into request_id;
    if slot is not null then
        insert into dental_clinic.chair_claims(slot, treatment_request_id, hold_expires_at)
            values (slot, request_id, at_time + interval '10 minutes');
    end if;
    return dental_clinic.finish_operation('request_treatment', p_key, request_id);
end
$$;
create function dental_clinic.approve_treatment(p_key uuid, p_request uuid, p_start timestamptz)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    request_row public.clinic_treatment_requests%rowtype;
    appointment uuid;
    at_time timestamptz;
    slot tstzrange;
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode = '42501', message = 'receptionist_required';
    end if;
    appointment := dental_clinic.begin_operation('approve_treatment', p_key,
        jsonb_build_array(p_request, extract(epoch from p_start)));
    if appointment is not null then
        return appointment;
    end if;
    at_time := dental_clinic.lock_schedule();
    perform dental_clinic.release_expired_holds(at_time);
    select * into request_row from public.clinic_treatment_requests where id = p_request for update;
    if not found or request_row.status <> 'pending_approval' then
        raise exception using errcode = '22023', message = 'pending_treatment_request_required';
    end if;
    slot := dental_clinic.require_slot(p_start, dental_clinic.service_duration(request_row.service_id, 'treatment'),
        at_time, p_request);
    update dental_clinic.chair_claims set released_at = at_time
        where treatment_request_id = p_request and released_at is null;
    appointment := dental_clinic.reserve_appointment(request_row.patient_id, request_row.service_id, p_request, slot);
    update public.clinic_treatment_requests set status = 'approved', approved_at = at_time, approved_by = auth.uid()
        where id = p_request;
    return dental_clinic.finish_operation('approve_treatment', p_key, appointment);
end
$$;
create function dental_clinic.expire_treatment_holds() returns integer
language plpgsql security definer set search_path = '' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' and not dental_clinic.is_telegram() then
        raise exception using errcode = '42501', message = 'hold_expiry_not_authorized';
    end if;
    return dental_clinic.release_expired_holds(dental_clinic.lock_schedule());
end
$$;

create function dental_clinic.transition_appointment(p_key uuid, p_appt uuid, p_status text, p_summary text)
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
    if p_status = 'completed' and nullif(btrim(p_summary), '') is null then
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
            values (p_appt, auth.uid(), btrim(p_summary), at_time);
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

create function dental_clinic.list_notifications(p_limit integer)
returns table (id uuid, appointment_id uuid, telegram_user_id bigint, event text, state text, attempts integer)
language plpgsql stable security definer set search_path = '' as $$
begin
    if not dental_clinic.is_telegram() then
        raise exception using errcode = '42501', message = 'telegram_integration_required';
    end if;
    if p_limit is null or p_limit < 1 then
        raise exception using errcode = '22023', message = 'invalid_notification_limit';
    end if;
    return query select n.id, n.appointment_id, n.telegram_user_id, n.event, n.state, n.attempts
    from public.clinic_notifications n where n.integration_id = auth.uid() and n.state in ('pending', 'failed')
    order by n.created_at, n.id limit p_limit;
end
$$;
create function dental_clinic.record_notification_outcome(p_key uuid, p_id uuid, p_state text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    notification public.clinic_notifications%rowtype;
    previous uuid;
begin
    if not dental_clinic.is_telegram() then
        raise exception using errcode = '42501', message = 'telegram_integration_required';
    end if;
    if p_state is null or p_state not in ('sent', 'failed') then
        raise exception using errcode = '22023', message = 'invalid_notification_outcome';
    end if;
    previous := dental_clinic.begin_operation('notification_outcome', p_key, jsonb_build_array(p_id, p_state));
    if previous is not null then
        return previous;
    end if;
    select * into notification from public.clinic_notifications where id = p_id and integration_id = auth.uid() for update;
    if not found then
        raise exception using errcode = '42501', message = 'notification_not_authorized';
    end if;
    if notification.state = 'sent' then
        if p_state <> 'sent' then
            raise exception using errcode = '22023', message = 'notification_already_sent';
        end if;
    else
        update public.clinic_notifications set state = p_state, attempts = attempts + 1, last_attempt_at = clock_timestamp()
            where id = p_id;
    end if;
    return dental_clinic.finish_operation('notification_outcome', p_key, p_id);
end
$$;

-- Holds remain separate from request status. Dashboard callers can distinguish
-- an expired hold from a request that never had one.
create function dental_clinic.treatment_hold(p_request uuid)
returns table (starts_at timestamptz, ends_at timestamptz, expires_at timestamptz, active boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
    if dental_clinic.staff_role() is null then
        raise exception using errcode = '42501', message = 'staff_required';
    end if;
    return query select lower(c.slot), upper(c.slot), c.hold_expires_at,
        c.released_at is null and c.hold_expires_at > statement_timestamp()
    from dental_clinic.chair_claims c where c.treatment_request_id = p_request;
end
$$;

-- The Data API sees only invoker wrappers in public. Each privileged routine
-- lives in the private schema and authorizes the current Supabase Auth subject.
revoke all on all functions in schema dental_clinic from public, anon, authenticated, service_role;
grant usage on schema dental_clinic to authenticated;
grant execute on function dental_clinic.staff_role() to authenticated;

create function public.clinic_register_patient(p_request_id uuid, p_name text, p_phone text default null, p_telegram_user_id bigint default null,
    p_contact_user_id bigint default null)
returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.register_patient(p_request_id, p_name, p_phone, p_telegram_user_id, p_contact_user_id)
$$;
revoke all on function public.clinic_register_patient(uuid, text, text, bigint, bigint) from public, anon, authenticated, service_role;
grant execute on function public.clinic_register_patient(uuid, text, text, bigint, bigint) to authenticated;
grant execute on function dental_clinic.register_patient(uuid, text, text, bigint, bigint) to authenticated;

create function public.clinic_available_slots(p_service_id uuid, p_day date, p_step_minutes integer)
returns setof timestamptz language sql stable security invoker set search_path = '' as $$
    select * from dental_clinic.available_slots(p_service_id, p_day, p_step_minutes)
$$;
revoke all on function public.clinic_available_slots(uuid, date, integer) from public, anon, authenticated, service_role;
grant execute on function public.clinic_available_slots(uuid, date, integer) to authenticated;
grant execute on function dental_clinic.available_slots(uuid, date, integer) to authenticated;

create function public.clinic_book_examination(p_request_id uuid, p_service_id uuid, p_starts_at timestamptz,
    p_patient_id uuid default null, p_telegram_user_id bigint default null)
returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.book_examination(p_request_id, p_service_id, p_starts_at, p_patient_id, p_telegram_user_id)
$$;
revoke all on function public.clinic_book_examination(uuid, uuid, timestamptz, uuid, bigint) from public, anon, authenticated, service_role;
grant execute on function public.clinic_book_examination(uuid, uuid, timestamptz, uuid, bigint) to authenticated;
grant execute on function dental_clinic.book_examination(uuid, uuid, timestamptz, uuid, bigint) to authenticated;

create function public.clinic_request_treatment(p_request_id uuid, p_service_id uuid, p_starts_at timestamptz default null,
    p_patient_id uuid default null, p_telegram_user_id bigint default null)
returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.request_treatment(p_request_id, p_service_id, p_starts_at, p_patient_id, p_telegram_user_id)
$$;
revoke all on function public.clinic_request_treatment(uuid, uuid, timestamptz, uuid, bigint) from public, anon, authenticated, service_role;
grant execute on function public.clinic_request_treatment(uuid, uuid, timestamptz, uuid, bigint) to authenticated;
grant execute on function dental_clinic.request_treatment(uuid, uuid, timestamptz, uuid, bigint) to authenticated;

create function public.clinic_approve_treatment(p_request_id uuid, p_treatment_request_id uuid, p_starts_at timestamptz)
returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.approve_treatment(p_request_id, p_treatment_request_id, p_starts_at)
$$;
revoke all on function public.clinic_approve_treatment(uuid, uuid, timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.clinic_approve_treatment(uuid, uuid, timestamptz) to authenticated;
grant execute on function dental_clinic.approve_treatment(uuid, uuid, timestamptz) to authenticated;

create function public.clinic_expire_treatment_holds()
returns integer language sql security invoker set search_path = '' as $$
    select dental_clinic.expire_treatment_holds()
$$;
revoke all on function public.clinic_expire_treatment_holds() from public, anon, authenticated, service_role;
grant execute on function public.clinic_expire_treatment_holds() to authenticated;
grant execute on function dental_clinic.expire_treatment_holds() to authenticated;

create function public.clinic_treatment_hold(p_treatment_request_id uuid)
returns table (starts_at timestamptz, ends_at timestamptz, expires_at timestamptz, active boolean) language sql stable security invoker set search_path = '' as $$
    select * from dental_clinic.treatment_hold(p_treatment_request_id)
$$;
revoke all on function public.clinic_treatment_hold(uuid) from public, anon, authenticated, service_role;
grant execute on function public.clinic_treatment_hold(uuid) to authenticated;
grant execute on function dental_clinic.treatment_hold(uuid) to authenticated;

create function public.clinic_transition_appointment(p_request_id uuid, p_appointment_id uuid, p_status text, p_medical_summary text default null)
returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.transition_appointment(p_request_id, p_appointment_id, p_status, p_medical_summary)
$$;
revoke all on function public.clinic_transition_appointment(uuid, uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.clinic_transition_appointment(uuid, uuid, text, text) to authenticated;
grant execute on function dental_clinic.transition_appointment(uuid, uuid, text, text) to authenticated;

create function public.clinic_list_notifications(p_limit integer default 50)
returns table (id uuid, appointment_id uuid, telegram_user_id bigint, event text, state text, attempts integer) language sql stable security invoker set search_path = '' as $$
    select * from dental_clinic.list_notifications(p_limit)
$$;
revoke all on function public.clinic_list_notifications(integer) from public, anon, authenticated, service_role;
grant execute on function public.clinic_list_notifications(integer) to authenticated;
grant execute on function dental_clinic.list_notifications(integer) to authenticated;

create function public.clinic_record_notification_outcome(p_request_id uuid, p_notification_id uuid, p_state text)
returns uuid language sql security invoker set search_path = '' as $$
    select dental_clinic.record_notification_outcome(p_request_id, p_notification_id, p_state)
$$;
revoke all on function public.clinic_record_notification_outcome(uuid, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.clinic_record_notification_outcome(uuid, uuid, text) to authenticated;
grant execute on function dental_clinic.record_notification_outcome(uuid, uuid, text) to authenticated;
