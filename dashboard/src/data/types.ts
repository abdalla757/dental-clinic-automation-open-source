export type StaffRole = 'receptionist' | 'doctor';

export type AppointmentStatus =
  | 'confirmed' | 'checked_in' | 'in_progress' | 'completed' | 'cancelled' | 'no_show';

type StaffRow = { user_id: string; role: StaffRole; active: boolean };
type Appointment = {
  id: string;
  patient_id: string;
  service_id: string;
  starts_at: string;
  ends_at: string;
  status: AppointmentStatus;
};
type Patient = { id: string; name: string };
type Service = { id: string; name: string; kind: 'examination' | 'treatment' };

export type AppointmentRow = Appointment & { patient: Patient | null; service: Service | null };
export type StaffIdentity = { id: string; role: StaffRole };
export type VisitRecord = {
  appointment_id: string;
  doctor_id: string;
  medical_summary: string;
  completed_at: string;
  revision: number;
};

export type ClinicPeriod = { p_start: string; p_end: string };
export type UnavailabilityPreview = {
  token: string;
  appointments: { id: string; start: string; name: string; phone: string | null; status: AppointmentStatus }[];
  requests: { id: string; start: string | null; name: string; phone: string | null }[];
};
export type ExceptionCase = {
  kind: string; id: string; name: string; phone: string | null; service: string;
  starts_at: string | null; status: string; reason: string | null;
};
export type Unavailability = { id: string; starts_at: string; ends_at: string; reason: string | null };
export type Correction = { p_request_id: string; p_appointment_id: string; p_expected_revision: number; p_summary: string };
export type Rejection = { p_request_id: string; p_treatment_request_id: string; p_reason: string };

type AppointmentException = { p_status: 'cancelled'; p_reason: string } | { p_status: 'no_show' };
export type PhoneCorrection = { p_request_id: string; p_patient_id: string; p_phone: string };

export type Transition =
  | { p_status: 'checked_in' | 'in_progress'; p_medical_summary: null }
  | { p_status: 'completed'; p_medical_summary: string }
  | AppointmentException;

export type TransitionArgs = Transition & { p_request_id: string; p_appointment_id: string };
export type PendingTransition = { actorId: string; from: AppointmentStatus; args: TransitionArgs };

export type FollowUpArgs = {
  p_request_id: string;
  p_source_appointment_id: string;
  p_service_id: string;
  p_starts_at: string;
};

export type PendingTreatmentRequest = {
  id: string;
  patient_id?: string;
  patient_name: string;
  contact_phone: string | null;
  service_name: string;
  duration_minutes: number;
  requested_start: string | null;
  created_at: string;
  status: 'pending_approval';
  hold_expires_at: string | null;
  hold_active: boolean;
};

export type TreatmentApprovalArgs = {
  p_request_id: string;
  p_treatment_request_id: string;
  p_starts_at: string;
};

type Table<Row, Relationships = []> = { Row: Row; Insert: never; Update: never; Relationships: Relationships };

export type Database = {
  public: {
    Tables: {
      clinic_staff: Table<StaffRow>;
      clinic_settings: Table<{ singleton: boolean; timezone: string }>;
      clinic_appointments: Table<Appointment, [
        {
          foreignKeyName: 'clinic_appointments_patient_id_fkey';
          columns: ['patient_id'];
          referencedRelation: 'clinic_patients';
          referencedColumns: ['id'];
          isOneToOne: false;
        },
        {
          foreignKeyName: 'clinic_appointments_service_id_fkey';
          columns: ['service_id'];
          referencedRelation: 'clinic_services';
          referencedColumns: ['id'];
          isOneToOne: false;
        },
      ]>;
      clinic_patients: Table<Patient & { contact_phone: string | null }>;
      clinic_services: Table<Service & { active: boolean; duration_minutes: number }>;
      clinic_visit_records: Table<VisitRecord>;
    };
    Views: Record<never, never>;
    Functions: {
      clinic_transition_appointment: { Args: Exclude<Transition, AppointmentException> & { p_request_id: string; p_appointment_id: string }; Returns: string };
      clinic_record_appointment_exception: { Args: { p_request_id: string; p_appointment_id: string; p_status: 'cancelled' | 'no_show'; p_reason?: string }; Returns: string };
      clinic_correct_patient_phone: { Args: PhoneCorrection; Returns: string };
      clinic_correct_visit_summary: { Args: Correction; Returns: string };
      clinic_reject_treatment: { Args: Rejection; Returns: string };
      clinic_exception_cases: { Args: { p_offset: number }; Returns: ExceptionCase[] };
      clinic_active_unavailability: { Args: Record<never, never>; Returns: Unavailability[] };
      clinic_preview_unavailability: { Args: ClinicPeriod; Returns: UnavailabilityPreview };
      clinic_apply_unavailability: { Args: ClinicPeriod & { p_request_id: string; p_reason: string; p_token: string }; Returns: string };
      clinic_reopen_unavailability: { Args: { p_request_id: string; p_block_id: string }; Returns: string };
      clinic_available_slots: {
        Args: { p_service_id: string; p_day: string; p_step_minutes: number };
        Returns: string[];
      };
      clinic_book_follow_up: { Args: FollowUpArgs; Returns: string };
      clinic_pending_treatment_requests: { Args: { p_offset: number }; Returns: PendingTreatmentRequest[] };
      clinic_treatment_alternative_slots: {
        Args: { p_treatment_request_id: string; p_day: string; p_step_minutes: number };
        Returns: string[];
      };
      clinic_approve_treatment: { Args: TreatmentApprovalArgs; Returns: string };
      clinic_approve_treatment_alternative: {
        Args: TreatmentApprovalArgs & { p_patient_agreed: boolean }; Returns: string;
      };
    };
    Enums: Record<never, never>;
    CompositeTypes: Record<never, never>;
  };
};
