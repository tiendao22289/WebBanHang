-- Ép đơn có hóa đơn điện tử vào Thống kê, kể cả khi vượt hạn mức (stats quota).
-- Áp SAU stats_daily_bill_quota.sql (cần complete_table_payment_atomic_legacy + prepare_stats_payment
-- + stats_bill_allocations). Re-runnable.
--
-- KHÔNG sửa/khoá hàm cũ (do supabase_admin sở hữu — service_role không replace được). Thay vào đó tạo
-- OVERLOAD 10 tham số, p_force_stats BẮT BUỘC (không default) để gọi 9 tham số vẫn vào đúng hàm cũ,
-- gọi 10 tham số (route khi khách xuất HĐĐT) vào hàm này. service_role có EXECUTE trên _legacy /
-- prepare_stats_payment / purge nên hàm SECURITY DEFINER do service_role sở hữu gọi lại được.
--
-- KHÔNG đụng purge_unselected_quota_bills: bill có HĐĐT luôn được ép selected=true (và cron chỉ xuất
-- cho bill không ẩn), nên bill đã xuất hóa đơn không bao giờ rơi vào diện bị purge (selected=false).
BEGIN;

CREATE OR REPLACE FUNCTION public.complete_table_payment_atomic(
  p_table_id uuid, p_expected_order_ids uuid[], p_expected_amount numeric,
  p_payment_method text, p_account_id uuid, p_hide_stats boolean,
  p_staff_id uuid, p_staff_name text, p_transaction_code text,
  p_force_stats boolean   -- BẮT BUỘC (không default) để không nhập nhằng với hàm 9 tham số có sẵn
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE decision jsonb; settled jsonb;
  host_id uuid; vn_date date := (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  -- Không ép thống kê → hành xử y hệt hàm 9 tham số có sẵn.
  IF NOT p_force_stats THEN
    RETURN public.complete_table_payment_atomic(p_table_id, p_expected_order_ids, p_expected_amount,
      p_payment_method, p_account_id, p_hide_stats, p_staff_id, p_staff_name, p_transaction_code);
  END IF;

  -- Quota tắt → chốt thường, chỉ chắc chắn KHÔNG ẩn (để bill có HĐĐT luôn vào Thống kê).
  IF NOT COALESCE((SELECT enabled FROM public.stats_quota_config WHERE id), false) THEN
    RETURN public.complete_table_payment_atomic_legacy(p_table_id, p_expected_order_ids, p_expected_amount,
      p_payment_method, p_account_id, false, p_staff_id, p_staff_name, p_transaction_code);
  END IF;

  -- Quota bật + ép HĐĐT: luôn selected=true (không ẩn, không purge), bỏ qua quyết định quota/allocation.
  SELECT COALESCE(merged_with, id) INTO host_id FROM public.tables WHERE id = p_table_id;
  IF p_payment_method = 'transfer' THEN
    PERFORM id FROM public.tables WHERE id = host_id OR merged_with = host_id ORDER BY id FOR UPDATE;
  END IF;
  decision := jsonb_build_object('selected', true);

  PERFORM 1 FROM public.stats_daily_quotas WHERE date = vn_date FOR UPDATE;
  PERFORM set_config('app.stats_quota_settlement', 'on', true);
  settled := public.complete_table_payment_atomic_legacy(p_table_id, p_expected_order_ids, p_expected_amount,
    p_payment_method, p_account_id, false, p_staff_id, p_staff_name, p_transaction_code);
  IF NOT COALESCE((settled->>'success')::boolean, false) THEN
    PERFORM set_config('app.stats_quota_settlement', 'off', true);
    RETURN settled;
  END IF;

  UPDATE public.orders SET stats_quota_selected = true, is_hidden_from_stats = false
  WHERE id = ANY(p_expected_order_ids);
  PERFORM set_config('app.stats_quota_settlement', 'off', true);
  UPDATE public.stats_daily_quotas SET
    cash_amount = cash_amount + CASE WHEN p_payment_method = 'cash' THEN p_expected_amount ELSE 0 END,
    transfer_amount = transfer_amount + CASE WHEN p_payment_method = 'transfer' THEN p_expected_amount ELSE 0 END
  WHERE date = vn_date;
  DELETE FROM public.stats_bill_allocations WHERE table_id = host_id;
  RETURN settled || jsonb_build_object('selected_for_stats', true);
END $$;

REVOKE ALL ON FUNCTION public.complete_table_payment_atomic(uuid, uuid[], numeric, text, uuid, boolean, uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_table_payment_atomic(uuid, uuid[], numeric, text, uuid, boolean, uuid, text, text, boolean) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
