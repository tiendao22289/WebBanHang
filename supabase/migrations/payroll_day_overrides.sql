-- Giờ chủ quán gõ cho từng ngày làm của một người (Bảng lương → Giờ làm / Tăng ca): thay giờ trong ca và / hoặc số phút
-- tăng ca máy tính từ giờ quét. NULL = theo giờ quét. extra_min = 0: không tính tăng ca ngày đó. Giờ quét thật vẫn giữ ở
-- attendance_sessions để đối chiếu. Chỉ máy chủ (service role) đọc / ghi. Chạy lại được nhiều lần.
CREATE TABLE IF NOT EXISTS public.payroll_day_overrides (
  staff_id uuid NOT NULL,
  day date NOT NULL,
  in_shift_min integer CHECK (in_shift_min IS NULL OR (in_shift_min >= 0 AND in_shift_min <= 1440)),
  extra_min integer CHECK (extra_min IS NULL OR (extra_min >= 0 AND extra_min <= 1440)),
  note text,
  set_by text,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, day)
);
ALTER TABLE public.payroll_day_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payroll_day_overrides FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payroll_day_overrides TO service_role;
