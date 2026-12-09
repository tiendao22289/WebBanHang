import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEinvoicePayload, EinvoiceBuildError } from '../src/lib/einvoiceBuild.mjs';

const CONFIG = { template_code: '2', unit: 'phần', buyer_name: 'Khách lẻ', provider_account_id: 'acc-uuid' };
const SERIES = 'C26TSE';
const DATE = '2026-12-09 23:00:00';

function build(order, items, config = CONFIG) {
  return buildEinvoicePayload({ order, items, config, invoiceSeries: SERIES, issuedDate: DATE });
}

test('món thường: dựng đúng dòng, tổng khớp, tiền mặt → TM', () => {
  const { payload, amount, referenceCode } = build(
    { id: 'o1', payment_method: 'cash', amount: 46000 },
    [
      { item_name: 'Coca', quantity: 2, unit_price: 13000 },
      { item_name: 'Bia tiger', quantity: 1, unit_price: 20000 },
    ],
  );
  assert.equal(amount, 46000);
  assert.equal(referenceCode, 'bk-o1');
  assert.equal(payload.template_code, '2');
  assert.equal(payload.invoice_series, 'C26TSE');
  assert.equal(payload.payment_method, 'TM');
  assert.equal(payload.is_draft, false);
  assert.equal(payload.total_amount, 46000);
  assert.deepEqual(payload.buyer, { type: 'personal', name: 'Khách lẻ' });
  assert.equal(payload.items.length, 2);
  assert.deepEqual(payload.items[0], { line_number: 1, line_type: 1, item_code: 'SP1', item_name: 'Coca', unit: 'phần', quantity: 2, unit_price: 13000 });
});

test('chuyển khoản → CK', () => {
  const { payload } = build({ id: 'o2', payment_method: 'transfer', amount: 13000 }, [{ item_name: 'Coca', quantity: 1, unit_price: 13000 }]);
  assert.equal(payload.payment_method, 'CK');
});

test('món tặng (is_gift) → line_type 2, 0đ, không vào tổng', () => {
  const { payload, amount } = build(
    { id: 'o3', payment_method: 'cash', amount: 20000 },
    [
      { item_name: 'Bia tiger', quantity: 1, unit_price: 20000 },
      { item_name: 'Trà đá tặng', quantity: 1, unit_price: 3000, is_gift: true },
    ],
  );
  assert.equal(amount, 20000);
  const gift = payload.items.find(l => l.line_type === 2);
  assert.ok(gift, 'có dòng khuyến mại');
  assert.equal(gift.unit_price, 0);
});

test('món giá 0 (không đánh dấu tặng) vẫn thành line_type 2', () => {
  const { payload } = build(
    { id: 'o3b', payment_method: 'cash', amount: 20000 },
    [
      { item_name: 'Bia tiger', quantity: 1, unit_price: 20000 },
      { item_name: 'Khăn lạnh', quantity: 1, unit_price: 0 },
    ],
  );
  assert.equal(payload.items.filter(l => l.line_type === 2).length, 1);
});

test('voucher/giảm giá (dòng âm) → chiết khấu line_type 3, tổng = tiền thực thu', () => {
  const { payload, amount } = build(
    { id: 'o4', payment_method: 'cash', amount: 45000 },
    [
      { item_name: 'Lẩu', quantity: 1, unit_price: 50000 },
      { item_name: 'Voucher GIAM5K', quantity: 1, unit_price: -5000 },
    ],
  );
  assert.equal(amount, 45000);
  assert.equal(payload.total_amount, 45000);
  const ck = payload.items.find(l => l.line_type === 3);
  assert.ok(ck, 'có dòng chiết khấu');
  assert.equal(ck.before_discount_and_tax_amount, 5000);
  assert.equal(ck.item_name, 'Voucher GIAM5K');
});

test('tổng các dòng không khớp số tiền bill → ném lỗi', () => {
  assert.throws(
    () => build({ id: 'o5', payment_method: 'cash', amount: 99999 }, [{ item_name: 'Coca', quantity: 1, unit_price: 13000 }]),
    EinvoiceBuildError,
  );
});

test('không có dòng tính tiền (chỉ món tặng) → ném lỗi', () => {
  assert.throws(
    () => build({ id: 'o6', payment_method: 'cash', amount: 0 }, [{ item_name: 'Trà đá', quantity: 1, unit_price: 0, is_gift: true }]),
    EinvoiceBuildError,
  );
});

test('thiếu provider_account_id trong cài đặt → ném lỗi', () => {
  assert.throws(
    () => build({ id: 'o7', payment_method: 'cash', amount: 13000 }, [{ item_name: 'Coca', quantity: 1, unit_price: 13000 }], { template_code: '2', unit: 'phần', buyer_name: 'Khách lẻ' }),
    EinvoiceBuildError,
  );
});

test('payment_method lạ → ném lỗi', () => {
  assert.throws(
    () => build({ id: 'o8', payment_method: 'points', amount: 13000 }, [{ item_name: 'Coca', quantity: 1, unit_price: 13000 }]),
    EinvoiceBuildError,
  );
});

test('reference_code luôn là bk-<order_id>', () => {
  const { referenceCode, payload } = build({ id: 'abc-123', payment_method: 'cash', amount: 10000 }, [{ item_name: 'X', quantity: 1, unit_price: 10000 }]);
  assert.equal(referenceCode, 'bk-abc-123');
  assert.equal(payload.reference_code, 'bk-abc-123');
});
