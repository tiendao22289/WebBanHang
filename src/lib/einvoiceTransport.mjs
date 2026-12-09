// Lớp truyền tải hóa đơn — một giao diện, hai cách chạy:
//   - production: gọi thẳng API SePay bằng client_id/secret (sepayEinvoice.mjs).
//   - sandbox:    SePay KHÔNG cấp khóa API; token do CLI `sepay` broker cấp (không lộ ra).
//                 Nên trên sandbox, server tự gọi binary `sepay einvoice ...` (tự động, không gõ tay).
//
// Giao diện chung (chuẩn hóa về cùng một hình dạng trả về):
//   createInvoice(payload)      -> { trackingCode }
//   checkCreate(trackingCode)   -> { status:'Pending'|'Success'|'Failed', invoice|null, retry|null }
//   getInvoiceSeries(accId, tmpl) -> 'C26TSE'
import { execFile } from 'node:child_process';
import { createSepayEinvoiceClient, einvoiceConfigFromEnv, pickInvoiceSeries, EinvoiceApiError } from './sepayEinvoice.mjs';

// Lỗi CLI không được thử lại (sai dữ liệu / hết hạn ngạch / đã tồn tại).
const CLI_NON_RETRYABLE = new Set([
  'VALIDATION_ERROR', 'EINVOICE_DOCUMENT_EXISTED', 'ISSUED_DATE_INVALID',
  'SELLER_STORE_NOT_FOUND', 'SELLER_STORE_INACTIVE', 'INVALID_IS_DRAFT_TYPE',
  'QUOTA_HAS_BEEN_USERD_UP', 'REGISTRATION_NOT_COMPLETE', 'REGISTRATION_NOT_TAX_APPROVED',
]);

function normalizeStatus(s) {
  const v = String(s || '').toLowerCase();
  if (v === 'success') return 'Success';
  if (v === 'failed') return 'Failed';
  return 'Pending';
}

// ---- Production: API thật ----
export function makeApiTransport(config = einvoiceConfigFromEnv()) {
  const client = createSepayEinvoiceClient(config);
  return {
    envName: config.envName,
    async createInvoice(payload) {
      const res = await client.createInvoice(payload);
      const trackingCode = res?.data?.tracking_code || res?.tracking_code;
      if (!trackingCode) throw new EinvoiceApiError('Không nhận được tracking_code', { body: res });
      return { trackingCode };
    },
    async checkCreate(trackingCode) {
      const res = await client.checkCreate(trackingCode);
      const d = res?.data ?? res;
      return { status: normalizeStatus(d?.status), invoice: d?.invoice ?? null, retry: d?.retry ?? null };
    },
    getInvoiceSeries(accId, tmpl) {
      return client.getInvoiceSeries(accId, tmpl);
    },
  };
}

// ---- Sandbox: qua binary `sepay` (tự động) ----
// runCli(args, input) có thể tiêm khi test; mặc định chạy execFile('sepay'...).
export function makeCliTransport({ env = 'sandbox', bin, runCli } = {}) {
  const cliBin = bin || process.env.SEPAY_CLI_BIN || 'sepay';
  const exec = runCli || ((args, input) => defaultRunCli(cliBin, args, input));

  async function call(args, input) {
    const { code, stdout, stderr } = await exec(args, input);
    let json = null;
    try { json = stdout ? JSON.parse(stdout) : null; } catch { /* để nguyên */ }
    // CLI báo lỗi: exit != 0 hoặc { status:'error', error_code }.
    if (code !== 0 || (json && json.status === 'error')) {
      const errCode = json?.error_code || json?.code || null;
      const msg = json?.message || stderr || stdout || `sepay exit ${code}`;
      const retryable = !errCode || !CLI_NON_RETRYABLE.has(errCode); // lỗi lạ / spawn fail: cho thử lại
      throw new EinvoiceApiError(`sepay CLI: ${msg}`, { status: code, code: errCode, retryable, body: json ?? stdout });
    }
    return json;
  }

  return {
    envName: env,
    async createInvoice(payload) {
      const out = await call(['einvoice', 'invoice', 'create', '-', '--env', env, '-o', 'json'], JSON.stringify(payload));
      const trackingCode = out?.tracking_code || out?.data?.tracking_code;
      if (!trackingCode) throw new EinvoiceApiError('CLI không trả tracking_code', { body: out });
      return { trackingCode };
    },
    async checkCreate(trackingCode) {
      const out = await call(['einvoice', 'invoice', 'create-status', trackingCode, '--env', env, '-o', 'json']);
      const d = out?.data ?? out;
      return { status: normalizeStatus(d?.status), invoice: d?.invoice ?? null, retry: d?.retry ?? null };
    },
    async getInvoiceSeries(accId, tmpl = '2') {
      const out = await call(['einvoice', 'account', 'get', accId, '--env', env, '-o', 'json']);
      return pickInvoiceSeries(out?.data ?? out, tmpl);
    },
  };
}

function defaultRunCli(bin, args, input) {
  return new Promise((resolve) => {
    // Windows: Node không spawn .cmd/.bat nếu không có shell:true. Tham số đều an toàn
    // (không dấu cách / ký tự shell); payload đi qua stdin, không qua args.
    const child = execFile(bin, args, { maxBuffer: 4 * 1024 * 1024, timeout: 60000, windowsHide: true, shell: process.platform === 'win32' },
      (err, stdout, stderr) => {
        resolve({ code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0), stdout: stdout || '', stderr: stderr || '' });
      });
    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

/** Chọn transport theo môi trường: sandbox → CLI, production → API. */
export function makeTransport(config = einvoiceConfigFromEnv()) {
  if (config.envName === 'production') return makeApiTransport(config);
  return makeCliTransport({ env: config.envName || 'sandbox' });
}
