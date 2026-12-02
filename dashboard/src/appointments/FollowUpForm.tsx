import { useEffect, useState, type FormEvent } from 'react';
import { clinicDay, ClinicError, clinicTime, readFollowUpServices, readFollowUpSlots } from '../data/clinic';
import type { ClinicClient } from '../data/supabase';

export function FollowUpForm({ client, timezone, revision, locked, onConfirm, onAccessError }: {
  client: ClinicClient;
  timezone: string;
  revision: number;
  locked: boolean;
  onConfirm: (serviceId: string, startsAt: string) => void;
  onAccessError: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [service, setService] = useState('');
  const [date, setDate] = useState('');
  const [selected, setSelected] = useState('');
  const [services, setServices] = useState<Awaited<ReturnType<typeof readFollowUpServices>>>();
  const [slots, setSlots] = useState<{ service: string; date: string; revision: number; values: string[] }>();
  const [catalogError, setCatalogError] = useState(false);
  const [slotsError, setSlotsError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const today = clinicDay(timezone).date;
  const currentSlots = slots?.service === service && slots.date === date && slots.revision === revision ? slots.values : undefined;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setCatalogError(false);
    readFollowUpServices(client, controller.signal).then((rows) => {
      if (!controller.signal.aborted) setServices(rows);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setCatalogError(true);
      if (error instanceof ClinicError && error.kind === 'authorization') onAccessError();
    });
    return () => controller.abort();
  }, [client, open, attempt, onAccessError]);

  useEffect(() => {
    if (!open || !service || !date || date < today) return;
    const controller = new AbortController();
    setSlotsError(false);
    setSlots(undefined);
    setSelected('');
    readFollowUpSlots(client, service, date, controller.signal).then((values) => {
      if (!controller.signal.aborted) setSlots({ service, date, revision, values });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setSlotsError(true);
      if (error instanceof ClinicError && error.kind === 'authorization') onAccessError();
    });
    return () => controller.abort();
  }, [client, service, date, today, revision, open, attempt, onAccessError]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || !currentSlots?.includes(selected)) return;
    onConfirm(service, selected);
  }

  if (!open) return <button className="primary" disabled={locked}
    onClick={() => { setOpen(true); setDate(today); }}>Book follow-up</button>;
  return <form className="visit-form" onSubmit={submit}>
    <h3>Book follow-up</h3>
    {catalogError ? <p role="alert">Services could not be loaded.</p> : !services ? <p role="status">Loading services…</p>
      : !services.length ? <p>No active services.</p> : <>
        <label htmlFor="follow-up-service">Service</label>
        <select id="follow-up-service" required value={service} disabled={locked}
          onChange={(event) => { setService(event.target.value); setSelected(''); }}>
          <option value="">Choose a service</option>
          {services.map((row) => <option key={row.id} value={row.id}>{row.name} ({row.duration_minutes} min)</option>)}
        </select>
        <label htmlFor="follow-up-date">Date in {timezone}</label>
        <input id="follow-up-date" type="date" min={today} required value={date} disabled={locked}
          onChange={(event) => { setDate(event.target.value); setSelected(''); }} />
      </>}
    {service && date >= today && (slotsError ? <p role="alert">Available times could not be loaded.</p>
      : !currentSlots ? <p role="status">Loading available times…</p>
        : !currentSlots.length ? <p>No appointments available on this date.</p> : <>
          <label htmlFor="follow-up-time">Available time</label>
          <select id="follow-up-time" required value={selected} disabled={locked}
            onChange={(event) => setSelected(event.target.value)}>
            <option value="">Choose a time</option>
            {currentSlots.map((slot) => <option key={slot} value={slot}>
              {clinicTime(timezone, slot)} ({new Intl.DateTimeFormat('en', {
                timeZone: timezone, timeZoneName: 'shortOffset', hour: 'numeric',
              }).formatToParts(new Date(slot)).find((part) => part.type === 'timeZoneName')?.value})
            </option>)}
          </select>
        </>)}
    {(catalogError || slotsError) && <button className="secondary" type="button" disabled={locked}
      onClick={() => setAttempt((value) => value + 1)}>Retry loading options</button>}
    <button className="primary" disabled={locked || !currentSlots?.includes(selected)}>Confirm follow-up</button>
  </form>;
}
