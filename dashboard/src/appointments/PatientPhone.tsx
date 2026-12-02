import { useEffect, useRef, useState } from 'react';
import { ClinicError, correctPatientPhone, readPatientPhone } from '../data/clinic';
import type { ClinicClient } from '../data/supabase';
import type { PhoneCorrection } from '../data/types';

export function PatientPhone({ client, patient, locked, onAccessError, onSaved }: {
  client: ClinicClient; patient: string; locked: boolean; onAccessError: () => void; onSaved?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState<string>();
  const [pending, setPending] = useState<PhoneCorrection>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    readPatientPhone(client, patient, controller.signal).then((value) => {
      if (!controller.signal.aborted) setPhone(value);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setMessage('The phone could not be loaded. Close and try again.');
      if (error instanceof ClinicError && error.kind === 'authorization') onAccessError();
    });
    return () => controller.abort();
  }, [client, onAccessError, open, patient]);

  async function save(args: PhoneCorrection) {
    if (locked || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setPending(args);
    setMessage('');
    try {
      await correctPatientPhone(client, args);
      setPending(undefined);
      setOpen(false);
      setPhone(undefined);
      setMessage('Patient phone saved.');
      onSaved?.();
    } catch (error) {
      const kind = error instanceof ClinicError ? error.kind : 'unavailable';
      if (kind === 'authorization') onAccessError();
      if (kind !== 'unavailable') setPending(undefined);
      setMessage(kind === 'unavailable' ? 'The result is unconfirmed. Retry the same correction.'
        : kind === 'invalid-phone' ? 'Enter a valid phone number.' : 'The phone could not be saved.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <div className="visit-form">
    {!open ? <button className="secondary" disabled={locked} onClick={() => { setMessage(''); setOpen(true); }}>Edit patient phone</button>
      : <form onSubmit={(event) => {
        event.preventDefault();
        if (pending || !phone?.trim()) return;
        void save({ p_request_id: crypto.randomUUID(), p_patient_id: patient, p_phone: phone });
      }}>
        {phone !== undefined && <label>Patient contact phone <input type="tel" value={phone} required maxLength={64}
          disabled={locked || busy || Boolean(pending)} onChange={(event) => setPhone(event.target.value)} /></label>}
        <button className="primary" disabled={locked || busy || Boolean(pending) || !phone?.trim()}>Save phone</button>
        <button className="secondary" type="button" disabled={busy || Boolean(pending)} onClick={() => {
          setOpen(false); setPhone(undefined); setMessage('');
        }}>Close phone editor</button>
      </form>}
    {pending && <button className="secondary" disabled={locked || busy} onClick={() => void save(pending)}>Retry same phone correction</button>}
    {message && <p role="status">{message}</p>}
  </div>;
}
