import { useEffect, useRef, useState, type FormEvent } from 'react';
import { clinicDateTime, ClinicError, clinicResult, previewUnavailability, readExceptions } from '../data/clinic';
import type { ClinicClient } from '../data/supabase';
import type { ClinicPeriod, ExceptionCase, Unavailability, UnavailabilityPreview } from '../data/types';
import { TreatmentRequestQueue } from './TreatmentRequestQueue';

type Preview = { period: ClinicPeriod; impact: UnavailabilityPreview };
type Action = { id: string; block: string } | { id: string; preview: Preview; reason: string };

export function Exceptions({ client, timezone, revision, refreshSchedule, onAccessError }: {
  client: ClinicClient; timezone: string; revision: number; refreshSchedule: () => void; onAccessError: () => void;
}) {
  const [rows, setRows] = useState<ExceptionCase[]>([]);
  const [blocks, setBlocks] = useState<Unavailability[]>([]);
  const [offset, setOffset] = useState(0);
  const [preview, setPreview] = useState<Preview>();
  const [pending, setPending] = useState<Action>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const inFlight = useRef(false);
  const display = (value: string) => new Intl.DateTimeFormat('en', {
    timeZone: timezone, dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(value));

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      readExceptions(client, offset, controller.signal),
      client.rpc('clinic_active_unavailability').abortSignal(controller.signal).then(clinicResult),
    ]).then(([nextRows, nextBlocks]) => {
      if (!controller.signal.aborted) { setRows(nextRows); setBlocks(nextBlocks); }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setRows([]); setBlocks([]); setMessage('Exceptions could not be loaded.');
      if (error instanceof ClinicError && error.kind === 'authorization') onAccessError();
    });
    return () => controller.abort();
  }, [client, offset, revision, onAccessError]);

  async function inspect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || pending) return;
    inFlight.current = true;
    setBusy(true);
    setPreview(undefined);
    setMessage('');
    try {
      const fields = new FormData(event.currentTarget);
      const period = {
        p_start: clinicDateTime(timezone, String(fields.get('start'))),
        p_end: clinicDateTime(timezone, String(fields.get('end'))),
      };
      setPreview({ period, impact: await previewUnavailability(client, period) });
    } catch (error) {
      if (error instanceof ClinicError && error.kind === 'authorization') onAccessError();
      setMessage('Preview unavailable. Check the clinic dates and times.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function execute(action: Action) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(action);
    setBusy(true);
    setMessage('');
    try {
      if ('block' in action) clinicResult(await client.rpc('clinic_reopen_unavailability', {
        p_request_id: action.id, p_block_id: action.block,
      }));
      else clinicResult(await client.rpc('clinic_apply_unavailability', {
        ...action.preview.period, p_request_id: action.id, p_reason: action.reason, p_token: action.preview.impact.token,
      }));
      setPending(undefined);
      setPreview(undefined);
      setMessage('block' in action ? 'Period reopened.' : 'Unavailability saved. Review affected patients.');
      refreshSchedule();
    } catch (error) {
      const kind = error instanceof ClinicError ? error.kind : 'unavailable';
      if (kind === 'authorization') onAccessError();
      if (kind !== 'unavailable') {
        setPending(undefined);
        setPreview(undefined);
        refreshSchedule();
      }
      setMessage(kind === 'unavailable' ? 'The result is unconfirmed. Retry the same action.' : 'The schedule changed. Review a fresh preview.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const impact = preview?.impact;
  return <section aria-labelledby="exceptions-title">
    <h2 id="exceptions-title">Exceptions</h2>
    <TreatmentRequestQueue client={client} timezone={timezone} refreshSchedule={refreshSchedule} onAccessError={onAccessError} />
    <div className="panel visit-form">
      <h3>Doctor unavailability</h3>
      <form onSubmit={inspect} onChange={() => setPreview(undefined)}>
        <fieldset disabled={busy || Boolean(pending)}>
          <legend>Period in {timezone}</legend>
          <label>Starts <input name="start" type="datetime-local" required /></label>{' '}
          <label>Ends <input name="end" type="datetime-local" required /></label>{' '}
          <button className="secondary">Preview impact</button>
        </fieldset>
      </form>
      {preview && impact && <form onSubmit={(event) => {
        event.preventDefault();
        const reason = String(new FormData(event.currentTarget).get('reason')).trim();
        if (reason) void execute({ id: crypto.randomUUID(), preview, reason });
      }}>
        <p>{impact.appointments.length} {impact.appointments.length === 1 ? 'appointment' : 'appointments'} and{' '}
          {impact.requests.length} {impact.requests.length === 1 ? 'held request' : 'held requests'} affected.</p>
        <ul>{impact.appointments.map((row) => <li key={row.id}>
          <a href={'#/appointments/' + row.id}>{row.name}</a> · {display(row.start)} · {row.phone || 'No phone'} ·{' '}
          {row.status === 'confirmed' ? 'Will cancel' : 'Protected visit'}
          {row.status === 'confirmed' && Date.parse(row.start) <= Date.now() + 7_200_000
            && <strong> · Review manually</strong>}
        </li>)}{impact.requests.map((row) => <li key={row.id}>
          {row.name} · {row.phone || 'No phone'} · {row.start && display(row.start)} · Hold will release, request stays pending
        </li>)}</ul>
        <label>Internal reason <input name="reason" required maxLength={500} /></label>{' '}
        <button className="primary" disabled={busy || Boolean(pending)}>Confirm unavailability</button>
      </form>}
      {blocks.length > 0 && <ul>{blocks.map((block) => <li key={block.id}>
        {display(block.starts_at)} – {display(block.ends_at)} · {block.reason}{' '}
        <button className="secondary" disabled={busy || Boolean(pending)}
          onClick={() => void execute({ id: crypto.randomUUID(), block: block.id })}>Reopen period</button>
      </li>)}</ul>}
      {message && <p role="status">{message}</p>}
      {pending && !busy && <button className="secondary" onClick={() => void execute(pending)}>Retry same action</button>}
      <h3>Manual follow-up</h3>
      {rows.length === 0 ? <p>No cases on this page.</p> : <ul>{rows.slice(0, 25).map((row) => <li key={row.kind + row.id}>
        {row.kind === 'appointment' ? <a href={'#/appointments/' + row.id}>{row.name}</a> : row.name}
        {' · '}{row.phone || 'No phone'} · {row.service} · {row.starts_at ? display(row.starts_at) : 'No booked time'} · {row.status.replaceAll('_', ' ')}
        {row.reason && <> · {row.kind === 'notification' ? row.reason.replaceAll('_', ' ') : row.reason}</>}
      </li>)}</ul>}
      {offset > 0 && <button className="secondary" onClick={() => setOffset(offset - 25)}>Previous cases</button>}
      {rows.length > 25 && <button className="secondary" onClick={() => setOffset(offset + 25)}>Next cases</button>}
    </div>
  </section>;
}
