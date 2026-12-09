// Client gọi API hóa đơn điện tử SePay. Chỉ chạy server-side (giữ client_secret bí mật).
//
// Biến môi trường (chủ điền vào file env máy chủ, KHÔNG commit):
//   SEPAY_EINVOICE_ENV           'sandbox' | 'production'  (mặc định sandbox)
//   SEPAY_EINVOICE_CLIENT_ID
//   SEPAY_EINVOICE_CLIENT_SECRET
//
// Luồng: token (Basic) → chi tiết tài khoản (lấy invoice_series) → tạo (is_draft:false)
//        → poll /create/check/{tracking_code} tới Success/Failed.

const HOSTS = {
  sandbox: 'https://einvoice-api-sandbox.sepay.vn',
  production: 'https://einvoice-api.sepay.vn',
};

const DEFAULT_TIMEOUT_MS = 20000;

/** Lỗi gọi API SePay. retryable=true cho 5xx/timeout/mạng/429 (thử lại theo lịch); 4xx = sai dữ liệu, dừng. */
export class EinvoiceApiError extends Error {
  constructor(message, { status = 0, code = null, retryable = false, body = null } = {}) {
    super(message);
    this.name = 'EinvoiceApiError';
    this.status = status;
    this.code = code;          // mã lỗi SePay, vd 'QUOTA_HAS_BEEN_USERD_UP'
    this.retryable = retryable;
    this.body = body;
  }
}

// Mã lỗi 5xx nhưng KHÔNG được thử lại (không tự hết).
const NON_RETRYABLE_CODES = new Set([
  'QUOTA_HAS_BEEN_USERD_UP',   // hết hạn ngạch — chủ phải gia hạn
  'REGISTRATION_NOT_COMPLETE', // chưa hoàn tất đăng ký gói
]);

export function einvoiceConfigFromEnv(env = process.env) {
  const envName = (env.SEPAY_EINVOICE_ENV || 'sandbox').toLowerCase();
  const host = HOSTS[envName] || HOSTS.sandbox;
  return {
    envName,
    host,
    clientId: env.SEPAY_EINVOICE_CLIENT_ID || '',
    clientSecret: env.SEPAY_EINVOICE_CLIENT_SECRET || '',
  };
}

export function createSepayEinvoiceClient(config = einvoiceConfigFromEnv()) {
  const { host, clientId, clientSecret, envName } = config;
  if (!clientId || !clientSecret) {
    throw new EinvoiceApiError('Thiếu SEPAY_EINVOICE_CLIENT_ID / _SECRET', { code: 'NO_CREDENTIALS' });
  }

  let tokenValue = null;
  let tokenExpiresAt = 0;     // epoch ms
  let tokenInFlight = null;   // Promise<string> — một lần làm mới tại một thời điểm

  async function doFetch(path, { method = 'GET', token, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(`${host}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // Mạng / timeout → thử lại được.
      throw new EinvoiceApiError(`Lỗi kết nối SePay: ${e?.message || e}`, { retryable: true });
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* để nguyên text */ }
    if (!res.ok) {
      const code = json?.error || json?.code || json?.data?.code || null;
      const msg = json?.message || json?.error_description || json?.data?.message || text || `HTTP ${res.status}`;
      const retryable = (res.status >= 500 || res.status === 429) && !NON_RETRYABLE_CODES.has(code);
      throw new EinvoiceApiError(`SePay ${res.status}: ${msg}`, { status: res.status, code, retryable, body: json ?? text });
    }
    return json;
  }

  async function fetchToken() {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    let res;
    try {
      res = await fetch(`${host}/v1/token`, {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}` },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (e) {
      throw new EinvoiceApiError(`Lỗi kết nối khi lấy token: ${e?.message || e}`, { retryable: true });
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* noop */ }
    if (!res.ok || !json?.data?.access_token) {
      throw new EinvoiceApiError(`Lấy token thất bại: ${json?.message || text || res.status}`, {
        status: res.status, retryable: res.status >= 500, body: json ?? text,
      });
    }
    const ttl = Number(json.data.expires_in) || 86400;
    tokenValue = json.data.access_token;
    tokenExpiresAt = Date.now() + Math.max(60, ttl - 300) * 1000; // làm mới sớm 5 phút
    return tokenValue;
  }

  async function getToken({ force = false } = {}) {
    if (!force && tokenValue && Date.now() < tokenExpiresAt) return tokenValue;
    if (!tokenInFlight) {
      tokenInFlight = fetchToken().finally(() => { tokenInFlight = null; });
    }
    return tokenInFlight;
  }

  // Gọi API cần Bearer; gặp 401 thì làm mới token và thử lại đúng một lần.
  async function authed(path, opts = {}) {
    const token = await getToken();
    try {
      return await doFetch(path, { ...opts, token });
    } catch (e) {
      if (e instanceof EinvoiceApiError && e.status === 401) {
        const fresh = await getToken({ force: true });
        return doFetch(path, { ...opts, token: fresh });
      }
      throw e;
    }
  }

  return {
    envName,
    host,
    getToken,

    /** GET /v1/provider-accounts — danh sách tài khoản nhà cung cấp (id, provider, active, ngày CQT duyệt). */
    listProviderAccounts({ page = 1, perPage = 20 } = {}) {
      return authed(`/v1/provider-accounts?page=${page}&per_page=${perPage}`);
    },

    /** Chi tiết tài khoản nhà cung cấp (có templates + invoice_series). */
    getProviderAccount(id) {
      return authed(`/v1/provider-accounts/${encodeURIComponent(id)}`);
    },

    /** Lấy ký hiệu hóa đơn (invoice_series) hợp lệ cho template_code từ chi tiết tài khoản. */
    async getInvoiceSeries(id, templateCode = '2') {
      const res = await this.getProviderAccount(id);
      return pickInvoiceSeries(res?.data ?? res, templateCode);
    },

    /** POST /v1/invoices/create → { tracking_code }. 409 EINVOICE_DOCUMENT_EXISTED ném lỗi code riêng để caller tra lại. */
    createInvoice(payload) {
      return authed('/v1/invoices/create', { method: 'POST', body: payload });
    },

    /** GET /v1/invoices/create/check/{tracking_code} → { status:'Pending'|'Success'|'Failed', retry, invoice }. */
    checkCreate(trackingCode) {
      return authed(`/v1/invoices/create/check/${encodeURIComponent(trackingCode)}`);
    },

    /** GET /v1/invoices/{reference_code} — tra hóa đơn theo reference_code (dùng khi mất kết nối giữa chừng). */
    getInvoice(referenceCode) {
      return authed(`/v1/invoices/${encodeURIComponent(referenceCode)}`);
    },

    /** POST /v1/invoices/delete/{reference_code} — xóa hóa đơn NHÁP (chỉ nháp, trước khi phát hành lên thuế). */
    deleteInvoice(referenceCode) {
      return authed(`/v1/invoices/delete/${encodeURIComponent(referenceCode)}`, { method: 'POST' });
    },

    /** GET /v1/usage — hạn ngạch còn lại. */
    getUsage() {
      return authed('/v1/usage');
    },
  };
}

/**
 * Tìm invoice_series (dạng C{YY}...) trong chi tiết tài khoản, không hardcode năm.
 * Thử vài hình dạng vì tài liệu không cố định: data.invoice_series, templates[].invoice_series,
 * hoặc quét chuỗi khớp /^C\d{2}/. Ưu tiên template khớp template_code.
 */
export function pickInvoiceSeries(data, templateCode = '2') {
  if (!data || typeof data !== 'object') throw new EinvoiceApiError('Chi tiết tài khoản rỗng', { code: 'NO_SERIES' });
  const yy = String(new Date().getFullYear()).slice(-2);
  const matchesYear = (s) => typeof s === 'string' && new RegExp(`^C${yy}`).test(s);

  // 1) Ngay trên data
  if (matchesYear(data.invoice_series)) return data.invoice_series;

  // 2) Trong mảng templates / series
  const arrays = [data.templates, data.series, data.invoice_series_list].filter(Array.isArray);
  for (const arr of arrays) {
    const byTemplate = arr.find(t => String(t?.template_code) === String(templateCode) && matchesYear(t?.invoice_series || t?.series || t?.symbol));
    const pick = byTemplate || arr.find(t => matchesYear(t?.invoice_series || t?.series || t?.symbol));
    if (pick) return pick.invoice_series || pick.series || pick.symbol;
  }

  // 3) Quét sâu mọi chuỗi khớp C{YY}
  const found = deepFindSeries(data, matchesYear);
  if (found) return found;

  throw new EinvoiceApiError(`Không tìm thấy invoice_series khớp năm C${yy} trong tài khoản`, { code: 'NO_SERIES', body: data });
}

function deepFindSeries(node, ok, depth = 0) {
  if (depth > 6 || node == null) return null;
  if (typeof node === 'string') return ok(node) ? node : null;
  if (Array.isArray(node)) {
    for (const v of node) { const r = deepFindSeries(v, ok, depth + 1); if (r) return r; }
    return null;
  }
  if (typeof node === 'object') {
    for (const v of Object.values(node)) { const r = deepFindSeries(v, ok, depth + 1); if (r) return r; }
  }
  return null;
}
