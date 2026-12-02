import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  approveTreatment, clinicDay, ClinicError, readPendingTreatment, readTreatmentAlternatives, rejectTreatment,
} from '../data/clinic';
import type { ClinicClient } from '../data/supabase';
import { PatientPhone } from './PatientPhone';
import type { PendingTreatmentRequest, Rejection, TreatmentApprovalArgs } from '../data/types';

const pageSize = 25;
type Decision = { args: TreatmentApprovalArgs; alternative: boolean } | { rejection: Rejection };

function localTime(timezone: string, value: string) {
  return new Intl.DateTimeFormat('en', {
    timeZone: timezone, dateStyle: 'medium', timeStyle: 'long',
  }).format(new Date(value));
}

export function TreatmentRequestQueue({ client, timezone, refreshSchedule, onAccessError }: {
  client: ClinicClient;
  timezone: string;
  refreshSchedule: () => void;
  onAccessError: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [decisionRevision, setDecisionRevision] = useState(0);
  const [rows, setRows] = useState<PendingTreatmentRequest[]>();
  const [selected, setSelected] = useState<string>();
  const [loadError, setLoadError] = useState(false);
  const [pending, setPending] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [confirmed, setConfirmed] = useState<string>();
  const intent = useRef<Decision | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    mounted.current = true;
    const timer = window.setInterval(() => setRevision((value) => value + 1), 15_000);
    return () => {
      mounted.current = false;
      intent.current = null;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    readPendingTreatment(client, offset, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      if (!data.length && offset > 0) {
        setOffset(Math.max(0, offset - pageSize));
        return;
      }
      setRows(data);
      setLoadError(false);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setRows(undefined);
      setLoadError(true);
      if (error instanceof ClinicError && error.kind === 'authorization') onAccessError();
    });
    return () => controller.abort();
  }, [client, offset, revision, onAccessError]);

  function retain(approval: Decision | null) {
    intent.current = approval;
    setPending(approval);
  }

  async function execute(approval: Decision) {
    if (!mounted.current || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setMessage('');
    setConfirmed(undefined);
    try {
      const appointment = 'rejection' in approval
        ? await rejectTreatment(client, approval.rejection)
        : await approveTreatment(client, approval.args, approval.alternative);
      if (!mounted.current) return;
      retain(null);
      setConfirmed(appointment ?? undefined);
      setMessage('rejection' in approval ? 'Treatment request rejected.' : 'Treatment appointment confirmed.');
      setSelected(undefined);
      refresh();
      refreshSchedule();
    } catch (error) {
      if (!mounted.current) return;
      const kind = error instanceof ClinicError ? error.kind : 'unavailable';
      if (kind === 'unavailable' || kind === 'configuration') {
        setMessage('rejection' in approval ? 'The decision could not be confirmed. Retry the same rejection.' : 'The decision could not be confirmed. Retry the same treatment approval.');
      } else {
        retain(null);
        if (kind === 'authorization') onAccessError();
        setMessage(kind === 'slot' || kind === 'follow-up'
          ? 'This time or service is no longer available. Review the pending request and agree another time.'
          : 'This decision could not be applied. Review the current request.');
        setDecisionRevision((value) => value + 1);
        refresh();
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function submit(requestId: string, startsAt: string, alternative: boolean) {
    if (intent.current || inFlight.current) return;
    const approval = { args: {
      p_request_id: crypto.randomUUID(), p_treatment_request_id: requestId, p_starts_at: startsAt,
    }, alternative };
    retain(approval);
    void execute(approval);
  }

  function changePage(next: number) {
    setOffset(next);
    setRows(undefined);
    setSelected(undefined);
  }

  const request = rows?.slice(0, pageSize).find((row) => row.id === selected);
  return <section className="panel treatment-queue" aria-labelledby="treatment-queue-title">
    <header className="panel-heading">
      <h2 id="treatment-queue-title">Pending treatment requests</h2>
      <button type="button" className="secondary" onClick={refresh}>Refresh requests</button>
    </header>
    <div className="treatment-queue-content">
      {message && <p role="status">{message} {confirmed &&
        <a href={'#/appointments/' + confirmed}>Open confirmed appointment</a>}</p>}
      {busy && <p role="status">Confirming treatment appointment…</p>}
      {pending && !busy && <button type="button" className="secondary"
        onClick={() => { if (intent.current) void execute(intent.current); }}>{'rejection' in pending ? 'Retry same rejection' : 'Retry same treatment approval'}</button>}
      {loadError ? <p role="alert">Treatment requests could not be loaded.</p>
        : !rows ? <p role="status">Loading treatment requests…</p>
          : !rows.length ? <p>No pending treatment requests.</p> : <>
            <div className="table-scroll"><table>
              <thead><tr><th scope="col">Patient</th><th scope="col">Treatment</th><th scope="col">Requested time</th>
                <th scope="col">Received</th><th scope="col">Hold</th><th scope="col">Status</th></tr></thead>
              <tbody>{rows.slice(0, pageSize).map((row) => <tr key={row.id}>
                <td><button className="text-button" type="button" aria-expanded={selected === row.id}
                  onClick={() => setSelected(selected === row.id ? undefined : row.id)}>{row.patient_name}</button></td>
                <td>{row.service_name} ({row.duration_minutes} min)</td>
                <td>{row.requested_start ? localTime(timezone, row.requested_start) : 'Unavailable'}</td>
                <td>{localTime(timezone, row.created_at)}</td>
                <td>{row.hold_expires_at ? <>{row.hold_active ? 'Active until' : 'Expired at'} {localTime(timezone, row.hold_expires_at)}</>
                  : 'No hold recorded'}</td>
                <td>Pending approval</td>
              </tr>)}</tbody>
            </table></div>
            {(offset > 0 || rows.length > pageSize) && <div className="button-row">
              <button type="button" className="secondary" disabled={offset === 0}
                onClick={() => changePage(Math.max(0, offset - pageSize))}>Previous requests</button>
              <button type="button" className="secondary" disabled={rows.length <= pageSize}
                onClick={() => changePage(offset + pageSize)}>Next requests</button>
            </div>}
          </>}
      {request && <TreatmentDecision key={request.id} client={client} request={request} timezone={timezone} revision={decisionRevision}
        locked={Boolean(pending) || busy} onConfirm={(time, alternative) => submit(request.id, time, alternative)}
        onAccessError={onAccessError} />}
      {request?.patient_id && <PatientPhone key={request.id + ':phone'} client={client} patient={request.patient_id}
        locked={Boolean(pending) || busy} onAccessError={onAccessError} onSaved={refresh} />}
      {request && <form className="visit-form" key={request.id + ':reject'} onSubmit={(event) => {
        event.preventDefault();
        const reason = String(new FormData(event.currentTarget).get('reason')).trim();
        if (!reason || intent.current || inFlight.current) return;
        const decision = { rejection: { p_request_id: crypto.randomUUID(), p_treatment_request_id: request.id, p_reason: reason } };
        retain(decision);
        void execute(decision);
      }}>
        <label>Internal rejection reason <input name="reason" required maxLength={500} disabled={Boolean(pending) || busy} /></label>
        <button className="secondary" disabled={Boolean(pending) || busy}>Reject treatment request</button>
      </form>}
    </div>
  </section>;
}

function TreatmentDecision({ client, request, timezone, revision, locked, onConfirm, onAccessError }: {
  client: ClinicClient;
  request: PendingTreatmentRequest;
  timezone: string;
  revision: number;
  locked: boolean;
  onConfirm: (startsAt: string, alternative: boolean) => void;
  onAccessError: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [slots, setSlots] = useState<{ date: string; values: string[] }>();
  const [failed, setFailed] = useState(false);
  const today = clinicDay(timezone).date;

  useEffect(() => {
    if (!open || !date || date < today) return;
    const controller = new AbortController();
    setSlots(undefined);
    setFailed(false);
    setTime('');
    setAgreed(false);
    readTreatmentAlternatives(client, request.id, date, controller.signal).then((values) => {
      if (!controller.signal.aborted) setSlots({ date, values });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setFailed(true);
      if (error instanceof ClinicError && error.kind === 'authorization') onAccessError();
    });
    return () => controller.abort();
  }, [client, request.id, open, date, today, attempt, revision, onAccessError]);

  const available = slots?.date === date ? slots.values : undefined;
  const canApprove = Boolean(request.contact_phone?.trim()) && agreed && available?.includes(time) && !locked;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canApprove) onConfirm(time, true);
  }
  function refreshAlternatives() {
    setTime('');
    setAgreed(false);
    setAttempt((value) => value + 1);
  }

  return <div className="visit-form">
    <h3>Review {request.patient_name}’s treatment request</h3>
    {request.contact_phone?.trim() ? <p>Contact phone {request.contact_phone}</p> : <p>No authorized contact phone is recorded.</p>}
    <p>Call the patient before choosing an alternative. Keep the request pending if the patient cannot be reached
      or has not agreed a time.</p>
    {request.requested_start ? <>
      <div className="button-row">
        <button type="button" className="primary" disabled={locked}
          onClick={() => { if (request.requested_start) onConfirm(request.requested_start, false); }}>
          Confirm original appointment
        </button>
        <button type="button" className="secondary" disabled={locked || !request.contact_phone?.trim()}
          onClick={() => { setDate(today); setOpen(true); }}>
          Choose alternative appointment
        </button>
      </div>
      {open && <form className="visit-form" onSubmit={submit}>
        <label htmlFor="treatment-alternative-date">Alternative date in {timezone}</label>
        <input type="date" id="treatment-alternative-date" value={date} min={today} required disabled={locked}
          onChange={(event) => { setDate(event.target.value); setTime(''); setAgreed(false); }} />
        {failed ? <p role="alert">Alternative times could not be loaded.</p> : !available ? <p>Loading available times…</p>
          : !available.length ? <p>No alternative times are available on this date.</p> : <>
            <label htmlFor="treatment-alternative-time">Alternative time</label>
            <select id="treatment-alternative-time" required value={time} disabled={locked}
              onChange={(event) => { setTime(event.target.value); setAgreed(false); }}>
              <option value="">Choose a time</option>
              {available.map((slot) => <option key={slot} value={slot}>{localTime(timezone, slot)}</option>)}
            </select>
            <label><input type="checkbox" checked={agreed} disabled={!time || locked}
              onChange={(event) => setAgreed(event.target.checked)} /> The patient agreed to this alternative time by phone</label>
          </>}
        <button type="button" className="secondary" disabled={locked} onClick={refreshAlternatives}>Refresh alternative times</button>
        <button type="submit" className="primary" disabled={!canApprove}>Confirm agreed alternative</button>
      </form>}
    </> : <p>This older request has no original slot and needs staff review. It remains pending.</p>}
  </div>;
}
