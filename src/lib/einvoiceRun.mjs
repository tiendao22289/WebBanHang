// Orchestrator xuất hóa đơn điện tử — một đợt chạy (quét → gửi → poll).
// Thuần logic, inject `db` + `transport` nên test được không cần DB/mạng thật.
//
// Mỗi đợt (chạy mỗi giờ 16:00–23:00 + 23:45):
//   1) Xếp hàng mọi bill đủ điều kiện chưa có job (idempotent, DB chặn trùng theo order_id).
//   2) Lấy invoice_series một lần.
//   3) Với job 'queued' → gửi tạo hóa đơn; 'submitted' tới hạn → poll trạng thái.
import { buildEinvoicePayload, EinvoiceBuildError } from './einvoiceBuild.mjs';
import { EinvoiceApiError } from './sepayEinvoice.mjs';

/** issued_date 'YYYY-MM-DD HH:mm:ss' theo giờ VN (SePay chỉ nhận ngày lập = hôm nay). */
export function vnIssuedDate(now = new Date()) {
  const vn = new Date(now.getTime() + 7 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${vn.getUTCFullYear()}-${p(vn.getUTCMonth() + 1)}-${p(vn.getUTCDate())} ${p(vn.getUTCHours())}:${p(vn.getUTCMinutes())}:${p(vn.getUTCSeconds())}`;
}

const SUBMIT_BACKOFF_MS = 5 * 60 * 1000;
const POLL_FIRST_MS = 3000;
// Đệm thanh toán: chỉ xuất đơn đã trả tiền cách đây ít nhất ngần này, phòng khi bill
// vừa thanh toán còn bị sửa/hủy. Đợt quét cuối ngày (final) bỏ qua đệm này.
const PAID_GRACE_MS = 5 * 60 * 1000;
// Gửi/poll song song tối đa ngần này job một lúc (phần còn lại xếp hàng chờ). Mỗi job
// thao tác hoàn toàn riêng theo order_id nên không lẫn nhau; giới hạn để không dồn dập
// gọi SePay. Chốt sổ cuối ngày ~100 đơn: ~100/8 lượt thay vì 100 lần tuần tự.
const DEFAULT_CONCURRENCY = 8;

/** Chạy worker trên từng item, tối đa `limit` cái cùng lúc. Lỗi 1 item do worker tự nuốt. */
async function mapPool(items, limit, worker) {
  const list = Array.isArray(items) ? items : [...items];
  if (list.length === 0) return;
  const width = Math.max(1, Math.min(limit | 0 || 1, list.length));
  let next = 0;
  async function lane() {
    while (next < list.length) {
      const i = next++;
      await worker(list[i], i);
    }
  }
  await Promise.all(Array.from({ length: width }, () => lane()));
}

/**
 * Số hiệu hóa đơn đầy đủ gồm cả ký hiệu, dạng "2C26TSE-100185":
 * ký hiệu = document_type (mẫu số, vd 2) + invoice_series (vd C26TSE). SePay trả cả hai
 * trong phản hồi tạo hóa đơn. Thiếu series thì trả về số trần; thiếu số thì null.
 */
export function fullInvoiceNo(inv = {}) {
  const num = inv.invoice_number != null ? String(inv.invoice_number) : '';
  if (!num) return null;
  const series = inv.invoice_series ? `${inv.document_type != null ? inv.document_type : ''}${inv.invoice_series}` : '';
  return series ? `${series}-${num}` : num;
}

export async function runEinvoiceOnce({ db, transport, config, now = new Date(), final = false, rollover = false, graceMs = PAID_GRACE_MS, concurrency = DEFAULT_CONCURRENCY, maxAttempts = 5, log = () => {} }) {
  const result = { queued: 0, submitted: 0, issued: 0, failed: 0, pending: 0, rolled: 0, skipped: null };
  if (!config || !config.enabled) { result.skipped = 'disabled'; return result; }
  if (!config.provider_account_id) { result.skipped = 'no_provider_account'; return result; }
  const width = Math.max(1, Number(config.concurrency) || concurrency);

  // 0) Đợt chốt 2h sáng (rollover): dời đơn sót của ngày cũ sang 00:05 ngày mới (giờ VN),
  //    rồi quét hết như đợt cuối ngày — để gộp hóa đơn với đơn của ngày mới.
  if (rollover && db.rolloverStragglers) {
    const vn = new Date(now.getTime() + 7 * 3600000);
    const today = vn.toISOString().slice(0, 10); // 'YYYY-MM-DD' giờ VN của lúc chạy (ngày mới)
    try {
      const r = await db.rolloverStragglers({
        startDate: config.start_date || null,
        dayStartIso: `${today}T00:00:00+07:00`,
        newStamp: `${today}T00:05:00+07:00`,
      });
      result.rolled = r?.moved || 0;
    } catch (e) { log('rollover', e?.message); }
  }
  const effFinal = final || rollover; // rollover cũng quét hết, bỏ đệm 5 phút

  // 1) Xếp hàng bill mới. Đợt thường: chỉ đơn đã thanh toán ≥ graceMs trước. Đợt cuối ngày
  //    (final) / chốt 2h sáng (rollover): quét hết đơn còn lại, kể cả đơn chưa có paid_at.
  const paidBefore = effFinal ? null : new Date(now.getTime() - graceMs).toISOString();
  const toQueue = await db.listOrdersToQueue({ startDate: config.start_date || null, paidBefore });
  await mapPool(toQueue, width, async (o) => {
    try {
      await db.insertJob({
        order_id: o.id, reference_code: `bk-${o.id}`,
        business_date: o.business_date, amount: o.amount, payment_method: o.payment_method,
      });
      result.queued++;
    } catch (e) { log('insertJob', o.id, e?.message); }
  });

  // 2) Job còn phải xử lý, tới hạn.
  const jobs = (await db.listActiveJobs()).filter((j) => isDue(j, now));
  if (jobs.length === 0) return result;

  let series;
  try {
    series = await transport.getInvoiceSeries(config.provider_account_id, config.template_code || '2');
  } catch (e) { result.skipped = `series_error: ${e?.message}`; return result; }

  const issuedDate = vnIssuedDate(now);
  // Gửi/poll song song: mỗi job tách biệt theo order_id (reference_code bk-<order_id>,
  // updateJob lọc .eq order_id) nên không ghi đè nhau; width giới hạn số job cùng lúc.
  await mapPool(jobs, width, async (job) => {
    try {
      if (job.status === 'queued') await submitOne({ db, transport, config, job, series, issuedDate, result, maxAttempts });
      else if (job.status === 'submitted') await pollOne({ db, transport, job, result, log });
    } catch (e) { log('job', job.order_id, e?.message); }
  });
  return result;
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Xuất hóa đơn NGAY cho một đơn (nút "Xuất hóa đơn điện tử" lúc đóng bàn): dựng payload với
 * buyer khách nhập → tạo → poll tới khi ra số + link PDF (hoặc hết giờ). Tạo job 'einvoice_jobs'
 * để cron KHÔNG xuất lần 2, và ghi số hiệu lên orders (markOrderIssued). Tôn trọng draft_mode.
 *
 * @returns {{ ok, status, order_id, invoice_no?, series?, full_no?, pdf_url?, is_draft?, error?, skipped? }}
 *   status: 'issued' | 'failed' | 'pending' (còn chờ, cron poll tiếp) | 'skipped'.
 */
export async function issueOneNow({
  db, transport, config, orderId, buyer = null, now = new Date(),
  maxPollMs = 15000, pollStepMs = 2000, sleep = defaultSleep, log = () => {},
}) {
  if (!config || !config.enabled) return { ok: false, status: 'skipped', order_id: orderId, skipped: 'disabled' };
  if (!config.provider_account_id) return { ok: false, status: 'skipped', order_id: orderId, skipped: 'no_provider_account' };

  // Đã xuất rồi → trả lại luôn link cũ, không xuất 2 lần.
  const existing = db.getJob ? await db.getJob(orderId) : null;
  if (existing && existing.status === 'issued') {
    return { ok: true, status: 'issued', order_id: orderId, invoice_no: existing.invoice_no || null, pdf_url: existing.pdf_url || null };
  }

  // Lưu người mua (để cả cron dùng lại nếu bước poll chưa xong).
  if (buyer && db.upsertBuyer) {
    try { await db.upsertBuyer(orderId, buyer); } catch (e) { log('upsertBuyer', e?.message); }
  }
  const effBuyer = buyer || (db.getBuyer ? await db.getBuyer(orderId) : null);

  const data = await db.getOrderForInvoice(orderId);
  if (!data || !data.order) return { ok: false, status: 'failed', order_id: orderId, error: 'Không còn đơn để xuất' };

  let series;
  try { series = await transport.getInvoiceSeries(config.provider_account_id, config.template_code || '2'); }
  catch (e) { return { ok: false, status: 'failed', order_id: orderId, error: `Lấy ký hiệu lỗi: ${e.message}` }; }

  const issuedDate = vnIssuedDate(now);
  let payload;
  try {
    ({ payload } = buildEinvoicePayload({
      order: data.order, items: data.items, config, invoiceSeries: series, issuedDate,
      isDraft: config.draft_mode === true, buyer: effBuyer,
    }));
  } catch (e) {
    if (e instanceof EinvoiceBuildError) return { ok: false, status: 'failed', order_id: orderId, error: e.message };
    throw e;
  }

  // Tạo job 'queued' trước — order_id là khóa chính nên cron sẽ bỏ qua đơn này.
  const businessDate = new Date(now.getTime() + 7 * 3600000).toISOString().slice(0, 10);
  try {
    await db.insertJob({
      order_id: orderId, reference_code: `bk-${orderId}`,
      business_date: businessDate, amount: data.order.amount, payment_method: data.order.payment_method,
    });
  } catch (e) { log('insertJob', e?.message); }

  // Gửi tạo hóa đơn.
  let trackingCode;
  try { ({ trackingCode } = await transport.createInvoice(payload)); }
  catch (e) {
    const api = e instanceof EinvoiceApiError ? e : null;
    // Đã tồn tại cho reference_code này → coi như đã gửi, để cron poll tiếp.
    if (api && (api.code === 'EINVOICE_DOCUMENT_EXISTED' || api.status === 409)) {
      await db.updateJob(orderId, { status: 'submitted', error: null, next_check_at: new Date().toISOString() });
      return { ok: false, status: 'pending', order_id: orderId };
    }
    await db.updateJob(orderId, { status: 'failed', error: `Tạo hóa đơn lỗi: ${e.message}`, next_check_at: null });
    return { ok: false, status: 'failed', order_id: orderId, error: e.message };
  }
  await db.updateJob(orderId, { status: 'submitted', tracking_code: trackingCode, error: null, attempts: 1, next_check_at: null });

  // Poll tới khi Success / Failed hoặc hết giờ (còn pending thì để cron poll tiếp).
  const deadline = Date.now() + Math.max(0, maxPollMs);
  for (;;) {
    let res;
    try { res = await transport.checkCreate(trackingCode); }
    catch (e) {
      if (Date.now() >= deadline) {
        await db.updateJob(orderId, { next_check_at: new Date().toISOString() });
        return { ok: false, status: 'pending', order_id: orderId, error: `Poll lỗi: ${e.message}` };
      }
      await sleep(pollStepMs); continue;
    }
    if (res.status === 'Success') {
      const inv = res.invoice || {};
      const fullNo = fullInvoiceNo(inv);
      await db.updateJob(orderId, {
        status: 'issued', invoice_no: inv.invoice_number || null, pdf_url: inv.pdf_url || null,
        issued_date: inv.issued_date || null, error: null, next_check_at: null,
      });
      if (fullNo && db.markOrderIssued) {
        try { await db.markOrderIssued(orderId, fullNo); } catch (e) { log('markOrderIssued', e?.message); }
      }
      const seriesLabel = inv.invoice_series ? `${inv.document_type != null ? inv.document_type : ''}${inv.invoice_series}` : null;
      return {
        ok: true, status: 'issued', order_id: orderId,
        invoice_no: inv.invoice_number || null, series: seriesLabel, full_no: fullNo,
        pdf_url: inv.pdf_url || null, is_draft: config.draft_mode === true,
      };
    }
    if (res.status === 'Failed') {
      const msg = res.invoice?.message || res.message || 'SePay trả Failed';
      await db.updateJob(orderId, { status: 'failed', error: msg, next_check_at: null });
      return { ok: false, status: 'failed', order_id: orderId, error: msg };
    }
    if (Date.now() >= deadline) {
      await db.updateJob(orderId, { next_check_at: new Date().toISOString() });
      return { ok: false, status: 'pending', order_id: orderId };
    }
    await sleep(pollStepMs);
  }
}

function isDue(job, now) {
  if (job.status === 'queued' || job.status === 'submitted') {
    return !job.next_check_at || new Date(job.next_check_at) <= now;
  }
  return false; // issued / failed: đã xong
}

async function submitOne({ db, transport, config, job, series, issuedDate, result, maxAttempts }) {
  const data = await db.getOrderForInvoice(job.order_id);
  if (!data || !data.order) {
    await db.updateJob(job.order_id, { status: 'failed', error: 'Không còn đơn để xuất', next_check_at: null });
    result.failed++;
    return;
  }
  let payload;
  try {
    // draft_mode (finance_settings.einvoice.draft_mode = true) → xuất NHÁP để test trên prod,
    // không phát hành/không gửi thuế. Thiếu / false → xuất thật (is_draft=false). Mặc định thật.
    // buyer: thông tin khách nhập lúc đóng bàn (nếu có) — cả cron cũng dùng đúng người mua.
    const buyer = db.getBuyer ? await db.getBuyer(job.order_id) : null;
    ({ payload } = buildEinvoicePayload({ order: data.order, items: data.items, config, invoiceSeries: series, issuedDate, isDraft: config.draft_mode === true, buyer }));
  } catch (e) {
    if (e instanceof EinvoiceBuildError) {
      await db.updateJob(job.order_id, { status: 'failed', error: `Dựng hóa đơn lỗi: ${e.message}`, next_check_at: null });
      result.failed++;
      return;
    }
    throw e;
  }
  try {
    const { trackingCode } = await transport.createInvoice(payload);
    await db.updateJob(job.order_id, {
      status: 'submitted', tracking_code: trackingCode, error: null,
      attempts: (job.attempts || 0) + 1, next_check_at: new Date(Date.now() + POLL_FIRST_MS).toISOString(),
    });
    result.submitted++;
  } catch (e) {
    await handleApiError({ db, job, e, result, maxAttempts, phase: 'submit' });
  }
}

async function pollOne({ db, transport, job, result, log = () => {} }) {
  let res;
  try { res = await transport.checkCreate(job.tracking_code); }
  catch (e) { await handleApiError({ db, job, e, result, maxAttempts: Infinity, phase: 'poll' }); return; }

  if (res.status === 'Success') {
    const inv = res.invoice || {};
    await db.updateJob(job.order_id, {
      status: 'issued', invoice_no: inv.invoice_number || null, pdf_url: inv.pdf_url || null,
      issued_date: inv.issued_date || null, error: null, next_check_at: null,
    });
    result.issued++;
    // Chép số hiệu đầy đủ (ký hiệu + số) lên đơn để trang Thống kê hiện nhanh; lỗi không chặn.
    const einvoiceNo = fullInvoiceNo(inv);
    if (einvoiceNo && db.markOrderIssued) {
      try { await db.markOrderIssued(job.order_id, einvoiceNo); }
      catch (e) { log('markOrderIssued', job.order_id, e?.message); }
    }
  } else if (res.status === 'Failed') {
    await db.updateJob(job.order_id, { status: 'failed', error: res.invoice?.message || res.message || 'SePay trả Failed', next_check_at: null });
    result.failed++;
  } else {
    const next = res.retry?.next_retry_at ? vnToIso(res.retry.next_retry_at) : new Date(Date.now() + 60000).toISOString();
    await db.updateJob(job.order_id, { next_check_at: next });
    result.pending++;
  }
}

async function handleApiError({ db, job, e, result, maxAttempts, phase }) {
  const api = e instanceof EinvoiceApiError ? e : null;
  // 409: hóa đơn cho reference_code này đã có → coi như đã gửi, chuyển sang poll.
  if (api && (api.code === 'EINVOICE_DOCUMENT_EXISTED' || api.status === 409)) {
    await db.updateJob(job.order_id, { status: 'submitted', error: null, next_check_at: new Date().toISOString() });
    result.submitted++;
    return;
  }
  const retryable = api ? api.retryable : true;
  const attempts = (job.attempts || 0) + (phase === 'submit' ? 1 : 0);
  if (retryable && attempts < maxAttempts) {
    await db.updateJob(job.order_id, { error: `Tạm lỗi: ${e.message}`, attempts, next_check_at: new Date(Date.now() + SUBMIT_BACKOFF_MS).toISOString() });
    result.pending++;
  } else {
    await db.updateJob(job.order_id, { status: 'failed', error: e.message, attempts, next_check_at: null });
    result.failed++;
  }
}

/** 'Y-m-d H:i:s' giờ VN → ISO UTC. */
function vnToIso(vnTimeStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(vnTimeStr));
  if (!m) return new Date(Date.now() + 60000).toISOString();
  const [, Y, Mo, D, H, Mi, S] = m;
  return new Date(Date.UTC(+Y, +Mo - 1, +D, +H - 7, +Mi, +S)).toISOString();
}
