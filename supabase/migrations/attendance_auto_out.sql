-- Người chủ quán cho "không cần bấm ra ca": máy tự chốt ra ca lúc hết ca của ngày đó (nhật ký ghi "Máy tự chốt ra ca"),
-- không tính là quên ra ca. Không có dòng = phải bấm ra ca như cũ. Chỉ máy chủ (service role) đọc / ghi. Chạy lại được nhiều lần.
CREATE TABLE IF NOT EXISTS public.attendance_auto_out (
  staff_id uuid PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true,
  set_by text,
  set_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.attendance_auto_out ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_auto_out FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.attendance_auto_out TO service_role;
