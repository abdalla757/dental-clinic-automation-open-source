import { useEffect, useRef, useState } from 'react';
import { changeAppointment, ClinicError, readAppointment } from '../data/clinic';
import type { ClinicClient } from '../data/supabase';
import type { AppointmentRow, PendingTransition, StaffIdentity, Transition } from '../data/types';

export function useAppointmentAction(client: ClinicClient, staff: StaffIdentity, refresh: () => void, recheck: () => void) {
  const [pending, setPending] = useState<PendingTransition | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const intent = useRef<PendingTransition | null>(null);
  const inFlight = useRef(false);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      intent.current = null;
    };
  }, []);

  function retain(next: PendingTransition | null) {
    intent.current = next;
    setPending(next);
  }

  async function execute(action: PendingTransition) {
    if (inFlight.current || !active.current || action.actorId !== staff.id) return;
    inFlight.current = true;
    setBusy(true);
    setNotice('');
    try {
      await changeAppointment(client, action.args);
      if (!active.current) return;
      retain(null);
      setNotice('Appointment saved.');
      refresh();
    } catch (error) {
      if (!active.current) return;
      const kind = error instanceof ClinicError ? error.kind : 'unavailable';

      if (kind === 'authorization') {
        retain(null);
        setNotice('Appointment access could not be verified.');
        refresh();
        recheck();
      } else if (kind !== 'unavailable') {
        retain(null);
        if (kind === 'summary') {
          setNotice('Enter a nonblank medical summary.');
        } else if (kind === 'configuration') {
          setNotice('Clinic settings are unavailable.');
        } else {
          setNotice('The request conflicts with the current appointment. The latest status is loading.');
          refresh();
        }
      } else {
        let latest: AppointmentRow | null | undefined;
        try {
          latest = await readAppointment(client, action.args.p_appointment_id);
        } catch (readError) {
          if (active.current && readError instanceof ClinicError && readError.kind === 'authorization') {
            retain(null);
            recheck();
            return;
          }
        }
        if (!active.current) return;
        if (latest === null || (latest && latest.status !== action.from)) {
          retain(null);
          setNotice('The appointment has changed. Review its current status.');
          refresh();
        } else {
          setNotice('The result could not be confirmed. Retry the same request or refresh the schedule.');
        }
      }
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  function submit(appointment: AppointmentRow, change: Transition) {
    if (intent.current || inFlight.current) return;
    const action: PendingTransition = {
      actorId: staff.id,
      from: appointment.status,
      args: {
        p_request_id: crypto.randomUUID(),
        p_appointment_id: appointment.id,
        ...change,
      },
    };
    retain(action);
    void execute(action);
  }

  function retry() {
    if (intent.current) void execute(intent.current);
  }

  return { pending, busy, notice, submit, retry };
}
