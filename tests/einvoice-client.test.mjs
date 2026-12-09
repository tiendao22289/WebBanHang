import test from 'node:test';
import assert from 'node:assert/strict';
import { einvoiceConfigFromEnv, pickInvoiceSeries, createSepayEinvoiceClient, EinvoiceApiError } from '../src/lib/sepayEinvoice.mjs';

const YY = String(new Date().getFullYear()).slice(-2);
const SERIES = `C${YY}TSE`;

test('env mặc định là sandbox', () => {
  const c = einvoiceConfigFromEnv({});
  assert.equal(c.envName, 'sandbox');
  assert.match(c.host, /sandbox/);
});

test('env production đổi host', () => {
  const c = einvoiceConfigFromEnv({ SEPAY_EINVOICE_ENV: 'production', SEPAY_EINVOICE_CLIENT_ID: 'a', SEPAY_EINVOICE_CLIENT_SECRET: 'b' });
  assert.equal(c.host, 'https://einvoice-api.sepay.vn');
});

test('pickInvoiceSeries: ngay trên data', () => {
  assert.equal(pickInvoiceSeries({ invoice_series: SERIES }), SERIES);
});

test('pickInvoiceSeries: trong mảng templates, ưu tiên khớp template_code', () => {
  const data = { templates: [
    { template_code: '1', invoice_series: `C${YY}AAA` },
    { template_code: '2', invoice_series: SERIES },
  ] };
  assert.equal(pickInvoiceSeries(data, '2'), SERIES);
});

test('pickInvoiceSeries: quét sâu tìm chuỗi C{YY}', () => {
  const data = { account: { config: { symbol_of_the_year: SERIES } } };
  assert.equal(pickInvoiceSeries(data), SERIES);
});

test('pickInvoiceSeries: không có series khớp năm → ném lỗi', () => {
  assert.throws(() => pickInvoiceSeries({ invoice_series: 'C99XXX' }), EinvoiceApiError);
});

test('tạo client không có credential → ném lỗi NO_CREDENTIALS', () => {
  assert.throws(() => createSepayEinvoiceClient({ host: 'https://x', clientId: '', clientSecret: '' }), /NO_CREDENTIALS|Thiếu/);
});

test('tạo client có credential → có đủ method', () => {
  const c = createSepayEinvoiceClient({ host: 'https://einvoice-api-sandbox.sepay.vn', clientId: 'a', clientSecret: 'b', envName: 'sandbox' });
  for (const m of ['getToken', 'getProviderAccount', 'getInvoiceSeries', 'createInvoice', 'checkCreate', 'getInvoice', 'getUsage']) {
    assert.equal(typeof c[m], 'function', m);
  }
});
