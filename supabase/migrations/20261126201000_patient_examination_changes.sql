alter table public.clinic_appointments add column schedule_revision integer not null default 0;
alter table public.clinic_notifications add column schedule_revision integer not null default 0;
alter table public.clinic_notifications
    drop constraint clinic_notifications_appointment_id_integration_id_event_key,
    add constraint clinic_notification_schedule_event unique (appointment_id,integration_id,event,schedule_revision);

create table dental_clinic.examination_changes (
    id uuid primary key default gen_random_uuid(),
    appointment_id uuid not null references public.clinic_appointments(id),
    actor_id uuid not null references auth.users(id),
    previous_start timestamptz not null,
    new_start timestamptz,
    changed_at timestamptz not null
);
create index examination_changes_appointment on dental_clinic.examination_changes(appointment_id,changed_at desc);
alter table dental_clinic.examination_changes enable row level security;

create function dental_clinic.examination_change_allowed(p_status text,p_start timestamptz,p_now timestamptz)
returns boolean language sql immutable set search_path = '' as $$
    select p_status='confirmed' and p_start>=p_now+interval '2 hours'
$$;

create function dental_clinic.retire_appointment_delivery(p_appt uuid,p_at timestamptz)
returns void language plpgsql set search_path = '' as $$
begin
    -- Finish also locks outbox before notification. A late in-flight success
    -- can still be recorded. A retry of the obsolete payload cannot be queued.
    update dental_clinic.telegram_outbox o set
        state=case when o.state='sending' then 'uncertain' else 'failed' end,
        lease_until=null,message_text=null,answer_id=null,keyboard='[]'::jsonb
    from public.clinic_notifications n
    where n.appointment_id=p_appt and n.event in ('appointment_confirmed','appointment_reminder')
      and o.booking_notification_id=n.id and o.state in ('pending','sending');
    update public.clinic_notifications n set
        state=case when exists(select 1 from dental_clinic.telegram_outbox o
            where o.booking_notification_id=n.id and o.state='uncertain') then 'uncertain' else 'suppressed' end,
        last_attempt_at=p_at
    where n.appointment_id=p_appt and n.event in ('appointment_confirmed','appointment_reminder') and n.state='pending';
end
$$;

create function dental_clinic.retire_cancelled_appointment_delivery() returns trigger
language plpgsql set search_path = '' as $$
begin
    perform dental_clinic.retire_appointment_delivery(new.id,clock_timestamp());
    return new;
end
$$;

create trigger clinic_retire_cancelled_appointment_delivery
after update of status on public.clinic_appointments
for each row when (old.status='confirmed' and new.status='cancelled')
execute function dental_clinic.retire_cancelled_appointment_delivery();

create function dental_clinic.change_patient_examination(
    p_key uuid,p_sender bigint,p_appt uuid,p_expected_start timestamptz,p_expected_revision integer,p_new_start timestamptz
) returns uuid language plpgsql set search_path = '' as $$
declare
    patient uuid := dental_clinic.patient_for_booking(null,p_sender);
    a public.clinic_appointments%rowtype;
    before_change timestamptz;
    new_slot tstzrange;
    previous uuid;
begin
    previous := dental_clinic.begin_operation('patient_examination_change',p_key,
        jsonb_build_array(patient,p_appt,p_expected_start,p_expected_revision,p_new_start));
    if previous is not null then return previous; end if;
    before_change := dental_clinic.lock_schedule();
    select * into a from public.clinic_appointments
        where id=p_appt and patient_id=patient and source_appointment_id is null and treatment_request_id is null for update;
    if not found or not exists(select 1 from public.clinic_services s where s.id=a.service_id and s.kind='examination') then
        raise exception using errcode='42501',message='patient_examination_not_found';
    end if;
    if a.starts_at is distinct from p_expected_start or a.schedule_revision is distinct from p_expected_revision then
        raise exception using errcode='P2204',message='stale_appointment_change';
    end if;
    if not dental_clinic.examination_change_allowed(a.status,a.starts_at,before_change) then
        raise exception using errcode='P2203',message='reception_required_for_examination_change';
    end if;
    if p_new_start is not null and p_new_start=a.starts_at then
        raise exception using errcode='P2204',message='unchanged_appointment_start';
    end if;
    perform dental_clinic.release_expired_holds(before_change);
    update dental_clinic.chair_claims set released_at=before_change
      where appointment_id=a.id and released_at is null;
    if not found then raise exception using errcode='55000',message='active_chair_claim_required'; end if;
    if p_new_start is null then
        update public.clinic_appointments set status='cancelled',cancellation_reason='Patient cancelled in Telegram'
          where id=a.id;
    else
        new_slot := dental_clinic.require_slot(p_new_start,
            (extract(epoch from (a.ends_at-a.starts_at))/60)::integer,before_change,null);
        update dental_clinic.chair_claims set slot=new_slot,released_at=null
          where appointment_id=a.id;
        update public.clinic_appointments set starts_at=lower(new_slot),ends_at=upper(new_slot),
            schedule_revision=schedule_revision+1 where id=a.id;
        perform dental_clinic.retire_appointment_delivery(a.id,before_change);
    end if;
    insert into dental_clinic.examination_changes(appointment_id,actor_id,previous_start,new_start,changed_at)
        values(a.id,auth.uid(),a.starts_at,p_new_start,before_change);
    return dental_clinic.finish_operation('patient_examination_change',p_key,a.id);
end
$$;

create or replace function dental_clinic.queue_due_reminders(p_integration uuid,p_now timestamptz)
returns void language sql set search_path = '' as $$
    insert into public.clinic_notifications(appointment_id,integration_id,telegram_user_id,event,due_at,schedule_revision)
    select a.id,i.integration_id,i.telegram_user_id,'appointment_reminder',a.starts_at-interval '12 hours',a.schedule_revision
    from public.clinic_appointments a join dental_clinic.telegram_identities i on i.patient_id=a.patient_id
    where i.integration_id=p_integration and i.private_chat_id is not null and a.status='confirmed'
      and a.starts_at between p_now+interval '2 hours' and p_now+interval '12 hours'
      and coalesce((select max(c.changed_at) from dental_clinic.examination_changes c
              where c.appointment_id=a.id),a.created_at)<=a.starts_at-interval '12 hours'
      and not exists(select 1 from public.clinic_notifications n where n.appointment_id=a.id
        and n.integration_id=p_integration and n.event='appointment_reminder' and n.schedule_revision=a.schedule_revision)
    order by a.starts_at,a.id limit 25 on conflict (appointment_id,integration_id,event,schedule_revision) do nothing;
$$;

create function public.clinic_examination_change_history(p_appointment_id uuid)
returns table (previous_start timestamptz,new_start timestamptz,changed_at timestamptz)
language plpgsql security definer set search_path = '' as $$
begin
    if dental_clinic.staff_role() is distinct from 'receptionist' then
        raise exception using errcode='42501',message='receptionist_required';
    end if;
    return query select c.previous_start,c.new_start,c.changed_at
        from dental_clinic.examination_changes c where c.appointment_id=p_appointment_id
        order by c.changed_at desc,c.id limit 50;
end
$$;

revoke all on dental_clinic.examination_changes from public,anon,authenticated,service_role,clinic_telegram_worker;
revoke all on function dental_clinic.examination_change_allowed(text,timestamptz,timestamptz),
    dental_clinic.retire_appointment_delivery(uuid,timestamptz),
    dental_clinic.retire_cancelled_appointment_delivery(),
    dental_clinic.change_patient_examination(uuid,bigint,uuid,timestamptz,integer,timestamptz),
    public.clinic_examination_change_history(uuid) from public,anon,authenticated,service_role,clinic_telegram_worker;
grant execute on function public.clinic_examination_change_history(uuid) to authenticated;
