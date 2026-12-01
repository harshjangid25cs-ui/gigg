-- ============================================================
-- T11: Exact Integer-Paisa Money Split SQL Tests
-- ============================================================

BEGIN;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  s record;
BEGIN
  -- 1. Worked example: 500.00 direct
  SELECT * INTO s FROM public.compute_payment_split(500.00);
  ASSERT s.total_amount = 500.00;
  ASSERT s.warranty_hold_amount = 40.00;
  ASSERT s.platform_gross_fee = 60.00;
  ASSERT s.worker_initial_payout = 400.00;
  ASSERT s.society_admin_commission = 0.00;
  ASSERT s.worker_initial_payout + s.warranty_hold_amount + s.platform_gross_fee = s.total_amount;

  -- 2. Worked example: 500.00 society drive at 200 bps commission -> 10.00 (worker unchanged at 400.00)
  SELECT * INTO s FROM public.compute_payment_split(500.00, 8000, 800, 1200, 200);
  ASSERT s.worker_initial_payout = 400.00;
  ASSERT s.warranty_hold_amount = 40.00;
  ASSERT s.platform_gross_fee = 60.00;
  ASSERT s.society_admin_commission = 10.00;

  -- 3. Worked example: 333.33 -> hold 26.67, platform 40.00, worker 266.66
  SELECT * INTO s FROM public.compute_payment_split(333.33);
  ASSERT s.warranty_hold_amount = 26.67;
  ASSERT s.platform_gross_fee = 40.00;
  ASSERT s.worker_initial_payout = 266.66;
  ASSERT s.worker_initial_payout + s.warranty_hold_amount + s.platform_gross_fee = s.total_amount;

  -- 4. Worked example: 499.99 -> hold 40.00, platform 60.00, worker 399.99
  SELECT * INTO s FROM public.compute_payment_split(499.99);
  ASSERT s.warranty_hold_amount = 40.00;
  ASSERT s.platform_gross_fee = 60.00;
  ASSERT s.worker_initial_payout = 399.99;
  ASSERT s.worker_initial_payout + s.warranty_hold_amount + s.platform_gross_fee = s.total_amount;

  -- 5. Boundary small amounts: 0.01, 0.02, 0.03 & exact 0.5 paisa half-up ties
  SELECT * INTO s FROM public.compute_payment_split(0.01);
  ASSERT s.worker_initial_payout = 0.01 AND s.warranty_hold_amount = 0.00 AND s.platform_gross_fee = 0.00;

  SELECT * INTO s FROM public.compute_payment_split(0.03);
  ASSERT s.worker_initial_payout = 0.03 AND s.warranty_hold_amount = 0.00 AND s.platform_gross_fee = 0.00;

  -- 25 paise (0.25) at 200 bps: 25 * 200 = 5000 -> rounds HALF UP to 1 paisa (0.01)
  SELECT * INTO s FROM public.compute_payment_split(0.25, 8000, 800, 1200, 200);
  ASSERT s.society_admin_commission = 0.01;

  -- 625 paise (6.25) at 800 bps -> exact 50 paise (0.50); 6.25 with 500/500/9000? Let's test 1 paisa tie at 5000/2000/3000 -> 10*500=5000 tie
  SELECT * INTO s FROM public.compute_payment_split(0.10, 9000, 500, 500, 0);
  ASSERT s.warranty_hold_amount = 0.01 AND s.platform_gross_fee = 0.01 AND s.worker_initial_payout = 0.08;

  -- 6. Max numeric(10,2): 99999999.99
  SELECT * INTO s FROM public.compute_payment_split(99999999.99, 8000, 800, 1200, 200);
  ASSERT s.worker_initial_payout + s.warranty_hold_amount + s.platform_gross_fee = 99999999.99;
  ASSERT s.society_admin_commission <= s.platform_gross_fee;

  -- 7. Validation errors (22023): <= 0, non-10000 BPS sum, commission_bps > platform_fee_bps
  BEGIN
    PERFORM * FROM public.compute_payment_split(0.00);
    RAISE EXCEPTION 'Expected error for 0.00 amount';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  BEGIN
    PERFORM * FROM public.compute_payment_split(500.00, 8000, 800, 1000, 0);
    RAISE EXCEPTION 'Expected error for BPS sum != 10000';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  BEGIN
    PERFORM * FROM public.compute_payment_split(500.00, 8000, 800, 1200, 1500);
    RAISE EXCEPTION 'Expected error for society_commission_bps > platform_fee_bps';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$$;

ROLLBACK;
