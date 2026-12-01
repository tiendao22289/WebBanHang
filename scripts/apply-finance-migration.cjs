// Cài supabase/migrations/owner_finance.sql vào DB THẬT trên máy chủ quán.
// Chạy bởi workflow "Apply Finance Migration" (chạy tay) trên runner của máy
// chủ, đọc C:\Tool\SupabaseLocal\production.env. Chỉ chạy khi đúng là
// Supabase prod cục bộ (http://localhost:8000) và không phải DB DEV.
// Không in khoá bí mật. File SQL chạy lại được nhiều lần.
const fs = require('node:fs');
const path = require('node:path');

const envFile = process.argv[2] || 'C:\\Tool\\SupabaseLocal\\production.env';
const env = Object.fromEntries(fs.readFileSync(envFile, 'utf8').split(/\r?\n/)
  .filter(line => /^[A-Z_][A-Z0-9_]*=/.test(line))
  .map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1).trim().replace(/^"(.*)"$/, '$1')]; }));

async function main() {
  if (env.APP_ENV !== 'prod') throw new Error('APP_ENV phải là prod.');
  const url = new URL(env.NEXT_PUBLIC_SUPABASE_URL);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || url.port !== '8000') {
    throw new Error('Chỉ cài vào Supabase prod cục bộ cổng 8000.');
  }
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key || key.length < 40) throw new Error('Thiếu SUPABASE_SERVICE_ROLE_KEY.');
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const base = url.origin;
  const query = async sql => {
    const response = await fetch(`${base}/pg/query`, { method: 'POST', headers, body: JSON.stringify({ query: sql }), signal: AbortSignal.timeout(60000) });
    const text = await response.text();
    if (!response.ok) throw new Error(`SQL HTTP ${response.status}: ${text.slice(0, 500)}`);
    return JSON.parse(text);
  };

  // DB DEV có bảng đánh dấu; DB thật thì không.
  const [marker] = await query(`SELECT to_regclass('public.dev_environment_marker') AS dev, to_regclass('public.orders') AS orders`);
  if (marker.dev) throw new Error('Đây là DB DEV, dừng lại.');
  if (!marker.orders) throw new Error('Không thấy bảng orders, sai DB.');

  // Trang Mã QR: nút "Xác nhận đã nhận tiền" (bản đúng với bảng thật, thay confirm_shadow_qr_atomic).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'confirm_custom_qr_payment.sql'), 'utf8'));
  const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'owner_finance.sql'), 'utf8');
  await query(sql);

  const [check] = await query(`SELECT
    to_regclass('public.finance_revenue_ledger') IS NOT NULL AS ledger,
    to_regclass('public.finance_entries') IS NOT NULL AS entries,
    to_regclass('public.finance_day_closes') IS NOT NULL AS day_closes,
    to_regclass('public.finance_categories') IS NOT NULL AS categories,
    to_regclass('public.finance_manual_receipts') IS NOT NULL AS paper,
    to_regclass('public.finance_settings') IS NOT NULL AS settings,
    to_regclass('public.finance_day_checks') IS NOT NULL AS day_checks,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'finance_revenue_ledger' AND column_name = 'verified_at') AS verify_cols,
    (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'finance_revenue_ledger' AND column_name IN ('cash_image_path', 'photo_skip_reason', 'photo_by')) = 3 AS table_photo_cols,
    (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'finance_revenue_ledger' AND column_name IN ('paid_by_name', 'created_by_name')) = 2 AS staff_cols,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'capture_finance_revenue' AND tgrelid = 'public.orders'::regclass AND tgenabled = 'O') AS trigger_on,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'capture_qr_page_receipt' AND tgrelid = to_regclass('public.payment_transactions') AND tgenabled = 'O') AS qr_trigger_on,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'capture_qr_page_receipt' AND tgrelid = to_regclass('public.custom_cash_receipts') AND tgenabled = 'O') AS cash_trigger_on,
    to_regprocedure('public.confirm_custom_qr_payment(text,numeric,uuid)') IS NOT NULL AS qr_confirm_fixed,
    NOT has_table_privilege('anon', 'public.finance_revenue_ledger', 'SELECT') AS anon_blocked,
    (SELECT count(*)::int FROM public.finance_revenue_ledger) AS ledger_rows,
    (SELECT count(*)::int FROM public.finance_revenue_ledger WHERE paid_by_name IS NOT NULL OR photo_by IS NOT NULL) AS rows_with_cashier`);
  console.log(JSON.stringify(check));
  if (!check.ledger || !check.entries || !check.day_closes || !check.categories || !check.paper || !check.settings || !check.day_checks || !check.verify_cols || !check.table_photo_cols || !check.staff_cols || !check.trigger_on || !check.qr_trigger_on || !check.cash_trigger_on || !check.qr_confirm_fixed || !check.anon_blocked) {
    throw new Error('Cài chưa đủ, xem kết quả kiểm tra ở trên.');
  }
  console.log('Đã cài sổ thu chi vào DB thật.');

  // Sổ thu chi = đúng tiền thu mỗi lần đóng bàn (finance_ledger_checkout_sum.sql): bill âm vì dòng giảm giá
  // ghi 0đ, phần âm trừ vào bill lớn nhất cùng lần thu; sửa luôn các lần thu cũ. Chạy SAU owner_finance.sql.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'finance_ledger_checkout_sum.sql'), 'utf8'));
  const [balance] = await query(`SELECT
    to_regprocedure('public.balance_finance_checkout(timestamptz)') IS NOT NULL AS fn_ok,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'capture_finance_revenue_balance' AND tgrelid = 'public.orders'::regclass AND tgenabled = 'O') AS trigger_on,
    (SELECT count(*)::int FROM (SELECT 1 FROM public.finance_revenue_ledger GROUP BY paid_at, payment_method, account_id
      HAVING bool_or(public.finance_ledger_bill_total(items, amount) < 0)
        AND sum(amount) <> GREATEST(sum(public.finance_ledger_bill_total(items, amount)), 0)) x) AS unbalanced`);
  console.log(JSON.stringify(balance));
  if (!balance.fn_ok || !balance.trigger_on || balance.unbalanced !== 0) throw new Error('Chưa cài được phần chia giảm giá trong sổ thu chi.');

  // Khoá phần tiền (bill_money_guard.sql): khoá công khai trong trang web không còn đóng bàn "đã thu",
  // sửa / xoá bill đã thu, xác nhận mã QR hay cộng tiền vào thẻ. Chạy SAU confirm_custom_qr_payment.sql.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'bill_money_guard.sql'), 'utf8'));
  const [money] = await query(`SELECT
    (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O' AND (
      (tgname = 'paid_bill_guard' AND tgrelid = 'public.orders'::regclass)
      OR (tgname = 'payment_transaction_guard' AND tgrelid = to_regclass('public.payment_transactions'))
      OR (tgname = 'bank_total_guard' AND tgrelid = to_regclass('public.bank_daily_totals'))
      OR (tgname = 'cash_receipt_guard' AND tgrelid = to_regclass('public.custom_cash_receipts')))) AS guards,
    (SELECT count(*)::int FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      AND proname = 'complete_table_payment_atomic' AND has_function_privilege('service_role', oid, 'EXECUTE')) AS server_can_settle,
    (SELECT string_agg(oid::regprocedure::text || ' (' || pg_get_userbyid(proowner) || ')', ', ') FROM pg_proc
      WHERE pronamespace = 'public'::regnamespace AND proname IN ('complete_table_payment_atomic', 'complete_table_payment_atomic_legacy',
        'confirm_custom_qr_payment', 'record_custom_cash_receipt', 'confirm_shadow_qr_atomic', 'process_bank_payment')
      AND (has_function_privilege('anon', oid, 'EXECUTE') OR has_function_privilege('authenticated', oid, 'EXECUTE'))) AS web_still_calls,
    (SELECT string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger WHERE tgrelid = 'public.orders'::regclass AND NOT tgisinternal) AS order_triggers,
    (SELECT string_agg(DISTINCT usename, ',') FROM pg_stat_activity WHERE application_name ILIKE '%postgrest%') AS postgrest_login`);
  console.log(JSON.stringify(money));
  if (money.guards !== 4 || money.server_can_settle < 1) throw new Error('Chưa khoá được phần tiền.');
  // Hàm thuộc supabase_admin thì postgres không thu được quyền: chỉ báo, trigger vẫn chặn mọi chỗ chúng ghi tiền.
  if (money.web_still_calls) console.log(`Lưu ý: khoá công khai vẫn gọi được ${money.web_still_calls} — trigger chặn khi ghi tiền.`);
  console.log('Đã khoá phần tiền: khoá công khai không còn chốt / sửa bill đã thu.');

  // "Nhận tiền mặt" ở trang Mã QR báo lại khi mã phiếu đã ghi trước đó (custom_cash_receipt_once.sql).
  // Hàm thuộc supabase_admin thì không thay được: chỉ báo, trang Mã QR vẫn không dùng lại mã cũ.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'custom_cash_receipt_once.sql'), 'utf8'));
  const [cashOnce] = await query(`SELECT
    position('already_completed' in pg_get_functiondef('public.record_custom_cash_receipt(uuid,numeric)'::regprocedure)) > 0 AS fn_updated,
    NOT has_function_privilege('anon', 'public.record_custom_cash_receipt(uuid,numeric)', 'EXECUTE') AS anon_blocked`);
  console.log(JSON.stringify(cashOnce));
  if (!cashOnce.fn_updated) console.log('Lưu ý: chưa thay được record_custom_cash_receipt (không phải chủ hàm) — trang Mã QR chưa báo được "đã ghi".');

  // Khoá ghi trực tiếp từ trình duyệt + nhật ký + sổ trả nợ Sổ tay (staff_security.sql).
  // Chạy SAU khi web mới đã deploy (Sổ tay / Lương / Chấm công đã ghi qua máy chủ).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'staff_security.sql'), 'utf8'));
  const [lock] = await query(`SELECT
    (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'block_client_writes') AS write_locks,
    (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'audit_staff_data') AS audit_triggers,
    to_regclass('public.staff_note_payments') IS NOT NULL AS payments,
    NOT has_table_privilege('anon', 'public.staff_data_audit', 'SELECT') AS audit_hidden`);
  console.log(JSON.stringify(lock));
  if (lock.write_locks < 8 || lock.audit_triggers < 7 || !lock.payments || !lock.audit_hidden) throw new Error('Khoá dữ liệu nhân viên chưa đủ.');

  // Sổ tay ghi mỗi thao tác trong một giao dịch (staff_notes_commit.sql) — cài TRƯỚC khi web dùng.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'staff_notes_commit.sql'), 'utf8'));
  const [commitFn] = await query(`SELECT to_regprocedure('public.staff_notes_commit(jsonb)') IS NOT NULL AS installed,
    NOT has_function_privilege('anon', 'public.staff_notes_commit(jsonb)', 'EXECUTE') AS anon_blocked`);
  console.log(JSON.stringify(commitFn));
  if (!commitFn.installed || !commitFn.anon_blocked) throw new Error('Chưa cài được staff_notes_commit.');

  // Chấm công chống gian lận (checkin_security.sql) — cài TRƯỚC khi web dùng máy quầy.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'checkin_security.sql'), 'utf8'));
  const [checkin] = await query(`SELECT
    (SELECT count(*)::int FROM unnest(ARRAY['checkin_kiosks', 'checkin_nonces', 'checkin_scans', 'staff_checkin_devices', 'checkin_settings', 'checkin_hours', 'attendance_fix_requests', 'staff_shifts', 'attendance_extra_reviews', 'attendance_changes']) t
      WHERE to_regclass('public.' || t) IS NOT NULL) AS tables,
    (SELECT count(*)::int FROM public.checkin_settings) AS settings,
    (SELECT hours_from::text FROM public.checkin_settings WHERE id = 1) AS hours_from,
    NOT has_table_privilege('anon', 'public.checkin_scans', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(checkin));
  if (checkin.tables !== 10 || checkin.settings !== 1 || !checkin.anon_blocked) throw new Error('Chưa cài đủ bảng chấm công.');

  // Chốt lương tháng + ngày nghỉ của đơn báo nghỉ (payroll_closes.sql) — cài TRƯỚC khi web dùng.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_closes.sql'), 'utf8'));
  const [payroll] = await query(`SELECT
    to_regclass('public.payroll_closes') IS NOT NULL AS closes,
    to_regclass('public.payroll_leave_days') IS NOT NULL AS leave_days,
    to_regclass('public.staff_departures') IS NOT NULL AS departures,
    NOT has_table_privilege('anon', 'public.payroll_closes', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(payroll));
  if (!payroll.closes || !payroll.leave_days || !payroll.departures || !payroll.anon_blocked) throw new Error('Chưa cài đủ bảng chốt lương / nghỉ việc.');

  // Thưởng chuyên cần + phạt có ngày / người ghi / gợi ý từ chấm công (payroll_bonus_fines.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_bonus_fines.sql'), 'utf8'));
  const [bonusFines] = await query(`SELECT
    (SELECT count(*)::int FROM unnest(ARRAY['payroll_settings', 'payroll_bonuses', 'payroll_fine_rules', 'payroll_violation_meta', 'payroll_fine_reviews']) t
      WHERE to_regclass('public.' || t) IS NOT NULL) AS tables,
    (SELECT count(*)::int FROM public.payroll_settings) AS settings,
    (SELECT count(*)::int FROM public.payroll_fine_rules WHERE kind IS NOT NULL) AS auto_rules,
    NOT has_table_privilege('anon', 'public.payroll_bonuses', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(bonusFines));
  if (bonusFines.tables !== 5 || bonusFines.settings !== 1 || bonusFines.auto_rules !== 2 || !bonusFines.anon_blocked) throw new Error('Chưa cài đủ bảng thưởng / phạt.');

  // Nhân viên trả lương theo giờ (payroll_hourly.sql): lương 1 giờ có ngày áp dụng.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_hourly.sql'), 'utf8'));
  const [hourly] = await query(`SELECT to_regclass('public.payroll_hourly_rates') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.payroll_hourly_rates', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(hourly));
  if (!hourly.table_ok || !hourly.anon_blocked) throw new Error('Chưa cài được bảng lương theo giờ.');

  // Nhân viên trả lương theo ngày (payroll_daily_rates.sql): cột unit của bảng lương theo giờ.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_daily_rates.sql'), 'utf8'));
  const [daily] = await query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
      AND table_name = 'payroll_hourly_rates' AND column_name = 'unit') AS unit_col,
    (SELECT count(*)::int FROM public.payroll_hourly_rates WHERE unit = 'day') AS day_rows`);
  console.log(JSON.stringify(daily));
  if (!daily.unit_col) throw new Error('Chưa cài được phần lương theo ngày.');

  // Luật đi trễ (payroll_late_rules.sql): mặc định cả quán + luật riêng từng người.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_late_rules.sql'), 'utf8'));
  const [late] = await query(`SELECT to_regclass('public.payroll_late_rules') IS NOT NULL AS table_ok,
    (SELECT count(*)::int FROM public.payroll_late_rules WHERE scope = 'shop') AS shop_rules,
    NOT has_table_privilege('anon', 'public.payroll_late_rules', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(late));
  if (!late.table_ok || late.shop_rules < 1 || !late.anon_blocked) throw new Error('Chưa cài được bảng luật đi trễ.');

  // Ngày quán nghỉ + từng người có nhận lương ngày đó không (payroll_closed_days.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_closed_days.sql'), 'utf8'));
  const [closedDays] = await query(`SELECT to_regclass('public.shop_closed_days') IS NOT NULL AS days_ok,
    to_regclass('public.payroll_holiday_pay') IS NOT NULL AS pay_ok,
    NOT has_table_privilege('anon', 'public.shop_closed_days', 'SELECT') AND NOT has_table_privilege('anon', 'public.payroll_holiday_pay', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(closedDays));
  if (!closedDays.days_ok || !closedDays.pay_ok || !closedDays.anon_blocked) throw new Error('Chưa cài được bảng ngày quán nghỉ.');

  // Lịch quán nghỉ theo âm lịch mỗi tháng + ngày mở cửa bù (payroll_closed_rules.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_closed_rules.sql'), 'utf8'));
  const [closedRules] = await query(`SELECT to_regclass('public.shop_closed_rules') IS NOT NULL AS rules_ok,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'shop_closed_days' AND column_name = 'skip') AS skip_col,
    (SELECT count(*)::int FROM public.shop_closed_rules) AS rules,
    NOT has_table_privilege('anon', 'public.shop_closed_rules', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(closedRules));
  if (!closedRules.rules_ok || !closedRules.skip_col || closedRules.rules < 1 || !closedRules.anon_blocked) throw new Error('Chưa cài được lịch quán nghỉ.');

  // Nghỉ việc rồi đi làm lại (staff_returns.sql): khoảng đã nghỉ không có lương ngày quán nghỉ.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'staff_returns.sql'), 'utf8'));
  const [returns] = await query(`SELECT to_regclass('public.staff_returns') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.staff_returns', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(returns));
  if (!returns.table_ok || !returns.anon_blocked) throw new Error('Chưa cài được bảng đi làm lại.');

  // Trả lương theo kỳ (payroll_pay_cycles.sql): kỳ N ngày của từng người + các lần đã trả.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_pay_cycles.sql'), 'utf8'));
  // Ngày phát cố định (payroll_cycle_payday.sql): vd mỗi thứ 7.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_cycle_payday.sql'), 'utf8'));
  const [cycles] = await query(`SELECT to_regclass('public.payroll_pay_cycles') IS NOT NULL AS cycles_ok,
    to_regclass('public.payroll_payouts') IS NOT NULL AS payouts_ok,
    NOT has_table_privilege('anon', 'public.payroll_pay_cycles', 'SELECT') AND NOT has_table_privilege('anon', 'public.payroll_payouts', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(cycles));
  if (!cycles.cycles_ok || !cycles.payouts_ok || !cycles.anon_blocked) throw new Error('Chưa cài được bảng trả lương theo kỳ.');
  const [anchorCol] = await query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_pay_cycles' AND column_name = 'payday_anchor') AS ok`);
  console.log(JSON.stringify({ payday_anchor: anchorCol.ok }));
  if (!anchorCol.ok) throw new Error('Chưa cài được ngày phát lương cố định.');

  // Nhân viên tự ghi lỗi (payroll_self_fines.sql): đánh dấu khoản tự ghi + ghi chú của nhân viên.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_self_fines.sql'), 'utf8'));
  const [selfFines] = await query(`SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_violation_meta' AND column_name = 'self_reported') AS self_col,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_violation_meta' AND column_name = 'note') AS note_col`);
  console.log(JSON.stringify(selfFines));
  if (!selfFines.self_col || !selfFines.note_col) throw new Error('Chưa cài được phần nhân viên tự ghi lỗi.');

  // Nhân viên xác nhận đã nhận lương (payroll_pay_received.sql): received_at của lương tháng và lần trả theo kỳ.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_pay_received.sql'), 'utf8'));
  const [received] = await query(`SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_closes' AND column_name = 'received_at') AS closes_col,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_payouts' AND column_name = 'received_at') AS payouts_col`);
  console.log(JSON.stringify(received));
  if (!received.closes_col || !received.payouts_col) throw new Error('Chưa cài được phần nhân viên xác nhận đã nhận lương.');

  // Công tắc trừ tiền đi trễ + luật về sớm (payroll_early_rules.sql): thêm cột vào bảng luật đi trễ.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_early_rules.sql'), 'utf8'));
  const [early] = await query(`SELECT count(*)::int AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_late_rules'
    AND column_name IN ('late_on', 'early_on', 'early_allowed_minutes', 'early_per_minute', 'early_fixed_amount')`);
  console.log(JSON.stringify(early));
  if (early.cols !== 5) throw new Error('Chưa cài được luật về sớm.');

  // Số tiền trừ mỗi phút trễ / về sớm chủ tự điền (payroll_minute_amounts.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_minute_amounts.sql'), 'utf8'));
  const [perMinute] = await query(`SELECT count(*)::int AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_late_rules'
    AND column_name IN ('minute_amount', 'early_minute_amount')`);
  console.log(JSON.stringify(perMinute));
  if (perMinute.cols !== 2) throw new Error('Chưa cài được số tiền trừ mỗi phút.');

  // Khoản chi hộ quán nhân viên ghi, chủ duyệt: lấy tiền mặt hay cộng vào lương (payroll_expense_claims.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_expense_claims.sql'), 'utf8'));
  const [claims] = await query(`SELECT to_regclass('public.payroll_expense_claims') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.payroll_expense_claims', 'SELECT') AND NOT has_table_privilege('authenticated', 'public.payroll_expense_claims', 'SELECT') AS anon_blocked,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_staff_data' AND tgrelid = 'public.payroll_expense_claims'::regclass) AS audited,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_expense_claims' AND column_name = 'given_amount') AS given_ok`);
  console.log(JSON.stringify(claims));
  if (!claims.table_ok || !claims.anon_blocked) throw new Error('Chưa cài được bảng khoản chi hộ.');
  if (!claims.given_ok) throw new Error('Chưa cài được cột "chủ đưa trước" của khoản chi hộ.');

  // Gọi gia vị: chủ gia vị điền giá qua link riêng, đơn đã nhận ghi nợ + vào Sổ thu chi (spice_orders.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'spice_orders.sql'), 'utf8'));
  const [spices] = await query(`SELECT
    (SELECT count(*)::int FROM unnest(ARRAY['spice_suppliers', 'spice_items', 'spice_orders', 'spice_payments']) t WHERE to_regclass('public.' || t) IS NOT NULL) AS tables,
    (SELECT count(*)::int FROM unnest(ARRAY['spice_suppliers', 'spice_items', 'spice_orders', 'spice_payments']) t
      WHERE to_regclass('public.' || t) IS NOT NULL AND (has_table_privilege('anon', 'public.' || t, 'SELECT') OR has_table_privilege('authenticated', 'public.' || t, 'SELECT'))) AS open_tables,
    (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'spice_items' AND column_name IN ('default_qty', 'sort')) AS item_cols,
    (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'spice_orders' AND column_name IN ('supplier_paid_at', 'paid_confirmed_at', 'paid_confirmed_by', 'paid_method', 'delivered_to', 'delivered_to_name', 'delivered_at')) AS paid_col,
    (SELECT count(*)::int FROM public.spice_items) AS items`);
  console.log(JSON.stringify(spices));
  if (spices.tables !== 4 || spices.open_tables !== 0 || spices.item_cols !== 2 || spices.paid_col !== 7) throw new Error('Chưa cài được phần Gọi gia vị.');

  // Báo lỗi chéo giữa nhân viên, chủ duyệt mới thành phạt (payroll_peer_reports.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_peer_reports.sql'), 'utf8'));
  const [peer] = await query(`SELECT to_regclass('public.payroll_peer_reports') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.payroll_peer_reports', 'SELECT') AND NOT has_table_privilege('authenticated', 'public.payroll_peer_reports', 'SELECT') AS anon_blocked,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_staff_data' AND tgrelid = 'public.payroll_peer_reports'::regclass) AS audited,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_peer_reports' AND column_name = 'photo_path') AS photo_ok`);
  console.log(JSON.stringify(peer));
  if (!peer.table_ok || !peer.anon_blocked) throw new Error('Chưa cài được bảng báo lỗi chéo.');
  if (!peer.photo_ok) throw new Error('Chưa cài được cột ảnh làm chứng của báo lỗi chéo.');

  // Thông báo lỗi cho nhân viên: giờ bấm "Tôi đã xem" lần bị báo / thông báo chốt lương (payroll_error_notices.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_error_notices.sql'), 'utf8'));
  const [notices] = await query(`SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_peer_reports' AND column_name = 'seen_at') AS peer_seen,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_closes' AND column_name = 'fines_seen_at') AS close_seen`);
  console.log(JSON.stringify(notices));
  if (!notices.peer_seen || !notices.close_seen) throw new Error('Chưa cài được phần nhân viên xác nhận đã xem thông báo lỗi.');

  // Nước / bia nhân viên tự ghi, trừ vào lương (payroll_staff_drinks.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_staff_drinks.sql'), 'utf8'));
  const [drinks] = await query(`SELECT to_regclass('public.payroll_staff_drinks') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.payroll_staff_drinks', 'SELECT') AND NOT has_table_privilege('authenticated', 'public.payroll_staff_drinks', 'SELECT') AS anon_blocked,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_staff_data' AND tgrelid = 'public.payroll_staff_drinks'::regclass) AS audited`);
  console.log(JSON.stringify(drinks));
  if (!drinks.table_ok || !drinks.anon_blocked) throw new Error('Chưa cài được bảng nước uống của nhân viên.');

  // Chấm công bằng nút trên máy quầy cho người không có điện thoại (checkin_tap.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'checkin_tap.sql'), 'utf8'));
  const [tap] = await query(`SELECT to_regclass('public.checkin_tap_staff') IS NOT NULL AS table_ok,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'checkin_scans' AND column_name = 'method') AS method_col,
    to_regclass('public.attendance_one_open') IS NOT NULL AS one_open_index,
    NOT has_table_privilege('anon', 'public.checkin_tap_staff', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(tap));
  if (!tap.table_ok || !tap.method_col || !tap.anon_blocked) throw new Error('Chưa cài được phần chấm công bằng nút.');

  // So khuôn mặt ở máy quầy (checkin_face.sql): chỉ dấu mặt mẫu, không ảnh — cài TRƯỚC khi dùng app máy quầy.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'checkin_face.sql'), 'utf8'));
  const [face] = await query(`SELECT
    (SELECT count(*)::int FROM unnest(ARRAY['staff_face_templates', 'checkin_face_checks', 'attendance_face_reviews', 'checkin_face_settings', 'checkin_kiosk_apps']) t
      WHERE to_regclass('public.' || t) IS NOT NULL) AS tables,
    (SELECT count(*)::int FROM public.checkin_face_settings) AS settings,
    NOT has_table_privilege('anon', 'public.staff_face_templates', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(face));
  if (face.tables !== 5 || face.settings !== 1 || !face.anon_blocked) throw new Error('Chưa cài đủ bảng so khuôn mặt.');

  // Báo bếp đúng món mới (kitchen_tickets.sql) — cài TRƯỚC confirm_draft_order_lines.sql vì hàm gửi món gọi các hàm này.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'kitchen_tickets.sql'), 'utf8'));
  const [kitchen] = await query(`SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'order_items' AND column_name = 'kitchen_sent_at') AS sent_col,
    EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'mark_items_sent_to_kitchen' AND NOT tgisinternal) AS trigger_on,
    has_function_privilege('anon', 'public.queue_kitchen_tickets(uuid,uuid[])', 'EXECUTE') AS web_can_print,
    has_function_privilege('anon', 'public.add_item_portion(uuid,integer,uuid,text)', 'EXECUTE') AS web_can_add`);
  console.log(JSON.stringify(kitchen));
  if (!kitchen.sent_col || !kitchen.trigger_on || !kitchen.web_can_print || !kitchen.web_can_add) throw new Error('Chưa cài được phần báo bếp.');

  // Nhân viên gửi món: gửi lại không cộng 2 lần, không cộng vào dòng quà 0đ, chỉ tự in bếp món giỏ khách Gửi hộ (confirm_draft_order_lines.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'confirm_draft_order_lines.sql'), 'utf8'));
  const [draft] = await query(`SELECT
    to_regclass('public.draft_order_lines') IS NOT NULL AS lines,
    position($$v_item->>'print'$$ in pg_get_functiondef('public.confirm_draft_order(uuid,jsonb,uuid,text)'::regprocedure)) > 0 AS fn_updated,
    has_function_privilege('anon', 'public.confirm_draft_order(uuid,jsonb,uuid,text)', 'EXECUTE') AS web_can_call,
    NOT has_table_privilege('anon', 'public.draft_order_lines', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(draft));
  if (!draft.lines || !draft.fn_updated || !draft.web_can_call || !draft.anon_blocked) throw new Error('Chưa cài được bản gửi món an toàn.');

  // Khách gửi món: giá theo thực đơn, từ chối món / lựa chọn đang tắt và quà không đủ suất
  // (submit_customer_order_menu_check.sql). Cài cùng lúc deploy trang gọi món mới (trang biết sửa giỏ khi bị từ chối).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'submit_customer_order_menu_check.sql'), 'utf8'));
  const [menuCheck] = await query(`SELECT
    position('price_changed' in pg_get_functiondef('public.submit_customer_order_atomic(uuid,uuid,uuid,text,text,text,text,jsonb)'::regprocedure)) > 0 AS fn_updated,
    has_function_privilege('anon', 'public.submit_customer_order_atomic(uuid,uuid,uuid,text,text,text,text,jsonb)', 'EXECUTE') AS web_can_call,
    NOT has_function_privilege('anon', 'public.menu_promo_divisor(jsonb,jsonb)', 'EXECUTE') AS helpers_hidden`);
  console.log(JSON.stringify(menuCheck));
  if (!menuCheck.fn_updated || !menuCheck.web_can_call || !menuCheck.helpers_hidden) throw new Error('Chưa cài được phần kiểm món khách gửi.');

  // Voucher tặng khách (vouchers.sql): bảng mã, dùng mã vào bill, trả mã khi xoá dòng / huỷ bill.
  // Công tắc voucher + "Hẹn lần sau" mặc định TẮT — chủ quán bật ở Admin > Voucher.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'vouchers.sql'), 'utf8'));
  const [vouchers] = await query(`SELECT
    to_regclass('public.vouchers') IS NOT NULL AS table_ok,
    to_regprocedure('public.redeem_voucher(text,uuid[],uuid,text)') IS NOT NULL AS redeem_ok,
    to_regclass('public.voucher_order_keys') IS NOT NULL AS keys_ok,
    (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('release_voucher_on_line_delete', 'release_voucher_on_bill_cancel', 'voucher_guard_bill_reopen') AND NOT tgisinternal) AS voucher_triggers,
    (SELECT count(*)::int FROM public.voucher_settings) AS settings,
    NOT has_table_privilege('anon', 'public.vouchers', 'SELECT') AS anon_blocked,
    NOT has_table_privilege('anon', 'public.voucher_order_keys', 'SELECT') AS keys_hidden,
    NOT has_table_privilege('anon', 'public.voucher_settings', 'UPDATE') AS settings_locked,
    NOT has_function_privilege('anon', 'public.redeem_voucher(text,uuid[],uuid,text)', 'EXECUTE') AS anon_cannot_redeem`);
  console.log(JSON.stringify(vouchers));
  if (!vouchers.table_ok || !vouchers.redeem_ok || !vouchers.keys_ok || vouchers.voucher_triggers !== 3 || vouchers.settings < 9 || !vouchers.settings_locked
    || !vouchers.anon_blocked || !vouchers.keys_hidden || !vouchers.anon_cannot_redeem) throw new Error('Chưa cài đủ phần voucher.');

  // Voucher mang về chỉ trừ vào bill hôm nay (từ 05:00) chưa giao (voucher_takeaway_today.sql). Chạy SAU vouchers.sql.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'voucher_takeaway_today.sql'), 'utf8'));
  const [takeawayVoucher] = await query(`SELECT
    position('day_start' in pg_get_functiondef('public.redeem_voucher(text,uuid[],uuid,text)'::regprocedure)) > 0 AS fn_updated,
    NOT has_function_privilege('anon', 'public.redeem_voucher(text,uuid[],uuid,text)', 'EXECUTE') AS anon_cannot_redeem`);
  console.log(JSON.stringify(takeawayVoucher));
  if (!takeawayVoucher.fn_updated || !takeawayVoucher.anon_cannot_redeem) throw new Error('Chưa cài được phần voucher mang về.');

  // Vai trò Quản lý (staff_manager_role.sql): cột staff.role nhận thêm 'manager'.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'staff_manager_role.sql'), 'utf8'));
  const [roles] = await query(`SELECT position('manager' in pg_get_constraintdef(oid)) > 0 AS manager_ok
    FROM pg_constraint WHERE conname = 'staff_role_check' AND conrelid = 'public.staff'::regclass`);
  console.log(JSON.stringify(roles));
  if (!roles?.manager_ok) throw new Error('Chưa thêm được vai trò Quản lý.');

  // Giỏ khách chưa gửi → trang Bàn hiện 🛒, để yên 5 phút thì chớp vàng (customer_cart_alert.sql).
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'customer_cart_alert.sql'), 'utf8'));
  const [carts] = await query(`SELECT
    to_regclass('public.customer_cart_drafts') IS NOT NULL AS table_ok,
    has_function_privilege('anon', 'public.report_customer_cart(text,uuid,jsonb)', 'EXECUTE') AS web_can_report,
    has_function_privilege('anon', 'public.get_customer_carts()', 'EXECUTE') AS web_can_read,
    has_function_privilege('anon', 'public.dismiss_customer_carts(uuid)', 'EXECUTE') AS web_can_dismiss,
    has_table_privilege('anon', 'public.customer_cart_drafts', 'SELECT') AS anon_can_select,
    NOT has_table_privilege('anon', 'public.customer_cart_drafts', 'INSERT')
      AND NOT has_table_privilege('anon', 'public.customer_cart_drafts', 'UPDATE')
      AND NOT has_table_privilege('anon', 'public.customer_cart_drafts', 'DELETE') AS anon_cannot_write,
    EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'customer_cart_drafts') AS realtime,
    -- Nhân viên xem giỏ khách, Gửi hộ / Sửa rồi gửi (2026-11-14): chỉ máy chủ nhận giỏ, máy khách hỏi giỏ của mình.
    to_regclass('public.customer_cart_taken') IS NOT NULL AS taken_table_ok,
    has_function_privilege('service_role', 'public.take_customer_cart(uuid,text,timestamptz)', 'EXECUTE') AS server_can_take,
    NOT has_function_privilege('anon', 'public.take_customer_cart(uuid,text,timestamptz)', 'EXECUTE') AS web_cannot_take,
    has_function_privilege('anon', 'public.customer_cart_taken_get(text)', 'EXECUTE')
      AND has_function_privilege('anon', 'public.customer_cart_taken_ack(text,timestamptz)', 'EXECUTE') AS phone_can_check_taken,
    NOT has_table_privilege('anon', 'public.customer_cart_taken', 'SELECT') AS anon_cannot_read_taken,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'customer_cart_taken' AND column_name = 'acked_at')
      AND EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname = 'get_customer_carts' AND pg_get_function_result(p.oid) LIKE '%cart_id%') AS take_columns_ok`);
  console.log(JSON.stringify(carts));
  if (!carts.table_ok || !carts.web_can_report || !carts.web_can_read || !carts.web_can_dismiss || !carts.anon_can_select || !carts.anon_cannot_write) {
    throw new Error('Chưa cài được phần báo giỏ khách chưa gửi.');
  }
  if (!carts.taken_table_ok || !carts.server_can_take || !carts.web_cannot_take || !carts.phone_can_check_taken
      || !carts.anon_cannot_read_taken || !carts.take_columns_ok) {
    throw new Error('Chưa cài được phần nhân viên Gửi hộ giỏ khách.');
  }
  if (!carts.realtime) console.log('Chưa bật realtime cho giỏ khách — trang Bàn vẫn tự hỏi lại mỗi 30 giây.');

  // Miễn phạt (payroll_fine_waivers.sql): khoản phạt chủ sửa về 0đ, khác khoản 0đ chưa định tiền.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_fine_waivers.sql'), 'utf8'));
  const [waivers] = await query(`SELECT to_regclass('public.payroll_fine_waivers') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.payroll_fine_waivers', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(waivers));
  if (!waivers.table_ok || !waivers.anon_blocked) throw new Error('Chưa cài được phần miễn phạt.');

  // Giờ từng ngày chủ gõ (payroll_day_overrides.sql): giờ trong ca / phút tăng ca thay giờ quét khi tính lương.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'payroll_day_overrides.sql'), 'utf8'));
  const [dayOv] = await query(`SELECT to_regclass('public.payroll_day_overrides') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.payroll_day_overrides', 'SELECT') AS anon_blocked,
    (SELECT count(*) = 2 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payroll_day_overrides' AND column_name IN ('late_cut', 'early_cut')) AS cut_cols`);
  console.log(JSON.stringify(dayOv));
  if (!dayOv.table_ok || !dayOv.anon_blocked || !dayOv.cut_cols) throw new Error('Chưa cài được phần sửa giờ từng ngày.');

  // Không cần bấm ra ca (attendance_auto_out.sql): máy tự chốt ra ca theo ngày cho người chủ bật.
  await query(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', 'attendance_auto_out.sql'), 'utf8'));
  const [autoOut] = await query(`SELECT to_regclass('public.attendance_auto_out') IS NOT NULL AS table_ok,
    NOT has_table_privilege('anon', 'public.attendance_auto_out', 'SELECT') AS anon_blocked`);
  console.log(JSON.stringify(autoOut));
  if (!autoOut.table_ok || !autoOut.anon_blocked) throw new Error('Chưa cài được phần tự chốt ra ca.');

  // Băm mã PIN còn lưu chữ thường (web đang chạy ở 127.0.0.1:3000 làm việc này).
  const crypto = require('node:crypto');
  const serverKey = crypto.createHmac('sha256', key).update('staff-maintenance').digest('hex');
  const response = await fetch('http://127.0.0.1:3000/api/admin/workforce', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-server-key': serverKey },
    body: JSON.stringify({ action: 'hash_all_pins' }), signal: AbortSignal.timeout(60000),
  });
  const hashed = await response.json().catch(() => ({}));
  console.log(`băm PIN: HTTP ${response.status} ${JSON.stringify(hashed)}`);
  if (!response.ok) throw new Error('Chưa băm được PIN.');
  console.log('Đã khoá dữ liệu nhân viên và băm PIN.');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
