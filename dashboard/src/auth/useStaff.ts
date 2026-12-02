import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClinicClient } from '../data/supabase';
import { sessionKey } from '../data/supabase';
import type { StaffIdentity } from '../data/types';

type Access =
  | { kind: 'checking' | 'signed-out' | 'denied' | 'unavailable' }
  | { kind: 'ready'; staff: StaffIdentity };

export function useStaff(client: ClinicClient) {
  const [access, setAccess] = useState<Access>({ kind: 'checking' });
  const current = useRef<Access>({ kind: 'checking' });
  const revision = useRef(0);
  const update = useCallback((next: Access) => {
    current.current = next;
    setAccess(next);
  }, []);

  const validate = useCallback(async (ticket: number, expectedId?: string) => {
    try {
      const { data: { user }, error } = await client.auth.getUser();
      if (ticket !== revision.current) return;
      if (error || !user) {
        const needsLogin = !error || error.status === 401 || error.status === 403 || error.name === 'AuthSessionMissingError';
        update({ kind: needsLogin ? 'signed-out' : 'unavailable' });
        return;
      }
      if (expectedId && expectedId !== user.id) {
        update({ kind: 'signed-out' });
        return;
      }

      const staff = await client.from('clinic_staff').select('user_id,role,active')
        .eq('user_id', user.id).eq('active', true).maybeSingle();
      if (ticket !== revision.current) return;
      if (staff.error) {
        update({ kind: staff.status === 401 ? 'signed-out' : 'unavailable' });
        return;
      }
      if (!staff.data || (staff.data.role !== 'doctor' && staff.data.role !== 'receptionist')) {
        update({ kind: 'denied' });
        return;
      }
      update({ kind: 'ready', staff: { id: user.id, role: staff.data.role } });
    } catch {
      if (ticket === revision.current) update({ kind: 'unavailable' });
    }
  }, [client, update]);

  useEffect(() => {
    let timer: number | undefined;
    const { data: { subscription } } = client.auth.onAuthStateChange((_event, session) => {
      window.clearTimeout(timer);
      const ticket = ++revision.current;
      if (!session) {
        update({ kind: 'signed-out' });
        return;
      }
      const id = session.user.id;
      if (current.current.kind !== 'ready' || current.current.staff.id !== id) update({ kind: 'checking' });
      // Auth may hold its session lock during this callback.
      timer = window.setTimeout(() => void validate(ticket, id), 0);
    });
    return () => {
      subscription.unsubscribe();
      window.clearTimeout(timer);
      revision.current++;
    };
  }, [client, update, validate]);

  const recheck = useCallback(() => {
    const ticket = ++revision.current;
    if (current.current.kind !== 'ready') update({ kind: 'checking' });
    void validate(ticket);
  }, [update, validate]);

  async function signOut() {
    const ticket = ++revision.current;
    update({ kind: 'checking' });
    try {
      await client.auth.signOut({ scope: 'local' });
    } catch {
      // Local access still ends if the Auth endpoint is unavailable.
    } finally {
      if (revision.current === ticket) {
        window.sessionStorage.removeItem(sessionKey);
        update({ kind: 'signed-out' });
      }
    }
  }

  return { access, recheck, signOut };
}
