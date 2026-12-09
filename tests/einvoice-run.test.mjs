import test from 'node:test';
import assert from 'node:assert/strict';
import { runEinvoiceOnce, issueOneNow, vnIssuedDate, fullInvoiceNo } from '../src/lib/einvoiceRun.mjs';
import { buildEinvoicePayload } from '../src/lib/einvoiceBuild.mjs';
import { makeCliTransport } from '../src/lib/einvoiceTransport.mjs';
import { EinvoiceApiError } from '../src/lib/sepayEinvoice.mjs';

const CONFIG = { enabled: true, provider_account_id: 'acc', template_code: '2', unit: 'phần', buyer_name: 'Khách lẻ', start_date: null };

function makeDb({ orders = [], jobs = [] }) {
  const map = new Map(jobs.map((j) => [j.order_id, { attempts: 0, next_check_at: null, ...j }]));
  const einv = new Map(); // order_id → einvoice_no ghi lên orders
  const buyers = new Map(); // order_id → người mua đã lưu (einvoice_buyers)
  return {
    map,
    einv,
    buyers,
    async getJob(id) { return map.get(id) || null; },
    async getBuyer(id) { return buyers.get(id) || null; },
    async upsertBuyer(id, b) { buyers.set(id, { ...b }); },
    async listOrdersToQueue({ paidBefore = null } = {}) {
      return orders.filter((o) => {
        if (map.has(o.id)) return false;
        if (paidBefore) {
          if (!o.paid_at) return false; // đợt thường bỏ qua đơn chưa có giờ thanh toán
          if (new Date(o.paid_at).getTime() > new Date(paidBefore).getTime()) return false;
        }
        return true;
      });
    },
    async insertJob(j) { if (map.has(j.order_id)) throw new Error('dup'); map.set(j.order_id, { ...j, status: 'queued', attempts: 0, next_check_at: null }); },
    async listActiveJobs() { return [...map.values()].filter((j) => j.status === 'queued' || j.status === 'submitted'); },
    async getOrderForInvoice(id) {
      const o = orders.find((x) => x.id === id);
      return o ? { order: { id: o.id, payment_method: o.payment_method, amount: o.amount }, items: o.items } : null;
    },
    async updateJob(id, patch) { Object.assign(map.get(id), patch); },
    async markOrderIssued(id, no) { einv.set(id, no); },
    async rolloverStragglers({ dayStartIso, newStamp }) {
      let moved = 0;
      for (const o of orders) {
        if (map.has(o.id)) continue; // đã có job
        if (o.created_at && new Date(o.created_at).getTime() >= new Date(dayStartIso).getTime()) continue; // đã thuộc ngày mới
        o.created_at = newStamp; o.paid_at = newStamp; moved++;
      }
      return { moved };
    },
  };
}

const okTransport = (over = {}) => ({
  getInvoiceSeries: async () => 'C26TSE',
  createInvoice: async () => ({ trackingCode: 'trk-1' }),
  checkCreate: async () => ({ status: 'Success', invoice: { invoice_number: '100184', invoice_series: 'C26TSE', document_type: 2, pdf_url: 'http://pdf', issued_date: '2026-12-09' }, retry: null }),
  ...over,
});

const ORDER = (over = {}) => ({ id: 'o1', payment_method: 'cash', amount: 13000, business_date: '2026-12-09', paid_at: '2020-01-01T00:00:00.000Z', items: [{ item_name: 'Coca', quantity: 1, unit_price: 13000 }], ...over });

test('tắt (enabled=false) → không làm gì', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: { ...CONFIG, enabled: false } });
  assert.equal(r.skipped, 'disabled');
  assert.equal(db.map.size, 0);
});

test('thiếu provider_account_id → skip', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: { ...CONFIG, provider_account_id: null } });
  assert.equal(r.skipped, 'no_provider_account');
});

test('xếp hàng + gửi: job thành submitted có tracking', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: CONFIG });
  assert.equal(r.queued, 1);
  assert.equal(r.submitted, 1);
  const job = db.map.get('o1');
  assert.equal(job.status, 'submitted');
  assert.equal(job.tracking_code, 'trk-1');
  assert.equal(job.reference_code, 'bk-o1');
  assert.equal(job.attempts, 1);
});

test('draft_mode=true → payload is_draft=true (xuất nháp để test)', async () => {
  const db = makeDb({ orders: [ORDER()] });
  let seen = null;
  const t = okTransport({ createInvoice: async (payload) => { seen = payload; return { trackingCode: 'trk-1' }; } });
  await runEinvoiceOnce({ db, transport: t, config: { ...CONFIG, draft_mode: true } });
  assert.equal(seen.is_draft, true);
});

test('không có draft_mode (mặc định) → payload is_draft=false (xuất thật)', async () => {
  const db = makeDb({ orders: [ORDER()] });
  let seen = null;
  const t = okTransport({ createInvoice: async (payload) => { seen = payload; return { trackingCode: 'trk-1' }; } });
  await runEinvoiceOnce({ db, transport: t, config: CONFIG });
  assert.equal(seen.is_draft, false);
});

test('poll Success → issued, lưu số HĐ + pdf', async () => {
  const db = makeDb({ orders: [ORDER()], jobs: [{ order_id: 'o1', reference_code: 'bk-o1', status: 'submitted', tracking_code: 'trk-1', attempts: 1 }] });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: CONFIG });
  assert.equal(r.issued, 1);
  const job = db.map.get('o1');
  assert.equal(job.status, 'issued');
  assert.equal(job.invoice_no, '100184');
  assert.equal(job.pdf_url, 'http://pdf');
  assert.equal(job.next_check_at, null);
  // Số hiệu đầy đủ (ký hiệu + số) được chép lên orders cho trang Thống kê.
  assert.equal(db.einv.get('o1'), '2C26TSE-100184');
});

test('đệm 5 phút: chỉ xếp hàng đơn đã thanh toán ≥ 5 phút trước', async () => {
  const now = new Date('2026-12-09T13:56:00Z'); // 20:56 VN → mốc chặn 20:51 VN
  const db = makeDb({ orders: [
    ORDER({ id: 'old', paid_at: '2026-12-09T13:50:00Z' }), // 20:50 VN, 6 phút trước → lấy
    ORDER({ id: 'new', paid_at: '2026-12-09T13:55:00Z' }), // 20:55 VN, 1 phút trước → chưa lấy
  ] });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: CONFIG, now });
  assert.ok(db.map.has('old'), 'đơn 20:50 phải được xếp hàng');
  assert.ok(!db.map.has('new'), 'đơn 20:55 chưa đủ 5 phút, không được xếp hàng');
  assert.equal(r.queued, 1);
});

test('đợt cuối ngày (final): quét hết, kể cả đơn mới trả và đơn chưa có paid_at', async () => {
  const now = new Date('2026-12-09T16:45:00Z'); // 23:45 VN
  const db = makeDb({ orders: [
    ORDER({ id: 'recent', paid_at: '2026-12-09T16:44:00Z' }), // mới 1 phút
    ORDER({ id: 'nopaid', paid_at: null }),                   // không có giờ thanh toán
  ] });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: CONFIG, now, final: true });
  assert.ok(db.map.has('recent'), 'đợt cuối bỏ đệm 5 phút');
  assert.ok(db.map.has('nopaid'), 'đợt cuối quét cả đơn chưa có paid_at');
  assert.equal(r.queued, 2);
});

test('rollover (chốt 2h sáng): dời đơn sót ngày cũ → 00:05 ngày mới rồi xuất', async () => {
  const now = new Date('2026-12-09T19:00:00Z'); // 02:00 VN ngày 2026-12-10
  const late = ORDER({ id: 'late', created_at: '2026-12-09T16:30:00Z', paid_at: '2026-12-09T18:30:00Z' }); // tạo 23:30 ngày 09
  const fresh = ORDER({ id: 'fresh', created_at: '2026-12-09T17:30:00Z', paid_at: '2026-12-09T17:40:00Z' }); // 00:30 VN ngày 10 (đã là ngày mới)
  const db = makeDb({ orders: [late, fresh] });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: CONFIG, now, rollover: true });
  assert.equal(r.rolled, 1, 'chỉ dời đơn tạo trước đầu ngày mới');
  assert.equal(late.created_at, '2026-12-10T00:05:00+07:00', 'đơn sót: created_at dời sang 00:05 ngày mới');
  assert.equal(late.paid_at, '2026-12-10T00:05:00+07:00', 'đơn sót: paid_at dời sang 00:05 ngày mới');
  assert.equal(fresh.created_at, '2026-12-09T17:30:00Z', 'đơn đã thuộc ngày mới: không dời');
  // Xuất hết (rollover = quét hết): cả đơn dời lẫn đơn ngày mới đều được xếp hàng + gửi.
  assert.equal(r.queued, 2);
  assert.equal(r.submitted, 2);
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('song song: 20 đơn queued đều gửi, đếm đúng', async () => {
  const orders = Array.from({ length: 20 }, (_, i) => ORDER({ id: `o${i}` }));
  const db = makeDb({ orders });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: CONFIG, concurrency: 8 });
  assert.equal(r.queued, 20);
  assert.equal(r.submitted, 20);
  assert.equal([...db.map.values()].filter((j) => j.status === 'submitted').length, 20);
});

test('song song: không vượt quá giới hạn cùng lúc (và thật sự có song song)', async () => {
  let inFlight = 0, maxInFlight = 0;
  const t = okTransport({
    createInvoice: async () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await delay(5); inFlight--; return { trackingCode: 'trk' }; },
  });
  const orders = Array.from({ length: 20 }, (_, i) => ORDER({ id: `o${i}` }));
  const db = makeDb({ orders });
  await runEinvoiceOnce({ db, transport: t, config: CONFIG, concurrency: 5 });
  assert.ok(maxInFlight <= 5, `không được vượt 5 cùng lúc, đo được ${maxInFlight}`);
  assert.ok(maxInFlight > 1, 'phải thật sự chạy song song');
});

test('poll song song: số hóa đơn không lẫn giữa các đơn', async () => {
  const orders = Array.from({ length: 12 }, (_, i) => ORDER({ id: `o${i}` }));
  const jobs = orders.map((o) => ({ order_id: o.id, reference_code: `bk-${o.id}`, status: 'submitted', tracking_code: `trk-${o.id}`, attempts: 1 }));
  const db = makeDb({ orders, jobs });
  const t = okTransport({
    checkCreate: async (trk) => {
      await delay(3); // ép các poll chồng lên nhau
      const i = Number(String(trk).replace('trk-o', ''));
      return { status: 'Success', invoice: { invoice_number: String(100000 + i), invoice_series: 'C26TSE', document_type: 2, pdf_url: `http://pdf/o${i}` } };
    },
  });
  const r = await runEinvoiceOnce({ db, transport: t, config: CONFIG, concurrency: 8 });
  assert.equal(r.issued, 12);
  for (let i = 0; i < 12; i++) {
    assert.equal(db.einv.get(`o${i}`), `2C26TSE-${100000 + i}`, `đơn o${i} phải mang đúng số của nó`);
    assert.equal(db.map.get(`o${i}`).pdf_url, `http://pdf/o${i}`);
    assert.equal(db.map.get(`o${i}`).status, 'issued');
  }
});

test('song song: một đơn lỗi không chặn các đơn còn lại', async () => {
  const orders = Array.from({ length: 10 }, (_, i) => ORDER({ id: `o${i}`, amount: i === 3 ? 99999 : 13000 })); // o3 tổng lệch → dựng lỗi
  const db = makeDb({ orders });
  const r = await runEinvoiceOnce({ db, transport: okTransport(), config: CONFIG, concurrency: 4 });
  assert.equal(r.submitted, 9);
  assert.equal(r.failed, 1);
  assert.equal(db.map.get('o3').status, 'failed');
  assert.match(db.map.get('o3').error, /Dựng hóa đơn lỗi/);
});

test('fullInvoiceNo: ghép mẫu số + series + số', () => {
  assert.equal(fullInvoiceNo({ invoice_number: '100185', invoice_series: 'C26TSE', document_type: 2 }), '2C26TSE-100185');
  assert.equal(fullInvoiceNo({ invoice_number: '100185', invoice_series: 'C26TSE' }), 'C26TSE-100185');
  assert.equal(fullInvoiceNo({ invoice_number: '100185' }), '100185');
  assert.equal(fullInvoiceNo({ invoice_series: 'C26TSE' }), null);
  assert.equal(fullInvoiceNo({}), null);
});

test('dựng hóa đơn lỗi (tổng lệch) → failed, không gửi', async () => {
  let created = 0;
  const db = makeDb({ orders: [ORDER({ amount: 99999 })] });
  const r = await runEinvoiceOnce({ db, transport: okTransport({ createInvoice: async () => { created++; return { trackingCode: 'x' }; } }), config: CONFIG });
  assert.equal(r.failed, 1);
  assert.equal(created, 0, 'không gọi createInvoice khi dựng lỗi');
  assert.match(db.map.get('o1').error, /Dựng hóa đơn lỗi/);
});

test('lỗi tạm thời khi gửi (retryable) → giữ queued, tăng attempts, không failed', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await runEinvoiceOnce({ db, transport: okTransport({ createInvoice: async () => { throw new EinvoiceApiError('5xx', { status: 500, retryable: true }); } }), config: CONFIG });
  assert.equal(r.failed, 0);
  assert.equal(r.pending, 1);
  const job = db.map.get('o1');
  assert.equal(job.status, 'queued');
  assert.equal(job.attempts, 1);
  assert.ok(job.next_check_at);
});

test('409 đã tồn tại → chuyển submitted (đi poll)', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await runEinvoiceOnce({ db, transport: okTransport({ createInvoice: async () => { throw new EinvoiceApiError('existed', { status: 409, code: 'EINVOICE_DOCUMENT_EXISTED' }); } }), config: CONFIG });
  assert.equal(r.submitted, 1);
  assert.equal(db.map.get('o1').status, 'submitted');
});

test('lỗi dữ liệu khi gửi (không retryable) → failed', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await runEinvoiceOnce({ db, transport: okTransport({ createInvoice: async () => { throw new EinvoiceApiError('bad', { status: 400, code: 'VALIDATION_ERROR', retryable: false }); } }), config: CONFIG });
  assert.equal(r.failed, 1);
  assert.equal(db.map.get('o1').status, 'failed');
});

test('poll Failed → failed', async () => {
  const db = makeDb({ orders: [ORDER()], jobs: [{ order_id: 'o1', reference_code: 'bk-o1', status: 'submitted', tracking_code: 'trk-1', attempts: 1 }] });
  const r = await runEinvoiceOnce({ db, transport: okTransport({ checkCreate: async () => ({ status: 'Failed', invoice: { message: 'CQT từ chối' }, retry: null }) }), config: CONFIG });
  assert.equal(r.failed, 1);
  assert.match(db.map.get('o1').error, /CQT từ chối/);
});

test('poll Pending → đặt next_check_at theo retry', async () => {
  const db = makeDb({ orders: [ORDER()], jobs: [{ order_id: 'o1', reference_code: 'bk-o1', status: 'submitted', tracking_code: 'trk-1', attempts: 1 }] });
  const r = await runEinvoiceOnce({ db, transport: okTransport({ checkCreate: async () => ({ status: 'Pending', invoice: null, retry: { next_retry_at: '2026-12-09 23:30:00' } }) }), config: CONFIG });
  assert.equal(r.pending, 1);
  const job = db.map.get('o1');
  assert.equal(job.status, 'submitted');
  assert.equal(job.next_check_at, new Date(Date.UTC(2026, 11, 9, 16, 30, 0)).toISOString()); // 23:30 VN = 16:30 UTC
});

test('vnIssuedDate: định dạng Y-m-d H:i:s giờ VN', () => {
  const s = vnIssuedDate(new Date(Date.UTC(2026, 11, 9, 16, 0, 0))); // 16:00 UTC = 23:00 VN
  assert.equal(s, '2026-12-09 23:00:00');
});

// ───────── buildEinvoicePayload: người mua (buyer) theo yêu cầu khách ─────────
const BUILD_ARGS = (over = {}) => ({
  order: { id: 'o1', payment_method: 'cash', amount: 13000 },
  items: [{ item_name: 'Coca', quantity: 1, unit_price: 13000 }],
  config: CONFIG, invoiceSeries: 'C26TSE', issuedDate: '2026-12-09 20:00:00', ...over,
});

test('buyer mặc định (không truyền) → cá nhân Khách lẻ', () => {
  const { payload } = buildEinvoicePayload(BUILD_ARGS());
  assert.deepEqual(payload.buyer, { type: 'personal', name: 'Khách lẻ' });
});

test('buyer cá nhân: ghi đè tên + chỉ gửi field có giá trị', () => {
  const { payload } = buildEinvoicePayload(BUILD_ARGS({ buyer: { type: 'personal', name: 'Nguyễn Văn A', phone: '0909', tax_code: '', address: '', email: '' } }));
  assert.equal(payload.buyer.type, 'personal');
  assert.equal(payload.buyer.name, 'Nguyễn Văn A');
  assert.equal(payload.buyer.phone, '0909');
  assert.ok(!('tax_code' in payload.buyer), 'field trống không gửi');
  assert.ok(!('address' in payload.buyer));
});

test('buyer công ty: type company + legal_name + tax_code + address', () => {
  const { payload } = buildEinvoicePayload(BUILD_ARGS({ buyer: { type: 'company', name: 'Công ty ABC', legal_name: 'Công ty ABC', tax_code: '0312345678', address: 'HCM', email: 'a@abc.vn' } }));
  assert.equal(payload.buyer.type, 'company');
  assert.equal(payload.buyer.name, 'Công ty ABC');
  assert.equal(payload.buyer.legal_name, 'Công ty ABC');
  assert.equal(payload.buyer.tax_code, '0312345678');
  assert.equal(payload.buyer.address, 'HCM');
  assert.equal(payload.buyer.email, 'a@abc.vn');
});

test('buyer rỗng (name trống) → fallback Khách lẻ', () => {
  const { payload } = buildEinvoicePayload(BUILD_ARGS({ buyer: { type: 'personal', name: '', phone: '' } }));
  assert.deepEqual(payload.buyer, { type: 'personal', name: 'Khách lẻ' });
});

// ───────── issueOneNow: xuất ngay 1 đơn (nút ở modal thanh toán) ─────────
test('issueOneNow: tạo + poll Success → issued, trả pdf + ghi số hiệu + lưu buyer', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await issueOneNow({ db, transport: okTransport(), config: CONFIG, orderId: 'o1', buyer: { type: 'personal', name: 'Chị B', phone: '0909' }, sleep: async () => {} });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'issued');
  assert.equal(r.invoice_no, '100184');
  assert.equal(r.pdf_url, 'http://pdf');
  assert.equal(r.series, '2C26TSE');
  assert.equal(db.map.get('o1').status, 'issued');
  assert.equal(db.einv.get('o1'), '2C26TSE-100184');
  assert.equal(db.buyers.get('o1').name, 'Chị B');
});

test('issueOneNow: buyer được đưa vào payload gửi SePay', async () => {
  const db = makeDb({ orders: [ORDER()] });
  let seen = null;
  const t = okTransport({ createInvoice: async (p) => { seen = p; return { trackingCode: 'trk' }; } });
  await issueOneNow({ db, transport: t, config: CONFIG, orderId: 'o1', buyer: { type: 'company', name: 'Cty X', tax_code: '0312', address: 'HN' }, sleep: async () => {} });
  assert.equal(seen.buyer.type, 'company');
  assert.equal(seen.buyer.tax_code, '0312');
});

test('issueOneNow: đơn đã issued → trả link cũ, KHÔNG gọi createInvoice (chống xuất 2 lần)', async () => {
  const db = makeDb({ orders: [ORDER()], jobs: [{ order_id: 'o1', reference_code: 'bk-o1', status: 'issued', invoice_no: '100184', pdf_url: 'http://pdf' }] });
  let created = 0;
  const r = await issueOneNow({ db, transport: okTransport({ createInvoice: async () => { created++; return { trackingCode: 'x' }; } }), config: CONFIG, orderId: 'o1', sleep: async () => {} });
  assert.equal(r.status, 'issued');
  assert.equal(r.pdf_url, 'http://pdf');
  assert.equal(created, 0);
});

test('issueOneNow: tắt → skipped', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await issueOneNow({ db, transport: okTransport(), config: { ...CONFIG, enabled: false }, orderId: 'o1', sleep: async () => {} });
  assert.equal(r.status, 'skipped');
});

test('issueOneNow: poll Failed → failed', async () => {
  const db = makeDb({ orders: [ORDER()] });
  const r = await issueOneNow({ db, transport: okTransport({ checkCreate: async () => ({ status: 'Failed', invoice: { message: 'CQT từ chối' } }) }), config: CONFIG, orderId: 'o1', sleep: async () => {} });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /CQT từ chối/);
});

test('cron submitOne dùng buyer đã lưu (einvoice_buyers)', async () => {
  const db = makeDb({ orders: [ORDER()] });
  await db.upsertBuyer('o1', { type: 'company', name: 'Cty Y', tax_code: '0399', address: 'ĐN' });
  let seen = null;
  const t = okTransport({ createInvoice: async (p) => { seen = p; return { trackingCode: 'trk' }; } });
  await runEinvoiceOnce({ db, transport: t, config: CONFIG });
  assert.equal(seen.buyer.type, 'company');
  assert.equal(seen.buyer.tax_code, '0399');
});

test('CLI transport: dựng đúng lệnh create (stdin JSON)', async () => {
  const calls = [];
  const t = makeCliTransport({ env: 'sandbox', runCli: async (args, input) => { calls.push({ args, input }); return { code: 0, stdout: JSON.stringify({ tracking_code: 'bk-o1' }), stderr: '' }; } });
  const { trackingCode } = await t.createInvoice({ reference_code: 'bk-o1' });
  assert.equal(trackingCode, 'bk-o1');
  assert.deepEqual(calls[0].args, ['einvoice', 'invoice', 'create', '-', '--env', 'sandbox', '-o', 'json']);
  assert.equal(JSON.parse(calls[0].input).reference_code, 'bk-o1');
});

test('CLI transport: lỗi VALIDATION_ERROR → không retryable', async () => {
  const t = makeCliTransport({ env: 'sandbox', runCli: async () => ({ code: 1, stdout: JSON.stringify({ status: 'error', error_code: 'VALIDATION_ERROR', message: 'sai' }), stderr: '' }) });
  await assert.rejects(() => t.createInvoice({}), (e) => e instanceof EinvoiceApiError && e.retryable === false && e.code === 'VALIDATION_ERROR');
});

test('CLI transport: spawn fail (exit lạ) → retryable', async () => {
  const t = makeCliTransport({ env: 'sandbox', runCli: async () => ({ code: 127, stdout: '', stderr: 'not found' }) });
  await assert.rejects(() => t.createInvoice({}), (e) => e instanceof EinvoiceApiError && e.retryable === true);
});
