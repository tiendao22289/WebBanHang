-- Số hiệu hóa đơn điện tử đã xuất, lưu thẳng trên đơn để trang Thống kê (/admin/stats)
-- hiện nhanh (dấu tích + ký hiệu). Dạng đầy đủ gồm cả ký hiệu: "2C26TSE-100185"
-- (document_type + invoice_series + "-" + invoice_number). NULL = chưa xuất.
-- einvoice_jobs vẫn là nơi xử lý/queue/poll/retry; cột này chỉ là bản sao để đọc nhanh,
-- được ghi ngay khi SePay trả xuất thành công (có đủ ký hiệu trong phản hồi).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS einvoice_no text;
