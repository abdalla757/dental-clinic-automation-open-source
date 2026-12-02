import { useEffect, useState, type FormEvent } from 'react';
import { AppointmentDetail, statusLabels } from './appointments/AppointmentDetail';
import { useAppointmentAction } from './appointments/useAppointmentAction';
import { useFollowUpBooking } from './appointments/useFollowUpBooking';
import { Exceptions } from './appointments/Exceptions';
import { useStaff } from './auth/useStaff';
import { ClinicError, clinicTime, readSchedule } from './data/clinic';
import type { ClinicClient } from './data/supabase';
import type { StaffIdentity } from './data/types';

function Brand() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true">+</span><span>Dental Clinic</span></div>;
}

export function App({ client }: { client: ClinicClient | null }) {
  if (!client) return <main className="login-layout">
    <section className="panel login"><Brand /><h1>Dashboard setup</h1>
      <p>Set the Supabase project URL and a publishable key in the dashboard environment.</p></section>
  </main>;
  return <StaffApp client={client} />;
}

function StaffApp({ client }: { client: ClinicClient }) {
  const { access, signOut, recheck } = useStaff(client);
  if (access.kind === 'ready') return <Dashboard key={access.staff.id + ':' + access.staff.role} client={client}
    staff={access.staff} signOut={() => void signOut()} recheck={recheck} />;
  return <main className="login-layout">
    <section className="panel login">
      <Brand />
      {access.kind === 'signed-out' ? <StaffLogin client={client} />
        : access.kind === 'checking' ? <><h1>Staff dashboard</h1><p role="status">Checking access…</p></>
        : <>
          <h1>{access.kind === 'denied' ? 'Staff access required' : 'Access check unavailable'}</h1>
          <p role="alert">{access.kind === 'denied'
            ? 'This account has no active clinic staff assignment.'
            : 'The staff assignment could not be verified.'}</p>
          <div className="button-row">
            {access.kind === 'unavailable' && <button className="primary" onClick={recheck}>Retry access check</button>}
            <button className="secondary" onClick={() => void signOut()}>Sign out</button>
          </div>
        </>}
    </section>
  </main>;
}

function StaffLogin({ client }: { client: ClinicClient }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = new FormData(event.currentTarget);
    setPending(true);
    setFailed(false);
    try {
      const { error } = await client.auth.signInWithPassword({
        email: String(values.get('email') ?? '').trim(),
        password: String(values.get('password') ?? ''),
      });
      setFailed(Boolean(error));
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return <>
    <h1>Staff sign-in</h1>
    <form className="login-form" onSubmit={login}>
      <label htmlFor="email">Email</label>
      <input id="email" name="email" type="email" autoComplete="username" required />
      <label htmlFor="password">Password</label>
      <input id="password" name="password" type="password" autoComplete="current-password" required />
      {failed && <p className="feedback warning" role="alert">Sign-in failed. Check your credentials and try again.</p>}
      <button className="primary" disabled={pending}>{pending ? 'Signing in…' : 'Sign in'}</button>
    </form>
  </>;
}

function selectedAppointment() {
  return window.location.hash.match(/^#\/appointments\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i)?.[1];
}

type Schedule = Awaited<ReturnType<typeof readSchedule>>;

function Dashboard({ client, staff, signOut, recheck }: {
  client: ClinicClient; staff: StaffIdentity; signOut: () => void; recheck: () => void;
}) {
  const [selected, setSelected] = useState(selectedAppointment);
  const [schedule, setSchedule] = useState<Schedule>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const refresh = () => setRevision((value) => value + 1);
  const action = useAppointmentAction(client, staff, refresh, recheck);
  const followUp = useFollowUpBooking(client, refresh, recheck);

  useEffect(() => {
    const navigate = () => setSelected(selectedAppointment());
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let midnight: number | undefined;
    setLoading(true);
    setProblem('');
    readSchedule(client, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setSchedule(result);
      midnight = window.setTimeout(() => setRevision((value) => value + 1),
        Math.max(0, Date.parse(result.day.toUtc) - Date.now()) + 100);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ClinicError && error.kind === 'authorization') {
        setSchedule(undefined);
        setProblem('Schedule access could not be verified.');
        recheck();
      }
      else setProblem(error instanceof ClinicError && error.kind === 'configuration'
        ? 'The clinic timezone is unavailable.' : 'The schedule could not be refreshed.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => {
      controller.abort();
      window.clearTimeout(midnight);
    };
  }, [client, revision, recheck]);

  return <>
    <header className="topbar"><div className="shell topbar-content">
      <Brand />
      <div className="staff-menu">
        <span className="role-badge">{staff.role === 'doctor' ? 'Doctor' : 'Receptionist'}</span>
        <button className="text-button" onClick={signOut}>Sign out</button>
      </div>
    </div></header>
    <main className="shell workspace">
      <div className="workspace-heading">
        <div><h1>Today’s appointments</h1>{schedule && <p className="date">{schedule.day.label} <span>·</span> {schedule.day.timezone}</p>}</div>
        <button className="secondary" disabled={loading} onClick={refresh}>Refresh schedule</button>
      </div>
      {action.notice && <p className="feedback" role="status">{action.notice}</p>}
      {action.pending && !action.busy && <div className="retry">
        <a href={'#/appointments/' + action.pending.args.p_appointment_id}>Open pending appointment</a>
        <button className="secondary" onClick={action.retry}>Retry same request</button>
      </div>}
      {action.busy && <p className="feedback" role="status">Saving appointment…</p>}
      {followUp.notice && <p className="feedback" role="status">{followUp.notice}
        {followUp.booked && <> <a href={'#/appointments/' + followUp.booked}>Open follow-up appointment</a></>}
      </p>}
      {followUp.pending && !followUp.busy && <div className="retry">
        <a href={'#/appointments/' + followUp.pending.p_source_appointment_id}>Open source appointment</a>
        <button className="secondary" onClick={followUp.retry}>Retry same follow-up request</button>
      </div>}
      {followUp.busy && <p className="feedback" role="status">Confirming follow-up…</p>}
      <div className={selected ? 'workspace-grid split' : 'workspace-grid'}>
        <section className="panel schedule" aria-labelledby="schedule-title" aria-busy={loading}>
          <header className="panel-heading"><h2 id="schedule-title">Clinic schedule</h2>
            {schedule && <span className="count">{schedule.appointments.length} appointments</span>}</header>
          {problem && <p className="feedback warning" role="alert">{problem}</p>}
          {!schedule ? (!problem && <p className="empty" role="status">Loading schedule…</p>)
            : schedule.appointments.length === 0 ? <p className="empty">No appointments today.</p>
            : <div className="table-scroll"><table>
              <thead><tr><th scope="col">Time</th><th scope="col">Patient</th><th scope="col">Status</th></tr></thead>
              <tbody>{schedule.appointments.map((appointment) => <tr key={appointment.id}
                className={staff.role === 'doctor' && appointment.status === 'checked_in' ? 'arrival' : undefined}>
                <td className="time">{clinicTime(schedule.day.timezone, appointment.starts_at)}</td>
                <td><a href={'#/appointments/' + appointment.id} aria-current={appointment.id === selected ? 'page' : undefined}>
                  {appointment.patient?.name ?? 'Patient unavailable'}
                </a><span className="service">{appointment.service?.name}</span></td>
                <td><span className="badge" data-status={appointment.status}>{statusLabels[appointment.status]}</span></td>
              </tr>)}</tbody>
            </table></div>}
        </section>
        {selected && <AppointmentDetail key={selected} client={client} id={selected} role={staff.role} staffId={staff.id}
          timezone={schedule?.day.timezone} revision={revision} locked={action.busy || followUp.busy || Boolean(action.pending || followUp.pending)}
          onSubmit={action.submit} onBookFollowUp={followUp.submit} onAccessError={recheck} />}
      </div>
      {staff.role === 'receptionist' && schedule?.day.timezone &&
        <Exceptions client={client} timezone={schedule.day.timezone} revision={revision}
          refreshSchedule={refresh} onAccessError={recheck} />}
    </main>
  </>;
}
