-- ============================================================
--  Hóa đơn điện tử qua SePay — bảng hàng đợi + cài đặt
--
--  Chủ áp file này trên máy host (dev trước, prod sau). AI không
--  chạy được DDL trên dev. Chạy lại nhiều lần an toàn (IF NOT EXISTS /
--  CREATE OR REPLACE / ON CONFLICT DO NOTHING).
--
--  Một bill = một hóa đơn: einvoice_jobs.order_id là khóa chính nên
--  không thể xếp hàng / xuất trùng một order. reference_code (bk-<order_id>)
--  là khóa cố định gửi lên SePay để tra lại thay vì tạo mới sau khi mất kết nối.
--
--  Bảng chỉ service_role đọc/ghi (REVOKE anon/authenticated như finance_*).
-- ============================================================

CREATE TABLE IF NOT EXISTS public.einvoice_jobs (
  order_id        uuid PRIMARY KEY,
  reference_code  text NOT NULL UNIQUE,            -- 'bk-<order_id>', khóa gửi SePay
  business_date   date NOT NULL,                   -- ngày doanh thu (giờ VN) — chụp lúc xếp hàng
  amount          numeric NOT NULL,                -- số tiền thực thu — chụp lúc xếp hàng
  payment_method  text NOT NULL,                   -- 'cash' | 'transfer' (map TM/CK khi dựng)
  status          text NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'submitted', 'issued', 'failed')),
  tracking_code   text,                            -- SePay trả khi tạo (để poll trạng thái)
  invoice_no      text,                            -- số hóa đơn sau khi phát hành
  pdf_url         text,                            -- link PDF
  issued_date     date,                            -- ngày lập hóa đơn
  error           text,                            -- lý do khi status='failed'
  attempts        integer NOT NULL DEFAULT 0,      -- số lần đã thử tạo/phát hành
  next_check_at   timestamptz,                     -- lần poll kế tiếp (NULL = poll ngay)
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Lấy việc cho mỗi đợt chạy: job chưa xong, tới hạn poll.
CREATE INDEX IF NOT EXISTS einvoice_jobs_status_check
  ON public.einvoice_jobs (status, next_check_at);
CREATE INDEX IF NOT EXISTS einvoice_jobs_business_date
  ON public.einvoice_jobs (business_date);

-- updated_at tự cập nhật mỗi lần sửa.
CREATE OR REPLACE FUNCTION public.einvoice_jobs_touch()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS einvoice_jobs_touch ON public.einvoice_jobs;
CREATE TRIGGER einvoice_jobs_touch BEFORE UPDATE ON public.einvoice_jobs
FOR EACH ROW EXECUTE FUNCTION public.einvoice_jobs_touch();

-- Chỉ máy chủ (service_role) được đọc/ghi.
ALTER TABLE public.einvoice_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.einvoice_jobs FROM anon, authenticated;
GRANT ALL ON public.einvoice_jobs TO service_role;
REVOKE ALL ON FUNCTION public.einvoice_jobs_touch() FROM PUBLIC, anon, authenticated;

-- Cài đặt (không bí mật) để trong finance_settings key 'einvoice'.
-- Biến bí mật (SEPAY_EINVOICE_CLIENT_ID / _SECRET / _ENV) nằm trong file env của máy chủ.
-- ON CONFLICT DO NOTHING: không ghi đè nếu chủ đã chỉnh.
INSERT INTO public.finance_settings (key, value)
VALUES ('einvoice', jsonb_build_object(
  'enabled',             false,      -- tắt mặc định; bật khi sẵn sàng
  'start_date',          null,       -- không xuất bill trước ngày này (YYYY-MM-DD)
  'provider_account_id', null,       -- id tài khoản hóa đơn trên SePay
  'template_code',       '2',        -- Mẫu 2 – hóa đơn bán hàng (không thuế suất)
  'unit',                'phần',     -- đơn vị tính mặc định mỗi dòng món
  'buyer_name',          'Khách lẻ'  -- placeholder người mua (chờ kế toán cho chữ chuẩn)
))
ON CONFLICT (key) DO NOTHING;

-- ============================================================
--  Thông tin người mua theo yêu cầu khách (xuất hóa đơn ngay lúc đóng bàn).
--  Một đơn = một người mua (order_id là khóa chính). Nhân viên nhập ở modal
--  thanh toán; cả đợt chạy tay (xuất ngay) lẫn cron đều đọc bảng này để dựng
--  buyer thay cho "Khách lẻ". Để trống = dùng mặc định. Chỉ service_role.
-- ============================================================
CREATE TABLE IF NOT EXISTS public.einvoice_buyers (
  order_id    uuid PRIMARY KEY,
  type        text NOT NULL DEFAULT 'personal'
              CHECK (type IN ('personal', 'company')),
  name        text,            -- cá nhân: họ tên; công ty: tên đơn vị
  legal_name  text,            -- tên pháp lý (công ty)
  tax_code    text,            -- mã số thuế (bắt buộc với công ty)
  address     text,
  email       text,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.einvoice_buyers_touch()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS einvoice_buyers_touch ON public.einvoice_buyers;
CREATE TRIGGER einvoice_buyers_touch BEFORE UPDATE ON public.einvoice_buyers
FOR EACH ROW EXECUTE FUNCTION public.einvoice_buyers_touch();

ALTER TABLE public.einvoice_buyers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.einvoice_buyers FROM anon, authenticated;
GRANT ALL ON public.einvoice_buyers TO service_role;
REVOKE ALL ON FUNCTION public.einvoice_buyers_touch() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
