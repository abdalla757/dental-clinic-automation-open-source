import { useEffect, useRef, useState } from 'react';
import { bookFollowUp, ClinicError } from '../data/clinic';
import type { ClinicClient } from '../data/supabase';
import type { FollowUpArgs } from '../data/types';

export function useFollowUpBooking(client: ClinicClient, refresh: () => void, recheck: () => void) {
  const active = useRef(false);
  const inFlight = useRef(false);
  const intent = useRef<FollowUpArgs | null>(null);
  const [pending, setPending] = useState<FollowUpArgs | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [booked, setBooked] = useState<string>();

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      intent.current = null;
    };
  }, []);

  function retain(args: FollowUpArgs | null) {
    intent.current = args;
    setPending(args);
  }

  async function execute(args: FollowUpArgs) {
    if (!active.current || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice('');
    setBooked(undefined);
    try {
      const appointment = await bookFollowUp(client, args);
      if (!active.current) return;
      retain(null);
      setBooked(appointment);
      setNotice('Follow-up confirmed.');
      refresh();
    } catch (error) {
      if (!active.current) return;
      const kind = error instanceof ClinicError ? error.kind : 'unavailable';
      if (kind === 'unavailable' || kind === 'configuration') {
        setNotice('The booking result could not be confirmed. Retry the same follow-up request.');
        return;
      }
      retain(null);
      if (kind === 'authorization') {
        setNotice('Follow-up access could not be verified.');
        recheck();
      } else {
        setNotice(kind === 'slot' ? 'That time is no longer available. Choose another slot.'
          : kind === 'request-conflict' ? 'The request conflicts with an earlier booking. Check the schedule.'
            : 'The visit, service, or time is no longer eligible. Review the booking details.');
        refresh();
      }
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  }

  function submit(sourceId: string, serviceId: string, startsAt: string) {
    if (intent.current || inFlight.current) return;
    const args: FollowUpArgs = {
      p_request_id: crypto.randomUUID(), p_source_appointment_id: sourceId,
      p_service_id: serviceId, p_starts_at: startsAt,
    };
    retain(args);
    void execute(args);
  }

  return {
    pending, busy, notice, booked, submit,
    retry: () => { if (intent.current) void execute(intent.current); },
  };
}
