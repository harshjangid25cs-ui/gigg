-- migrate:up

-- ==================== T11: EXACT INTEGER-PAISA MONEY SPLIT FUNCTION ====================
-- Computes payment split and optional society admin commission using exact bigint paisa
-- half-up arithmetic (zero float / double precision divergence), matching docs/MONEY_FLOW.md
-- and satisfying CHECK (worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount).

CREATE OR REPLACE FUNCTION public.compute_payment_split(
  p_total_amount           numeric(10,2),
  p_worker_share_bps       int DEFAULT 8000,
  p_warranty_hold_bps      int DEFAULT 800,
  p_platform_fee_bps       int DEFAULT 1200,
  p_society_commission_bps int DEFAULT 0
)
RETURNS TABLE (
  total_amount             numeric(10,2),
  worker_initial_payout    numeric(10,2),
  warranty_hold_amount     numeric(10,2),
  platform_gross_fee       numeric(10,2),
  society_admin_commission numeric(10,2)
)
LANGUAGE plpgsql
IMMUTABLE
STRICT
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_total_paise    bigint;
  v_hold_paise     bigint;
  v_platform_paise bigint;
  v_worker_paise   bigint;
  v_soc_comm_paise bigint;
BEGIN
  IF p_total_amount <= 0
     OR p_total_amount > 99999999.99
     OR pg_catalog.round(p_total_amount, 2) <> p_total_amount THEN
    RAISE EXCEPTION 'invalid_money_amount: total_amount must be between 0.01 and 99999999.99 with at most 2 decimals'
      USING ERRCODE = '22023';
  END IF;

  IF p_worker_share_bps < 0 OR p_worker_share_bps > 10000
     OR p_warranty_hold_bps < 0 OR p_warranty_hold_bps > 10000
     OR p_platform_fee_bps < 0 OR p_platform_fee_bps > 10000
     OR p_society_commission_bps < 0 OR p_society_commission_bps > 10000 THEN
    RAISE EXCEPTION 'invalid_bps: basis points must be between 0 and 10000'
      USING ERRCODE = '22023';
  END IF;

  IF p_worker_share_bps + p_warranty_hold_bps + p_platform_fee_bps <> 10000 THEN
    RAISE EXCEPTION 'invalid_bps: worker_share_bps + warranty_hold_bps + platform_fee_bps must equal 10000'
      USING ERRCODE = '22023';
  END IF;

  IF p_society_commission_bps > p_platform_fee_bps THEN
    RAISE EXCEPTION 'invalid_commission: society_commission_bps cannot exceed platform_fee_bps'
      USING ERRCODE = '22023';
  END IF;

  v_total_paise    := (p_total_amount * 100)::bigint;
  v_hold_paise     := (v_total_paise * p_warranty_hold_bps + 5000) / 10000;
  v_platform_paise := (v_total_paise * p_platform_fee_bps + 5000) / 10000;
  v_worker_paise   := v_total_paise - v_hold_paise - v_platform_paise;

  IF v_worker_paise < 0 THEN
    RAISE EXCEPTION 'invalid_money_split: rounded fees exceed total_amount'
      USING ERRCODE = 'P0001';
  END IF;

  v_soc_comm_paise := (v_total_paise * p_society_commission_bps + 5000) / 10000;
  IF v_soc_comm_paise > v_platform_paise THEN
    RAISE EXCEPTION 'invalid_commission: society_admin_commission exceeds platform_gross_fee'
      USING ERRCODE = 'P0001';
  END IF;

  total_amount             := p_total_amount;
  worker_initial_payout    := (v_worker_paise::numeric / 100)::numeric(10,2);
  warranty_hold_amount     := (v_hold_paise::numeric / 100)::numeric(10,2);
  platform_gross_fee       := (v_platform_paise::numeric / 100)::numeric(10,2);
  society_admin_commission := (v_soc_comm_paise::numeric / 100)::numeric(10,2);
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.compute_payment_split(numeric, int, int, int, int) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.compute_payment_split(numeric, int, int, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_payment_split(numeric, int, int, int, int) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.compute_payment_split(numeric, int, int, int, int) FROM giggs_app;
DROP FUNCTION IF EXISTS public.compute_payment_split(numeric, int, int, int, int);
