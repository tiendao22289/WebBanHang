// Dựng payload hóa đơn điện tử (SePay eInvoice) từ một bill trong bảng orders.
// Hàm thuần, không gọi mạng — dễ test. Gọi API ở src/lib/sepayEinvoice.mjs.
//
// Mẫu 2 (hóa đơn bán hàng): SePay tự bỏ qua tax_rate / tax_amount, nên không gửi thuế.
// total_amount gửi cứng = số tiền thực thu (số nguyên); SePay dùng đúng giá trị này,
// không đối chiếu lại với các dòng — nên ta vẫn tự kiểm tra tổng dòng khớp tiền bill.

/** Lỗi dữ liệu khi dựng hóa đơn: 4xx của mình, không gửi lên SePay, đánh job 'failed'. */
export class EinvoiceBuildError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EinvoiceBuildError';
  }
}

// cash → TM (tiền mặt), transfer → CK (chuyển khoản).
const PAYMENT_METHOD = { cash: 'TM', transfer: 'CK' };

function cleanName(raw) {
  const s = String(raw == null ? '' : raw).trim();
  return s || 'Món';
}

// Provider (Mắt Bão) bắt buộc item_code cho line_type 1|2. Dùng mã sẵn có nếu có,
// không thì mã theo thứ tự dòng: SP1, SP2… (đủ để qua kiểm tra, không cần toàn cục).
function itemCode(it, lineNo) {
  const given = it && (it.item_code || it.sku);
  return given ? String(given) : `SP${lineNo}`;
}

/**
 * Dựng body cho POST /v1/invoices/create.
 *
 * @param {object}   a
 * @param {object}   a.order         { id, payment_method:'cash'|'transfer', amount } — amount = số tiền thực thu.
 * @param {object[]} a.items         order_items: { item_name, quantity, unit_price, is_gift }.
 *                                   unit_price < 0 = dòng giảm giá/voucher; is_gift hoặc giá 0 = món tặng.
 * @param {object}   a.config        finance_settings.einvoice: { template_code, unit, buyer_name, provider_account_id }.
 * @param {string}   a.invoiceSeries Ký hiệu lấy từ API chi tiết tài khoản (vd 'C26TSE') — phải khớp năm.
 * @param {string}   a.issuedDate    'YYYY-MM-DD HH:mm:ss' (giờ VN, = hôm nay).
 * @param {string}   [a.currency]    Mặc định 'VND'.
 * @param {boolean}  [a.isDraft]     true = xuất nháp (xem trước, không phát hành, không tính hạn ngạch,
 *                                   không gửi thuế, xóa được). Mặc định false = phát hành thật.
 * @param {object}   [a.buyer]       Người mua theo yêu cầu khách (einvoice_buyers): { type:'personal'|'company',
 *                                   name, legal_name, tax_code, address, email, phone }. Thiếu → dùng buyer_name mặc định.
 * @returns {{ payload: object, amount: number, referenceCode: string }}
 * @throws {EinvoiceBuildError} khi thiếu dữ liệu hoặc tổng các dòng không khớp tiền bill.
 */
export function buildEinvoicePayload({ order, items, config, invoiceSeries, issuedDate, currency = 'VND', isDraft = false, buyer = null }) {
  if (!order || !order.id) throw new EinvoiceBuildError('Thiếu order.id');
  if (!invoiceSeries) throw new EinvoiceBuildError('Thiếu invoice_series (ký hiệu hóa đơn)');
  if (!issuedDate) throw new EinvoiceBuildError('Thiếu issued_date (ngày lập)');

  const templateCode = String((config && config.template_code) || '2');
  const unit = (config && config.unit) || 'phần';
  const buyerName = (config && config.buyer_name) || 'Khách lẻ';
  const providerAccountId = config && config.provider_account_id;
  if (!providerAccountId) throw new EinvoiceBuildError('Thiếu provider_account_id trong cài đặt einvoice');

  const paymentMethod = PAYMENT_METHOD[order.payment_method];
  if (!paymentMethod) {
    throw new EinvoiceBuildError(`payment_method không hợp lệ: ${order.payment_method} (chỉ cash/transfer)`);
  }

  const lines = [];
  let base = 0;       // tiền hàng (dòng tính tiền, line_type 1)
  let discount = 0;   // tiền giảm (voucher, line_type 3)
  let lineNo = 0;

  for (const it of items || []) {
    const qty = Number(it.quantity) || 0;
    const price = Number(it.unit_price);
    if (qty <= 0 || !Number.isFinite(price)) continue; // bỏ dòng rỗng/hỏng

    const name = cleanName(it.item_name);
    if (price < 0) {
      // Giảm giá / voucher → chiết khấu thương mại (line_type 3).
      const amt = Math.round(-price * qty);
      if (amt <= 0) continue;
      discount += amt;
      lines.push({ line_number: ++lineNo, line_type: 3, item_name: name, before_discount_and_tax_amount: amt });
    } else if (it.is_gift || price === 0) {
      // Món tặng / khuyến mại → line_type 2, 0đ (không tính vào tổng).
      const no = ++lineNo;
      lines.push({ line_number: no, line_type: 2, item_code: itemCode(it, no), item_name: name, unit, quantity: qty, unit_price: 0 });
    } else {
      // Hàng bình thường → line_type 1.
      base += Math.round(price * qty);
      const no = ++lineNo;
      lines.push({ line_number: no, line_type: 1, item_code: itemCode(it, no), item_name: name, unit, quantity: qty, unit_price: Math.round(price) });
    }
  }

  if (!lines.some(l => l.line_type === 1)) {
    throw new EinvoiceBuildError('Hóa đơn không có dòng hàng tính tiền');
  }

  const net = base - discount;
  const expected = Math.round(Number(order.amount));
  if (!Number.isFinite(expected) || expected <= 0) {
    throw new EinvoiceBuildError('Số tiền bill không hợp lệ');
  }
  if (net !== expected) {
    throw new EinvoiceBuildError(`Tổng các dòng (${net}đ) không khớp số tiền bill (${expected}đ)`);
  }

  const payload = {
    template_code: templateCode,
    invoice_series: invoiceSeries,
    issued_date: issuedDate,
    currency,
    provider_account_id: providerAccountId,
    reference_code: `bk-${order.id}`,
    payment_method: paymentMethod,
    is_draft: isDraft === true,
    buyer: buildBuyer(buyer, buyerName),
    items: lines,
    total_amount: net, // số nguyên, = tiền thực thu
  };

  return { payload, amount: net, referenceCode: payload.reference_code };
}

/**
 * Dựng object buyer gửi SePay từ thông tin khách nhập (einvoice_buyers).
 * Thiếu / trống → cá nhân "Khách lẻ" (fallbackName) như cũ. Chỉ gửi field có giá trị.
 * Công ty: name = tên đơn vị, kèm legal_name + tax_code + address nếu có.
 */
function buildBuyer(b, fallbackName) {
  const trim = (v) => (v == null ? '' : String(v).trim());
  if (!b || (!trim(b.name) && !trim(b.legal_name))) {
    return { type: 'personal', name: fallbackName };
  }
  const type = b.type === 'company' ? 'company' : 'personal';
  const out = { type, name: trim(b.name) || trim(b.legal_name) || fallbackName };
  if (type === 'company') {
    const legal = trim(b.legal_name) || trim(b.name);
    if (legal) out.legal_name = legal;
  }
  for (const key of ['tax_code', 'address', 'email', 'phone']) {
    const v = trim(b[key]);
    if (v) out[key] = v;
  }
  return out;
}
