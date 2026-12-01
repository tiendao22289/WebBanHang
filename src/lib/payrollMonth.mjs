// Đọc mọi thứ cần để tính lương cả quán một tháng — dùng chung cho trang Lương / chốt lương /
// Thống kê (api/admin/workforce) và Sổ thu chi (lương mỗi ngày theo chấm công). Chỉ phía server.
import { readCheckinSettings } from './attendanceRules.mjs';
import { BONUS_MIN_DAYS, activeFineKinds, shopClosedDays } from './payroll.mjs';
import { faceHolds, markFaceHolds, missingTable } from './faceCheck.mjs';

export const monthRange = (year, month) => {
  const pad = n => String(n).padStart(2, '0');
  return { start: `${year}-${pad(month)}-01`, end: month === 12 ? `${year + 1}-01-01` : `${year}-${pad(month + 1)}-01` };
};

// Supabase trả tối đa 1000 dòng mỗi lần: đọc từng trang cho đủ giờ công cả tháng.
async function readAll(build) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) return rows;
  }
}

// Mức thưởng chuyên cần gợi ý + số ngày công tối thiểu (chưa cài thì 0đ / 22 ngày).
export async function readPayrollSettings(db) {
  const { data, error } = await db.from('payroll_settings').select('*').eq('id', 1).maybeSingle();
  if (error) throw error;
  return { bonus_amount: Number(data?.bonus_amount) || 0, bonus_min_days: data?.bonus_min_days === undefined || data?.bonus_min_days === null ? BONUS_MIN_DAYS : Number(data.bonus_min_days) };
}

// Lương 1 giờ của người trả theo giờ (một người hoặc cả quán). Bảng chưa tạo (web lên trước migration): coi như chưa ai trả theo giờ.
export async function readHourlyRates(db, staffId = null) {
  let query = db.from('payroll_hourly_rates').select('*');
  if (staffId) query = query.eq('staff_id', staffId);
  const { data, error } = await query.order('valid_from');
  if (missingTable(error)) return [];
  if (error) throw error;
  return data || [];
}

// Luật đi trễ (mặc định của quán + riêng từng người). Bảng chưa tạo: chưa có luật, không trừ.
export async function readLateRules(db) {
  const { data, error } = await db.from('payroll_late_rules').select('*').order('valid_from');
  if (missingTable(error)) return [];
  if (error) throw error;
  return data || [];
}

// Ngày quán nghỉ (lịch âm lịch mỗi tháng + ngày thêm tay / mở cửa bù) + từng người có nhận lương ngày nghỉ không
// + các lần nghỉ việc rồi đi làm lại (returns: khoảng đã nghỉ không có lương ngày quán nghỉ).
// Bảng chưa tạo: chưa có ngày nghỉ / lần đi làm lại nào.
export async function readHolidays(db) {
  const [days, rules, pay, returns] = await Promise.all([
    db.from('shop_closed_days').select('*').order('day'),
    db.from('shop_closed_rules').select('*').order('valid_from'),
    db.from('payroll_holiday_pay').select('*'),
    db.from('staff_returns').select('*').order('return_day'),
  ]);
  for (const r of [days, rules, pay, returns]) if (r.error && !missingTable(r.error)) throw r.error;
  return { closedRows: days.error ? [] : days.data || [], closedRules: rules.error ? [] : rules.data || [], holidayPay: pay.error ? [] : pay.data || [],
    returns: returns.error ? [] : returns.data || [] };
}

// Các ngày quán nghỉ từ `from` tới `to` (['2026-11-09', …]) — câu báo khi chấm công không nhắc trễ / về sớm hôm quán nghỉ.
export async function readClosedDays(db, from, to) {
  const { closedRows, closedRules } = await readHolidays(db);
  return shopClosedDays({ rules: closedRules, rows: closedRows, from, to }).map(d => d.day);
}

// Ngày quán nghỉ của tháng tới hôm nay (ngày chưa tới thì chưa tính lương — lương tạm tính đến hôm nay, như Sổ thu chi).
export function closedDaysToDate({ closedRows = [], closedRules = [] }, start, end, today) {
  today ||= new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const last = new Date(Date.parse(`${end}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  return shopClosedDays({ rules: closedRules, rows: closedRows, from: start, to: last < today ? last : today });
}

// Lần chủ duyệt giờ ngoài ca của đúng các ca đang tính (bảng này chỉ lớn dần, không đọc hết được).
export async function reviewsFor(db, sessionIds) {
  const rows = [];
  for (let i = 0; i < sessionIds.length; i += 200) {
    const { data, error } = await db.from('attendance_extra_reviews').select('*').in('attendance_id', sessionIds.slice(i, i + 200));
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

// today: ngày hôm nay (giờ Việt Nam, theo giờ internet ở máy chủ) — ngày quán nghỉ chưa tới thì chưa tính lương.
/** Khoản chi hộ đã duyệt được tính vào lương tháng year/month (payroll_expense_claims). Bảng chưa có (web lên trước migration): []. */
export async function readMonthClaims(db, year, month, staffId = null) {
  let q = db.from('payroll_expense_claims').select('*').eq('status', 'approved').eq('year', year).eq('month', month);
  if (staffId) q = q.eq('staff_id', staffId);
  const { data, error } = await q;
  if (missingTable(error)) return [];
  if (error) throw error;
  return data || [];
}

/** Nước / bia nhân viên tự ghi, trừ vào lương tháng year/month (payroll_staff_drinks). Bảng chưa có (web lên trước migration): []. */
export async function readMonthDrinks(db, year, month, staffId = null) {
  let q = db.from('payroll_staff_drinks').select('*').eq('year', year).eq('month', month);
  if (staffId) q = q.eq('staff_id', staffId);
  const { data, error } = await q;
  if (missingTable(error)) return [];
  if (error) throw error;
  return data || [];
}

// Giờ chủ quán gõ cho từng ngày làm (giờ trong ca / phút tăng ca) của tháng. Bảng chưa tạo: chưa có, tính theo giờ quét.
export async function readDayOverrides(db, year, month, staffId = null) {
  const { start, end } = monthRange(year, month);
  let q = db.from('payroll_day_overrides').select('*').gte('day', start).lt('day', end);
  if (staffId) q = q.eq('staff_id', staffId);
  const { data, error } = await q;
  if (missingTable(error)) return [];
  if (error) throw error;
  return data || [];
}

export async function loadPayrollMonth(db, year, month, today) {
  const { start, end } = monthRange(year, month);
  const [staff, configs, sessions, requests, violations, closes, departures, rules, bonuses, bonusSettings, fineReviews, fineRules, hourlyRates, lateRules, holidays] = await Promise.all([
    db.from('staff').select('id, full_name, role, created_at'),
    db.from('payroll_config').select('*'),
    // Cả ngày 1 tháng sau (ca đêm cuối tháng); đọc từng trang.
    readAll(() => db.from('attendance_sessions').select('*').gte('date', start).lte('date', end).order('clock_in')),
    db.from('payroll_requests').select('*').eq('month', month).eq('year', year),
    db.from('payroll_violations').select('*').eq('month', month).eq('year', year),
    db.from('payroll_closes').select('*').eq('year', year).eq('month', month),
    db.from('staff_departures').select('*'),
    readCheckinSettings(db),
    db.from('payroll_bonuses').select('*').eq('year', year).eq('month', month),
    readPayrollSettings(db),
    db.from('payroll_fine_reviews').select('*').gte('work_day', start).lt('work_day', end),
    db.from('payroll_fine_rules').select('kind, active'),
    readHourlyRates(db),
    readLateRules(db),
    readHolidays(db),
  ]);
  for (const r of [staff, configs, requests, violations, closes, departures, bonuses, fineReviews, fineRules]) if (r.error) throw r.error;
  const claims = await readMonthClaims(db, year, month), drinks = await readMonthDrinks(db, year, month), dayOverrides = await readDayOverrides(db, year, month);
  const reviews = await reviewsFor(db, sessions.map(x => x.id));
  // Ca chờ chủ duyệt mặt (face_hold) chưa tính lương.
  const held = await faceHolds(db, sessions.map(x => x.id));
  return { start, end, staff: staff.data || [], configs: configs.data || [], sessions: markFaceHolds(sessions, held), requests: requests.data || [],
    violations: violations.data || [], reviews, closes: closes.data || [], departures: departures.data || [], rules,
    bonuses: bonuses.data || [], bonusSettings, fineReviews: fineReviews.data || [], fineKinds: activeFineKinds(fineRules.data), hourlyRates, lateRules, claims, drinks, dayOverrides,
    closedDays: closedDaysToDate(holidays, start, end, today), holidayPay: holidays.holidayPay, returns: holidays.returns,
    // Hôm nay: tháng đang chạy chỉ tính phần chỉnh theo số ngày của tháng tới hôm nay (computeSalary asOf qua holidayArgs).
    asOf: today || new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10) };
}
