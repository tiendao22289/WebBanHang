// Chạy một đợt xuất hóa đơn điện tử: gọi web đang chạy, ký HMAC bằng khoá service role.
// Workflow "E-invoice Run" gọi mỗi giờ 16:00–23:00 + 23:45 (giờ VN) trên runner máy chủ,
// đọc C:\Tool\SupabaseLocal\production.env (APP_ENV=prod → web 3000).
// Dùng cho dev: truyền file env dev (APP_ENV=dev → web 3001). Không in khoá bí mật.
const crypto = require('node:crypto');
const fs = require('node:fs');

// Cờ --final: đợt quét cuối ngày (23:50) — bỏ đệm 5 phút, quét hết đơn còn lại chưa xuất.
// Cờ --rollover: đợt chốt 2h sáng — dời đơn sót của ngày cũ sang 00:05 ngày mới rồi quét hết.
const args = process.argv.slice(2);
const final = args.includes('--final');
const rollover = args.includes('--rollover');
const envFile = args.find(a => !a.startsWith('--')) || 'C:\Tool\SupabaseLocal\production.env';
const env = Object.fromEntries(fs.readFileSync(envFile, 'utf8').split(/\r?\n/)
  .filter(line => /^[A-Z_][A-Z0-9_]*=/.test(line))
  .map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1).trim().replace(/^"(.*)"$/, '$1')]; }));

async function main() {
  const appEnv = env.APP_ENV || 'prod';
  const port = appEnv === 'dev' ? 3001 : 3000;
  const secret = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret || secret.length < 40) throw new Error('Thiếu SUPABASE_SERVICE_ROLE_KEY.');
  const key = crypto.createHmac('sha256', secret).update('einvoice-run').digest('hex');
  const response = await fetch(`http://127.0.0.1:${port}/api/admin/finance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-finance-report-key': key },
    body: JSON.stringify({ action: 'einvoice_run', final, rollover }),
    signal: AbortSignal.timeout(180000),
  });
  const result = await response.json().catch(() => ({}));
  console.log(`HTTP ${response.status}${final ? ' [final]' : ''}${rollover ? ' [rollover]' : ''} ${JSON.stringify(result)}`);
  if (!response.ok) throw new Error('Web không nhận yêu cầu xuất hóa đơn.');
  // Hóa đơn lỗi / còn treo: trang Sổ thu chi đã hiện lý do + nút xuất lại, không làm đỏ workflow mỗi giờ.
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
