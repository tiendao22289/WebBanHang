-- Cho phép đợt chốt HĐĐT 02:00 (rollover) dời created_at/paid_at của đơn đã chốt thống kê
-- sang ngày mới, để đơn trả sát nửa đêm (23:55/59) lọt qua đợt 23:50 không bị lệch ngày
-- khi SePay xuất hóa đơn (SePay lấy ngày hiện tại làm ngày lập). Chỉ MÁY CHỦ (trusted_db_caller)
-- được dời — web/khách vẫn bị cấm. Các cột tiền/trạng thái/ẩn/selected vẫn khoá kể cả máy chủ.
-- Không đụng tới accounting quota (chấp nhận lệch nhỏ vài đơn sót cuối đêm).
BEGIN;

CREATE OR REPLACE FUNCTION public.protect_stats_quota_receipt()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.stats_quota_selected = true THEN RAISE EXCEPTION 'Bill thong ke da chot khong duoc xoa'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.stats_quota_selected = true AND (
    NEW.id IS DISTINCT FROM OLD.id OR NEW.status IS DISTINCT FROM OLD.status
    OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
    OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
    -- created_at/paid_at: máy chủ tin cậy được dời (rollover HĐĐT qua nửa đêm); web/khách vẫn cấm.
    OR ((NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.paid_at IS DISTINCT FROM OLD.paid_at)
        AND NOT public.trusted_db_caller())
    OR NEW.is_hidden_from_stats IS DISTINCT FROM OLD.is_hidden_from_stats
    OR NEW.stats_quota_selected IS DISTINCT FROM OLD.stats_quota_selected
  ) THEN RAISE EXCEPTION 'Bill thong ke da chot khong duoc sua'; END IF;
  IF NEW.stats_quota_selected IS DISTINCT FROM OLD.stats_quota_selected
    AND current_setting('app.stats_quota_settlement', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Chi giao dich thanh toan duoc quyet dinh bill thong ke';
  END IF;
  RETURN NEW;
END $function$;

COMMIT;
