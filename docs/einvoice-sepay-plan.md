# Kế hoạch: Hóa đơn điện tử qua SePay (bản kế hoạch, chưa code)

Ngày viết: 2026-12-08. Trạng thái: **chỉ là kế hoạch**, chưa có dòng code nào.

## 1. Đã chốt với chủ quán

| Điểm | Chốt |
|---|---|
| Nhà cung cấp | SePay eInvoice API (tài khoản hóa đơn trên my.sepay.vn) |
| Loại hóa đơn | **Mẫu 2 – Hóa đơn bán hàng** (hộ kinh doanh). Mẫu này không có thuế suất: SePay tự bỏ qua `tax_rate` / `tax_amount` |
| Mỗi hóa đơn là | **Một lần thanh toán bàn** — gom mọi order cùng một lần thu (cùng nhóm bàn + cùng `paid_at`) thành **1 hóa đơn**, để không phí lượt. KHÔNG gộp order ở bước thanh toán (tránh tính sai "mua N tặng 1" / vòng xoay / voucher vốn theo từng bill). Thống kê vẫn hiện 2 bill, chỉ hóa đơn là gộp. `reference_code` theo **nhóm thanh toán** (không phải mỗi order). Chốt 2026-12-08 |
| Bill nào | **Mọi bill thuộc trong bảng order hiển thị trong thống kê** trong ngày (tiền mặt + chuyển khoản, mọi tài khoản nhận) |
| Khi nào | Máy tự chạy **mỗi giờ 1 lần từ 16:00 đến 23:00 (giờ VN), thêm 1 lần cuối 23:45** — mỗi lần quét các bill chưa xuất rồi xuất. (Sửa 2026-12-09, thay cho 2 đợt 23:00/02:00) |
| Phát hành | **Tự phát hành luôn** (`is_draft: false`), lỗi thì báo chủ |
| Môi trường | Làm và thử hết trên **sandbox** trước; production chỉ bật khi chủ có tài khoản hóa đơn được cơ quan thuế chấp nhận |

**Đã chốt thêm 2026-12-09:**
- **Đơn vị tính**: mọi dòng món ghi **"phần"**.
- **Người mua khách lẻ**: ghi placeholder tạm **"Khách lẻ"** (chờ kế toán cho chữ chuẩn rồi sửa trong `finance_settings.einvoice.buyer_name`); không gửi SĐT khách.
- **Voucher / giảm giá**: gửi thành **một dòng chiết khấu riêng** (line_type chiết khấu), giữ **tổng hóa đơn = số tiền thực thu** khớp Thống kê.
- **Migration dev**: **chủ tự áp** `einvoice_sepay.sql` trên máy host dev (AI không chạy được DDL trên dev), sau đó mới chạy thử `einvoice_run`.

Lưu ý ngày lập: SePay chỉ nhận **ngày lập = hôm nay**. Lịch chạy tới 23:45 nên gần như mọi bill trong ngày được xuất đúng ngày; bill thu sau 23:45 (hoặc khi máy/mạng hỏng suốt đêm) sẽ được quét ở đợt 16:00 hôm sau và mang ngày lập hôm sau.

## 2. Nguồn dữ liệu: `orders`
- Phải đọc từ `orders` / `order_items` vì ở đó lưu các order chuẩn nhất
- **lọc** theo Thống kê / `is_hidden_from_stats` / tài khoản ẩn.

## 3. Các phần cần làm

### 3.1 Migration `supabase/migrations/einvoice_sepay.sql`
Bảng `public.einvoice_jobs` (chỉ service_role, REVOKE anon/authenticated như các bảng `finance_*`):
- `order_id uuid PRIMARY KEY` (một bill = một hóa đơn, chặn xuất trùng)
- `reference_code text UNIQUE` = `bk-<order_id>` (khóa cố định, gửi lên SePay)
- `business_date`, `amount` (chụp lại lúc xếp hàng), `payment_method`
- `status`: `queued` → `submitted` → `issued` | `failed`
- `tracking_code`, `invoice_no`, `pdf_url`, `issued_date`, `error`, `attempts`, `next_check_at`, `created_at`, `updated_at`

Cài đặt không bí mật để trong `finance_settings` key `einvoice`: `enabled` (mặc định **false**), `start_date` (không xuất bill trước ngày này), `provider_account_id`, `template_code: "2"`, chữ ghi cho người mua.

### 3.2 `src/lib/sepayEinvoice.mjs` — gọi API SePay
- Host theo môi trường: sandbox `https://einvoice-api-sandbox.sepay.vn`, production `https://einvoice-api.sepay.vn`.
- `POST /v1/token` lấy token, giữ trong bộ nhớ tới khi hết hạn, một lần làm mới tại một thời điểm.
- `GET /v1/provider-accounts/{id}` lấy `invoice_series` **mỗi lần chạy** (không gõ cứng `C26…`, sang 2027 là `C27…`).
- `POST /v1/invoices/create`, `GET /v1/invoices/create/check/{tracking_code}`, `GET /v1/invoices/{reference_code}`, `GET /v1/usage`.
- Lỗi 4xx = lỗi dữ liệu, không thử lại; 5xx / timeout = thử lại theo lịch trong tài liệu "Xử lý lỗi".
- Biến môi trường (chủ tự điền vào `C:\Tool\SupabaseLocal\production.env`, không dán vào chat, không commit): `SEPAY_EINVOICE_ENV`, `SEPAY_EINVOICE_CLIENT_ID`, `SEPAY_EINVOICE_CLIENT_SECRET`. Thêm tên (không giá trị) vào `.env.example`.

### 3.3 `src/lib/einvoiceBuild.mjs` — dựng hóa đơn từ một dòng ledger (hàm thuần, dễ test)
- Mỗi món → một dòng `line_type: 1`, `quantity`, `unit_price`, `unit` mặc định "phần".
- Món tặng (`is_gift`, quà vòng quay) → `line_type: 2` (hàng khuyến mại), 0đ.
- `payment_method`: `cash` → `TM`, `transfer` → `CK`.
- `buyer`: khách lẻ ghi một dòng cố định (vd "Người mua không lấy hóa đơn" — **chủ hỏi kế toán chữ chuẩn**), không gửi SĐT khách.
- Kiểm tra: tổng các dòng phải bằng `amount` của ledger; lệch → không gửi, đánh `failed` với lý do.

### 3.4 Chạy tự động: thêm action `einvoice_run` vào [api/admin/finance/route.js](../src/app/api/admin/finance/route.js)
Theo đúng kiểu `daily_report`: header HMAC (`x-finance-report-key` với nhãn `einvoice-run`), chỉ gọi từ máy chủ.
Mỗi lần chạy:
1. Xếp hàng: `INSERT … ON CONFLICT (order_id) DO NOTHING` mọi dòng order có `business_date >= start_date` chưa có job.
2. Với từng job `queued`: ghi `submitted` + gửi tạo hóa đơn (cùng `reference_code`). Mất kết nối giữa chừng → lần sau **tra theo `reference_code` trước**, không tạo mới.
3. Hỏi trạng thái `tracking_code` (2–3 giây đầu, sau đó theo `retry.next_retry_at`) tới `Success` / `Failed`. Chưa xong trong lần chạy → để `next_check_at`, lần sau hỏi tiếp.
4. Xong: lưu số hóa đơn, link PDF.

Lịch: workflow mới `.github/workflows/einvoice-run.yml` trên runner tự host, chạy **mỗi giờ 16:00–23:00 VN + một lần 23:45 VN** — cron UTC `0 9-16 * * *` và `45 16 * * *`, chạy `scripts/einvoice-run.cjs` (giống `send-finance-report.cjs`). Mỗi lần quét các bill chưa xuất kể từ `start_date` rồi xuất. Job 30 phút sẵn có (`finance-daily-report`) gọi thêm bước 3 để hóa đơn còn treo không bị bỏ quên. Chú ý: GitHub cron tính theo UTC, không theo giờ máy runner.
Chú ý: cron GitHub có thể trễ vài phút, và đồng hồ máy quán từng chậm (xem deploy-runner clock skew) — giờ lấy theo máy chủ DB.

### 3.5 Báo lỗi và màn hình cho chủ
- Thêm một khối **Hóa đơn điện tử** trong Sổ thu chi → Hôm nay: số bill / số đã xuất / số lỗi của ngày, mỗi bill lỗi ghi lý do + nút "Xuất lại"; bill đã xuất có link PDF.
- Báo cáo Zalo hằng ngày thêm một dòng khi có hóa đơn lỗi hoặc còn bill chưa xuất sau đợt 02:00.
- Sau khi đã xuất mà bill bị sửa tiền (ledger đổi `amount`) → báo "hóa đơn lệch bill", **không tự** điều chỉnh / thay thế (việc đó làm trên my.sepay.vn hoặc phần sau).

## 4. Chưa làm ở bản đầu (ghi lại để quyết sau)
- Tiền thu ở trang **Mã QR** (`finance_manual_receipts`) — không phải bill bàn; hỏi kế toán có cần xuất không.
- ~~Bàn gộp: gom theo nhóm thanh toán~~ → **đã chốt hướng gom (xem mục 1)**: 1 lần thanh toán = 1 hóa đơn, gom order cùng `paid_at` + nhóm bàn, không đụng bước thanh toán.
- Khách công ty xin hóa đơn có MST riêng.
- Hóa đơn điều chỉnh / thay thế.

## 5. Thử nghiệm
- Test tự động (`node --test`): dựng hóa đơn (món thường, món tặng, TM/CK, tổng lệch bị chặn); xếp hàng hai lần chỉ ra một job; gửi lại sau timeout dùng cùng `reference_code`; tracking `Failed` → `failed` + báo lỗi; HMAC sai bị từ chối; `enabled=false` không gửi gì.
- Sandbox: `sepay login` (đã xong), tài khoản sandbox Mắt Bão mẫu 2 `C26TSE` có sẵn; chạy `einvoice_run` trên DEV với vài bill thử, xem hóa đơn trên my.sepay.vn (Test mode).

## 6. Bật chạy thật
1. Chủ hoàn tất tài khoản hóa đơn production trên my.sepay.vn (được cơ quan thuế chấp nhận), mua đủ lượt (~số bill/tháng).
2. Kế toán xác nhận: mẫu 2, chữ ghi người mua khách lẻ, MST hộ kinh doanh (điền luôn vào mẫu S2a-HKD đang để trống).
3. Chủ tự điền 3 biến môi trường vào `production.env`.
4. Áp migration, đặt `start_date` = ngày bắt đầu, bật `enabled`.
5. Theo dõi đêm đầu: đợt 23:00 và 02:00, đối chiếu số hóa đơn với số bill trong Sổ thu chi.
