-- Synthetic records for the disposable PostgreSQL cluster only.
insert into auth.users(id) values
    ('00000000-0000-4000-8000-000000000001'),
    ('00000000-0000-4000-8000-000000000002'),
    ('00000000-0000-4000-8000-000000000003'),
    ('00000000-0000-4000-8000-000000000004'),
    ('00000000-0000-4000-8000-000000000005'),
    ('00000000-0000-4000-8000-000000000006');
insert into public.clinic_staff(user_id, role, active) values
    ('00000000-0000-4000-8000-000000000001', 'receptionist', true),
    ('00000000-0000-4000-8000-000000000002', 'doctor', true),
    ('00000000-0000-4000-8000-000000000006', 'receptionist', false);
insert into dental_clinic.telegram_integrations(user_id) values
    ('00000000-0000-4000-8000-000000000003'),
    ('00000000-0000-4000-8000-000000000005');
insert into public.clinic_settings(name, timezone) values ('Test clinic', 'UTC');
insert into public.clinic_working_hours(iso_day, opens_at, closes_at)
    select day, '09:00', '17:00' from generate_series(1, 7) as days(day);
insert into public.clinic_services(id, name, kind, duration_minutes) values
    ('10000000-0000-4000-8000-000000000001', 'Test examination', 'examination', 30),
    ('10000000-0000-4000-8000-000000000002', 'Test treatment', 'treatment', 60);
