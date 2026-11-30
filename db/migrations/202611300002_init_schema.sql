-- migrate:up

-- ==================== ENUMS ====================

CREATE TYPE public.kyc_status AS ENUM ('pending', 'verified', 'rejected');
CREATE TYPE public.skill_level AS ENUM ('standard', 'heavy');
CREATE TYPE public.membership_status AS ENUM ('pending', 'approved', 'rejected', 'removed');
CREATE TYPE public.drive_status AS ENUM ('collecting', 'open', 'assigned', 'in_progress', 'completed', 'expired', 'cancelled');
CREATE TYPE public.job_status AS ENUM (
  'queued_for_drive',
  'open',
  'auto_assigned',
  'assigned',
  'arrived_on_site',
  'price_revision_pending',
  'in_progress',
  'work_completed',
  'payment_failed',
  'paid_initial',
  'warranty_claim_under_review',
  'rework_in_progress',
  'disputed',
  'closed',
  'expired',
  'cancelled_by_customer',
  'cancelled_by_worker',
  'worker_no_show'
);
CREATE TYPE public.offer_status AS ENUM ('sent', 'accepted', 'already_taken', 'declined', 'expired');
CREATE TYPE public.revision_status AS ENUM ('pending', 'approved', 'rejected');
CREATE TYPE public.payment_status AS ENUM ('pending', 'paid', 'failed', 'refunded');
CREATE TYPE public.hold_status AS ENUM ('held', 'released_to_worker', 'forfeited_for_rework');
CREATE TYPE public.payout_type AS ENUM ('worker_initial', 'warranty_hold_release', 'rework_worker', 'society_admin_commission');
CREATE TYPE public.payout_status AS ENUM ('queued', 'processing', 'paid', 'failed');
CREATE TYPE public.refund_status AS ENUM ('queued', 'processing', 'paid', 'failed');
CREATE TYPE public.claim_status AS ENUM ('under_review', 'approved', 'rejected', 'resolved');
CREATE TYPE public.dispute_status AS ENUM ('open', 'under_review', 'resolved', 'dismissed');
CREATE TYPE public.incident_type AS ENUM ('sos', 'safety', 'misconduct', 'fraud');
CREATE TYPE public.incident_status AS ENUM ('open', 'investigating', 'resolved');

-- ==================== USERS, AUTH & NOTIFICATIONS ====================

CREATE TABLE public.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name varchar NOT NULL,
  phone varchar UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.device_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id),
  token text UNIQUE NOT NULL,
  platform varchar NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_device_tokens_user_id ON public.device_tokens(user_id);

CREATE TABLE public.payout_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id),
  account_type varchar NOT NULL CHECK (account_type IN ('upi', 'bank_account')),
  upi_vpa varchar,
  account_last4 varchar(4),
  ifsc varchar(11),
  provider_fund_account_id varchar UNIQUE,
  is_default boolean NOT NULL DEFAULT true,
  is_verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_payout_accounts_user_id ON public.payout_accounts(user_id);

-- ==================== WORKERS, SKILLS & RATE CARD ====================

CREATE TABLE public.worker_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.users(id),
  kyc_status public.kyc_status NOT NULL DEFAULT 'pending',
  kyc_provider_ref varchar UNIQUE,
  aadhaar_last4 varchar(4),
  avg_rating numeric(3,2) NOT NULL DEFAULT 0,
  rating_count int NOT NULL DEFAULT 0,
  is_available boolean NOT NULL DEFAULT false,
  location geography(Point, 4326),
  last_seen_at timestamptz
);

CREATE INDEX idx_workers_loc ON public.worker_profiles USING GIST (location);
CREATE INDEX idx_worker_profiles_is_available ON public.worker_profiles(is_available);

CREATE TABLE public.skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar UNIQUE NOT NULL
);

CREATE TABLE public.worker_skills (
  worker_id uuid NOT NULL REFERENCES public.worker_profiles(user_id),
  skill_id uuid NOT NULL REFERENCES public.skills(id),
  skill_level public.skill_level NOT NULL DEFAULT 'standard',
  PRIMARY KEY (worker_id, skill_id)
);

CREATE INDEX idx_worker_skills_skill_id ON public.worker_skills(skill_id);

CREATE TABLE public.services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id uuid NOT NULL REFERENCES public.skills(id),
  name varchar NOT NULL,
  required_level public.skill_level NOT NULL DEFAULT 'standard',
  visit_fee numeric(10,2) NOT NULL,
  base_rate numeric(10,2) NOT NULL,
  is_active boolean NOT NULL DEFAULT true
);

CREATE INDEX idx_services_skill_level ON public.services(skill_id, required_level);

-- ==================== SOCIETIES, MEMBERS & DRIVES ====================

CREATE TABLE public.societies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar NOT NULL,
  address text NOT NULL,
  location geography(Point, 4326) NOT NULL,
  admin_user_id uuid NOT NULL REFERENCES public.users(id),
  commission_bps int NOT NULL DEFAULT 200 CHECK (commission_bps BETWEEN 0 AND 10000),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_societies_loc ON public.societies USING GIST (location);
CREATE INDEX idx_societies_admin_user_id ON public.societies(admin_user_id);

CREATE TABLE public.flats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  society_id uuid NOT NULL REFERENCES public.societies(id),
  block varchar NOT NULL,
  flat_number varchar NOT NULL,
  UNIQUE (society_id, block, flat_number)
);

CREATE INDEX idx_flats_society_id ON public.flats(society_id);

CREATE TABLE public.society_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id),
  flat_id uuid NOT NULL REFERENCES public.flats(id),
  status public.membership_status NOT NULL DEFAULT 'pending',
  approved_by uuid REFERENCES public.users(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, flat_id)
);

CREATE INDEX idx_society_members_flat_status ON public.society_members(flat_id, status);
CREATE INDEX idx_society_members_user_id ON public.society_members(user_id);

CREATE TABLE public.drives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  society_id uuid NOT NULL REFERENCES public.societies(id),
  skill_id uuid NOT NULL REFERENCES public.skills(id),
  scheduled_date date NOT NULL,
  share_link_token varchar UNIQUE NOT NULL,
  status public.drive_status NOT NULL DEFAULT 'collecting',
  claimed_by_worker_id uuid REFERENCES public.worker_profiles(user_id),
  claimed_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_drives_society_id ON public.drives(society_id);
CREATE INDEX idx_drives_status ON public.drives(status);
CREATE INDEX idx_drives_claimed_by_worker_id ON public.drives(claimed_by_worker_id);
CREATE INDEX idx_drives_skill_id ON public.drives(skill_id);

-- ==================== JOBS, OFFERS, BOX CHAT & EVENTS ====================

CREATE TABLE public.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  box_code varchar(15) UNIQUE NOT NULL,
  customer_id uuid NOT NULL REFERENCES public.users(id),
  worker_id uuid REFERENCES public.worker_profiles(user_id),
  drive_id uuid REFERENCES public.drives(id),
  flat_id uuid REFERENCES public.flats(id),
  service_id uuid NOT NULL REFERENCES public.services(id),
  status public.job_status NOT NULL DEFAULT 'open',
  service_address text,
  location geography(Point, 4326) NOT NULL,
  base_price numeric(10,2) NOT NULL,
  final_price numeric(10,2),
  arrival_otp_hash varchar,
  before_photo_path text,
  after_photo_path text,
  scheduled_for timestamptz,
  claimed_at timestamptz,
  completed_at timestamptz,
  warranty_expires_at timestamptz,
  channel_closed_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (flat_id IS NOT NULL OR service_address IS NOT NULL)
);

CREATE INDEX idx_jobs_loc ON public.jobs USING GIST (location);
CREATE INDEX idx_jobs_open ON public.jobs(status) WHERE status = 'open';
CREATE INDEX idx_jobs_worker_id ON public.jobs(worker_id);
CREATE INDEX idx_jobs_customer_id ON public.jobs(customer_id);
CREATE INDEX idx_jobs_drive_id ON public.jobs(drive_id);
CREATE INDEX idx_jobs_flat_id ON public.jobs(flat_id);
CREATE INDEX idx_jobs_service_id ON public.jobs(service_id);

CREATE TABLE public.job_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  worker_id uuid NOT NULL REFERENCES public.worker_profiles(user_id),
  wave_number int NOT NULL DEFAULT 1,
  approx_distance_km numeric(5,2) NOT NULL,
  offered_price numeric(10,2) NOT NULL,
  status public.offer_status NOT NULL DEFAULT 'sent',
  offered_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz,
  UNIQUE (job_id, worker_id)
);

CREATE INDEX idx_job_offers_worker_status ON public.job_offers(worker_id, status);
CREATE INDEX idx_job_offers_expires_at ON public.job_offers(expires_at);

CREATE TABLE public.job_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  sender_id uuid NOT NULL REFERENCES public.users(id),
  body text,
  attachment_path text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_job_messages_job_created ON public.job_messages(job_id, created_at);
CREATE INDEX idx_job_messages_sender_id ON public.job_messages(sender_id);

CREATE TABLE public.price_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  proposed_by uuid NOT NULL REFERENCES public.worker_profiles(user_id),
  proposed_amount numeric(10,2) NOT NULL CHECK (proposed_amount > 0),
  reason text NOT NULL,
  photo_path text,
  status public.revision_status NOT NULL DEFAULT 'pending',
  responded_by uuid REFERENCES public.users(id),
  responded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_price_revisions_job_created ON public.price_revisions(job_id, created_at);
CREATE INDEX idx_price_revisions_proposed_by ON public.price_revisions(proposed_by);

CREATE TABLE public.job_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  from_status public.job_status,
  to_status public.job_status NOT NULL,
  actor_user_id uuid REFERENCES public.users(id),
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_job_events_job_created ON public.job_events(job_id, created_at);
CREATE INDEX idx_job_events_actor_user_id ON public.job_events(actor_user_id);

-- ==================== PAYMENTS, HOLDS, CLAIMS, PAYOUTS & REFUNDS ====================

CREATE TABLE public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  attempt_number int NOT NULL DEFAULT 1,
  total_amount numeric(10,2) NOT NULL,
  worker_share_bps int NOT NULL DEFAULT 8000,
  warranty_hold_bps int NOT NULL DEFAULT 800,
  platform_fee_bps int NOT NULL DEFAULT 1200,
  worker_initial_payout numeric(10,2) NOT NULL,
  warranty_hold_amount numeric(10,2) NOT NULL,
  platform_gross_fee numeric(10,2) NOT NULL,
  gateway_fee numeric(10,2) NOT NULL DEFAULT 0,
  gst_amount numeric(10,2) NOT NULL DEFAULT 0,
  society_admin_commission numeric(10,2) NOT NULL DEFAULT 0,
  platform_net_revenue numeric(10,2) GENERATED ALWAYS AS (
    platform_gross_fee - gateway_fee - gst_amount - society_admin_commission
  ) STORED,
  gateway_txn_id varchar UNIQUE,
  status public.payment_status NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount),
  UNIQUE (job_id, attempt_number)
);

CREATE INDEX idx_payments_job_id ON public.payments(job_id);

CREATE TABLE public.warranty_holds (
  job_id uuid PRIMARY KEY REFERENCES public.jobs(id),
  payment_id uuid UNIQUE NOT NULL REFERENCES public.payments(id),
  amount numeric(10,2) NOT NULL CHECK (amount >= 0),
  status public.hold_status NOT NULL DEFAULT 'held',
  release_at timestamptz NOT NULL,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_warranty_holds_status_release_at ON public.warranty_holds(status, release_at);

CREATE TABLE public.warranty_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid UNIQUE NOT NULL REFERENCES public.jobs(id),
  rework_worker_id uuid REFERENCES public.worker_profiles(user_id),
  reviewed_by uuid REFERENCES public.users(id),
  reason text NOT NULL,
  claim_photo_path text,
  status public.claim_status NOT NULL DEFAULT 'under_review',
  rework_cost numeric(10,2),
  platform_topup numeric(10,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE INDEX idx_warranty_claims_rework_worker_id ON public.warranty_claims(rework_worker_id);

CREATE TABLE public.payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  payment_id uuid REFERENCES public.payments(id),
  claim_id uuid REFERENCES public.warranty_claims(id),
  recipient_user_id uuid NOT NULL REFERENCES public.users(id),
  payout_account_id uuid REFERENCES public.payout_accounts(id),
  payout_type public.payout_type NOT NULL,
  amount numeric(10,2) NOT NULL CHECK (amount > 0),
  idempotency_key varchar UNIQUE NOT NULL,
  provider_ref varchar UNIQUE,
  status public.payout_status NOT NULL DEFAULT 'queued',
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE INDEX idx_payouts_job_id ON public.payouts(job_id);
CREATE INDEX idx_payouts_payment_id ON public.payouts(payment_id);
CREATE INDEX idx_payouts_recipient_user_id ON public.payouts(recipient_user_id);
CREATE INDEX idx_payouts_status ON public.payouts(status);
CREATE UNIQUE INDEX idx_unique_core_payout
  ON public.payouts(payment_id, payout_type)
  WHERE payout_type IN ('worker_initial', 'warranty_hold_release', 'society_admin_commission');
CREATE UNIQUE INDEX idx_unique_rework_payout
  ON public.payouts(claim_id)
  WHERE payout_type = 'rework_worker';

CREATE TABLE public.refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.payments(id),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  amount numeric(10,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  idempotency_key varchar UNIQUE NOT NULL,
  gateway_refund_id varchar UNIQUE,
  status public.refund_status NOT NULL DEFAULT 'queued',
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE INDEX idx_refunds_payment_id ON public.refunds(payment_id);
CREATE INDEX idx_refunds_job_id ON public.refunds(job_id);

CREATE TABLE public.webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider varchar NOT NULL,
  external_event_id varchar NOT NULL,
  event_type varchar NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, external_event_id)
);

-- ==================== DISPUTES, INCIDENTS & RATINGS ====================

CREATE TABLE public.disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  opened_by uuid NOT NULL REFERENCES public.users(id),
  reason text NOT NULL,
  evidence_paths jsonb,
  status public.dispute_status NOT NULL DEFAULT 'open',
  resolved_by uuid REFERENCES public.users(id),
  resolution text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE INDEX idx_disputes_job_id ON public.disputes(job_id);
CREATE INDEX idx_disputes_status ON public.disputes(status);
CREATE INDEX idx_disputes_opened_by ON public.disputes(opened_by);

CREATE TABLE public.incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid REFERENCES public.jobs(id),
  reporter_id uuid NOT NULL REFERENCES public.users(id),
  incident_type public.incident_type NOT NULL,
  description text,
  location geography(Point, 4326),
  status public.incident_status NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE INDEX idx_incidents_status_created ON public.incidents(status, created_at);
CREATE INDEX idx_incidents_job_id ON public.incidents(job_id);
CREATE INDEX idx_incidents_reporter_id ON public.incidents(reporter_id);
CREATE INDEX idx_incidents_loc ON public.incidents USING GIST (location);

CREATE TABLE public.ratings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid UNIQUE NOT NULL REFERENCES public.jobs(id),
  score int NOT NULL CHECK (score BETWEEN 1 AND 5),
  comment text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ==================== OWNERSHIP, RLS ENABLEMENT & GRANTS ====================

ALTER TYPE public.kyc_status OWNER TO giggs_owner;
ALTER TYPE public.skill_level OWNER TO giggs_owner;
ALTER TYPE public.membership_status OWNER TO giggs_owner;
ALTER TYPE public.drive_status OWNER TO giggs_owner;
ALTER TYPE public.job_status OWNER TO giggs_owner;
ALTER TYPE public.offer_status OWNER TO giggs_owner;
ALTER TYPE public.revision_status OWNER TO giggs_owner;
ALTER TYPE public.payment_status OWNER TO giggs_owner;
ALTER TYPE public.hold_status OWNER TO giggs_owner;
ALTER TYPE public.payout_type OWNER TO giggs_owner;
ALTER TYPE public.payout_status OWNER TO giggs_owner;
ALTER TYPE public.refund_status OWNER TO giggs_owner;
ALTER TYPE public.claim_status OWNER TO giggs_owner;
ALTER TYPE public.dispute_status OWNER TO giggs_owner;
ALTER TYPE public.incident_type OWNER TO giggs_owner;
ALTER TYPE public.incident_status OWNER TO giggs_owner;

ALTER TABLE public.users OWNER TO giggs_owner;
ALTER TABLE public.device_tokens OWNER TO giggs_owner;
ALTER TABLE public.payout_accounts OWNER TO giggs_owner;
ALTER TABLE public.worker_profiles OWNER TO giggs_owner;
ALTER TABLE public.skills OWNER TO giggs_owner;
ALTER TABLE public.worker_skills OWNER TO giggs_owner;
ALTER TABLE public.services OWNER TO giggs_owner;
ALTER TABLE public.societies OWNER TO giggs_owner;
ALTER TABLE public.flats OWNER TO giggs_owner;
ALTER TABLE public.society_members OWNER TO giggs_owner;
ALTER TABLE public.drives OWNER TO giggs_owner;
ALTER TABLE public.jobs OWNER TO giggs_owner;
ALTER TABLE public.job_offers OWNER TO giggs_owner;
ALTER TABLE public.job_messages OWNER TO giggs_owner;
ALTER TABLE public.price_revisions OWNER TO giggs_owner;
ALTER TABLE public.job_events OWNER TO giggs_owner;
ALTER TABLE public.payments OWNER TO giggs_owner;
ALTER TABLE public.warranty_holds OWNER TO giggs_owner;
ALTER TABLE public.warranty_claims OWNER TO giggs_owner;
ALTER TABLE public.payouts OWNER TO giggs_owner;
ALTER TABLE public.refunds OWNER TO giggs_owner;
ALTER TABLE public.webhook_events OWNER TO giggs_owner;
ALTER TABLE public.disputes OWNER TO giggs_owner;
ALTER TABLE public.incidents OWNER TO giggs_owner;
ALTER TABLE public.ratings OWNER TO giggs_owner;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payout_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.worker_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.worker_skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.services ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.societies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.flats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.society_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.job_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.job_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.warranty_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.warranty_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ratings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, giggs_app;

-- Read-only / via-function tables for giggs_app
GRANT SELECT ON public.users TO giggs_app;
GRANT SELECT (id, user_id, account_type, upi_vpa, account_last4, ifsc, is_default, is_verified, created_at)
  ON public.payout_accounts TO giggs_app;
GRANT SELECT (user_id, kyc_status, aadhaar_last4, avg_rating, rating_count, is_available, location, last_seen_at)
  ON public.worker_profiles TO giggs_app;
GRANT SELECT ON public.jobs TO giggs_app;
GRANT SELECT ON public.job_offers TO giggs_app;
GRANT SELECT ON public.price_revisions TO giggs_app;
GRANT SELECT ON public.job_events TO giggs_app;
GRANT SELECT ON public.payments TO giggs_app;
GRANT SELECT ON public.warranty_holds TO giggs_app;
GRANT SELECT ON public.payouts TO giggs_app;
GRANT SELECT ON public.refunds TO giggs_app;
GRANT SELECT ON public.ratings TO giggs_app;

-- Append-only message channel (no UPDATE/DELETE)
GRANT SELECT, INSERT ON public.job_messages TO giggs_app;

-- Direct-write tables gated by role-specific RLS in T03
GRANT SELECT, INSERT, UPDATE, DELETE ON public.device_tokens TO giggs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.skills TO giggs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.services TO giggs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.worker_skills TO giggs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.societies TO giggs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.flats TO giggs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.society_members TO giggs_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.drives TO giggs_app;
GRANT SELECT, INSERT, UPDATE ON public.warranty_claims TO giggs_app;
GRANT SELECT, INSERT, UPDATE ON public.disputes TO giggs_app;
GRANT SELECT, INSERT, UPDATE ON public.incidents TO giggs_app;

-- webhook_events: server-only, zero grants for giggs_app

-- migrate:down

DROP TABLE IF EXISTS public.ratings;
DROP TABLE IF EXISTS public.incidents;
DROP TABLE IF EXISTS public.disputes;
DROP TABLE IF EXISTS public.webhook_events;
DROP TABLE IF EXISTS public.refunds;
DROP TABLE IF EXISTS public.payouts;
DROP TABLE IF EXISTS public.warranty_claims;
DROP TABLE IF EXISTS public.warranty_holds;
DROP TABLE IF EXISTS public.payments;
DROP TABLE IF EXISTS public.job_events;
DROP TABLE IF EXISTS public.price_revisions;
DROP TABLE IF EXISTS public.job_messages;
DROP TABLE IF EXISTS public.job_offers;
DROP TABLE IF EXISTS public.jobs;
DROP TABLE IF EXISTS public.drives;
DROP TABLE IF EXISTS public.society_members;
DROP TABLE IF EXISTS public.flats;
DROP TABLE IF EXISTS public.societies;
DROP TABLE IF EXISTS public.services;
DROP TABLE IF EXISTS public.worker_skills;
DROP TABLE IF EXISTS public.skills;
DROP TABLE IF EXISTS public.worker_profiles;
DROP TABLE IF EXISTS public.payout_accounts;
DROP TABLE IF EXISTS public.device_tokens;
DROP TABLE IF EXISTS public.users;

DROP TYPE IF EXISTS public.incident_status;
DROP TYPE IF EXISTS public.incident_type;
DROP TYPE IF EXISTS public.dispute_status;
DROP TYPE IF EXISTS public.claim_status;
DROP TYPE IF EXISTS public.refund_status;
DROP TYPE IF EXISTS public.payout_status;
DROP TYPE IF EXISTS public.payout_type;
DROP TYPE IF EXISTS public.hold_status;
DROP TYPE IF EXISTS public.payment_status;
DROP TYPE IF EXISTS public.revision_status;
DROP TYPE IF EXISTS public.offer_status;
DROP TYPE IF EXISTS public.job_status;
DROP TYPE IF EXISTS public.drive_status;
DROP TYPE IF EXISTS public.membership_status;
DROP TYPE IF EXISTS public.skill_level;
DROP TYPE IF EXISTS public.kyc_status;
