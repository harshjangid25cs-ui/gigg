-- Giggs Jaipur Pilot Seed (Idempotent)
-- Replace the two placeholder literals below before running against production:
--   1. '+919999999999' -> your 10-digit Indian mobile (+91[6-9]XXXXXXXXX)
--   2. 'merchant@upi'  -> your real Merchant UPI VPA (e.g. name@okaxis)

BEGIN;

-- 1. Super Admin user
INSERT INTO public.users (id, full_name, phone, role, onboarded_at)
VALUES (
  '10000000-0000-4000-8000-000000000001'::uuid,
  'Harsh Jangid',
  '+919999999999',
  'super_admin'::public.app_role,
  now()
)
ON CONFLICT (phone) DO UPDATE
SET
  full_name    = EXCLUDED.full_name,
  role         = 'super_admin'::public.app_role,
  onboarded_at = COALESCE(public.users.onboarded_at, now());

-- 2. Core Jaipur skills
INSERT INTO public.skills (id, name)
VALUES
  ('10000000-0000-4000-8000-000000000101'::uuid, 'ac_cooling'),
  ('10000000-0000-4000-8000-000000000102'::uuid, 'electrician'),
  ('10000000-0000-4000-8000-000000000103'::uuid, 'plumber'),
  ('10000000-0000-4000-8000-000000000104'::uuid, 'appliance_repair'),
  ('10000000-0000-4000-8000-000000000105'::uuid, 'carpenter'),
  ('10000000-0000-4000-8000-000000000106'::uuid, 'deep_cleaning')
ON CONFLICT (name) DO NOTHING;

-- 3. Core Jaipur services (standard required_level, ₹149 visit fee, ₹299-₹599 base_rate)
INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
VALUES
  (
    '10000000-0000-4000-8000-000000000201'::uuid,
    (SELECT id FROM public.skills WHERE name = 'ac_cooling'),
    'AC & Cooling',
    'standard'::public.skill_level,
    149.00,
    599.00,
    true
  ),
  (
    '10000000-0000-4000-8000-000000000202'::uuid,
    (SELECT id FROM public.skills WHERE name = 'electrician'),
    'Electrician',
    'standard'::public.skill_level,
    149.00,
    299.00,
    true
  ),
  (
    '10000000-0000-4000-8000-000000000203'::uuid,
    (SELECT id FROM public.skills WHERE name = 'plumber'),
    'Plumber',
    'standard'::public.skill_level,
    149.00,
    299.00,
    true
  ),
  (
    '10000000-0000-4000-8000-000000000204'::uuid,
    (SELECT id FROM public.skills WHERE name = 'appliance_repair'),
    'Appliance Repair',
    'standard'::public.skill_level,
    149.00,
    449.00,
    true
  ),
  (
    '10000000-0000-4000-8000-000000000205'::uuid,
    (SELECT id FROM public.skills WHERE name = 'carpenter'),
    'Carpentry',
    'standard'::public.skill_level,
    149.00,
    349.00,
    true
  ),
  (
    '10000000-0000-4000-8000-000000000206'::uuid,
    (SELECT id FROM public.skills WHERE name = 'deep_cleaning'),
    'Deep Cleaning',
    'standard'::public.skill_level,
    149.00,
    499.00,
    true
  )
ON CONFLICT (id) DO UPDATE
SET
  skill_id       = EXCLUDED.skill_id,
  name           = EXCLUDED.name,
  required_level = EXCLUDED.required_level,
  visit_fee      = EXCLUDED.visit_fee,
  base_rate      = EXCLUDED.base_rate,
  is_active      = EXCLUDED.is_active;

-- 4. Initial Jaipur pilot society (Malviya Nagar, Jaipur)
INSERT INTO public.societies (id, name, address, location, admin_user_id, commission_bps)
VALUES (
  '10000000-0000-4000-8000-000000000301'::uuid,
  'Mahima Panorama',
  'Mahima Panorama, Malviya Nagar, Jaipur, Rajasthan 302017',
  ST_SetSRID(ST_MakePoint(75.8243, 26.8549), 4326)::geography,
  (SELECT id FROM public.users WHERE phone = '+919999999999'),
  200
)
ON CONFLICT (id) DO UPDATE
SET
  name           = EXCLUDED.name,
  address        = EXCLUDED.address,
  location       = EXCLUDED.location,
  admin_user_id  = EXCLUDED.admin_user_id,
  commission_bps = EXCLUDED.commission_bps;

-- 5. Direct UPI pilot platform settings
UPDATE public.platform_settings
SET
  active_payment_gateway = 'direct_upi_utr',
  upi_auto_confirm       = false,
  merchant_upi_vpa       = 'merchant@upi',
  merchant_payee_name    = 'Giggs Jaipur',
  updated_by             = (SELECT id FROM public.users WHERE phone = '+919999999999'),
  updated_at             = now()
WHERE id = 1;

COMMIT;
