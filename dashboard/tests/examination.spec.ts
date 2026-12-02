import { expect, test, type Page } from '@playwright/test';
import type { AppointmentStatus, FollowUpArgs, PendingTreatmentRequest, StaffRole, TransitionArgs, TreatmentApprovalArgs } from '../src/data/types';

const appointmentId = 'aaaaaaaa-1111-4000-8000-000000000001';
const date = '2026-03-08T17:00:00Z';
const detailUrl = '/#/appointments/' + appointmentId;
const followUpId = 'aaaaaaaa-1111-4000-8000-000000000002';
const followUpSlot = '2026-03-09T14:30:00Z';
const treatmentRequestId = 'aaaaaaaa-2222-4000-8000-000000000001';
const alternativeTreatmentSlot = '2026-03-23T14:30:00Z';
const accounts = {
  receptionist: '10000000-0000-4000-8000-000000000001',
  doctor: '10000000-0000-4000-8000-000000000002',
  inactive: '10000000-0000-4000-8000-000000000003',
  unassigned: '10000000-0000-4000-8000-000000000004',
};
type Account = keyof typeof accounts;

function token(account: Account) {
  const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    sub: accounts[account], role: 'authenticated', exp: 2100000000,
  })).toString('base64url');
  return [header, payload, 'synthetic'].join('.');
}

async function simulateApi(page: Page, initial: AppointmentStatus = 'confirmed') {
  const state = {
    status: initial as AppointmentStatus,
    summary: initial === 'completed' ? 'Synthetic stored summary' : '',
    fault: null as 'timeout' | 'lost-response' | 'stale' | 'expired' | null,
    expired: false,
    mutations: [] as TransitionArgs[],
    visitReads: [] as Account[],
    summaryRevision: 0,
    corrections: [] as unknown[],
    lostCorrection: false,
    lostClosure: false,
    phone: '',
    lostPhone: false,
    phoneChanges: [] as unknown[],
    closures: [] as unknown[],
    scheduleQueries: [] as URLSearchParams[],
    followUps: [] as FollowUpArgs[],
    followUpFault: null as 'lost-response' | 'slot' | null,
    followUpCommitted: false,
    treatmentRequests: [] as PendingTreatmentRequest[],
    treatmentDecisions: [] as { args: TreatmentApprovalArgs; alternative: boolean; agreed?: boolean }[],
    treatmentRejections: [] as unknown[],
    treatmentFault: null as 'lost-response' | 'slot' | null,
  };
  await page.clock.setFixedTime(new Date(date));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === 'http://127.0.0.1:4179') return route.continue();
    if (url.origin !== 'http://127.0.0.1:54321') return route.abort();

    const origin = { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4179' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: {
      ...origin,
      'Access-Control-Allow-Headers': request.headers()['access-control-request-headers'] ?? '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    } });
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status, headers: origin });
    const users = Object.keys(accounts) as Account[];
    const account = users.find((item) => request.headers().authorization === 'Bearer ' + token(item));
    const user = (who: Account) => ({
      id: accounts[who], email: who + '@example.invalid', aud: 'authenticated', role: 'authenticated',
      app_metadata: {}, user_metadata: { role: 'doctor' }, created_at: date,
    });

    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
      const body = request.postDataJSON();
      const who = users.find((item) => body.email === item + '@example.invalid');
      if (!who || body.password !== 'synthetic-password') {
        return reply({ code: 'invalid_credentials', message: 'Invalid credentials' }, 400);
      }
      state.expired = false;
      return reply({
        user: user(who), access_token: token(who), refresh_token: 'synthetic-' + who,
        expires_in: 3600, expires_at: 2100000000, token_type: 'bearer',
      });
    }
    if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, headers: origin });
    if (!account || state.expired) return reply({ code: 'bad_jwt', message: 'Invalid session' }, 401);
    if (url.pathname === '/auth/v1/user') return reply(user(account));
    if (url.pathname === '/rest/v1/clinic_staff') {
      return reply(account === 'doctor' || account === 'receptionist'
        ? [{ user_id: accounts[account], role: account, active: true }] : []);
    }
    if (url.pathname === '/rest/v1/clinic_settings') return reply([{ timezone: 'America/New_York' }]);
    if (url.pathname === '/rest/v1/clinic_patients') {
      expect(account).toBe('receptionist');
      return reply([{ contact_phone: state.phone || null }]);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_correct_patient_phone') {
      expect(account).toBe('receptionist');
      const args = request.postDataJSON();
      state.phoneChanges.push(args);
      state.phone = args.p_phone;
      if (state.lostPhone) { state.lostPhone = false; return route.abort(); }
      return reply('synthetic-patient');
    }
    if (url.pathname === '/rest/v1/clinic_appointments') {
      if (url.searchParams.has('starts_at')) state.scheduleQueries.push(url.searchParams);
      if (url.searchParams.get('id') === 'eq.' + followUpId) return reply(state.followUpCommitted ? [{
        id: followUpId, patient_id: 'synthetic-patient', service_id: 'synthetic-treatment', status: 'confirmed',
        patient: { id: 'synthetic-patient', name: 'Synthetic Patient' },
        service: { id: 'synthetic-treatment', name: 'Agreed treatment', kind: 'treatment' },
        starts_at: followUpSlot, ends_at: '2026-03-09T15:30:00Z',
      }] : []);
      return reply([{
        id: appointmentId, patient_id: 'synthetic-patient', service_id: 'synthetic-exam', status: state.status,
        patient: { id: 'synthetic-patient', name: 'Synthetic Patient' },
        service: { id: 'synthetic-exam', name: 'Examination', kind: 'examination' },
        starts_at: '2026-03-08T14:00:00Z', ends_at: '2026-03-08T14:30:00Z',
      }]);
    }
    if (url.pathname === '/rest/v1/clinic_visit_records') {
      state.visitReads.push(account);
      return reply((account === 'doctor' || account === 'receptionist') && state.status === 'completed'
        ? [{ appointment_id: appointmentId, doctor_id: accounts.doctor, medical_summary: state.summary, completed_at: date, revision: state.summaryRevision }]
        : []);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_correct_visit_summary') {
      expect(account).toBe('doctor');
      const args = request.postDataJSON();
      if (state.corrections.length) expect(args).toEqual(state.corrections[0]);
      else {
        expect(args.p_expected_revision).toBe(state.summaryRevision);
        state.summaryRevision++;
        state.summary = args.p_summary;
      }
      state.corrections.push(args);
      if (state.lostCorrection) {
        state.lostCorrection = false;
        return route.abort();
      }
      return reply(appointmentId);
    }
    if (['/rest/v1/rpc/clinic_exception_cases','/rest/v1/rpc/clinic_active_unavailability'].includes(url.pathname)) {
      expect(account).toBe('receptionist');
      return reply([]);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_preview_unavailability') {
      expect(account).toBe('receptionist');
      return reply({token:'synthetic-impact',requests:[],appointments:[]});
    }
    if (url.pathname === '/rest/v1/rpc/clinic_apply_unavailability') {
      expect(account).toBe('receptionist');
      const args = request.postDataJSON();
      expect(args.p_token).toBe('synthetic-impact');
      state.closures.push(args);
      if (state.lostClosure) {
        state.lostClosure = false;
        return route.abort();
      }
      return reply('synthetic-block');
    }
    if (url.pathname === '/rest/v1/clinic_services') {
      expect(url.searchParams.get('active')).toBe('eq.true');
      return reply([{ id: 'synthetic-treatment', name: 'Agreed treatment', duration_minutes: 60 }]);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_available_slots') {
      const args = request.postDataJSON();
      return reply(args.p_day === '2026-03-09' ? [followUpSlot] : []);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_book_follow_up') {
      expect(account).toBe('receptionist');
      state.followUps.push(request.postDataJSON() as FollowUpArgs);
      const fault = state.followUpFault;
      state.followUpFault = null;
      if (fault === 'slot') return reply({ code: '23P01', message: 'slot_unavailable' }, 400);
      state.followUpCommitted = true;
      if (fault === 'lost-response') return route.abort();
      return reply(followUpId);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_pending_treatment_requests') {
      expect(account).toBe('receptionist');
      return reply(state.treatmentRequests);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_reject_treatment') {
      expect(account).toBe('receptionist');
      state.treatmentRejections.push(request.postDataJSON());
      state.treatmentRequests = [];
      if (state.treatmentFault === 'lost-response') {
        state.treatmentFault = null;
        return route.abort();
      }
      return reply(treatmentRequestId);
    }
    if (url.pathname === '/rest/v1/rpc/clinic_treatment_alternative_slots') {
      expect(account).toBe('receptionist');
      const args = request.postDataJSON();
      expect(args.p_treatment_request_id).toBe(treatmentRequestId);
      return reply(args.p_day === '2026-03-23' ? [alternativeTreatmentSlot] : []);
    }
    if (['/rest/v1/rpc/clinic_approve_treatment','/rest/v1/rpc/clinic_approve_treatment_alternative'].includes(url.pathname)) {
      expect(account).toBe('receptionist');
      const { p_patient_agreed: agreed, ...args } = request.postDataJSON();
      state.treatmentDecisions.push({ args, alternative: url.pathname.endsWith('_alternative'), agreed });
      const fault = state.treatmentFault;
      state.treatmentFault = null;
      if (fault === 'slot') return reply({code:'23P01',message:'slot_unavailable'},400);
      state.treatmentRequests = [];
      if (fault === 'lost-response') return route.abort();
      return reply(followUpId);
    }
    if (['/rest/v1/rpc/clinic_transition_appointment','/rest/v1/rpc/clinic_record_appointment_exception'].includes(url.pathname)) {
      const args = request.postDataJSON() as TransitionArgs;
      state.mutations.push(args);
      const fault = state.fault;
      state.fault = null;
      if (fault === 'timeout') return route.abort();
      if (fault === 'expired') {
        state.expired = true;
        return reply({ code: 'PGRST301', message: 'JWT expired' }, 401);
      }
      if (fault === 'stale') {
        state.status = 'checked_in';
        return reply({ code: '22023', message: 'invalid_appointment_transition' }, 400);
      }
      state.status = args.p_status;
      if (args.p_status === 'completed') state.summary = args.p_medical_summary;
      if (fault === 'lost-response') return route.abort();
      return reply(appointmentId);
    }
    return reply({ message: 'Unexpected synthetic endpoint' }, 404);
  });
  return state;
}

async function signIn(page: Page, account: Account) {
  await page.getByLabel('Email').fill(account + '@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

async function openPatient(page: Page, role: StaffRole) {
  await page.goto('/');
  await signIn(page, role);
  await page.getByRole('link', { name: 'Synthetic Patient' }).click();
  return page.getByRole('region', { name: 'Appointment details' });
}

async function pickFollowUp(page: Page) {
  const detail = await openPatient(page, 'receptionist');
  await detail.getByRole('button', { name: 'Book follow-up' }).click();
  await detail.getByLabel('Service').selectOption('synthetic-treatment');
  await detail.getByLabel('Date in America/New_York').fill('2026-03-09');
  await detail.getByLabel('Available time').selectOption(followUpSlot);
  return detail;
}

async function openTreatmentQueue(page: Page, contactPhone: string | null = null) {
  const api = await simulateApi(page);
  api.treatmentRequests = [{
    id: treatmentRequestId, patient_name: 'Synthetic Treatment Patient', contact_phone: contactPhone,
    service_name: 'Synthetic cleaning', duration_minutes: 30, requested_start: followUpSlot,
    created_at: date, status: 'pending_approval', hold_expires_at: '2026-03-08T17:10:00Z', hold_active: false,
  }];
  await page.goto('/');
  await signIn(page, 'receptionist');
  const queue = page.getByRole('region', { name: 'Pending treatment requests' });
  await queue.getByRole('button', { name: 'Synthetic Treatment Patient' }).click();
  return { api, queue };
}

test('reception can confirm the expired original slot and retry a lost reply with the same approval', async ({ page }) => {
  const { api, queue } = await openTreatmentQueue(page, '+1 202 555 0142');
  await expect(queue.getByRole('cell', { name: /Expired at/ })).toBeVisible();
  await expect(queue.getByText('Contact phone +1 202 555 0142')).toBeVisible();
  api.treatmentFault = 'lost-response';
  await queue.getByRole('button', { name: 'Confirm original appointment' }).click();
  await queue.getByRole('button', { name: 'Refresh requests' }).click();
  await expect(queue.getByText('No pending treatment requests.')).toBeVisible();
  await queue.getByRole('button', { name: 'Retry same treatment approval' }).click();
  await expect(queue.getByText('Treatment appointment confirmed.')).toBeVisible();
  expect(api.treatmentDecisions).toHaveLength(2);
  expect(api.treatmentDecisions[0].args.p_starts_at).toBe(followUpSlot);
  expect(api.treatmentDecisions[1]).toEqual(api.treatmentDecisions[0]);
});

test('an alternative in a later week requires phone agreement and a slot conflict leaves the request pending', async ({ page }) => {
  const { api, queue } = await openTreatmentQueue(page, '+1 202 555 0142');
  await expect(queue.getByText(/Keep the request pending if the patient cannot be reached/)).toBeVisible();
  await queue.getByRole('button', { name: 'Choose alternative appointment' }).click();
  await queue.getByLabel('Alternative date in America/New_York').fill('2026-03-23');
  await queue.getByLabel('Alternative time', { exact: true }).selectOption(alternativeTreatmentSlot);
  const confirm = queue.getByRole('button', { name: 'Confirm agreed alternative' });
  await expect(confirm).toBeDisabled();
  expect(api.treatmentDecisions).toHaveLength(0);
  await queue.getByRole('checkbox', { name: /patient agreed/ }).check();
  api.treatmentFault = 'slot';
  await confirm.click();
  await expect(queue.getByText(/time or service is no longer available/)).toBeVisible();
  await expect(queue.getByRole('cell', { name: 'Pending approval' })).toBeVisible();
  expect(api.treatmentDecisions[0]).toMatchObject({ alternative:true, agreed:true,
    args:{p_treatment_request_id:treatmentRequestId,p_starts_at:alternativeTreatmentSlot} });
});

test('a missing contact leaves the request pending and disables alternative approval', async ({ page }) => {
  const { api, queue } = await openTreatmentQueue(page);
  await expect(queue.getByText('No authorized contact phone is recorded.')).toBeVisible();
  await expect(queue.getByRole('button', { name: 'Choose alternative appointment' })).toBeDisabled();
  await expect(queue.getByRole('cell', { name: 'Pending approval' })).toBeVisible();
  expect(api.treatmentDecisions).toEqual([]);
});

test('a receptionist rejection requires an internal reason and replays the exact decision after a lost reply', async ({ page }) => {
  const {api, queue} = await openTreatmentQueue(page);
  const reject = queue.getByRole('button',{name:'Reject treatment request'});
  await reject.click();
  expect(api.treatmentRejections).toHaveLength(0);
  await queue.getByLabel('Internal rejection reason').fill('Synthetic reason for staff');
  api.treatmentFault = 'lost-response';
  await reject.click();
  await queue.getByRole('button',{name:'Retry same rejection'}).click();
  await expect(queue.getByText('Treatment request rejected.')).toBeVisible();
  expect(api.treatmentRejections).toHaveLength(2);
  expect(api.treatmentRejections[0]).toMatchObject({
    p_treatment_request_id:treatmentRequestId,p_reason:'Synthetic reason for staff',
  });
  expect(api.treatmentRejections[1]).toEqual(api.treatmentRejections[0]);
});

test('doctors have no treatment decision queue', async ({ page }) => {
  await simulateApi(page);
  await page.goto('/');
  await signIn(page, 'doctor');
  await expect(page.getByRole('heading', { name: 'Today’s appointments' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Pending treatment requests' })).toHaveCount(0);
});

test('reception confirms an agreed follow-up and retries a lost committed response exactly', async ({ page }) => {
  const api = await simulateApi(page, 'completed');
  const detail = await pickFollowUp(page);
  api.followUpFault = 'lost-response';
  await detail.getByRole('button', { name: 'Confirm follow-up' }).click();
  await expect(page.getByText('The booking result could not be confirmed.')).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Confirm follow-up' })).toBeDisabled();
  await page.getByRole('link', { name: 'Close appointment details' }).click();
  await page.getByRole('button', { name: 'Retry same follow-up request' }).click();
  await page.getByRole('link', { name: 'Open follow-up appointment' }).click();
  await expect(page.getByRole('region', { name: 'Appointment details' }).getByText('Agreed treatment')).toBeVisible();
  expect(api.followUps).toHaveLength(2);
  expect(api.followUps[0]).toEqual({
    p_request_id: expect.stringMatching(/^[\da-f-]{36}$/i), p_source_appointment_id: appointmentId,
    p_service_id: 'synthetic-treatment', p_starts_at: followUpSlot,
  });
  expect(api.followUps[1]).toEqual(api.followUps[0]);
  expect(api.visitReads).toContain('receptionist');
});

test('a contested follow-up refreshes slots and does not reuse its request key', async ({ page }) => {
  const api = await simulateApi(page, 'completed');
  const detail = await pickFollowUp(page);
  api.followUpFault = 'slot';
  await detail.getByRole('button', { name: 'Confirm follow-up' }).click();
  await expect(page.getByText('That time is no longer available. Choose another slot.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry same follow-up request' })).toHaveCount(0);
  await detail.getByLabel('Available time').selectOption(followUpSlot);
  await detail.getByRole('button', { name: 'Confirm follow-up' }).click();
  await expect(page.getByText('Follow-up confirmed.')).toBeVisible();
  expect(api.followUps).toHaveLength(2);
  expect(api.followUps[0].p_request_id).not.toEqual(api.followUps[1].p_request_id);
});

test('doctor cannot use receptionist follow-up controls from a completed appointment', async ({ page }) => {
  const api = await simulateApi(page, 'completed');
  const detail = await openPatient(page, 'doctor');
  await expect(detail.getByText('Synthetic stored summary')).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Book follow-up' })).toHaveCount(0);
  expect(api.followUps).toEqual([]);
});

test('reception schedule uses a DST-safe range and can check in', async ({ page }) => {
  const api = await simulateApi(page);
  const detail = await openPatient(page, 'receptionist');
  await expect(detail.getByText('10:00 – 10:30')).toBeVisible();
  const query = api.scheduleQueries[0];
  expect(query.getAll('starts_at')).toEqual(['gte.2026-03-08T05:00:00Z', 'lt.2026-03-09T04:00:00Z']);
  expect(query.get('select')).not.toMatch(/medical_summary|contact_phone/);
  expect(query.get('order')).toBe('starts_at.asc,id.asc');
  await expect(detail.getByRole('button', { name: 'Cancel appointment' })).toBeVisible();
  await detail.getByRole('button', { name: 'Check in' }).click();
  await expect(detail.getByText('Checked in', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: /cancel|no.show/i })).toHaveCount(0);
  expect(api.mutations).toEqual([{
    p_request_id: expect.stringMatching(/^[a-f0-9-]{36}$/), p_appointment_id: appointmentId,
    p_status: 'checked_in', p_medical_summary: null,
  }]);
  expect(api.visitReads).toEqual([]);
});

test('reception records private cancellation reason and can mark no show after start', async ({ page }) => {
  const api = await simulateApi(page);
  const detail = await openPatient(page,'receptionist');
  await expect(detail.getByRole('button',{name:'Mark no show'})).toBeVisible();
  await detail.getByRole('button',{name:'Cancel appointment'}).click();
  expect(api.mutations).toHaveLength(0);
  await detail.getByLabel('Internal cancellation reason').fill('Synthetic cancellation reason');
  await detail.getByRole('button',{name:'Cancel appointment'}).click();
  await expect(detail.getByText('Cancelled',{exact:true})).toBeVisible();
  expect(api.mutations[0]).toMatchObject({p_status:'cancelled',p_reason:'Synthetic cancellation reason'});
});

test('reception can retry an uncertain phone correction with the same payload', async ({ page }) => {
  const api = await simulateApi(page);
  const detail = await openPatient(page,'receptionist');
  await detail.getByRole('button',{name:'Edit patient phone'}).click();
  await detail.getByLabel('Patient contact phone').fill('+12025550142');
  api.lostPhone = true;
  await detail.getByRole('button',{name:'Save phone'}).click();
  await detail.getByRole('button',{name:'Retry same phone correction'}).click();
  await expect(detail.getByText('Patient phone saved.')).toBeVisible();
  expect(api.phoneChanges).toHaveLength(2);
  expect(api.phoneChanges[1]).toEqual(api.phoneChanges[0]);
});

test('doctor starts and completes a visit with the original nonblank summary', async ({ page }) => {
  const api = await simulateApi(page, 'checked_in');
  const detail = await openPatient(page, 'doctor');
  await expect(page.getByRole('row', { name: /Synthetic Patient/ })).toHaveClass('arrival');
  await detail.getByRole('button', { name: 'Start visit' }).click();
  const summary = detail.getByRole('textbox', { name: 'Medical summary' });
  await expect(summary).toBeVisible();
  await summary.fill(' \t\n ');
  await detail.getByRole('button', { name: 'Complete visit' }).click();
  await expect(detail.getByRole('alert')).toHaveText('Enter a nonblank medical summary.');
  expect(api.mutations).toHaveLength(1);
  const raw = '  Synthetic summary.\n\tKeep formatting.  ';
  await summary.fill(raw);
  await detail.getByRole('button', { name: 'Complete visit' }).click();
  await expect(detail.getByRole('heading', { name: 'Medical summary' })).toBeVisible();
  expect(api.mutations.map((item) => item.p_status)).toEqual(['in_progress', 'completed']);
  expect(api.mutations[1]).toMatchObject({ p_medical_summary: raw });
  expect(api.visitReads).toEqual(['doctor']);
  await expect(detail.getByText('Synthetic summary.', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('Synthetic summary');
  expect(page.url()).not.toContain('Synthetic');
});

test('an unconfirmed failure keeps the draft and retries the same UUID and payload', async ({ page }) => {
  const api = await simulateApi(page, 'in_progress');
  const detail = await openPatient(page, 'doctor');
  const summary = detail.getByRole('textbox', { name: 'Medical summary' });
  const raw = '  Synthetic retry summary.  ';
  await summary.fill(raw);
  api.fault = 'timeout';
  await detail.getByRole('button', { name: 'Complete visit' }).click();
  const retry = page.getByRole('button', { name: 'Retry same request' });
  await expect(retry).toBeVisible();
  await expect(summary).toHaveValue(raw);
  await expect(detail.getByRole('button', { name: 'Complete visit' })).toBeDisabled();
  await retry.click();
  await expect(detail.getByRole('heading', { name: 'Medical summary' })).toBeVisible();
  expect(api.mutations).toHaveLength(2);
  expect(api.mutations[1]).toEqual(api.mutations[0]);
});

test('a lost committed response reconciles through a read without resending', async ({ page }) => {
  const api = await simulateApi(page);
  const detail = await openPatient(page, 'receptionist');
  api.fault = 'lost-response';
  await detail.getByRole('button', { name: 'Check in' }).click();
  await expect(detail.getByText('Checked in', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry same request' })).toHaveCount(0);
  expect(api.mutations).toHaveLength(1);
});

test('a stale transition refreshes committed status and does not retry', async ({ page }) => {
  const api = await simulateApi(page);
  const detail = await openPatient(page, 'receptionist');
  api.fault = 'stale';
  await detail.getByRole('button', { name: 'Check in' }).click();
  await expect(page.getByText(/request conflicts/)).toBeVisible();
  await expect(detail.getByText('Checked in', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry same request' })).toHaveCount(0);
});

for (const account of ['inactive', 'unassigned'] as const) {
  test('a signed-out direct link and ' + account + ' account cannot open appointment data', async ({ page }) => {
    const api = await simulateApi(page);
    await page.goto(detailUrl);
    await expect(page.getByRole('heading', { name: 'Staff sign-in' })).toBeVisible();
    await signIn(page, account);
    await expect(page.getByRole('heading', { name: 'Staff access required' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Appointment details' })).toHaveCount(0);
    expect(api.scheduleQueries).toEqual([]);
    expect(api.visitReads).toEqual([]);
  });
}

test('logout clears the summary until an authorized receptionist starts a new session', async ({ page }) => {
  const api = await simulateApi(page, 'completed');
  await page.goto(detailUrl);
  await signIn(page, 'doctor');
  await expect(page.getByText('Synthetic stored summary')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Synthetic stored summary')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Staff sign-in' })).toBeVisible();
  await expect(page.getByText('Synthetic stored summary')).toHaveCount(0);
  await signIn(page, 'receptionist');
  await expect(page.getByText('Synthetic Patient').last()).toBeVisible();
  await expect(page.getByText('Synthetic stored summary')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Correct medical summary' })).toHaveCount(0);
  expect(api.visitReads).toEqual(['doctor', 'doctor', 'receptionist']);
});

test('doctor retries an uncertain correction with the same revision, payload and request ID', async ({ page }) => {
  const api = await simulateApi(page, 'completed');
  const detail = await openPatient(page, 'doctor');
  await detail.getByRole('button', { name: 'Correct medical summary' }).click();
  await detail.getByLabel('Corrected summary').fill('Synthetic revised summary');
  api.lostCorrection = true;
  await detail.getByRole('button', { name: 'Save correction' }).click();
  await expect(detail.getByLabel('Corrected summary')).toHaveValue('Synthetic revised summary');
  await detail.getByRole('button', { name: 'Retry same correction' }).click();
  await expect(detail.getByText('Synthetic revised summary', { exact: true })).toBeVisible();
  expect(api.corrections).toHaveLength(2);
  expect(api.corrections[1]).toEqual(api.corrections[0]);
});

test('reception previews unavailability inside Exceptions and retries the exact closure', async ({ page }) => {
  const api = await simulateApi(page);
  await page.goto('/');
  await signIn(page, 'receptionist');
  const section = page.getByRole('region', {name: 'Exceptions'});
  await section.getByLabel('Starts', {exact:true}).fill('2026-03-10T09:00');
  await section.getByLabel('Ends', {exact:true}).fill('2026-03-10T12:00');
  await section.getByRole('button', {name:'Preview impact'}).click();
  await expect(section.getByText('0 appointments and 0 held requests affected.')).toBeVisible();
  await section.getByLabel('Internal reason').fill('Synthetic reason');
  api.lostClosure = true;
  await section.getByRole('button', {name:'Confirm unavailability'}).click();
  await section.getByRole('button', {name:'Retry same action'}).click();
  await expect(section.getByText('Unavailability saved. Review affected patients.')).toBeVisible();
  expect(api.closures).toHaveLength(2);
  expect(api.closures[1]).toEqual(api.closures[0]);
});

test('an expired session clears the draft and never replays under another account', async ({ page }) => {
  const api = await simulateApi(page, 'in_progress');
  const detail = await openPatient(page, 'doctor');
  await detail.getByRole('textbox', { name: 'Medical summary' }).fill('Synthetic draft before expiry');
  api.fault = 'expired';
  await detail.getByRole('button', { name: 'Complete visit' }).click();
  await expect(page.getByRole('heading', { name: 'Staff sign-in' })).toBeVisible();
  await signIn(page, 'receptionist');
  await expect(page.getByRole('heading', { name: 'Appointment details' })).toBeVisible();
  await expect(page.getByText('Synthetic draft before expiry')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry same request' })).toHaveCount(0);
  expect(api.mutations).toHaveLength(1);
});
