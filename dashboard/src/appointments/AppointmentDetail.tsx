import { useEffect, useState } from 'react';
import { ClinicError, clinicTime, readAppointment } from '../data/clinic';
import type { ClinicClient } from '../data/supabase';
import type { AppointmentRow, StaffRole, Transition } from '../data/types';
import { VisitDetail } from '../visits/VisitDetail';
import { FollowUpForm } from './FollowUpForm';
import { PatientPhone } from './PatientPhone';

export const statusLabels = {
  confirmed: 'Confirmed', checked_in: 'Checked in', in_progress: 'In progress',
  completed: 'Completed', cancelled: 'Cancelled', no_show: 'No show',
};

type Props = {
  client: ClinicClient;
  id: string;
  role: StaffRole;
  staffId: string;
  timezone?: string;
  revision: number;
  locked: boolean;
  onSubmit: (appointment: AppointmentRow, change: Transition) => void;
  onBookFollowUp: (sourceId: string, serviceId: string, startsAt: string) => void;
  onAccessError: () => void;
};

export function AppointmentDetail({ client, id, role, staffId, timezone, revision, locked, onSubmit, onBookFollowUp, onAccessError }: Props) {
  const [appointment, setAppointment] = useState<AppointmentRow | null>();
  const [failed, setFailed] = useState(false);
  const [loadedRevision, setLoadedRevision] = useState<number>();

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    readAppointment(client, id, controller.signal).then((row) => {
      if (!controller.signal.aborted) {
        setAppointment(row);
        setLoadedRevision(revision);
      }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setFailed(true);
      if (error instanceof ClinicError && error.kind === 'authorization') {
        setAppointment(undefined);
        onAccessError();
      }
    });
    return () => controller.abort();
  }, [client, id, revision, onAccessError]);

  return <section className="panel detail" aria-labelledby="appointment-title">
    <header className="panel-heading">
      <div><h2 id="appointment-title">Appointment details</h2></div>
      <a className="text-button" href="#/">Close<span className="sr-only"> appointment details</span></a>
    </header>
    {failed ? <p className="feedback warning" role="alert">Appointment details could not be refreshed.</p>
      : appointment === undefined ? <p className="empty" role="status">Loading appointment…</p>
      : appointment === null ? <p className="empty">Appointment unavailable.</p>
      : <>
        <div className="patient-detail">
          <span className="badge" data-status={appointment.status}>{statusLabels[appointment.status]}</span>
          <h3>{appointment.patient?.name ?? 'Patient unavailable'}</h3>
          <dl className="facts">
            <div><dt>Service</dt><dd>{appointment.service?.name ?? 'Unavailable'}</dd></div>
            <div><dt>Time</dt><dd>{timezone
              ? [appointment.starts_at, appointment.ends_at].map((time) => clinicTime(timezone, time)).join(' – ')
              : 'Timezone unavailable'}</dd></div>
            <div><dt>Appointment ID</dt><dd className="identifier">{appointment.id}</dd></div>
          </dl>
        </div>
        {role === 'receptionist' && appointment.status === 'confirmed' && <button className="primary" disabled={locked || loadedRevision !== revision}
          onClick={() => onSubmit(appointment, { p_status: 'checked_in', p_medical_summary: null })}>Check in</button>}
        {role === 'receptionist' && appointment.status === 'confirmed' && <form className="visit-form" key={appointment.id}
          onSubmit={(event) => {
            event.preventDefault();
            const reason = String(new FormData(event.currentTarget).get('reason')).trim();
            if (reason && !locked && loadedRevision === revision) onSubmit(appointment, { p_status: 'cancelled', p_reason: reason });
          }}>
          <label>Internal cancellation reason <input name="reason" required maxLength={500}
            disabled={locked || loadedRevision !== revision} /></label>
          <button className="secondary" disabled={locked || loadedRevision !== revision}>Cancel appointment</button>
          {Date.parse(appointment.starts_at) < Date.now() && <button type="button" className="secondary"
            disabled={locked || loadedRevision !== revision}
            onClick={() => onSubmit(appointment, { p_status: 'no_show' })}>Mark no show</button>}
        </form>}
        {role === 'receptionist' && <PatientPhone key={appointment.patient_id} patient={appointment.patient_id}
          client={client} locked={locked} onAccessError={onAccessError} />}
        {role === 'receptionist' && appointment.status === 'completed' && timezone &&
          <FollowUpForm client={client} timezone={timezone} revision={revision} locked={locked || loadedRevision !== revision}
            onConfirm={(service, start) => onBookFollowUp(appointment.id, service, start)} onAccessError={onAccessError} />}
        {(role === 'doctor' || appointment.status === 'completed') && <VisitDetail client={client} appointment={appointment}
          doctorId={role === 'doctor' ? staffId : undefined} locked={locked || loadedRevision !== revision}
          revision={revision} onSubmit={(change) => onSubmit(appointment, change)} onAccessError={onAccessError} />}
      </>}
  </section>;
}
