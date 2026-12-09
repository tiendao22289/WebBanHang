/**
 * /api/admin/finance — Sổ thu chi của chủ quán (chỉ admin).
 *
 * GET ?month=YYYY-MM  → doanh thu thật từng ngày (finance_revenue_ledger),
 *                       tiền đi chợ trong Sổ tay, nước ngọt, lương, chi cố định.
 * GET ?date=YYYY-MM-DD → chi tiết 1 ngày: từng bill + từng phiếu Sổ tay.
 * GET ?items=1&from&to → bán ra theo món, nhập vào theo hàng Sổ tay, gom theo nhóm.
 * GET ?report=YYYY-MM-DD → báo cáo ngày như tin Zalo, cho trang /thongke.
 * GET ?expenses=day|week|month|year&date= → từng khoản chi của kỳ, chia nhóm (tab Khoản chi).
 * POST {action:'save_item_group'|'delete_item_group'} → nhóm so bán / nhập.
 * POST {action:'add'|'delete'} → thêm/xoá khoản tự nhập (nước ngọt, lương, cố định).
 * POST {action:'close'}       → chốt sổ ngày (tiền mặt đếm được, tiền thật từng tài khoản).
 * GET  ?zalo=1               → trạng thái báo cáo Zalo hằng ngày (trang Cài đặt).
 * POST {action:'copy_fixed'}  → chép chi cố định của tháng trước sang tháng đang xem.
 * POST {action:'verify'}      → đánh dấu bill chuyển khoản đã / chưa đối chiếu.
 * POST {action:'check_day', date} → máy kiểm tra ngay một ngày (bill thiếu, CK chưa ảnh, đóng bàn không ảnh,
 *                                huỷ / bớt món, Sổ tay lệch) và lưu kết quả. Mỗi sáng việc này tự chạy cho hôm qua.
 * POST {action:'zalo_link_code'|'zalo_unlink'|'zalo_test'|'zalo_set_enabled'} → báo cáo Zalo hằng ngày.
 * POST {action:'daily_report'} + header x-finance-report-key → gửi báo cáo
 *      (workflow "Finance Daily Report" gọi lúc 8 giờ sáng, không cần đăng nhập).
 * POST {action:'day_audit', date?} + header x-finance-report-key (khoá 'finance-day-audit') → kiểm tra tổng thể
 *      một ngày, CHỈ ĐỌC (workflow "Finance Day Audit"); không tên khách / nhân viên trong kết quả.
 *
 * Chạy bằng service role vì các bảng sổ thu chi đã chặn anon. Không liên quan
 * tới /admin/stats.
 */
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { sendOaText } from '@/lib/zaloOa';
import { notesDayData, notesRangeData, notesReportMessages, packMessages } from '@/lib/notesReport.mjs';
import { compareBlock, compareData, lossBlock, lossData, staffBlock, staffData, staffRangeData } from '@/lib/dailyInsights.mjs';
import { AUTO_CLOSE_BY } from '@/lib/attendanceRules.mjs';
import { AUTO_CHECK_BY, AUTO_CHECK_HOUR, dayCheck } from '@/lib/dayCheck.mjs';
import { dayAudit } from '@/lib/dayAudit.mjs';
import { LINK_CODE_MINUTES, REPORT_SECTIONS, readReportSettings, reportPlan, reportSections, reportStatus, saveReportSettings, validSendAt } from '@/lib/financeZaloLink.mjs';
import { getStaffSession, statusDatabase } from '@/lib/statusAuth';
import { purgeOldReceiptImages, signReceiptImages } from '@/lib/receiptImages.mjs';
import { loadPayrollMonth, readClosedDays, readLateRules } from '@/lib/payrollMonth.mjs';
import { claimText, payrollCost } from '@/lib/payroll.mjs';
import { addCosts, addItemCosts, namedCostList } from '@/lib/noteCategories.mjs';
import { makeEinvoiceDb } from '@/lib/einvoiceDb.mjs';
import { makeTransport } from '@/lib/einvoiceTransport.mjs';
import { runEinvoiceOnce } from '@/lib/einvoiceRun.mjs';
import { allOpenDebts } from '@/lib/notesDebts.mjs';
import { spiceCostByDay, spiceDayData } from '@/lib/spiceOrders.mjs';
import { EXPENSE_PERIODS, expenseBreakdown, expensePeriod, monthsBetween, periodCostTotal } from '@/lib/expenseBreakdown.mjs';
import { FINANCE_START_DATE, FIXED_CATEGORIES, dayCostTotal, billHasStaff, billStaff, checkoutKey, closeDifferences, dailyReportText, dailyWarnings, groupPaidBills, isMonthKey, itemKey, shoppingParts, summarizeItems, monthBounds, noteCost, noteLineWarnings, noteMismatch, plainName, suspiciousNoteItems, summarizeMonth, vnDate, vnDayStartIso } from '@/lib/ownerFinance.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
const missingTable = error => ['PGRST205', '42P01'].includes(error?.code);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Lương không nhập tay nữa: Sổ thu chi tự lấy theo chấm công (trang Lương).
const KINDS = ['drink', 'fixed', 'custom'];
const CATEGORY_SCOPES = ['salary', 'fixed', 'tab'];
const MAX_CATEGORIES_PER_SCOPE = 30;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const MAX_AMOUNT = 10_000_000_000;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// Ảnh CK chỉ giữ 3 tháng — bill cũ hơn thì không còn "thiếu ảnh" để chụp bổ sung.
const photoKeepFrom = today => addDays(today, -90);

async function requireOwner(request) {
  const session = await getStaffSession(request);
  if (session.code !== 200) return { code: session.code };
  return session.user.role === 'admin' ? session : { code: 403 };
}

function deny(code) {
  const error = code === 503 ? 'Không kiểm tra được quyền admin.' : 'Chỉ admin được xem sổ thu chi.';
  return NextResponse.json({ error }, { status: code, headers });
}

// PostgREST trả tối đa 1000 dòng mỗi lần → đọc theo trang cho đủ cả tháng.
async function readAll(build) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) return rows;
  }
}

// Đọc theo từng nhóm giá trị (bộ lọc .in() có giới hạn độ dài địa chỉ).
async function readChunks(values, read, size = 100) {
  const rows = [];
  for (const part of inChunks(values, size)) rows.push(...await read(part));
  return rows;
}

// Tra cứu hiện một dòng cho một lần đóng bàn: thêm các bill cùng lần thu (cùng giờ thanh toán, cách trả, thẻ)
// mà bộ lọc không lấy (vd. bill kia đã đối chiếu), để dòng gộp đủ bill và đúng tổng tiền bàn.
async function wholeCheckouts(db, bills) {
  const have = new Set(bills.map(b => b.order_id));
  const keys = new Set(bills.map(checkoutKey));
  const times = [...new Set(bills.map(b => b.paid_at).filter(Boolean))];
  const same = await readChunks(times, chunk => readAll(() => db.from('finance_revenue_ledger')
    .select('order_id, paid_at, payment_method, account_id').in('paid_at', chunk).order('order_id')), 50);
  const missing = same.filter(b => !have.has(b.order_id) && keys.has(checkoutKey(b))).map(b => b.order_id);
  if (!missing.length) return bills;
  return [...bills, ...await readChunks(missing, ids => readAll(() => db.from('finance_revenue_ledger').select('*').in('order_id', ids).order('order_id')))];
}

function parseNoteItems(note) {
  try {
    if (!note.content?.includes('structured_expense')) return null;
    const data = JSON.parse(note.content);
    // Bỏ các dòng mẫu chưa điền giá ("Tiền rau", "Tiền gia vị"...).
    return (data.items || []).filter(i => i.name && String(i.price || '').trim()).map(i => ({
      name: i.name, qty: i.qty || '', price: i.price || '', paymentStatus: i.paymentStatus || 'full', creditor: i.creditor || '',
      debtAmount: i.debtAmount || '', paid_amount: Number(i.paid_amount) || 0,
      // Bill của mối (đường dẫn ảnh; trang ngày đổi thành link xem billUrl), ảnh chọn từ máy, lý do không có bill.
      ...(typeof i.bill_photo === 'string' ? { bill: i.bill_photo, ...(i.bill_from === 'gallery' ? { billFrom: 'gallery' } : {}) } : {}),
      ...(String(i.no_bill || '').trim() ? { noBill: String(i.no_bill).trim() } : {}),
    }));
  } catch { return null; }
}

function noteView(note) {
  const items = parseNoteItems(note);
  let text = note.content || '';
  if (items) { try { text = JSON.parse(note.content).note || ''; } catch { text = ''; } }
  return { id: note.id, createdAt: note.created_at, staffName: note.staff?.full_name || '', cost: noteCost(note),
    suspicious: suspiciousNoteItems(items).map(i => `${i.name}: ${i.price}`),
    // Tổng phiếu đã lưu khác tổng các dòng tính lại (lỗi cũ "2,5kg" → 25kg...); cảnh báo từng dòng.
    mismatch: noteMismatch(note), lineWarnings: noteLineWarnings(note),
    paid: Number(note.amount) || 0, debt: Number(note.debt) || 0,
    debtLeft: Math.max(0, (Number(note.debt) || 0) - (Number(note.paid_debt) || 0)), items, text: text.slice(0, 500) };
}

// Nợ Sổ tay còn lại tới giờ (mọi phiếu chưa trả hết): tổng + theo chủ nợ (người bán) — như trang Sổ tay.
async function openNoteDebts(db) {
  const rows = await readAll(() => db.from('staff_notes').select('id, created_at, content, debt, paid_debt, staff_id, staff ( full_name )')
    .eq('note_type', 'expense').gt('debt', 0).order('created_at', { ascending: true }).order('id'));
  const lines = allOpenDebts(rows.filter(n => (Number(n.debt) || 0) > (Number(n.paid_debt) || 0)));
  const by = {};
  for (const l of lines) { const k = l.creditor || 'Không ghi người bán'; by[k] = (by[k] || 0) + l.left; }
  return { total: lines.reduce((s, l) => s + l.left, 0), count: lines.length,
    byCreditor: Object.entries(by).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount) };
}

const notesBetween = (db, fromIso, toIso) => readAll(() => db.from('staff_notes')
  .select('id, created_at, note_type, amount, debt, paid_debt, content, staff ( full_name )')
  .eq('note_type', 'expense').gte('created_at', fromIso).lt('created_at', toIso)
  .order('created_at', { ascending: true }).order('id'));

// Mục / tab tự đặt (kể cả đã ẩn, để khoản cũ vẫn có tên). Chưa cài bảng → [].
const readCategories = db => db.from('finance_categories').select('*').order('created_at')
  .then(r => { if (r.error) { if (missingTable(r.error)) return []; throw r.error; } return r.data || []; });

// Bill giấy (nhập tay). Chưa cài bảng → [].
const readPaper = (db, from, to) => db.from('finance_manual_receipts').select('*')
  .gte('business_date', from).lt('business_date', to).order('received_at', { ascending: true })
  .then(r => { if (r.error) { if (missingTable(r.error)) return []; throw r.error; } return r.data || []; });

const readClose = (db, date) => db.from('finance_day_closes').select('*').eq('business_date', date).maybeSingle()
  .then(r => { if (r.error && !missingTable(r.error)) throw r.error; return r.data || null; });

/**
 * Bill đã thanh toán (còn trong lịch sử bàn 10 giờ) mà chưa có trong sổ,
 * tính từ ngày sổ bắt đầu — kể cả bill thu trước lúc cài bảng sổ trong ngày
 * đó, miễn lịch sử bàn còn giữ. Lịch sử bàn không có thì bỏ qua.
 */
async function findMissingBills(db) {
  const probe = await db.from('finance_revenue_ledger').select('order_id').limit(1);
  if (probe.error) throw probe.error; // chưa cài bảng sổ → báo lên trên
  const since = vnDayStartIso(FINANCE_START_DATE);
  const history = await db.from('table_bill_history').select('order_id, paid_at, snapshot')
    .gt('expires_at', new Date().toISOString()).gte('paid_at', since).order('paid_at', { ascending: true });
  if (history.error) { if (missingTable(history.error)) return []; throw history.error; }
  const rows = history.data || [];
  if (!rows.length) return [];
  const recorded = await db.from('finance_revenue_ledger').select('order_id').in('order_id', rows.map(r => r.order_id));
  if (recorded.error) throw recorded.error;
  const have = new Set((recorded.data || []).map(r => r.order_id));
  return rows.filter(r => !have.has(r.order_id)).map(r => ({
    orderId: r.order_id, paidAt: r.paid_at, tableNumber: r.snapshot?.table_number ?? null,
    customerName: r.snapshot?.customer_name || null, paymentMethod: r.snapshot?.payment_method || null,
    amount: Math.max(0, (r.snapshot?.order_items || []).reduce((sum, i) => sum + (Number(i.unit_price) || 0) * (Number(i.quantity) || 0), 0)),
    snapshot: r.snapshot,
  }));
}

/**
 * Tự bổ sung vào sổ các bill đã thu mà trigger ghi sổ bỏ sót (lỗi hiếm), lấy
 * từ lịch sử bàn 10 giờ — để sổ không thiếu bill nào. Bỏ qua bill đã được
 * mở lại / huỷ sau khi thu (còn trong orders nhưng không còn 'paid'); bill đã
 * bị dọn khỏi orders thì vẫn bổ sung vì lịch sử bàn chỉ ghi lúc thanh toán.
 * Không đụng tới orders hay trang Thống kê.
 */
async function repairMissingBills(db) {
  const missing = await findMissingBills(db);
  if (!missing.length) return { recovered: [], unrecovered: [] };
  const ids = missing.map(m => m.orderId);
  const orders = await db.from('orders').select('id, status').in('id', ids);
  if (orders.error) throw orders.error;
  const statusById = new Map((orders.data || []).map(o => [o.id, o.status]));
  // Tài khoản nhận tiền: giao dịch QR của đúng bill (có thể đã bị dọn → để trống).
  const accountOf = async orderId => {
    const { data } = await db.from('payment_transactions').select('order_ids, account_id')
      .like('order_ids', `%${orderId}%`).in('status', ['pending', 'completed']);
    return (data || []).find(t => t.account_id && String(t.order_ids || '').split(',').includes(orderId))?.account_id || null;
  };
  const recovered = [], unrecovered = [];
  for (const bill of missing) {
    const status = statusById.get(bill.orderId);
    if (status && status !== 'paid') continue; // mở lại / huỷ sau khi thu → không phải doanh thu
    const items = (bill.snapshot?.order_items || []).map(i => ({
      name: i.item_name || i.menu_item?.name || null, quantity: i.quantity, unit_price: i.unit_price,
      options: i.item_options ?? null, is_gift: i.is_gift ?? null, added_by: i.added_by_name ?? null, wheel_gift: i.note === 'Quà tặng từ vòng quay may mắn',
    }));
    const { error } = await db.from('finance_revenue_ledger').upsert({
      order_id: bill.orderId, paid_at: bill.paidAt, business_date: vnDate(bill.paidAt),
      table_number: bill.tableNumber === null ? null : String(bill.tableNumber), customer_name: bill.customerName,
      payment_method: bill.paymentMethod, account_id: bill.paymentMethod === 'transfer' ? await accountOf(bill.orderId) : null,
      amount: bill.amount, items, paid_by_name: bill.snapshot?.paid_by_name ?? null, created_by_name: bill.snapshot?.created_by_name ?? null,
    }, { onConflict: 'order_id', ignoreDuplicates: true });
    const view = { orderId: bill.orderId, paidAt: bill.paidAt, tableNumber: bill.tableNumber, customerName: bill.customerName, paymentMethod: bill.paymentMethod, amount: bill.amount };
    if (error) { console.error('[admin/finance] repair', error); unrecovered.push(view); } else recovered.push(view);
  }
  return { recovered, unrecovered };
}

// Bill chuyển khoản trong khoảng ngày: chưa có ảnh CK / chưa đối chiếu.
// Chưa có ảnh = không ảnh CK và không ghi lý do lúc đóng bàn (như máy tự kiểm tra 5 giờ sáng: đóng bàn
// có lý do được chấp nhận, báo riêng ở "Đóng bàn không chụp ảnh"). Khoản ghi ở trang Mã QR / bill giấy: ảnh tờ bill
// cũng tính là có ảnh (trang Mã QR cho chụp tờ bill thay màn hình ĐT khách; bill giấy bắt buộc ảnh tờ bill, ảnh CK không bắt buộc).
// byDay: thêm số đếm của từng ngày (tab Hôm nay và danh sách "Các ngày trong tháng" ở cuối tab đó).
async function transferAlerts(db, from, to, today, { byDay = false } = {}) {
  const keepFrom = photoKeepFrom(today);
  const [bills, paper] = await Promise.all([
    readAll(() => db.from('finance_revenue_ledger').select('order_id, business_date, transfer_image_path, photo_skip_reason, verified_at')
      .eq('payment_method', 'transfer').gte('business_date', from).lt('business_date', addDays(to, 1)).order('order_id')),
    readAll(() => db.from('finance_manual_receipts').select('id, business_date, transfer_image_path, image_path, verified_at')
      .eq('payment_method', 'transfer').gte('business_date', from).lt('business_date', addDays(to, 1)).order('id'))
      .catch(error => { if (missingTable(error)) return []; throw error; }),
  ]);
  const rows = [...bills, ...paper];
  const noPhoto = r => !r.transfer_image_path && !r.image_path && !r.photo_skip_reason && r.business_date >= keepFrom;
  const out = {
    missingPhoto: rows.filter(noPhoto).length,
    unchecked: rows.filter(r => !r.verified_at).length,
  };
  if (byDay) {
    out.byDay = {};
    for (const r of rows) {
      const d = out.byDay[r.business_date] ||= { missingPhoto: 0, unchecked: 0 };
      if (noPhoto(r)) d.missingPhoto += 1;
      if (!r.verified_at) d.unchecked += 1;
    }
  }
  return out;
}

// Số liệu cả tháng (dùng cho trang Tổng quan và báo cáo Zalo).
async function loadMonth(db, month, today) {
  const { start, next } = monthBounds(month);
  const revenue = await readAll(() => db.from('finance_revenue_ledger')
    .select('order_id, business_date, amount, payment_method, account_id')
    .gte('business_date', start).lt('business_date', next).order('order_id'));
  const [notes, entriesResult, accountsResult, staffResult, closesResult, categories, paperBills, noteCategories, spiceOrders] = await Promise.all([
    notesBetween(db, vnDayStartIso(start), vnDayStartIso(next)),
    db.from('finance_entries').select('*').gte('entry_date', start).lt('entry_date', next).order('entry_date').order('created_at'),
    db.from('bank_accounts').select('id, account_name, bank_name, account_number').order('sort_order'),
    db.from('staff').select('id, full_name').order('full_name'),
    db.from('finance_day_closes').select('*').gte('business_date', start).lt('business_date', next),
    readCategories(db),
    readPaper(db, start, next),
    readNoteCategories(db),
    readSpiceOrders(db, start, next),
  ]);
  for (const result of [entriesResult, accountsResult, staffResult]) if (result.error) throw result.error;
  if (closesResult.error && !missingTable(closesResult.error)) throw closesResult.error;
  const entries = entriesResult.data || [];
  // Lương mỗi ngày theo chấm công (cùng công thức trang Lương). Đọc lỗi thì sổ vẫn mở, báo chưa có lương.
  let wages = null;
  try {
    const [year, monthNo] = month.split('-').map(Number);
    wages = payrollCost({ year, month: monthNo, ...await loadPayrollMonth(db, year, monthNo) });
  } catch (error) { console.error('[admin/finance] wages', error); }
  return {
    entries, categories, noteCategories, notes, wages, spiceOrders,
    summary: summarizeMonth({ month, revenue, paperBills, notes, entries, closes: closesResult.data || [], checks: await readChecks(db, start, next), categories, wages, today, spices: spiceCostByDay(spiceOrders) }),
    accounts: (accountsResult.data || []).map(a => ({ id: a.id, name: [a.bank_name, a.account_name].filter(Boolean).join(' · ') || 'Tài khoản', last4: String(a.account_number || '').slice(-4) })),
    staff: (staffResult.data || []).map(s => s.full_name).filter(Boolean),
  };
}

// Kết quả máy tự kiểm tra các ngày from..to (chỉ phần tóm tắt). Chưa cài bảng → [].
const readChecks = (db, from, next) => db.from('finance_day_checks').select('business_date, problems, checked_by, checked_at')
  .gte('business_date', from).lt('business_date', next)
  .then(r => { if (r.error) { if (missingTable(r.error)) return []; throw r.error; } return r.data || []; });
const readCheck = (db, date) => db.from('finance_day_checks').select('*').eq('business_date', date).maybeSingle()
  .then(r => { if (r.error) { if (missingTable(r.error)) return null; throw r.error; } return r.data?.result || null; });

/**
 * Máy kiểm tra một ngày và lưu kết quả: tự bổ sung bill bị sót trước, rồi xem bill đã thu (orders) mà sổ chưa
 * có, bill CK chưa ảnh, đóng bàn không ảnh, bill huỷ / món bị bớt sau khi in bếp, phiếu Sổ tay lệch.
 */
async function runDayCheck(db, date, today, by = AUTO_CHECK_BY) {
  const range = { start: new Date(vnDayStartIso(date)), end: new Date(vnDayStartIso(addDays(date, 1))) };
  let repair = { recovered: [], unrecovered: [] };
  try { repair = await repairMissingBills(db); } catch (error) { console.error('[admin/finance] check repair', error); }
  const onDay = b => vnDate(b.paidAt) === date;
  const [ledger, paper, paidOrders, loss, notes] = await Promise.all([
    readAll(() => db.from('finance_revenue_ledger').select('*').eq('business_date', date).order('order_id')),
    readPaper(db, date, addDays(date, 1)),
    readAll(() => db.from('orders').select('id, table_id, paid_at, total_amount, payment_method, customer_phone').eq('status', 'paid')
      .gte('paid_at', range.start.toISOString()).lt('paid_at', range.end.toISOString()).order('id')),
    lossInputs(db, { from: date, to: date, range }).then(lossData).catch(error => { console.error('[admin/finance] check loss', error); return null; }),
    notesBetween(db, range.start.toISOString(), range.end.toISOString()).then(rows => rows.map(noteView)),
  ]);
  // Bill đã thu mà sổ chưa có (trigger ghi sổ lỗi, lịch sử bàn đã hết hạn nên không tự bổ sung được).
  const inBook = new Set(ledger.map(r => r.order_id));
  const tables = new Map(((await db.from('tables').select('id, table_number')).data || []).map(t => [t.id, t.table_number]));
  const unrecorded = [
    ...repair.unrecovered.filter(onDay),
    ...paidOrders.filter(o => !inBook.has(o.id) && o.customer_phone !== 'BAO_BEP' && !repair.unrecovered.some(u => u.orderId === o.id))
      .map(o => ({ orderId: o.id, tableNumber: tables.get(o.table_id) ?? null, paidAt: o.paid_at, amount: Number(o.total_amount) || 0, paymentMethod: o.payment_method })),
  ];
  const result = dayCheck({ date, ledger, paper, unrecorded, recovered: repair.recovered.filter(onDay), loss, notes,
    keepPhotosFrom: photoKeepFrom(today), checkedAt: new Date().toISOString(), by });
  const { error } = await db.from('finance_day_checks').upsert({ business_date: date, result, problems: result.problems, checked_by: by, checked_at: result.checkedAt }, { onConflict: 'business_date' });
  if (error && !missingTable(error)) throw error;
  return result;
}

// Mỗi sáng: kiểm tra ngày hôm qua nếu chưa có kết quả sau khi ngày đó đã xong (chủ bấm "Kiểm tra ngay" giữa ngày
// thì sáng hôm sau máy vẫn kiểm tra lại cho đủ cả ngày).
async function ensureDayCheck(db, date, today) {
  if (date < FINANCE_START_DATE) return null;
  const done = await db.from('finance_day_checks').select('checked_at').eq('business_date', date).maybeSingle();
  if (done.error) { if (missingTable(done.error)) return null; throw done.error; }
  const dayOver = new Date(Date.parse(vnDayStartIso(addDays(date, 1))) + AUTO_CHECK_HOUR * 3600000).getTime();
  if (done.data && Date.parse(done.data.checked_at) >= dayOver) return null;
  return runDayCheck(db, date, today);
}

/**
 * Kiểm tra tổng thể một ngày, CHỈ ĐỌC (workflow "Finance Day Audit" trên máy quán): như runDayCheck nhưng không tự
 * bổ sung bill sót, không lưu kết quả; thêm bill còn mở, chấm công, phiếu Sổ tay bị xoá, giảm giá / món tặng.
 * Trả về dayAudit() — không tên / SĐT khách, không tên nhân viên (nhật ký workflow ai cũng xem được).
 */
async function auditDay(db, date, today) {
  const range = { start: new Date(vnDayStartIso(date)), end: new Date(vnDayStartIso(addDays(date, 1))) };
  const [from, to] = [range.start.toISOString(), range.end.toISOString()];
  const quiet = (name, promise, fallback) => promise.catch(error => { console.error(`[admin/finance] audit ${name}`, error); return fallback; });
  const [ledger, paper, paidOrders, dayOrders, lossIn, noteRows, staffIn, pending, fixes, deleted, missing, tableRows] = await Promise.all([
    readAll(() => db.from('finance_revenue_ledger').select('*').eq('business_date', date).order('order_id')),
    readPaper(db, date, addDays(date, 1)),
    readAll(() => db.from('orders').select('id, table_id, paid_at, total_amount, payment_method, customer_phone').eq('status', 'paid')
      .gte('paid_at', from).lt('paid_at', to).order('id')),
    readAll(() => db.from('orders').select('id, table_id, status, total_amount, created_at, customer_phone').gte('created_at', from).lt('created_at', to).order('id')),
    quiet('loss', lossInputs(db, { from: date, to: date, range }), null),
    quiet('notes', notesBetween(db, from, to), []),
    quiet('staff', staffInputs(db, { from: date, to: date, range }), null),
    pendingStaffRequests(db),
    db.from('attendance_fix_requests').select('staff_id, reason').eq('status', 'pending').then(r => r.data || []),
    db.from('staff_data_audit').select('changed_at').eq('table_name', 'staff_notes').eq('op', 'DELETE').gte('changed_at', from).lt('changed_at', to)
      .then(r => (r.error ? [] : r.data || [])),
    // Lịch sử bàn chỉ giữ 10 giờ: kiểm tra muộn thì phần này rỗng, bill thiếu chỉ còn dò qua orders.
    quiet('missing', findMissingBills(db), []),
    db.from('tables').select('id, table_number').then(r => r.data || []),
  ]);
  const tables = new Map(tableRows.map(t => [t.id, t.table_number]));
  const inBook = new Set(ledger.map(r => r.order_id));
  // Bill sót còn trong lịch sử bàn: bỏ bill đã mở lại / huỷ sau khi thu (như repairMissingBills, nhưng không ghi gì).
  const missingDay = missing.filter(m => vnDate(m.paidAt) === date);
  const statusOf = new Map();
  for (const part of inChunks(missingDay.map(m => m.orderId))) {
    const { data } = await db.from('orders').select('id, status').in('id', part);
    for (const o of data || []) statusOf.set(o.id, o.status);
  }
  const fromHistory = missingDay.filter(m => !statusOf.has(m.orderId) || statusOf.get(m.orderId) === 'paid');
  const unrecorded = [
    ...fromHistory,
    ...paidOrders.filter(o => !inBook.has(o.id) && o.customer_phone !== 'BAO_BEP' && !fromHistory.some(m => m.orderId === o.id))
      .map(o => ({ orderId: o.id, tableNumber: tables.get(o.table_id) ?? null, paidAt: o.paid_at, amount: Number(o.total_amount) || 0, paymentMethod: o.payment_method })),
  ];
  const loss = lossIn ? lossData(lossIn) : null;
  const notes = noteRows.map(noteView);
  const check = dayCheck({ date, ledger, paper, unrecorded, loss, notes, keepPhotosFrom: photoKeepFrom(today), checkedAt: new Date().toISOString(), by: 'Kiểm tra ngày (chỉ đọc)' });
  // Bill tạo trong ngày còn chưa thu / chưa huỷ lúc kiểm tra (quên đóng bàn, bill treo).
  const openOrders = dayOrders.filter(o => !['paid', 'cancelled'].includes(o.status) && o.customer_phone !== 'BAO_BEP')
    .map(o => ({ ...o, table: tables.get(o.table_id) ?? null }));
  const staff = staffIn ? staffData({ ...staffIn, pending, fixes, staffNames: {}, date }) : null;
  return dayAudit({ date, check, ledger, paper, openOrders, staff, notes, deletedNotes: deleted.length, loss });
}

// Workflow trên máy chủ ký bằng khoá service role (không cần thêm bí mật mới). purpose: việc được làm —
// 'finance-daily-report' (gửi báo cáo, tự kiểm tra sáng) hoặc 'finance-day-audit' (kiểm tra ngày chỉ đọc).
function reportKeyOk(request, purpose = 'finance-daily-report') {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const given = String(request.headers?.get?.('x-finance-report-key') || '');
  if (secret.length < 20 || !given) return false;
  const want = createHmac('sha256', secret).update(purpose).digest('hex');
  return given.length === want.length && timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

// Cài đặt hóa đơn điện tử (finance_settings key 'einvoice'); null nếu chưa áp migration einvoice_sepay.sql.
async function readEinvoiceConfig(db) {
  const { data, error } = await db.from('finance_settings').select('value').eq('key', 'einvoice').maybeSingle();
  if (error) return null;
  return data?.value || null;
}

// Hóa đơn điện tử còn lỗi / đang chờ của một ngày, để nhắc trong báo cáo Zalo. null = chưa áp
// migration hoặc chưa bật (không nhắc). failed/pending = 0 khi mọi hóa đơn đã xuất xong.
async function einvoiceReportSummary(db, date) {
  const config = await readEinvoiceConfig(db);
  if (!config || !config.enabled) return null;
  const { data, error } = await db.from('einvoice_jobs').select('status').eq('business_date', date);
  if (error) return null;
  const list = data || [];
  return {
    failed: list.filter(j => j.status === 'failed').length,
    pending: list.filter(j => j.status === 'queued' || j.status === 'submitted').length,
  };
}

// Đơn nhân viên đang chờ chủ duyệt (ứng lương, báo nghỉ) + khoản chi hộ quán chờ duyệt (request_type 'expense'; bảng chưa có thì bỏ qua).
async function pendingStaffRequests(db) {
  const [reqs, claims, peers] = await Promise.all([
    db.from('payroll_requests').select('staff_id, request_type, amount, days, reason').eq('status', 'pending').then(r => r.data || []),
    db.from('payroll_expense_claims').select('*').eq('status', 'pending').then(r => (r.error ? [] : r.data || [])),
    db.from('payroll_peer_reports').select('reporter_id, staff_id, reason').eq('status', 'pending').then(r => (r.error ? [] : r.data || [])),
  ]);
  // Báo lỗi đồng nghiệp: dòng của người báo, lý do ghi kèm tên người bị báo.
  let names = new Map();
  if (peers.length) {
    const { data } = await db.from('staff').select('id, full_name').in('id', [...new Set(peers.map(p => p.staff_id))]);
    names = new Map((data || []).map(p => [p.id, p.full_name || 'Nhân viên']));
  }
  return [...reqs, ...claims.map(c => ({ staff_id: c.staff_id, request_type: 'expense', amount: Number(c.amount) || 0, days: null,
    reason: `${c.item} · ${claimText(c)}` })),
    ...peers.map(p => ({ staff_id: p.reporter_id, request_type: 'peer', amount: 0, days: null, reason: `${names.get(p.staff_id) || 'Nhân viên'}: ${p.reason}` }))];
}

const inChunks = (list, size = 150) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** Thất thoát / nhân viên / so sánh của một ngày: [{ key, text, data? }] (lỗi từng phần không chặn phần khác). */
// Số liệu để tính thất thoát trong các ngày from..to (bill đã thu, ảnh chụp món lúc in bếp, món đã chuyển
// bàn, bill huỷ, giá menu để ước giá món tặng). range: { start, end } theo giờ VN của from..to.
async function lossInputs(db, { from, to, range }) {
  const ledgerDay = await readAll(() => db.from('finance_revenue_ledger').select('order_id, table_number, paid_at, amount, items')
    .gte('business_date', from).lt('business_date', addDays(to, 1)).order('order_id'));
  const menu = (await db.from('menu_items').select('id, name, price, options')).data || [];
  const menuName = new Map(menu.map(m => [m.id, m.name]));
  const menuPrice = new Map(menu.map(m => [String(m.name || '').trim().toLowerCase(), Number(m.price) || 0]));
  const since = new Date(range.start.getTime() - 12 * 3600000).toISOString();
  const jobs = await readAll(() => db.from('print_jobs').select('id, order_id, order_ids, order_items_at_queue').gte('created_at', since).lt('created_at', range.end.toISOString()).order('id'));
  const printed = new Map();
  const printedIn = new Map();
  for (const job of jobs) {
    const snap = (job.order_items_at_queue || []).map(i => ({ ...i, name: i.item_name || menuName.get(i.menu_item_id) || 'Món' }));
    for (const orderId of new Set([job.order_id, ...(job.order_ids || [])].filter(Boolean))) {
      const own = snap.filter(i => !i.order_id || i.order_id === orderId);
      printed.set(orderId, [...(printed.get(orderId) || []), own]);
      for (const i of own) if (i.id) printedIn.set(i.id, (printedIn.get(i.id) || new Set()).add(orderId));
    }
  }
  // Món đang nằm ở bill khác bill đã in nó (chuyển / gộp bàn) thì không phải bị bớt. Một món có thể in
  // dưới nhiều bill (bill phụ trước khi gộp, rồi hoá đơn bill chính) nên nhớ mọi bill đã in.
  const movedIds = new Set();
  for (const part of inChunks([...printedIn.keys()])) {
    const { data } = await db.from('order_items').select('id, order_id').in('id', part);
    for (const row of data || []) if ([...(printedIn.get(row.id) || [])].some(id => id !== row.order_id)) movedIds.add(row.id);
  }
  const tables = new Map(((await db.from('tables').select('id, table_number')).data || []).map(t => [t.id, t.table_number]));
  const cancelled = ((await db.from('orders').select('id, table_id, total_amount, cancelled_by_name, cancelled_at, created_at').eq('status', 'cancelled')
    .gte('created_at', new Date(range.start.getTime() - 24 * 3600000).toISOString()).lt('created_at', range.end.toISOString())).data || [])
    .filter(o => { const t = new Date(o.cancelled_at || o.created_at).getTime(); return t >= range.start.getTime() && t < range.end.getTime(); })
    .map(o => ({ ...o, table_number: tables.get(o.table_id) }));
  return { ledgerDay, printed, movedIds, cancelled, menuPrice, menuItems: menu };
}

// Chấm công các ngày from..to (lấy dư 1 ngày hai đầu: lượt dọn quán sau nửa đêm thuộc ca hôm trước), lần quét
// bị cảnh báo / chặn, giờ làm, ca quên ra ca, lần chủ duyệt giờ ngoài ca.
async function staffInputs(db, { from, to, range }) {
  const [sessions, scans, settings, shifts, hours, closedDays, lateRules] = await Promise.all([
    readAll(() => db.from('attendance_sessions').select('*').gte('date', addDays(from, -1)).lte('date', addDays(to, 1)).order('clock_in')),
    readAll(() => db.from('checkin_scans').select('staff_id, action, warnings, created_at').gte('created_at', range.start.toISOString()).lt('created_at', range.end.toISOString()).order('created_at')),
    db.from('checkin_settings').select('*').eq('id', 1).maybeSingle().then(r => r.data || null),
    db.from('staff_shifts').select('*').then(r => r.data || []),
    db.from('checkin_hours').select('*').then(r => r.data || []),
    // Ngày quán nghỉ: chủ gọi vào làm thì không báo trễ / về sớm (như trang Lương). Lỗi đọc thì báo như thường.
    readClosedDays(db, from, to).catch(error => { console.error('[admin/finance] closed days', error); return []; }),
    // Luật đi trễ / về sớm: về sớm có bị trừ lương không (báo cáo ghi "trừ lương"). Lỗi đọc: theo cách cũ.
    readLateRules(db).catch(error => { console.error('[admin/finance] late rules', error); return []; }),
  ]);
  const ids = sessions.map(s => s.id);
  const autoRows = [], reviews = [];
  for (const part of inChunks(ids)) {
    const [a, r] = await Promise.all([
      // Ca máy tự đóng vì quên ra ca: dấu nằm ở nhật ký sửa giờ.
      db.from('attendance_changes').select('attendance_id').eq('changed_by', AUTO_CLOSE_BY).in('attendance_id', part).then(x => x.data || []),
      db.from('attendance_extra_reviews').select('*').in('attendance_id', part).then(x => x.data || []),
    ]);
    autoRows.push(...a); reviews.push(...r);
  }
  const autoIds = new Set(autoRows.map(r => r.attendance_id));
  sessions.forEach(s => { s.auto_closed = autoIds.has(s.id); });
  return { sessions, alerts: scans.filter(s => s.action === 'blocked' || s.warnings?.length), settings, shifts, hours, reviews, closedDays, lateRules };
}

// Phiếu Sổ tay tới hết khoảng (để tính nợ), các lần trả nợ, phiếu bị xoá trong khoảng, tên nhân viên.
async function notesInputs(db, range) {
  const [allNotes, payments, deleted, staff] = await Promise.all([
    readAll(() => db.from('staff_notes').select('id, staff_id, note_type, content, amount, debt, paid_debt, created_at, staff ( full_name )')
      .lt('created_at', range.end.toISOString()).order('created_at').order('id')),
    // Đọc theo trang: quá 1000 lần trả nợ thì không sót lần nào (số trả nợ, còn nợ tính từ đây).
    readAll(() => db.from('staff_note_payments').select('note_id, item_index, amount, paid_at, paid_from_note_id, created_by_name').order('paid_at').order('id')).catch(() => []),
    // Phiếu bị xoá trong khoảng (nhật ký trong DB).
    db.from('staff_data_audit').select('changed_at, old_row, staff_id').eq('table_name', 'staff_notes').eq('op', 'DELETE')
      .gte('changed_at', range.start.toISOString()).lt('changed_at', range.end.toISOString()).then(r => (r.error ? [] : r.data || [])),
    db.from('staff').select('id, full_name').then(r => (r.error ? [] : r.data || [])),
  ]);
  return { allNotes, payments, deleted, staffNames: Object.fromEntries(staff.map(x => [x.id, x.full_name])) };
}

const datesFrom = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };
// Kỳ xem của trang /thongke: tuần T2–CN chứa ngày / tháng của ngày. start / end: phần đã có số (từ ngày sổ bắt
// đầu tới hôm nay); prevStart / prevEnd: cùng số ngày của kỳ trước để so sánh.
function periodRange(period, date, today) {
  let from, to, prevFrom;
  if (period === 'week') {
    from = addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
    to = addDays(from, 6);
    prevFrom = addDays(from, -7);
  } else {
    from = `${date.slice(0, 7)}-01`;
    to = addDays(monthBounds(date.slice(0, 7)).next, -1);
    const [y, m] = date.slice(0, 7).split('-').map(Number);
    prevFrom = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
  }
  const end = to < today ? to : today;
  const start = from < FINANCE_START_DATE ? FINANCE_START_DATE : from;
  const span = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  const prevEndFull = period === 'week' ? addDays(prevFrom, 6) : addDays(from, -1);
  const prevEnd = addDays(prevFrom, span) < prevEndFull ? addDays(prevFrom, span) : prevEndFull;
  return { from, to, start, end, prevStart: prevFrom, prevEnd };
}

// Lỗi nhân viên tự ghi trong ngày (trang Lương của họ): { staff_id, reason, amount, note }. Cột chưa cài / lỗi đọc: không có.
async function selfFinesOn(db, date) {
  const { data: meta, error } = await db.from('payroll_violation_meta').select('violation_id, staff_id, note').eq('fine_date', date).eq('self_reported', true);
  if (error || !meta?.length) return [];
  const { data: rows, error: e } = await db.from('payroll_violations').select('id, staff_id, reason, amount, created_at').in('id', meta.map(m => m.violation_id));
  if (e) { console.error('[admin/finance] self fines', e); return []; }
  const noteOf = new Map(meta.map(m => [m.violation_id, m.note]));
  return (rows || []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .map(v => ({ staff_id: v.staff_id, reason: v.reason, amount: Number(v.amount) || 0, note: noteOf.get(v.id) || null }));
}

async function insightBlocks(db, { date, range, sections }) {
  const blocks = [];
  const staffNames = Object.fromEntries(((await db.from('staff').select('id, full_name')).data || []).map(s => [s.id, s.full_name]));
  let ledgerDay = null;
  if (sections.loss) {
    try {
      const input = await lossInputs(db, { from: date, to: date, range });
      ledgerDay = input.ledgerDay;
      blocks.push({ key: 'loss', text: lossBlock(input), data: lossData(input) });
    } catch (error) { console.error('[admin/finance] loss block', error); }
  }
  if (sections.staff) {
    try {
      const [input, pending, fixes, selfFines] = await Promise.all([
        staffInputs(db, { from: date, to: date, range }),
        pendingStaffRequests(db),
        db.from('attendance_fix_requests').select('staff_id, reason').eq('status', 'pending').then(r => r.data || []),
        selfFinesOn(db, date),
      ]);
      const args = { ...input, pending, fixes, selfFines, staffNames, date };
      blocks.push({ key: 'staff', text: staffBlock(args), data: staffData(args) });
    } catch (error) { console.error('[admin/finance] staff block', error); }
  }
  if (sections.compare) {
    try {
      if (!ledgerDay) ledgerDay = await readAll(() => db.from('finance_revenue_ledger').select('order_id, table_number, paid_at, amount, items').eq('business_date', date).order('order_id'));
      const revenueOf = async d => {
        if (d < FINANCE_START_DATE) return null;
        const [bills, paper] = await Promise.all([
          readAll(() => db.from('finance_revenue_ledger').select('order_id, amount').eq('business_date', d).order('order_id')),
          db.from('finance_manual_receipts').select('amount').eq('business_date', d).then(r => r.data || []),
        ]);
        return { revenue: [...bills, ...paper].reduce((a, x) => a + (Number(x.amount) || 0), 0), bills: bills.length + paper.length };
      };
      const [day, prev, week] = await Promise.all([revenueOf(date), revenueOf(addDays(date, -1)), revenueOf(addDays(date, -7))]);
      const weekdayLabel = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][new Date(`${date}T00:00:00Z`).getUTCDay()];
      const totals = day || { revenue: 0, bills: 0 };
      blocks.push({ key: 'compare', text: compareBlock({ day: totals, prev, week, weekdayLabel, ledgerDay }), data: { ...compareData({ day: totals, prev, week, ledgerDay }), weekdayLabel } });
    } catch (error) { console.error('[admin/finance] compare block', error); }
  }
  return blocks;
}

/**
 * Dựng báo cáo một ngày (tin tổng kết + các tin chi tiết) — dùng chung cho
 * Zalo và trang /thongke, để hai nơi luôn cùng con số.
 */
async function buildDailyReport(db, { date, today, title, sections, forZalo = true }) {
  if (date < FINANCE_START_DATE) return { ok: false, error: 'Ngày này trước khi sổ bắt đầu.' };
  try { await repairMissingBills(db); } catch (error) { console.error('[admin/finance] repair', error); }
  const { summary, accounts, noteCategories } = await loadMonth(db, date.slice(0, 7), today);
  const day = summary.days.find(d => d.date === date);
  if (!day) return { ok: false, error: 'Không có số liệu ngày này.' };
  const upTo = summary.days.filter(d => d.date <= date);
  // Tháng tới nay như Sổ thu chi xem tháng: thưởng − phạt lương cả tháng (không thuộc ngày nào) cũng trừ vào lãi.
  const monthTotals = { revenue: upTo.reduce((s, d) => s + d.revenue, 0), profit: upTo.reduce((s, d) => s + d.profit, 0) - (Number(summary.totals.salaryExtra) || 0) };
  const alerts = await transferAlerts(db, monthBounds(date.slice(0, 7)).start, date, today).catch(() => ({}));
  const check = await readCheck(db, date).catch(error => { console.error('[admin/finance] read check', error); return null; });
  const wagesReady = summary.wagesReady;
  const einvoice = await einvoiceReportSummary(db, date).catch(error => { console.error('[admin/finance] einvoice summary', error); return null; });
  const text = dailyReportText({ day, monthTotals, accounts, alerts, check, today, noteCategories, title, forZalo, wagesReady, einvoice });
  // Các tin sau: thất thoát / nhân viên / so sánh, rồi Sổ tay của ngày (lỗi ở đây không chặn tin tổng kết).
  const range = { start: new Date(vnDayStartIso(date)), end: new Date(vnDayStartIso(addDays(date, 1))) };
  let insights = [];
  let insightMessages = [];
  try {
    const [, m, d] = date.split('-');
    insights = await insightBlocks(db, { date, range, sections });
    insightMessages = packMessages(`📊 Chi tiết ${d}/${m}`, insights.map(b => b.text));
  } catch (error) { console.error('[admin/finance] insights', error); }
  let notesMessages = [];
  let notesData = null;
  if (sections.notes) try {
    const input = await notesInputs(db, range);
    const dayNotes = input.allNotes.filter(n => new Date(n.created_at).getTime() >= range.start.getTime());
    notesMessages = notesReportMessages({ date, dayNotes, ...input, range });
    notesData = notesDayData({ date, dayNotes, ...input, range });
  } catch (error) { console.error('[admin/finance] notes report', error); }
  return { ok: true, text, details: [...insightMessages, ...notesMessages],
    // Dữ liệu cho trang /thongke vẽ thẻ số, biểu đồ.
    view: { day, monthTotals, accounts, noteCategories, warnings: dailyWarnings({ day, accounts, alerts, today, wagesReady }), insights, notes: notesMessages, notesData, check } };
}

const REPORT_PAGE = 'https://ocbaokhang.online/thongke';

/**
 * Gửi báo cáo một ngày tới các Zalo đã liên kết. scheduled = lần gửi tự động
 * buổi sáng: mỗi ngày chỉ gửi một lần, và không gửi khi chủ quán tắt Zalo.
 */
async function sendDailyReport(db, { date, today, scheduled }) {
  const settings = await readReportSettings(db);
  if (!settings) return { ok: false, error: 'Chưa cài bảng cài đặt sổ thu chi (owner_finance.sql).' };
  if (!settings.ownerIds.length) return { ok: false, error: 'Chưa liên kết Zalo nhận báo cáo.' };
  if (scheduled && settings.enabled === false) return { ok: true, skipped: 'đã tắt gửi Zalo' };
  if (scheduled && settings.lastSentDate === date) return { ok: true, skipped: true };
  // Báo cáo kèm kết quả máy tự kiểm tra của ngày đó (kiểm tra trước nếu chưa có).
  await ensureDayCheck(db, date, today).catch(error => console.error('[admin/finance] report check', error));
  const report = await buildDailyReport(db, { date, today, title: scheduled ? 'Báo cáo' : 'Gửi thử', sections: reportSections(settings) });
  if (!report.ok) return report;
  const text = `${report.text}\n\nXem trên web: ${REPORT_PAGE}?date=${date}`;
  const results = [];
  for (const id of settings.ownerIds) {
    const first = await sendOaText(db, id, text).catch(error => ({ ok: false, detail: error.message }));
    results.push(first);
    if (!first.ok) continue;
    for (const message of report.details) await sendOaText(db, id, message).catch(error => console.error('[admin/finance] report message', error));
  }
  const sent = results.filter(r => r.ok).length;
  const failed = results.find(r => !r.ok);
  const lastError = failed ? `${new Date().toISOString()} ${JSON.stringify(failed.detail ?? '')}`.slice(0, 300) : null;
  const latest = await readReportSettings(db);
  await saveReportSettings(db, { ...latest, lastSentAt: new Date().toISOString(), lastError, ...(scheduled && sent ? { lastSentDate: date } : {}) });
  return sent
    ? { ok: true, sent, total: results.length }
    : { ok: false, error: 'Zalo không gửi được. Mở Zalo, nhắn "ok" cho OA của quán rồi thử lại.' };
}

// Loại "Khác" của dòng hàng Sổ tay (xăng xe, sửa chữa…): finance_settings['note_categories'].
// Đơn gia vị đã nhận trong [from, to) (theo ngày nhận) — chi phí gia vị của ngày nhận. Chưa cài bảng → [].
async function readSpiceOrders(db, from, to) {
  try {
    return await readAll(() => db.from('spice_orders').select('id, supplier_id, items, received_at, received_date, cancelled_at')
      .gte('received_date', from).lt('received_date', to).order('id'));
  } catch (error) { if (missingTable(error)) return []; throw error; }
}
// Mục Gia vị của một ngày cho /thongke: từng món (giá tăng / giảm), đã trả trong ngày, nợ còn lại tới hết ngày đó.
async function spiceDay(db, date) {
  try {
    const [orders, payments, suppliers] = await Promise.all([
      readAll(() => db.from('spice_orders').select('id, supplier_id, items, received_at, received_date, cancelled_at, supplier_paid_at, paid_confirmed_at').lte('received_date', date).order('id')),
      readAll(() => db.from('spice_payments').select('id, supplier_id, amount, method, paid_date').lte('paid_date', date).order('id')),
      db.from('spice_suppliers').select('id, name'),
    ]);
    if (suppliers.error) throw suppliers.error;
    const data = spiceDayData({ orders, payments, date, supplierNames: Object.fromEntries((suppliers.data || []).map(x => [x.id, x.name])) });
    return data.orders || data.paid || data.debt ? data : null;
  } catch (error) { if (missingTable(error)) return null; throw error; }
}
async function readNoteCategories(db) {
  const { data, error } = await db.from('finance_settings').select('value').eq('key', 'note_categories').maybeSingle();
  if (error) { if (missingTable(error)) return []; throw error; }
  return Array.isArray(data?.value?.categories) ? data.value.categories : [];
}
// Chi của ngày / kỳ để hiện: đi chợ (hàng ốc), từng loại Khác của Sổ tay (kèm từng khoản theo tên: tiền nhà, tiền điện…),
// rồi các khoản còn lại.
const costList = (d, noteCategories) => [
  ...shoppingParts(d, noteCategories).map(p => [p.id ? `${p.name} (Sổ tay)` : 'Đi chợ', p.amount, p.items || null]),
  ['Gia vị', d.spices, namedCostList(d.costItems?.spices)],
  ['Chi trong ngày', d.drinks, namedCostList(d.costItems?.drinks)], ['Lương', d.salary], ['Chi cố định', d.fixedShare, namedCostList(d.costItems?.fixed)],
  ['Khác', d.customTotal, namedCostList(d.costItems?.custom)],
].filter(([, amount]) => amount > 0).map(([label, amount, items]) => ({ label, amount, ...(items?.length ? { items } : {}) }));

// Nhóm so bán ra / nhập vào (vd "Ốc hương"): finance_settings['item_groups'].
const MAX_ITEM_GROUPS = 60;
async function readItemGroups(db) {
  const { data, error } = await db.from('finance_settings').select('value').eq('key', 'item_groups').maybeSingle();
  if (error) { if (missingTable(error)) return null; throw error; }
  return Array.isArray(data?.value?.groups) ? data.value.groups : [];
}
async function saveItemGroups(db, groups) {
  const { error } = await db.from('finance_settings').upsert({ key: 'item_groups', value: { groups }, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
}

export async function GET(request) {
  try {
    const session = await requireOwner(request);
    if (session.code !== 200) return deny(session.code);
    const params = new URL(request.url).searchParams;
    const db = statusDatabase();
    const today = vnDate(Date.now());

    // Trạng thái báo cáo Zalo hằng ngày (trang Cài đặt).
    if (params.get('zalo')) return NextResponse.json({ zaloReport: reportStatus(await readReportSettings(db).catch(() => null)) }, { headers });

    // Bán ra theo món / nhập vào theo Sổ tay trong khoảng ngày.
    if (params.get('items')) {
      const to = DATE.test(params.get('to') || '') ? params.get('to') : today;
      const from = DATE.test(params.get('from') || '') ? params.get('from') : `${to.slice(0, 7)}-01`;
      if (from > to) return NextResponse.json({ error: 'Từ ngày phải trước đến ngày.' }, { status: 400, headers });
      if (addDays(from, 92) < to) return NextResponse.json({ error: 'Chỉ xem tối đa 3 tháng một lần.' }, { status: 400, headers });
      const start = from < FINANCE_START_DATE ? FINANCE_START_DATE : from;
      const next = addDays(to, 1);
      const [bills, paper, notes, drinks, groups, noteCategories] = await Promise.all([
        readAll(() => db.from('finance_revenue_ledger').select('order_id, items').gte('business_date', start).lt('business_date', next).order('order_id')),
        readPaper(db, start, next),
        notesBetween(db, vnDayStartIso(start), vnDayStartIso(next)),
        db.from('finance_entries').select('amount, label').eq('kind', 'drink').gte('entry_date', start).lt('entry_date', next)
          .then(r => { if (r.error) throw r.error; return r.data || []; }),
        readItemGroups(db),
        readNoteCategories(db),
      ]);
      const summary = summarizeItems({ bills, notes, drinks, groups: groups || [], noteCategories,
        paperRevenue: paper.reduce((s, p) => s + (Number(p.amount) || 0), 0) });
      return NextResponse.json({ from, to, ...summary, groupsReady: groups !== null }, { headers });
    }

    // Tra cứu bill (để đối chiếu ảnh chuyển khoản / ảnh bill giấy về sau).
    if (params.get('search')) {
      const to = DATE.test(params.get('to') || '') ? params.get('to') : today;
      const from = DATE.test(params.get('from') || '') ? params.get('from') : addDays(to, -6);
      if (from > to) return NextResponse.json({ error: 'Từ ngày phải trước đến ngày.' }, { status: 400, headers });
      if (addDays(from, 92) < to) return NextResponse.json({ error: 'Chỉ tra cứu tối đa 3 tháng một lần.' }, { status: 400, headers });
      const table = String(params.get('table') || '').trim().replace(/^b(àn)?\s*/i, '').slice(0, 20);
      const amount = Number(String(params.get('amount') || '').replace(/\D/g, '')) || null;
      const type = ['transfer', 'cash', 'paper'].includes(params.get('type')) ? params.get('type') : 'all';
      const onlyWithImage = params.get('image') === '1';
      // Bill CK chưa có ảnh, không ghi lý do lúc đóng bàn (ảnh còn giữ được) — để chụp bổ sung; khớp số "chưa có ảnh".
      const missingImage = params.get('image') === 'missing';
      const account = UUID.test(params.get('account') || '') ? params.get('account') : null;
      const check = ['checked', 'unchecked'].includes(params.get('check')) ? params.get('check') : null;
      // Tên nhân viên (thu tiền / gọi món / người nhập bill giấy), không phân biệt dấu.
      const staff = String(params.get('staff') || '').trim().slice(0, 40);
      const keepFrom = photoKeepFrom(today);
      // Thẻ / thiếu ảnh / đối chiếu chỉ có nghĩa với bill chuyển khoản.
      const transferOnly = !!(account || missingImage || check);
      const LIMIT = 200;

      let bills = [];
      if (type !== 'paper') {
        // Số tiền: khớp một bill hoặc tổng cả bàn trong một lần đóng bàn (khách chuyển khoản tổng tiền bàn).
        let amountIds = null;
        if (amount) {
          const light = await readAll(() => db.from('finance_revenue_ledger').select('order_id, paid_at, payment_method, account_id, amount')
            .gte('business_date', from).lt('business_date', addDays(to, 1)).order('order_id'));
          amountIds = groupPaidBills(light).filter(g => g.amount === amount || g.bills.some(b => Number(b.amount) === amount)).flatMap(g => g.orderIds);
        }
        // '*': cột ảnh tiền mặt / lý do không chụp có thể chưa cài (owner_finance.sql) — không làm hỏng tra cứu.
        const ledger = (ids = null) => {
          let q = db.from('finance_revenue_ledger').select('*')
            .gte('business_date', from).lt('business_date', addDays(to, 1)).order('paid_at', { ascending: false });
          if (ids) q = q.in('order_id', ids);
          if (table) q = q.eq('table_number', table);
          if (type === 'transfer' || type === 'cash') q = q.eq('payment_method', type);
          if (onlyWithImage) q = q.not('transfer_image_path', 'is', null);
          if (transferOnly) q = q.eq('payment_method', 'transfer');
          if (account) q = q.eq('account_id', account);
          if (missingImage) q = q.is('transfer_image_path', null).is('photo_skip_reason', null).gte('business_date', keepFrom);
          if (check === 'unchecked') q = q.is('verified_at', null);
          if (check === 'checked') q = q.not('verified_at', 'is', null);
          return q;
        };
        if (amountIds) {
          bills = (await readChunks(amountIds, ids => readAll(() => ledger(ids).order('order_id'))))
            .filter(b => !staff || billHasStaff(b, staff)).sort((a, b) => String(b.paid_at).localeCompare(String(a.paid_at))).slice(0, LIMIT);
        } else if (staff) {
          // Tên người thêm món nằm trong từng món (jsonb) → đọc cả khoảng ngày (tối đa 3 tháng) rồi lọc ở đây.
          bills = (await readAll(() => ledger().order('order_id'))).filter(b => billHasStaff(b, staff)).slice(0, LIMIT);
        } else {
          const r = await ledger().limit(LIMIT);
          if (r.error) throw r.error;
          bills = r.data || [];
        }
        bills = await wholeCheckouts(db, bills);
      }
      let paper = [];
      if (type === 'all' || type === 'paper' || type === 'transfer' || type === 'cash') {
        const receipts = () => {
          let q = db.from('finance_manual_receipts').select('*')
            .gte('business_date', from).lt('business_date', addDays(to, 1)).order('received_at', { ascending: false });
          if (table) q = q.ilike('table_label', `%${table}%`);
          if (amount) q = q.eq('amount', amount);
          if (type === 'transfer' || type === 'cash') q = q.eq('payment_method', type);
          return q;
        };
        const r = staff ? await readAll(() => receipts().order('id')).then(data => ({ data }), error => ({ error })) : await receipts().limit(LIMIT);
        if (r.error && !missingTable(r.error)) throw r.error;
        paper = (r.data || []).filter(p => (!staff || plainName(p.created_by_name).includes(plainName(staff)))
          && (!onlyWithImage || p.transfer_image_path || p.image_path)
          && (!transferOnly || p.payment_method === 'transfer')
          && (!account || p.account_id === account)
          && (!missingImage || (!p.transfer_image_path && !p.image_path && p.business_date >= keepFrom))
          && (check !== 'unchecked' || !p.verified_at) && (check !== 'checked' || !!p.verified_at)).slice(0, LIMIT);
      }
      const urls = await signReceiptImages(db, [...bills.flatMap(b => [b.transfer_image_path, b.cash_image_path]), ...paper.flatMap(p => [p.image_path, p.transfer_image_path])]);
      const results = [
        ...bills.map(b => ({ kind: 'bill', id: b.order_id, group: checkoutKey(b), at: b.paid_at, date: b.business_date, table: b.table_number, customer: b.customer_name,
          method: b.payment_method, accountId: b.account_id, amount: Number(b.amount), items: b.items || [],
          transferImageUrl: urls[b.transfer_image_path] || null, cashImageUrl: urls[b.cash_image_path] || null,
          imageExpired: !b.transfer_image_path && !b.cash_image_path && b.business_date < keepFrom,
          skipReason: b.photo_skip_reason || null, photoBy: b.photo_by || null, staff: billStaff(b),
          verifiedAt: b.verified_at || null, verifiedBy: b.verified_by || null })),
        ...paper.map(p => ({ kind: 'paper', id: p.id, at: p.received_at, date: p.business_date, table: p.table_label, customer: null,
          method: p.payment_method, accountId: p.account_id, amount: Number(p.amount), note: p.note, by: p.created_by_name,
          billImageUrl: urls[p.image_path] || null, transferImageUrl: urls[p.transfer_image_path] || null, imageExpired: !!p.images_purged_at,
          verifiedAt: p.verified_at || null, verifiedBy: p.verified_by || null })),
      ].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, LIMIT);
      // Danh sách bàn có bill trong khoảng ngày (không theo bộ lọc) để chủ quán bấm chọn nhanh.
      const [ledgerTables, paperTables] = await Promise.all([
        readAll(() => db.from('finance_revenue_ledger').select('table_number').gte('business_date', from).lt('business_date', addDays(to, 1)).order('order_id')),
        readAll(() => db.from('finance_manual_receipts').select('table_label').gte('business_date', from).lt('business_date', addDays(to, 1)).order('id'))
          .catch(error => { if (missingTable(error)) return []; throw error; }),
      ]);
      const counts = {};
      for (const label of [...ledgerTables.map(r => r.table_number), ...paperTables.map(r => r.table_label)]) {
        const key = String(label || '').trim().replace(/^b(àn)?\s*/i, '');
        if (key) counts[key] = (counts[key] || 0) + 1;
      }
      const tables = Object.entries(counts).map(([name, count]) => ({ name, count }))
        .sort((a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }));
      const alerts = await transferAlerts(db, from, to, today).catch(() => null);
      // Gợi ý tên khi gõ ô "Tên nhân viên" (cả người đã nghỉ, vì bill cũ vẫn mang tên họ).
      const staffNames = await db.from('staff').select('full_name')
        .then(r => [...new Set((r.data || []).map(x => String(x.full_name || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'vi')), () => []);
      return NextResponse.json({ from, to, results, tables, alerts, staffNames, truncated: bills.length >= LIMIT || paper.length >= LIMIT }, { headers });
    }

    // Tab "Khoản chi": từng khoản chi của ngày / tuần / tháng / năm, chia nhóm; tổng khớp số chi của trang Hôm nay / Thống kê.
    const expenses = params.get('expenses');
    if (expenses) {
      const date = params.get('date') || today;
      if (!EXPENSE_PERIODS.includes(expenses) || !DATE.test(date) || date > today) return NextResponse.json({ error: 'Kỳ xem không hợp lệ.' }, { status: 400, headers });
      const p = expensePeriod(expenses, date, today);
      if (p.end < p.start) return NextResponse.json({ ...p, today, startDate: FINANCE_START_DATE, total: 0, expected: 0, diff: 0, groups: [], empty: 'Kỳ này trước khi sổ bắt đầu.' }, { headers });
      const loaded = [];
      for (const month of monthsBetween(p.start, p.end)) loaded.push({ month, ...await loadMonth(db, month, today) });
      const suppliers = await db.from('spice_suppliers').select('id, name').then(r => (r.error ? [] : r.data || []), () => []);
      const months = loaded.map(l => ({ month: l.month, summary: l.summary, notes: l.notes, entries: l.entries, categories: l.categories, wages: l.wages, spiceOrders: l.spiceOrders }));
      const result = expenseBreakdown({ period: expenses, start: p.start, end: p.end, months, noteCategories: loaded[0]?.noteCategories || [],
        supplierNames: Object.fromEntries(suppliers.map(x => [x.id, x.name])) });
      // Ảnh bill từng dòng Sổ tay: link xem 1 giờ (ảnh quá 90 ngày đã xoá thì không có link).
      const paths = [...new Set(result.groups.flatMap(g => g.items.flatMap(i => (i.lines || []).map(l => l.bill))).filter(Boolean))];
      const urls = {};
      for (let i = 0; i < paths.length; i += 200) Object.assign(urls, await signReceiptImages(db, paths.slice(i, i + 200)));
      for (const g of result.groups) for (const item of g.items) {
        if (item.lines) item.lines = item.lines.map(({ bill, ...l }) => (bill ? { ...l, billUrl: urls[bill] || null } : l));
      }
      return NextResponse.json({ ...p, today, startDate: FINANCE_START_DATE, ...result,
        // Số chi trang Hôm nay / Thống kê đang hiện cho cùng kỳ (để chủ thấy hai bên khớp).
        shownTotal: Math.round(periodCostTotal({ period: expenses, start: p.start, end: p.end, months })),
        wagesMissing: loaded.some(l => !l.summary.wagesReady) }, { headers });
    }

    // Báo cáo ngày cho trang /thongke — đúng nội dung tin Zalo, đủ mọi mục.
    // Trang /thongke xem theo tuần (T2–CN chứa ngày đang xem) hoặc tháng: số từng ngày, tổng, so với kỳ trước
    // (cùng số ngày), món bán chạy, giờ đông, thất thoát, nhân viên, Sổ tay của cả kỳ.
    const period = params.get('period');
    if (period) {
      const date = params.get('date') || today;
      if (!['week', 'month'].includes(period) || !DATE.test(date) || date > today) return NextResponse.json({ error: 'Kỳ xem không hợp lệ.' }, { status: 400, headers });
      const p = periodRange(period, date, today);
      if (p.end < p.start) return NextResponse.json({ period, date, today, startDate: FINANCE_START_DATE, ...p, error: 'Kỳ này trước khi sổ bắt đầu.' }, { headers });
      try { await repairMissingBills(db); } catch (error) { console.error('[admin/finance] repair', error); }
      const months = [...new Set([p.prevStart, p.prevEnd, p.start, p.end].filter(d => d >= FINANCE_START_DATE).map(d => d.slice(0, 7)))];
      const loaded = await Promise.all(months.map(m => loadMonth(db, m, today)));
      const allDays = new Map(loaded.flatMap(l => l.summary.days).map(d => [d.date, d]));
      const accounts = loaded[0]?.accounts || [];
      const accountName = id => accounts.find(a => a.id === id)?.name || 'Không rõ thẻ';
      const within = (a, b) => [...allDays.values()].filter(d => d.date >= a && d.date <= b).sort((x, y) => x.date.localeCompare(y.date));
      // Thưởng − phạt lương cả tháng không thuộc ngày nào: kỳ tháng tính như Sổ thu chi xem tháng — cộng vào
      // lương, trừ vào lãi — khi kỳ phủ hết các ngày đã có số của tháng đó (kỳ tuần thì không).
      const monthExtra = (a, b) => (period !== 'month' ? 0 : loaded.map(l => l.summary)
        .filter(s => s.days.length && a <= s.from && b >= s.to).reduce((total, s) => total + (Number(s.totals.salaryExtra) || 0), 0));
      const sum = (list, extra = 0) => {
        const t = { revenue: 0, bills: 0, paperBills: 0, cash: 0, byAccount: {}, purchases: 0, notesOther: {}, notesOtherItems: {}, costItems: { drinks: {}, fixed: {}, custom: {}, shop: {}, spices: {} }, drinks: 0, salary: 0, fixedShare: 0, customTotal: 0, spices: 0, profit: 0, closedDays: 0 };
        for (const d of list) {
          for (const k of ['revenue', 'bills', 'paperBills', 'cash', 'purchases', 'drinks', 'salary', 'fixedShare', 'customTotal', 'spices', 'profit']) t[k] += Number(d[k]) || 0;
          for (const [id, v] of Object.entries(d.byAccount || {})) t.byAccount[id] = (t.byAccount[id] || 0) + v;
          addCosts(t.notesOther, d.notesOther);
          addItemCosts(t.notesOtherItems, d.notesOtherItems);
          addItemCosts(t.costItems, d.costItems);
          if (d.close || d.check) t.closedDays += 1;
        }
        t.salary += extra;
        t.profit -= extra;
        t.cost = dayCostTotal(t);
        return t;
      };
      const current = within(p.start, p.end);
      const t = sum(current, monthExtra(p.start, p.end));
      const prevStart = p.prevStart < FINANCE_START_DATE ? FINANCE_START_DATE : p.prevStart;
      const before = p.prevEnd >= FINANCE_START_DATE ? sum(within(prevStart, p.prevEnd), monthExtra(prevStart, p.prevEnd)) : null;
      const range = { start: new Date(vnDayStartIso(p.start)), end: new Date(vnDayStartIso(addDays(p.end, 1))) };
      const safe = async (name, run) => { try { return await run(); } catch (error) { console.error(`[admin/finance] period ${name}`, error); return null; } };
      const [lossIn, staffIn, notesIn] = await Promise.all([
        safe('loss', () => lossInputs(db, { from: p.start, to: p.end, range })),
        safe('staff', () => staffInputs(db, { from: p.start, to: p.end, range })),
        safe('notes', () => notesInputs(db, range)),
      ]);
      const staffNames = notesIn?.staffNames || Object.fromEntries(((await db.from('staff').select('id, full_name')).data || []).map(s => [s.id, s.full_name]));
      const ledger = lossIn?.ledgerDay || [];
      const sales = compareData({ day: { revenue: t.revenue, bills: t.bills }, ledgerDay: ledger });
      // Theo thứ trong tuần (xem tháng): trung bình doanh thu mỗi thứ.
      const weekdays = Array.from({ length: 7 }, (_, wd) => {
        const list = current.filter(d => new Date(`${d.date}T00:00:00Z`).getUTCDay() === wd && d.date < today);
        return { wd, days: list.length, avg: list.length ? Math.round(list.reduce((a, d) => a + d.revenue, 0) / list.length) : 0 };
      });
      return NextResponse.json({
        period, date, today, startDate: FINANCE_START_DATE, ...p,
        days: datesFrom(p.from, p.to).map(d => {
          const x = allDays.get(d);
          return x ? { date: d, revenue: x.revenue, cost: dayCostTotal(x), profit: x.profit, bills: x.bills + x.paperBills, closed: !!(x.close || x.check) } : { date: d, revenue: null };
        }),
        totals: { revenue: t.revenue, bills: t.bills, paperBills: t.paperBills, cash: t.cash, cost: t.cost, profit: t.profit, days: current.length, closedDays: t.closedDays,
          transfers: Object.entries(t.byAccount).map(([id, amount]) => ({ name: accountName(id), amount })),
          costs: costList(t, loaded[0]?.noteCategories || []) },
        // Đọc chấm công lỗi (tháng nào của kỳ) → lãi chưa trừ lương: trang báo như Sổ thu chi.
        wagesMissing: loaded.some(l => !l.summary.wagesReady && l.summary.days.some(d => d.date >= p.start && d.date <= p.end)),
        prev: before && { revenue: before.revenue, cost: before.cost, profit: before.profit, bills: before.bills + before.paperBills },
        sales: { hours: sales.hours, peak: sales.peak, top: sales.top, slow: sales.slow, foods: sales.foods, avgBill: t.bills ? t.revenue / t.bills : 0 }, weekdays,
        loss: lossIn ? lossData(lossIn) : null,
        staff: staffIn ? staffRangeData({ ...staffIn, staffNames, from: p.start, to: p.end }) : null,
        notes: notesIn ? notesRangeData({ ...notesIn, range }) : null,
      }, { headers });
    }

    const reportDate = params.get('report');
    if (reportDate) {
      if (!DATE.test(reportDate) || reportDate > today) return NextResponse.json({ error: 'Ngày không hợp lệ.' }, { status: 400, headers });
      const sections = Object.fromEntries(REPORT_SECTIONS.map(k => [k, true]));
      const report = await buildDailyReport(db, { date: reportDate, today, title: 'Báo cáo', sections, forZalo: false });
      if (!report.ok) return NextResponse.json({ date: reportDate, today, startDate: FINANCE_START_DATE, error: report.error }, { headers });
      const { day, monthTotals, accounts, warnings, insights, notes, notesData, check } = report.view;
      const accountName = id => accounts.find(a => a.id === id)?.name || 'Không rõ thẻ';
      // Doanh thu 7 ngày tới ngày đang xem (ngày trước khi sổ bắt đầu = null).
      const trendFrom = addDays(reportDate, -6);
      const [trendBills, trendPaper] = await Promise.all([
        readAll(() => db.from('finance_revenue_ledger').select('order_id, business_date, amount').gte('business_date', trendFrom).lt('business_date', addDays(reportDate, 1)).order('order_id')),
        readPaper(db, trendFrom, addDays(reportDate, 1)),
      ]);
      const trend = Array.from({ length: 7 }, (_, i) => {
        const d = addDays(trendFrom, i);
        const rows = [...trendBills, ...trendPaper].filter(r => r.business_date === d);
        return { date: d, revenue: d < FINANCE_START_DATE ? null : rows.reduce((a, r) => a + (Number(r.amount) || 0), 0), bills: rows.length };
      });
      const textOf = key => insights.find(b => b.key === key)?.text || null;
      // Tin Sổ tay đã chia cho Zalo → gộp lại, bỏ dòng đầu "(tiếp)".
      const notesText = notes.map((m, i) => (i && /\(tiếp\)$/.test(m.split('\n')[0]) ? m.split('\n').slice(1).join('\n').trim() : m)).join('\n\n');
      // Ảnh bill từng dòng / ảnh hàng của phiếu Sổ tay trong ngày: link xem 1 giờ để chủ đối chiếu trên /thongke.
      const notePhotoPaths = (notesData?.notes || []).flatMap(n => [...(n.photos || []), ...n.items.map(i => i.bill)]).filter(Boolean);
      const notePhotoLinks = notePhotoPaths.length ? await signReceiptImages(db, notePhotoPaths) : {};
      const spices = await spiceDay(db, reportDate).catch(error => { console.error('[admin/finance] spices', error); return null; });
      return NextResponse.json({
        date: reportDate, today, startDate: FINANCE_START_DATE,
        summary: {
          revenue: day.revenue, bills: day.bills, paperBills: day.paperBills, cash: day.cash,
          transfers: Object.entries(day.byAccount || {}).map(([id, amount]) => ({ name: accountName(id), amount })),
          costs: costList(day, report.view.noteCategories || []),
          cost: dayCostTotal(day),
          profit: day.profit, month: monthTotals, closed: !!day.close, warnings, check,
        },
        compare: insights.find(b => b.key === 'compare')?.data || null,
        trend,
        sections: [['loss', 'Thất thoát', textOf('loss')], ['staff', 'Nhân viên', textOf('staff')], ['notes', 'Sổ tay', notesText || null]]
          .filter(([, , text]) => text).map(([key, title, text]) => ({ key, title, text })),
        // Cùng số liệu dạng dữ liệu (trang /thongke vẽ thẻ số, bảng).
        loss: insights.find(b => b.key === 'loss')?.data || null, staff: insights.find(b => b.key === 'staff')?.data || null,
        notes: notesData && { ...notesData, photo_links: notePhotoLinks },
        spices,
      }, { headers });
    }

    const date = params.get('date');
    if (date) {
      if (!DATE.test(date)) return NextResponse.json({ error: 'Ngày không hợp lệ.' }, { status: 400, headers });
      const nextDay = new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
      const [bills, notes, entries, close, paper, check, debts] = await Promise.all([
        readAll(() => db.from('finance_revenue_ledger')
          .select('*')
          .eq('business_date', date).order('paid_at', { ascending: true })),
        notesBetween(db, vnDayStartIso(date), vnDayStartIso(nextDay)),
        db.from('finance_entries').select('*').eq('entry_date', date).order('created_at').then(r => { if (r.error) throw r.error; return r.data || []; }),
        readClose(db, date),
        readPaper(db, date, nextDay),
        readCheck(db, date),
        openNoteDebts(db).catch(error => { console.error('[admin/finance] debts', error); return null; }),
      ]);
      const noteViews = notes.map(noteView).filter(n => n.cost > 0);
      const urls = await signReceiptImages(db, [...bills.flatMap(b => [b.transfer_image_path, b.cash_image_path]), ...paper.flatMap(r => [r.image_path, r.transfer_image_path]),
        ...noteViews.flatMap(n => (n.items || []).map(i => i.bill))]);
      const day = { cash: 0, byAccount: {} };
      for (const bill of [...bills, ...paper]) {
        const amount = Number(bill.amount) || 0;
        if (bill.payment_method !== 'transfer') { day.cash += amount; continue; }
        const key = bill.account_id || 'unknown';
        day.byAccount[key] = (day.byAccount[key] || 0) + amount;
      }
      return NextResponse.json({ date, today, startDate: FINANCE_START_DATE,
        bills: bills.map(({ transfer_image_path: path, cash_image_path: cashPath, ...b }) => ({ ...b, transfer_image_url: urls[path] || null, cash_image_url: urls[cashPath] || null })),
        paperBills: paper.map(r => ({ id: r.id, receivedAt: r.received_at, amount: Number(r.amount), paymentMethod: r.payment_method,
          accountId: r.account_id, tableLabel: r.table_label, note: r.note, createdByName: r.created_by_name,
          imageUrl: urls[r.image_path] || null, transferImageUrl: urls[r.transfer_image_path] || null, imagesPurged: !!r.images_purged_at, verified: !!r.verified_at })),
        // Dòng có bill của mối: link xem ảnh (1 giờ) thay cho đường dẫn ảnh — chủ bấm xem để đối chiếu.
        notes: noteViews.map(n => (n.items ? { ...n, items: n.items.map(({ bill, ...i }) => (bill ? { ...i, billUrl: urls[bill] || null } : i)) } : n)), entries, debts,
        close, closeDiff: closeDifferences(day, close), dayCash: day.cash, dayByAccount: day.byAccount, check }, { headers });
    }

    const month = params.get('month') || today.slice(0, 7);
    if (!isMonthKey(month)) return NextResponse.json({ error: 'Tháng không hợp lệ.' }, { status: 400, headers });
    const { start, next } = monthBounds(month);
    // Bổ sung bill bị sót trước khi đọc sổ, để con số tháng đã đủ.
    let repair = null;
    try { repair = await repairMissingBills(db); }
    catch (error) {
      if (missingTable(error)) return NextResponse.json({ error: 'Chưa cài bảng sổ thu chi trên cơ sở dữ liệu (owner_finance.sql).', setupMissing: true }, { status: 503, headers });
      console.error('[admin/finance] repair', error);
    }
    let loaded;
    try { loaded = await loadMonth(db, month, today); } catch (error) {
      if (missingTable(error)) return NextResponse.json({ error: 'Chưa cài bảng sổ thu chi trên cơ sở dữ liệu (owner_finance.sql).', setupMissing: true }, { status: 503, headers });
      throw error;
    }
    const { summary, entries, categories } = loaded;
    // Bill CK chưa có ảnh / chưa đối chiếu trong tháng; cột chưa cài thì bỏ qua.
    const alertTo = addDays(next, -1) < today ? addDays(next, -1) : today;
    const pending = start <= alertTo ? await transferAlerts(db, start, alertTo, today, { byDay: true }).catch(error => { console.error('[admin/finance] alerts', error); return null; }) : null;
    const zaloReport = reportStatus(await readReportSettings(db).catch(() => null));
    const monthlyTabs = new Set(categories.filter(c => c.scope === 'tab' && c.schedule === 'monthly').map(c => c.id));
    return NextResponse.json({
      ...summary, today, startDate: FINANCE_START_DATE, fixedCategories: FIXED_CATEGORIES, categories, noteCategories: loaded.noteCategories,
      entries: entries.filter(e => e.kind !== 'fixed'),
      // Khoản của tab nhập theo tháng — liệt kê riêng như chi cố định.
      customMonthlyEntries: entries.filter(e => e.kind === 'custom' && monthlyTabs.has(e.category)),
      accounts: loaded.accounts, staff: loaded.staff, zaloReport,
      transferAlerts: pending && { missingPhoto: pending.missingPhoto, unchecked: pending.unchecked }, transferByDay: pending?.byDay || {},
      // Bill sổ tự bổ sung lần này từ lịch sử bàn, và bill chưa bổ sung được
      // (null = không kiểm tra được).
      recoveredBills: repair ? repair.recovered : null,
      missingBills: repair ? repair.unrecovered : null,
    }, { headers });
  } catch (error) {
    console.error('[admin/finance] GET', error);
    return NextResponse.json({ error: 'Không đọc được sổ thu chi.' }, { status: 500, headers });
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    if (body.action === 'daily_report' && reportKeyOk(request)) {
      // Workflow gọi mỗi 30 phút; chỉ gửi khi tới giờ chủ quán chọn (mỗi ngày 1 lần).
      const db = statusDatabase();
      const today = vnDate(Date.now());
      // Xoá ảnh bill / ảnh CK quá hạn (mỗi lần tối đa 100 dòng). Trước chạy khi mở tab Bill giấy (đã bỏ 2026-11-10).
      purgeOldReceiptImages(db).catch(error => console.error('[admin/finance] purge images', error));
      // Sau 5 giờ sáng: máy tự kiểm tra ngày hôm qua (một lần), không cần chủ chốt sổ.
      if (new Date(Date.now() + 7 * 3600000).getUTCHours() >= AUTO_CHECK_HOUR) {
        await ensureDayCheck(db, addDays(today, -1), today).catch(error => console.error('[admin/finance] nightly check', error));
      }
      const plan = reportPlan((await readReportSettings(db))?.sendAt);
      if (!DATE.test(body.date || '') && !plan.due) return NextResponse.json({ ok: true, skipped: `chưa tới giờ gửi ${plan.sendAt}` }, { headers });
      const date = DATE.test(body.date || '') ? body.date : plan.date;
      return NextResponse.json(await sendDailyReport(db, { date, today, scheduled: true }), { headers });
    }
    // Kiểm tra tổng thể một ngày (mặc định hôm qua), chỉ đọc — workflow "Finance Day Audit" trên máy quán.
    if (body.action === 'day_audit' && reportKeyOk(request, 'finance-day-audit')) {
      const today = vnDate(Date.now());
      const date = DATE.test(body.date || '') ? body.date : addDays(today, -1);
      if (date < FINANCE_START_DATE || date > today) return NextResponse.json({ error: 'Ngày không hợp lệ.' }, { status: 400, headers });
      return NextResponse.json({ ok: true, audit: await auditDay(statusDatabase(), date, today) }, { headers });
    }
    // Xuất hóa đơn điện tử một đợt (workflow "E-invoice Run" gọi mỗi giờ 16:00–23:00 + 23:45 VN).
    if (body.action === 'einvoice_run' && reportKeyOk(request, 'einvoice-run')) {
      const db = statusDatabase();
      const config = await readEinvoiceConfig(db);
      if (!config) return NextResponse.json({ ok: true, skipped: 'chưa áp migration einvoice_sepay.sql' }, { headers });
      const result = await runEinvoiceOnce({
        db: makeEinvoiceDb(db),
        transport: makeTransport(),
        config,
        final: body.final === true, // đợt quét cuối ngày: bỏ đệm 5 phút, quét hết đơn còn lại
        rollover: body.rollover === true, // đợt chốt 2h sáng: dời đơn sót ngày cũ sang ngày mới rồi quét hết
        log: (...a) => console.error('[einvoice]', ...a),
      });
      return NextResponse.json({ ok: true, result }, { headers });
    }
    const session = await requireOwner(request);
    if (session.code !== 200) return deny(session.code);
    const db = statusDatabase();

    // Xuất lại một hóa đơn điện tử bị lỗi: đặt lại về hàng đợi rồi chạy ngay một đợt.
    if (body.action === 'einvoice_retry') {
      const orderId = String(body.order_id || '');
      if (!UUID.test(orderId)) return NextResponse.json({ error: 'Thiếu mã đơn.' }, { status: 400, headers });
      const config = await readEinvoiceConfig(db);
      if (!config) return NextResponse.json({ error: 'Chưa áp migration einvoice_sepay.sql.' }, { status: 503, headers });
      const { data: job, error: je } = await db.from('einvoice_jobs').select('order_id, status').eq('order_id', orderId).maybeSingle();
      if (je || !job) return NextResponse.json({ error: 'Không tìm thấy hóa đơn.' }, { status: 404, headers });
      if (job.status === 'issued') return NextResponse.json({ error: 'Hóa đơn này đã xuất rồi.' }, { status: 409, headers });
      await db.from('einvoice_jobs').update({ status: 'queued', tracking_code: null, error: null, attempts: 0, next_check_at: null }).eq('order_id', orderId);
      const result = await runEinvoiceOnce({ db: makeEinvoiceDb(db), transport: makeTransport(), config, log: (...a) => console.error('[einvoice]', ...a) });
      const { data: after } = await db.from('einvoice_jobs').select('status, invoice_no, pdf_url, error').eq('order_id', orderId).maybeSingle();
      return NextResponse.json({ ok: true, result, status: after?.status || null, invoiceNo: after?.invoice_no || null, pdfUrl: after?.pdf_url || null, error: after?.error || null }, { headers });
    }

    // Đọc cấu hình hóa đơn điện tử cho trang /admin/settings.
    if (body.action === 'einvoice_get_config') {
      const config = await readEinvoiceConfig(db);
      if (!config) return NextResponse.json({ error: 'Chưa áp migration einvoice_sepay.sql.' }, { status: 503, headers });
      return NextResponse.json({ ok: true, einvoice: config }, { headers });
    }

    // Lưu cấu hình hóa đơn điện tử (owner). Chỉ các trường web được phép sửa; gộp lên cấu hình hiện có.
    // KHÔNG sửa lịch chạy ở đây — lịch nằm trong GitHub Actions cron (einvoice-run.yml), đổi bằng deploy.
    if (body.action === 'einvoice_set_config') {
      const cur = await readEinvoiceConfig(db);
      if (!cur) return NextResponse.json({ error: 'Chưa áp migration einvoice_sepay.sql.' }, { status: 503, headers });
      const patch = {};
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (typeof body.draft_mode === 'boolean') patch.draft_mode = body.draft_mode;
      if ('start_date' in body) {
        const s = body.start_date;
        if (s === null || s === '') patch.start_date = null;
        else if (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)) patch.start_date = s;
        else return NextResponse.json({ error: 'Ngày bắt đầu không hợp lệ (YYYY-MM-DD).' }, { status: 400, headers });
      }
      if ('provider_account_id' in body) {
        const p = body.provider_account_id;
        if (p === null || p === '') patch.provider_account_id = null;
        else if (typeof p === 'string' && p.trim()) patch.provider_account_id = p.trim();
        else return NextResponse.json({ error: 'Tài khoản phát hành không hợp lệ.' }, { status: 400, headers });
      }
      if (typeof body.buyer_name === 'string' && body.buyer_name.trim()) patch.buyer_name = body.buyer_name.trim();
      const next = { ...cur, ...patch };
      await db.from('finance_settings').upsert({ key: 'einvoice', value: next, updated_at: new Date().toISOString() }, { onConflict: 'key' });
      return NextResponse.json({ ok: true, einvoice: next }, { headers });
    }

    if (body.action === 'save_item_group' || body.action === 'delete_item_group') {
      const groups = await readItemGroups(db);
      if (groups === null) return NextResponse.json({ error: 'Chưa cài bảng cài đặt sổ thu chi (owner_finance.sql).' }, { status: 503, headers });
      if (body.action === 'delete_item_group') {
        await saveItemGroups(db, groups.filter(g => g.id !== body.id));
        return NextResponse.json({ ok: true }, { headers });
      }
      const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      if (!name) return NextResponse.json({ error: 'Nhập tên nhóm, vd "Ốc hương".' }, { status: 400, headers });
      const keywords = [...new Set((Array.isArray(body.keywords) ? body.keywords : String(body.keywords || '').split(','))
        .map(k => String(k).trim().replace(/\s+/g, ' ').slice(0, 40)).filter(k => itemKey(k).length >= 2))].slice(0, 10);
      const existing = body.id ? groups.find(g => g.id === body.id) : null;
      if (body.id && !existing) return NextResponse.json({ error: 'Không tìm thấy nhóm.' }, { status: 404, headers });
      if (groups.some(g => g.id !== body.id && itemKey(g.name) === itemKey(name))) return NextResponse.json({ error: `Đã có nhóm "${name}".` }, { status: 409, headers });
      if (!existing && groups.length >= MAX_ITEM_GROUPS) return NextResponse.json({ error: 'Đã đủ số nhóm tối đa.' }, { status: 400, headers });
      const group = { id: existing?.id || randomUUID(), name, keywords: keywords.length ? keywords : [name] };
      await saveItemGroups(db, existing ? groups.map(g => g.id === group.id ? group : g) : [...groups, group]);
      return NextResponse.json({ ok: true, group }, { headers });
    }

    if (body.action === 'check_day') {
      // Chủ bấm "Kiểm tra ngay" (vd. giữa ngày, hoặc sau khi đã bổ sung ảnh): máy kiểm tra lại ngày đó.
      const today = vnDate(Date.now());
      if (!DATE.test(body.date || '') || body.date > today || body.date < FINANCE_START_DATE) return NextResponse.json({ error: 'Ngày không hợp lệ.' }, { status: 400, headers });
      const check = await runDayCheck(db, body.date, today, session.user.full_name ? `${AUTO_CHECK_BY} (${session.user.full_name} bấm)` : AUTO_CHECK_BY);
      return NextResponse.json({ ok: true, check }, { headers });
    }

    if (body.action === 'verify') {
      const table = body.kind === 'paper' ? 'finance_manual_receipts' : body.kind === 'bill' ? 'finance_revenue_ledger' : null;
      const key = body.kind === 'paper' ? 'id' : 'order_id';
      // ids: mọi bill của một lần đóng bàn (một lần chuyển khoản) — Tra cứu đối chiếu cả dòng gộp một lần.
      const ids = body.kind === 'bill' && Array.isArray(body.ids) ? body.ids : null;
      const valid = ids ? ids.length > 0 && ids.length <= 50 && ids.every(id => typeof id === 'string' && UUID.test(id))
        : typeof body.id === 'string' && UUID.test(body.id);
      if (!table || !valid) return NextResponse.json({ error: 'Thiếu bill cần đối chiếu.' }, { status: 400, headers });
      const patch = body.verified === false ? { verified_at: null, verified_by: null }
        : { verified_at: new Date().toISOString(), verified_by: session.user.full_name || null };
      const update = db.from(table).update(patch);
      const { data, error } = await (ids ? update.in(key, ids) : update.eq(key, body.id)).eq('payment_method', 'transfer').select(key);
      if (error) throw error;
      if (!data?.length) return NextResponse.json({ error: 'Không tìm thấy bill chuyển khoản này.' }, { status: 404, headers });
      return NextResponse.json({ ok: true, verifiedAt: patch.verified_at, verifiedBy: patch.verified_by }, { headers });
    }

    if (['zalo_link_code', 'zalo_unlink', 'zalo_test', 'zalo_set_time', 'zalo_set_sections', 'zalo_set_enabled'].includes(body.action)) {
      const settings = await readReportSettings(db);
      if (!settings) return NextResponse.json({ error: 'Chưa cài bảng cài đặt sổ thu chi (owner_finance.sql).' }, { status: 503, headers });
      if (body.action === 'zalo_set_enabled') {
        if (typeof body.enabled !== 'boolean') return NextResponse.json({ error: 'Thiếu bật / tắt.' }, { status: 400, headers });
        const next = { ...settings, enabled: body.enabled };
        await saveReportSettings(db, next);
        return NextResponse.json({ ok: true, zaloReport: reportStatus(next) }, { headers });
      }
      if (body.action === 'zalo_set_sections') {
        const input = body.sections && typeof body.sections === 'object' ? body.sections : {};
        const next = { ...settings, sections: Object.fromEntries(REPORT_SECTIONS.map(k => [k, input[k] !== false])) };
        await saveReportSettings(db, next);
        return NextResponse.json({ ok: true, zaloReport: reportStatus(next) }, { headers });
      }
      if (body.action === 'zalo_set_time') {
        if (!validSendAt(body.time)) return NextResponse.json({ error: 'Giờ gửi không hợp lệ.' }, { status: 400, headers });
        const next = { ...settings, sendAt: body.time };
        await saveReportSettings(db, next);
        return NextResponse.json({ ok: true, zaloReport: reportStatus(next) }, { headers });
      }
      if (body.action === 'zalo_test') {
        const today = vnDate(Date.now());
        const result = await sendDailyReport(db, { date: today, today, scheduled: false });
        const zaloReport = reportStatus(await readReportSettings(db));
        if (!result.ok) return NextResponse.json({ error: result.error, zaloReport }, { status: 400, headers });
        return NextResponse.json({ ok: true, sent: result.sent, zaloReport }, { headers });
      }
      const next = body.action === 'zalo_unlink'
        ? { ...settings, ownerIds: [], linkCode: null, linkCodeExpires: null }
        : { ...settings, linkCode: String(randomInt(0, 1_000_000)).padStart(6, '0'), linkCodeExpires: Date.now() + LINK_CODE_MINUTES * 60000, linkAttempts: 0 };
      await saveReportSettings(db, next);
      return NextResponse.json({ ok: true, zaloReport: reportStatus(next) }, { headers });
    }

    if (body.action === 'delete') {
      if (typeof body.id !== 'string' || !UUID.test(body.id)) return NextResponse.json({ error: 'Thiếu mã khoản chi.' }, { status: 400, headers });
      const { error } = await db.from('finance_entries').delete().eq('id', body.id);
      if (error) throw error;
      return NextResponse.json({ ok: true }, { headers });
    }

    if (body.action === 'close') {
      const date = String(body.date || '');
      if (!DATE.test(date) || date < FINANCE_START_DATE || date > vnDate(Date.now())) {
        return NextResponse.json({ error: 'Ngày chốt sổ không hợp lệ.' }, { status: 400, headers });
      }
      // '' / null = chưa nhập ô đó; NaN = nhập sai.
      const money = value => {
        if (value === null || value === undefined || value === '') return null;
        const n = Math.round(Number(value));
        return Number.isFinite(n) && n >= 0 && n <= MAX_AMOUNT ? n : NaN;
      };
      const cash = money(body.cash_counted);
      if (Number.isNaN(cash)) return NextResponse.json({ error: 'Tiền mặt không hợp lệ.' }, { status: 400, headers });
      const bank = {};
      const input = body.bank_counted && typeof body.bank_counted === 'object' ? body.bank_counted : {};
      for (const [acc, value] of Object.entries(input)) {
        if (!UUID.test(acc)) return NextResponse.json({ error: 'Tài khoản không hợp lệ.' }, { status: 400, headers });
        const amount = money(value);
        if (Number.isNaN(amount)) return NextResponse.json({ error: 'Số tiền tài khoản không hợp lệ.' }, { status: 400, headers });
        if (amount !== null) bank[acc] = amount;
      }
      if (cash === null && !Object.keys(bank).length) {
        return NextResponse.json({ error: 'Nhập tiền mặt đếm được hoặc tiền của một tài khoản.' }, { status: 400, headers });
      }
      const { data, error } = await db.from('finance_day_closes').upsert({
        business_date: date, cash_counted: cash, bank_counted: bank,
        note: String(body.note || '').trim().slice(0, 300) || null,
        closed_by_name: session.user.full_name || null, closed_at: new Date().toISOString(),
      }, { onConflict: 'business_date' }).select('*').single();
      if (error) {
        if (missingTable(error)) return NextResponse.json({ error: 'Chưa cài bảng chốt sổ trên cơ sở dữ liệu (owner_finance.sql).' }, { status: 503, headers });
        throw error;
      }
      return NextResponse.json({ ok: true, close: data }, { headers });
    }

    if (body.action === 'copy_fixed') {
      if (!isMonthKey(body.month)) return NextResponse.json({ error: 'Tháng không hợp lệ.' }, { status: 400, headers });
      const { start, next } = monthBounds(body.month);
      const prevMonth = new Date(Date.parse(`${start}T00:00:00Z`) - 86400000).toISOString().slice(0, 7);
      const prev = monthBounds(prevMonth);
      const [current, previous] = await Promise.all([
        db.from('finance_entries').select('id').eq('kind', 'fixed').gte('entry_date', start).lt('entry_date', next),
        db.from('finance_entries').select('category, label, amount, note').eq('kind', 'fixed')
          .gte('entry_date', prev.start).lt('entry_date', prev.next).order('created_at'),
      ]);
      for (const result of [current, previous]) if (result.error) throw result.error;
      if (current.data?.length) return NextResponse.json({ error: 'Tháng này đã có chi cố định, không chép đè.' }, { status: 409, headers });
      if (!previous.data?.length) {
        return NextResponse.json({ error: `Tháng ${prevMonth.slice(5)}/${prevMonth.slice(0, 4)} chưa có chi cố định để chép.` }, { status: 400, headers });
      }
      const { data, error } = await db.from('finance_entries').insert(previous.data.map(e => ({
        entry_date: start, kind: 'fixed', category: e.category, label: e.label, amount: e.amount, note: e.note,
        created_by_name: session.user.full_name || null,
      }))).select('*');
      if (error) throw error;
      return NextResponse.json({ ok: true, entries: data }, { headers });
    }

    if (body.action === 'add_category') {
      const scope = body.scope;
      const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      const schedule = scope === 'tab' && body.schedule === 'monthly' ? 'monthly' : 'daily';
      if (!CATEGORY_SCOPES.includes(scope)) return NextResponse.json({ error: 'Loại mục không hợp lệ.' }, { status: 400, headers });
      if (!name) return NextResponse.json({ error: scope === 'tab' ? 'Nhập tên tab.' : 'Nhập tên mục.' }, { status: 400, headers });
      const active = (await readCategories(db)).filter(c => c.scope === scope && !c.archived);
      const builtIn = scope === 'fixed' ? FIXED_CATEGORIES.map(c => c.label)
        : scope === 'tab' ? ['Nước ngọt / bia', 'Lương', 'Chi cố định'] : ['Lương'];
      if ([...builtIn, ...active.map(c => c.name)].some(n => n.toLowerCase() === name.toLowerCase())) {
        return NextResponse.json({ error: `"${name}" đã có rồi.` }, { status: 409, headers });
      }
      if (active.length >= MAX_CATEGORIES_PER_SCOPE) return NextResponse.json({ error: 'Đã đủ số mục tối đa, ẩn bớt mục cũ trước.' }, { status: 400, headers });
      const { data, error } = await db.from('finance_categories').insert({
        scope, name, schedule, created_by_name: session.user.full_name || null,
      }).select('*').single();
      if (error) {
        if (missingTable(error)) return NextResponse.json({ error: 'Chưa cài bảng mục chi trên cơ sở dữ liệu (owner_finance.sql).' }, { status: 503, headers });
        throw error;
      }
      return NextResponse.json({ ok: true, category: data }, { headers });
    }

    if (body.action === 'archive_category') {
      if (typeof body.id !== 'string' || !UUID.test(body.id)) return NextResponse.json({ error: 'Thiếu mã mục.' }, { status: 400, headers });
      const { error } = await db.from('finance_categories').update({ archived: true }).eq('id', body.id);
      if (error) throw error;
      return NextResponse.json({ ok: true }, { headers });
    }

    if (body.action !== 'add') return NextResponse.json({ error: 'Thao tác không hợp lệ.' }, { status: 400, headers });
    const kind = body.kind;
    const amount = Math.round(Number(body.amount));
    let entryDate = String(body.entry_date || '');
    let label = String(body.label || '').trim().slice(0, 120);
    let category = null;
    if (kind === 'salary') return NextResponse.json({ error: 'Lương tự tính theo chấm công ở trang Lương, không nhập ở Sổ thu chi nữa.' }, { status: 400, headers });
    if (!KINDS.includes(kind)) return NextResponse.json({ error: 'Loại khoản chi không hợp lệ.' }, { status: 400, headers });
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) return NextResponse.json({ error: 'Số tiền không hợp lệ.' }, { status: 400, headers });
    // Mục tự đặt còn đang dùng (chưa ẩn) thuộc đúng nhóm.
    const ownCategory = async scope => {
      if (typeof body.category !== 'string' || !UUID.test(body.category)) return null;
      return (await readCategories(db)).find(c => c.id === body.category && c.scope === scope && !c.archived) || null;
    };
    let monthly = kind === 'fixed';
    if (kind === 'fixed') {
      const builtIn = FIXED_CATEGORIES.find(c => c.key === body.category);
      const own = builtIn ? null : await ownCategory('fixed');
      if (!builtIn && !own) return NextResponse.json({ error: 'Chọn mục chi cố định.' }, { status: 400, headers });
      category = builtIn ? builtIn.key : own.id;
      label = label || (builtIn ? builtIn.label : own.name);
    } else if (kind === 'custom') {
      const tab = await ownCategory('tab');
      if (!tab) return NextResponse.json({ error: 'Tab này không còn, tải lại trang.' }, { status: 400, headers });
      category = tab.id;
      monthly = tab.schedule === 'monthly';
      label = label || tab.name;
    }
    if (monthly) {
      if (!isMonthKey(body.month)) return NextResponse.json({ error: 'Tháng không hợp lệ.' }, { status: 400, headers });
      entryDate = monthBounds(body.month).start;
    } else if (!DATE.test(entryDate)) {
      return NextResponse.json({ error: 'Ngày không hợp lệ.' }, { status: 400, headers });
    }
    if (!label) return NextResponse.json({ error: 'Nhập nội dung.' }, { status: 400, headers });
    const { data, error } = await db.from('finance_entries').insert({
      entry_date: entryDate, kind, category, label, amount,
      note: String(body.note || '').trim().slice(0, 300) || null,
      created_by_name: session.user.full_name || null,
    }).select('*').single();
    if (error) {
      if (missingTable(error)) return NextResponse.json({ error: 'Chưa cài bảng sổ thu chi trên cơ sở dữ liệu (owner_finance.sql).' }, { status: 503, headers });
      throw error;
    }
    return NextResponse.json({ ok: true, entry: data }, { headers });
  } catch (error) {
    console.error('[admin/finance] POST', error);
    return NextResponse.json({ error: 'Không lưu được, thử lại.' }, { status: 500, headers });
  }
}
