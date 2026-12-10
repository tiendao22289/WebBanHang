/**
 * /api/admin/receipts — ghi tiền + ảnh bill cho thu ngân (nhân viên + admin): trang Mã QR, trang Bàn, Sổ thu chi.
 * Tab "Bill giấy" (create_paper, GET) đã bỏ khỏi giao diện 2026-11-10; giữ ở máy chủ cho trang cũ chưa tải lại.
 *
 * GET  → bill giấy hôm nay + bill chuyển khoản hôm nay (để thêm ảnh CK) +
 *        danh sách thẻ nhận tiền. Không trả lãi lỗ / tổng tháng.
 * POST (multipart, field action):
 *   create_paper     amount, method, account_id?, table_label?, note?, image (bắt buộc), transfer_image?
 *   attach_transfer  order_id | receipt_id | source, image
 *   attach_bill      receipt_id | source, image — ảnh tờ bill chụp bổ sung (bill từ trang Mã QR)
 *                    Nhân viên chỉ THÊM ảnh cho bill hôm nay chưa có ảnh; đổi ảnh đã có chỉ chủ quán.
 *   delete_paper     id — chỉ chủ quán (bill giấy đã lưu thì nhân viên không xoá / sửa được, 2026-10-27)
 *
 *   qr_confirm       code, amount, account_id, kind ('ck' | 'bill'), image, table_label? — trang Mã QR:
 *                    "Xác nhận đã nhận tiền"
 *   qr_cash          receipt_id, amount, image (tờ bill), table_label? — trang Mã QR: "Nhận tiền mặt"
 *                    table_label: tên bàn (qrTableLabel: "5" → "Bàn 5") ghi vào bill giấy của khoản đó — thay tab
 *                    "Bill giấy" cũ (2026-11-10). Tiền vẫn chỉ vào Sổ thu chi, không vào Thống kê / S2a-HKD.
 *   table_pay        table_id, order_ids, amount, method, account_id?, hide_stats, transaction_code?,
 *                    image | skip_reason — trang Bàn: đóng bàn (complete_table_payment_atomic). Chuyển khoản
 *                    chỉ khi có ảnh màn hình CK của khách, hoặc lý do không chụp được (máy lỗi...).
 *                    Tiền mặt không cần ảnh (chủ quán bỏ bước chụp tiền 2026-10-27); có ảnh thì vẫn lưu.
 *                    Sổ thu chi ghi bill chuyển khoản vào đúng thẻ đã chọn khi đóng bàn.
 *
 * source = 'qr:<mã>' / 'cash:<id phiếu>': bill giấy DB tự ghi khi thu ở trang
 * Mã QR (owner_finance.sql, capture_qr_page_receipt). qr_confirm / qr_cash bắt
 * buộc có ảnh (tờ bill hoặc màn hình ĐT khách): chưa chụp thì chưa ghi tiền.
 *
 * Chạy bằng service role (bảng sổ thu chi đã chặn anon). Không đụng orders
 * hay trang Thống kê.
 */
import { NextResponse } from 'next/server';
import { getStaffSession, statusDatabase } from '@/lib/statusAuth';
import { FINANCE_START_DATE, vnDate } from '@/lib/ownerFinance.mjs';
import { purgeOldReceiptImages, receiptImageProblem, removeReceiptImages, signReceiptImages, uploadReceiptImage } from '@/lib/receiptImages.mjs';
import { issueNextVisitVoucher, sendVoucherZalo, voucherPayProblem } from '@/lib/voucherServer.mjs';
import { voucherValueText } from '@/lib/voucher.mjs';
import { sendOaText } from '@/lib/zaloOa';
import { qrTableLabel } from '@/lib/qrTableLabel.mjs';
import { makeEinvoiceDb } from '@/lib/einvoiceDb.mjs';
import { makeTransport } from '@/lib/einvoiceTransport.mjs';
import { issueOneNow } from '@/lib/einvoiceRun.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const SOURCE = /^(qr:[A-Z0-9]{8}|cash:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i;
const MAX_AMOUNT = 1_000_000_000;
const missingTable = error => ['PGRST205', '42P01', '42703'].includes(error?.code);
const fail = (error, status = 400) => NextResponse.json({ error }, { status, headers });

// Bàn vừa đóng → tặng mã "hẹn lần sau" cho SĐT của bill (Admin > Voucher bật/tắt).
// Bàn đã đóng xong rồi: lỗi ở đây chỉ ghi log, không bao giờ làm hỏng việc thanh toán.
// Tin Zalo gửi sau (không bắt nhân viên chờ Zalo trả lời).
async function giveNextVisitVoucher(db, orderIds) {
  try {
    const { voucher, created } = await issueNextVisitVoucher(db, { orderIds });
    if (!voucher || !created) return null;
    sendVoucherZalo(db, voucher, { send: sendOaText, log: m => console.log('[receipts] voucher', m) })
      .catch(error => console.error('[receipts] voucher zalo', error));
    return { code: voucher.code, valueText: voucherValueText(voucher), name: voucher.customer_name || null };
  } catch (error) {
    console.error('[receipts] next voucher', error);
    return null;
  }
}

// Bill có voucher mà tiền món giờ dưới mức tối thiểu của mã (áp mã rồi bỏ bớt món) → chưa cho đóng bàn.
// Lỗi khi kiểm thì không chặn thanh toán.
async function voucherBlocksPay(db, orderIds) {
  try {
    return await voucherPayProblem(db, orderIds);
  } catch (error) {
    console.error('[receipts] voucher check', error);
    return null;
  }
}

async function requireStaff(request) {
  const session = await getStaffSession(request);
  if (session.code !== 200) return { code: session.code };
  return session;
}

// Bill giấy theo id, hoặc theo source khi gửi từ trang Mã QR.
// Ảnh CK lúc đóng bàn dùng chung cho mọi bill của lần thu đó: chỉ xoá file cũ khi không còn bill nào trỏ tới
// (chụp lại ảnh cho 1 bill không được làm mất ảnh của các bill cùng bàn). Không đọc được thì giữ file.
async function unusedImages(db, paths) {
  const list = [...new Set(paths.filter(Boolean))];
  if (!list.length) return [];
  const [ck, cash] = await Promise.all([
    db.from('finance_revenue_ledger').select('transfer_image_path').in('transfer_image_path', list),
    db.from('finance_revenue_ledger').select('cash_image_path').in('cash_image_path', list),
  ]);
  if (ck.error || cash.error) return [];
  const used = new Set([...(ck.data || []).map(r => r.transfer_image_path), ...(cash.data || []).map(r => r.cash_image_path)]);
  return list.filter(p => !used.has(p));
}

const paperKey = form => form.get('source') ? { key: 'source', id: form.get('source') } : { key: 'id', id: form.get('receipt_id') };
const validKey = (key, id) => !!id && (key === 'source' ? SOURCE : UUID).test(id);

function denied(code) {
  return fail(code === 503 ? 'Không kiểm tra được đăng nhập.' : 'Cần đăng nhập nhân viên.', code);
}

async function activeAccounts(db) {
  const { data, error } = await db.from('bank_accounts').select('id, bank_name, account_name, account_number, is_active').order('sort_order');
  if (error) throw error;
  return (data || []).filter(a => a.is_active).map(a => ({
    id: a.id, name: [a.bank_name, a.account_name].filter(Boolean).join(' · ') || 'Tài khoản', last4: String(a.account_number || '').slice(-4),
  }));
}

// Cài đặt hóa đơn điện tử (finance_settings key 'einvoice'); null nếu chưa áp migration.
async function readEinvoiceConfig(db) {
  const { data, error } = await db.from('finance_settings').select('value').eq('key', 'einvoice').maybeSingle();
  if (error) return null;
  return data?.value || null;
}

// Chuẩn hóa thông tin người mua khách nhập ở modal thanh toán. Trả { buyer } hoặc { error }.
// Cá nhân cần họ tên; công ty cần tên đơn vị + mã số thuế.
function sanitizeBuyer(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'Thiếu thông tin người mua.' };
  const type = raw.type === 'company' ? 'company' : 'personal';
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  const buyer = {
    type, name: s(raw.name), legal_name: s(raw.legal_name), tax_code: s(raw.tax_code),
    address: s(raw.address), email: s(raw.email), phone: s(raw.phone),
  };
  if (type === 'personal' && !buyer.name) return { error: 'Cá nhân cần nhập họ tên.' };
  if (type === 'company') {
    if (!buyer.name && !buyer.legal_name) return { error: 'Công ty cần nhập tên đơn vị.' };
    if (!buyer.tax_code) return { error: 'Công ty cần nhập mã số thuế.' };
  }
  return { buyer };
}

export async function GET(request) {
  try {
    const session = await requireStaff(request);
    if (session.code !== 200) return denied(session.code);
    const db = statusDatabase();
    const today = vnDate(Date.now());
    purgeOldReceiptImages(db).catch(error => console.error('[receipts] purge', error));
    const [paper, transfers, accounts] = await Promise.all([
      db.from('finance_manual_receipts').select('*').eq('business_date', today).order('received_at', { ascending: false }),
      db.from('finance_revenue_ledger').select('order_id, paid_at, table_number, customer_name, amount, account_id, transfer_image_path')
        .eq('business_date', today).eq('payment_method', 'transfer').order('paid_at', { ascending: false }),
      activeAccounts(db),
    ]);
    for (const result of [paper, transfers]) {
      if (result.error) {
        if (missingTable(result.error)) return fail('Chưa cài bảng bill giấy trên cơ sở dữ liệu (owner_finance.sql).', 503);
        throw result.error;
      }
    }
    const urls = await signReceiptImages(db, [
      ...paper.data.flatMap(r => [r.image_path, r.transfer_image_path]),
      ...transfers.data.map(r => r.transfer_image_path),
    ]);
    return NextResponse.json({
      today, startDate: FINANCE_START_DATE, accounts, me: { id: session.user.id, role: session.user.role },
      paperBills: paper.data.map(r => ({
        id: r.id, receivedAt: r.received_at, amount: Number(r.amount), paymentMethod: r.payment_method, accountId: r.account_id,
        tableLabel: r.table_label, note: r.note, createdByName: r.created_by_name, mine: r.created_by_id === session.user.id,
        imageUrl: urls[r.image_path] || null, transferImageUrl: urls[r.transfer_image_path] || null,
      })),
      transferBills: transfers.data.map(r => ({
        orderId: r.order_id, paidAt: r.paid_at, tableNumber: r.table_number, customerName: r.customer_name,
        amount: Number(r.amount), accountId: r.account_id, transferImageUrl: urls[r.transfer_image_path] || null,
      })),
    }, { headers });
  } catch (error) {
    console.error('[receipts] GET', error);
    return fail('Không tải được dữ liệu, thử lại.', 500);
  }
}

export async function POST(request) {
  try {
    const session = await requireStaff(request);
    if (session.code !== 200) return denied(session.code);
    const form = await request.formData().catch(() => null);
    if (!form) return fail('Dữ liệu gửi lên không hợp lệ.');
    const action = form.get('action');
    const db = statusDatabase();
    const today = vnDate(Date.now());
    const isAdmin = session.user.role === 'admin';

    if (action === 'create_paper') {
      const amount = Math.round(Number(String(form.get('amount') || '').replace(/\D/g, '')));
      const method = form.get('method');
      const accountId = form.get('account_id') || null;
      const image = form.get('image');
      const transferImage = form.get('transfer_image');
      if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) return fail('Nhập số tiền tổng của bill.');
      if (!['cash', 'transfer'].includes(method)) return fail('Chọn tiền mặt hay chuyển khoản.');
      const problem = receiptImageProblem(image);
      if (problem) return fail(problem === 'Thiếu ảnh.' ? 'Chụp ảnh tờ bill giấy trước khi lưu.' : problem);
      const hasTransferImage = transferImage && typeof transferImage !== 'string' && transferImage.size > 0;
      if (hasTransferImage) { const p = receiptImageProblem(transferImage); if (p) return fail(`Ảnh chuyển khoản: ${p}`); }
      if (method === 'transfer') {
        if (!accountId || !UUID.test(accountId)) return fail('Chọn thẻ nhận tiền.');
        if (!(await activeAccounts(db)).some(a => a.id === accountId)) return fail('Thẻ nhận tiền không hợp lệ.');
      }
      const imagePath = await uploadReceiptImage(db, image, 'bill');
      const transferPath = hasTransferImage && method === 'transfer' ? await uploadReceiptImage(db, transferImage, 'ck') : null;
      const { data, error } = await db.from('finance_manual_receipts').insert({
        business_date: today, amount, payment_method: method, account_id: method === 'transfer' ? accountId : null,
        table_label: String(form.get('table_label') || '').trim().slice(0, 40) || null,
        note: String(form.get('note') || '').trim().slice(0, 200) || null,
        image_path: imagePath, transfer_image_path: transferPath,
        created_by_id: session.user.id, created_by_name: session.user.full_name || null,
      }).select('id').single();
      if (error) {
        await removeReceiptImages(db, [imagePath, transferPath]);
        if (missingTable(error)) return fail('Chưa cài bảng bill giấy trên cơ sở dữ liệu (owner_finance.sql).', 503);
        throw error;
      }
      return NextResponse.json({ ok: true, id: data.id }, { headers });
    }

    if (action === 'attach_transfer') {
      const image = form.get('image');
      const problem = receiptImageProblem(image);
      if (problem) return fail(problem);
      // Ngay sau "Đã nhận tiền": một ảnh cho tất cả bill của bàn vừa thanh toán.
      const orderIds = String(form.get('order_ids') || '').split(',').map(s => s.trim()).filter(Boolean);
      if (orderIds.length) {
        if (orderIds.length > 50 || !orderIds.every(id => UUID.test(id))) return fail('Danh sách bill không hợp lệ.');
        const { data: rows, error } = await db.from('finance_revenue_ledger').select('order_id, transfer_image_path, payment_method, business_date').in('order_id', orderIds);
        if (error) throw error;
        const targets = (rows || []).filter(r => r.payment_method === 'transfer' && (isAdmin || (r.business_date === today && !r.transfer_image_path)));
        if (!targets.length) return fail('Không tìm thấy bill chuyển khoản chưa có ảnh vừa thanh toán trong sổ.', 404);
        const path = await uploadReceiptImage(db, image, 'ck');
        const update = await db.from('finance_revenue_ledger')
          .update({ transfer_image_path: path, transfer_image_by: session.user.full_name || null })
          .in('order_id', targets.map(r => r.order_id));
        if (update.error) { await removeReceiptImages(db, [path]); throw update.error; }
        // Ảnh cũ không còn dòng nào dùng thì xoá.
        const old = [...new Set(targets.map(r => r.transfer_image_path).filter(p => p && p !== path))];
        await removeReceiptImages(db, await unusedImages(db, old));
        return NextResponse.json({ ok: true, bills: targets.length }, { headers });
      }
      const orderId = form.get('order_id');
      const table = orderId ? 'finance_revenue_ledger' : 'finance_manual_receipts';
      const { key, id } = orderId ? { key: 'order_id', id: orderId } : paperKey(form);
      if (!validKey(key, id)) return fail('Thiếu bill cần thêm ảnh.');
      const { data: row, error } = await db.from(table).select(`${key}, transfer_image_path, payment_method, business_date`).eq(key, id).maybeSingle();
      if (error) throw error;
      if (!row || row.payment_method !== 'transfer') return fail('Không tìm thấy bill chuyển khoản này.', 404);
      // Nhân viên chỉ thêm ảnh cho bill hôm nay chưa có ảnh; admin thêm / đổi cho mọi ngày.
      if (!isAdmin && row.business_date !== today) return fail('Chỉ thêm ảnh cho bill hôm nay.', 403);
      if (!isAdmin && row.transfer_image_path) return fail('Bill này đã có ảnh chuyển khoản. Chỉ chủ quán được đổi ảnh.', 403);
      const path = await uploadReceiptImage(db, image, 'ck');
      const patch = orderId ? { transfer_image_path: path, transfer_image_by: session.user.full_name || null } : { transfer_image_path: path };
      const update = await db.from(table).update(patch).eq(key, id);
      if (update.error) { await removeReceiptImages(db, [path]); throw update.error; }
      await removeReceiptImages(db, await unusedImages(db, [row.transfer_image_path]));
      return NextResponse.json({ ok: true }, { headers });
    }

    if (action === 'attach_bill') {
      const image = form.get('image');
      const problem = receiptImageProblem(image);
      if (problem) return fail(problem);
      const { key, id } = paperKey(form);
      if (!validKey(key, id)) return fail('Thiếu bill cần thêm ảnh.');
      const { data: row, error } = await db.from('finance_manual_receipts').select('id, image_path, business_date').eq(key, id).maybeSingle();
      if (error) throw error;
      if (!row) return fail('Không tìm thấy bill giấy này.', 404);
      if (!isAdmin && row.business_date !== today) return fail('Chỉ thêm ảnh cho bill hôm nay.', 403);
      if (!isAdmin && row.image_path) return fail('Bill này đã có ảnh. Chỉ chủ quán được đổi ảnh.', 403);
      const path = await uploadReceiptImage(db, image, 'bill');
      const update = await db.from('finance_manual_receipts').update({ image_path: path }).eq('id', row.id);
      if (update.error) { await removeReceiptImages(db, [path]); throw update.error; }
      await removeReceiptImages(db, [row.image_path]);
      return NextResponse.json({ ok: true }, { headers });
    }

    if (action === 'qr_confirm' || action === 'qr_cash') {
      const cash = action === 'qr_cash';
      const image = form.get('image');
      const problem = receiptImageProblem(image);
      if (problem) return fail(problem === 'Thiếu ảnh.' ? 'Chụp tờ bill hoặc màn hình điện thoại khách trước khi xác nhận.' : problem);
      const amount = Number(form.get('amount'));
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) return fail('Số tiền không hợp lệ.');
      const code = String(form.get(cash ? 'receipt_id' : 'code') || '');
      const accountId = String(form.get('account_id') || '');
      if (cash ? !UUID.test(code) : (!/^[A-Z0-9]{8}$/.test(code) || !UUID.test(accountId))) return fail('Thiếu mã giao dịch.');
      const kind = !cash && form.get('kind') !== 'bill' ? 'ck' : 'bill';
      const tableLabel = qrTableLabel(form.get('table_label'));
      // Lưu ảnh trước: tiền chỉ được ghi khi ảnh đã nằm trong kho.
      const path = await uploadReceiptImage(db, image, kind);
      const { data, error } = cash
        ? await db.rpc('record_custom_cash_receipt', { p_id: code, p_amount: amount })
        : await db.rpc('confirm_custom_qr_payment', { p_code: code, p_expected_amount: amount, p_account_id: accountId });
      if (error || !data?.success) {
        await removeReceiptImages(db, [path]);
        // P0001 = câu báo lỗi tiếng Việt do hàm SQL tự đặt (mã không khớp, đã huỷ...).
        return fail(error?.code === 'P0001' ? error.message : 'Chưa ghi được tiền, thử lại.');
      }
      const column = kind === 'bill' ? 'image_path' : 'transfer_image_path';
      const { data: row, error: rowError } = await db.from('finance_manual_receipts').select('id, image_path, transfer_image_path, table_label')
        .eq('source', `${cash ? 'cash' : 'qr'}:${code}`).maybeSingle();
      if (rowError || !row) {
        // Tiền đã ghi; chỉ thiếu dòng Sổ thu chi (trigger chưa cài / lỗi) → không giữ ảnh mồ côi.
        console.error('[receipts] QR page receipt missing', rowError || code);
        await removeReceiptImages(db, [path]);
        return NextResponse.json({ ok: true, photoSaved: false, alreadyDone: !!data.already_completed }, { headers });
      }
      // Bàn chỉ ghi lần đầu: bấm lại (mạng chậm) mà gõ bàn khác thì không đổi bàn của khoản đã ghi.
      const patch = { [column]: path, created_by_name: `Trang Mã QR · ${session.user.full_name || 'nhân viên'}` };
      if (tableLabel && !row.table_label) patch.table_label = tableLabel;
      const update = await db.from('finance_manual_receipts').update(patch).eq('id', row.id);
      if (update.error) { await removeReceiptImages(db, [path]); throw update.error; }
      await removeReceiptImages(db, [row[column]]);
      return NextResponse.json({ ok: true, photoSaved: true, alreadyDone: !!data.already_completed }, { headers });
    }

    if (action === 'table_pay') {
      const method = form.get('method');
      if (!['cash', 'transfer'].includes(method)) return fail('Chọn tiền mặt hay chuyển khoản.');
      const tableId = String(form.get('table_id') || '');
      const orderIds = String(form.get('order_ids') || '').split(',').map(s => s.trim()).filter(Boolean);
      if (!UUID.test(tableId) || !orderIds.length || orderIds.length > 50 || !orderIds.every(id => UUID.test(id))) return fail('Bàn hoặc bill không hợp lệ.');
      const amount = Number(form.get('amount'));
      if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) return fail('Số tiền không hợp lệ.');
      const accountId = method === 'transfer' ? String(form.get('account_id') || '') : null;
      if (method === 'transfer' && !UUID.test(accountId)) return fail('Thiếu thẻ nhận tiền.');
      const image = form.get('image');
      const hasImage = !!image && typeof image !== 'string' && image.size > 0;
      const skipReason = String(form.get('skip_reason') || '').trim().slice(0, 200);
      if (hasImage) {
        const problem = receiptImageProblem(image);
        if (problem) return fail(problem);
      } else if (method === 'transfer' && skipReason.length < 3) {
        return fail('Chụp màn hình chuyển khoản của khách trước khi đóng bàn.');
      }
      const voucherProblem = await voucherBlocksPay(db, orderIds);
      if (voucherProblem) return NextResponse.json({ error: voucherProblem, reason: 'voucher_min_bill' }, { status: 409, headers });
      // Lưu ảnh trước: bàn chỉ được đóng khi ảnh đã nằm trong kho.
      const path = hasImage ? await uploadReceiptImage(db, image, method === 'cash' ? 'cash' : 'ck') : null;
      const rpcArgs = {
        p_table_id: tableId, p_expected_order_ids: orderIds, p_expected_amount: amount, p_payment_method: method,
        p_account_id: accountId, p_hide_stats: form.get('hide_stats') === '1',
        p_staff_id: session.user.id, p_staff_name: session.user.full_name || null,
        p_transaction_code: method === 'transfer' ? String(form.get('transaction_code') || '') || null : null,
      };
      // Khách yêu cầu xuất HĐĐT → ép bill vào Thống kê (không ẩn, không purge), kể cả vượt hạn mức.
      // Chỉ gửi khi cần (cần bản hàm có p_force_stats) để đơn thường vẫn chạy với hàm gốc 9 tham số.
      if (form.get('force_stats') === '1') rpcArgs.p_force_stats = true;
      const { data, error } = await db.rpc('complete_table_payment_atomic', rpcArgs);
      if (error || !data?.success) {
        await removeReceiptImages(db, [path]);
        // Bill đổi món / số tiền lúc thanh toán → trang Bàn đọc lại và cho kiểm tra lại.
        if (!error) return NextResponse.json({ error: 'Bill đã thay đổi.', reason: data?.reason || null, total: data?.total ?? null }, { status: 409, headers });
        return fail(error.code === 'P0001' ? error.message : 'Chưa đóng được bàn, thử lại.');
      }
      const by = session.user.full_name || null;
      const nextVoucher = await giveNextVisitVoucher(db, orderIds);
      // Tiền mặt không ảnh, không lý do: không có gì gắn vào Sổ thu chi.
      if (!hasImage && skipReason.length < 3) return NextResponse.json({ ok: true, photoSaved: false, ...(nextVoucher ? { nextVoucher } : {}) }, { headers });
      // Chuyển khoản: trigger ghi sổ lấy thẻ từ mã QR của bàn lúc còn chờ (có thể là thẻ khác) → ghi lại
      // đúng thẻ nhận tiền của lần đóng bàn này (hàm đóng bàn trả về thẻ đã cộng tiền).
      const card = method === 'transfer' ? { account_id: UUID.test(data.account_id || '') ? data.account_id : accountId } : {};
      const patch = !hasImage ? { photo_skip_reason: skipReason, photo_by: by, ...card }
        : method === 'cash' ? { cash_image_path: path, photo_by: by } : { transfer_image_path: path, transfer_image_by: by, photo_by: by, ...card };
      // Sổ thu chi đã ghi bill (trigger capture_finance_revenue, cùng giao dịch đóng bàn).
      const update = await db.from('finance_revenue_ledger').update(patch).in('order_id', orderIds).select('order_id');
      const photoSaved = !update.error && (update.data || []).length > 0;
      if (!photoSaved) {
        console.error('[receipts] table photo', update.error || 'no ledger rows');
        await removeReceiptImages(db, [path]);
      }
      return NextResponse.json({ ok: true, photoSaved, ...(nextVoucher ? { nextVoucher } : {}) }, { headers });
    }

    // Xuất hóa đơn điện tử NGAY cho (các) đơn vừa đóng bàn, theo yêu cầu khách. order_ids = danh sách
    // order (bình thường đã gộp còn 1). buyer = JSON người mua. Trả link PDF để nhân viên tự gửi khách.
    // Tạo einvoice_jobs + ghi số hiệu lên orders → cron không xuất lần 2. Tôn trọng draft_mode.
    if (action === 'einvoice_issue') {
      const orderIds = String(form.get('order_ids') || '').split(',').map(s => s.trim()).filter(id => UUID.test(id));
      if (orderIds.length === 0) return fail('Thiếu mã đơn để xuất hóa đơn.');
      let buyerRaw = null;
      try { buyerRaw = JSON.parse(String(form.get('buyer') || 'null')); } catch { return fail('Thông tin người mua không hợp lệ.'); }
      const { buyer, error: buyerErr } = sanitizeBuyer(buyerRaw);
      if (buyerErr) return fail(buyerErr);

      const config = await readEinvoiceConfig(db);
      if (!config) return fail('Chưa áp migration einvoice_sepay.sql.', 503);
      if (!config.enabled) return fail('Hóa đơn điện tử đang tắt.');
      if (!config.provider_account_id) return fail('Chưa cấu hình tài khoản phát hành hóa đơn.');

      const edb = makeEinvoiceDb(db);
      const transport = makeTransport();
      const results = [];
      for (const orderId of orderIds) {
        try {
          const r = await issueOneNow({ db: edb, transport, config, orderId, buyer, log: (...a) => console.error('[einvoice issue]', ...a) });
          results.push(r);
        } catch (e) {
          console.error('[receipts] einvoice_issue', orderId, e);
          results.push({ ok: false, status: 'error', order_id: orderId, error: e?.message || 'Lỗi xuất hóa đơn' });
        }
      }
      return NextResponse.json({ ok: true, draft_mode: config.draft_mode === true, results }, { headers });
    }

    if (action === 'delete_paper') {
      const id = form.get('id');
      if (!id || !UUID.test(id)) return fail('Thiếu bill giấy cần xoá.');
      const { data: row, error } = await db.from('finance_manual_receipts').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      if (!row) return fail('Không tìm thấy bill giấy.', 404);
      // Bill giấy đã lưu: nhân viên không xoá được (kể cả bill mình vừa nhập) — nhập sai thì báo chủ quán.
      if (!isAdmin) return fail('Bill giấy đã lưu thì chỉ chủ quán được xoá. Nhập sai thì báo chủ quán.', 403);
      const del = await db.from('finance_manual_receipts').delete().eq('id', id);
      if (del.error) throw del.error;
      await removeReceiptImages(db, [row.image_path, row.transfer_image_path]);
      return NextResponse.json({ ok: true }, { headers });
    }

    return fail('Thao tác không hợp lệ.');
  } catch (error) {
    console.error('[receipts] POST', error);
    return fail('Không lưu được, thử lại.', 500);
  }
}
