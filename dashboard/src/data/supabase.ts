import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from './types';

export type ClinicClient = SupabaseClient<Database>;
export const sessionKey = 'dental-clinic-staff-session';

export function createClinicClient(url: string | undefined, key: string | undefined): ClinicClient | null {
  if (!url || !key?.startsWith('sb_publishable_')) return null;

  try {
    const endpoint = new URL(url);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback)) return null;

    return createClient<Database>(endpoint.origin, key, {
      db: { schema: 'public' },
      auth: {
        storage: window.sessionStorage,
        storageKey: sessionKey,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
      global: {
        fetch: (input, init) => {
          const timeout = AbortSignal.timeout(12_000);
          const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
          return fetch(input, { ...init, signal, cache: 'no-store' });
        },
      },
    });
  } catch {
    return null;
  }
}
