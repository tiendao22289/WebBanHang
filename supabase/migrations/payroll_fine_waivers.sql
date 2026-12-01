-- Khoản phạt chủ quán sửa về 0đ = MIỄN PHẠT (vẫn giữ lỗi để đối chiếu, không trừ tiền).
-- Khác khoản 0đ "chưa định tiền" (nhân viên tự ghi lỗi khác / chủ ghi lỗi, tiền định sau): khoản đó còn chờ chủ định tiền.
-- Sửa lại số tiền > 0 thì bỏ dòng ở đây. Chỉ máy chủ (service role) đọc / ghi. Chạy lại được nhiều lần.
CREATE TABLE IF NOT EXISTS public.payroll_fine_waivers (
  violation_id uuid PRIMARY KEY,
  staff_id uuid,
  waived_by text,
  waived_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.payroll_fine_waivers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payroll_fine_waivers FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payroll_fine_waivers TO service_role;
