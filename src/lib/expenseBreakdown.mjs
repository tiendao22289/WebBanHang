/**
 * Sổ thu chi → tab "Khoản chi": liệt kê TỪNG khoản chi của một ngày / tuần / tháng / năm, chia nhóm (đi chợ Sổ tay,
 * từng loại Khác của Sổ tay, gia vị, chi trong ngày, lương, chi cố định, tab tự tạo). Hàm thuần, không gọi DB.
 *
 * Số tổng phải khớp số chi của trang Hôm nay / Thống kê nhanh: mỗi nhóm được so với phần tương ứng trong
 * summarizeMonth() (days[].purchases, spices, drinks, salary, fixedShare, customTotal và thưởng − phạt lương cả tháng).
 * Nhóm nào lệch (dữ liệu lạ) thì thêm một dòng "Phần chưa tách được" để tổng vẫn đúng, và báo lệch.
 */
import { FINANCE_START_DATE, FIXED_CATEGORIES, dayCostTotal, monthBounds, noteCost, noteItems, noteLineCost, vnDate } from './ownerFinance.mjs';
import { OTHER_ID, categoryName, lineCategory } from './noteCategories.mjs';
import { parsePrice, parseQty } from './notesMath.mjs';
import { cleanName, lineAmount, missingPrices } from './spiceOrders.mjs';

export const EXPENSE_PERIODS = ['day', 'week', 'month', 'year'];
const DAY_MS = 86400000;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS) + 1;

/**
 * Kỳ xem: day = ngày đó; week = T2–CN chứa ngày; month = tháng của ngày; year = năm của ngày.
 * from / to: cả kỳ; start / end: phần đã có số (từ ngày sổ bắt đầu tới hôm nay). end < start = kỳ chưa có số.
 */
export function expensePeriod(period, date, today, startDate = FINANCE_START_DATE) {
  let from = date, to = date;
  if (period === 'week') {
    from = addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
    to = addDays(from, 6);
  } else if (period === 'month') {
    from = `${date.slice(0, 7)}-01`;
    to = addDays(monthBounds(date.slice(0, 7)).next, -1);
  } else if (period === 'year') {
    from = `${date.slice(0, 4)}-01-01`;
    to = `${date.slice(0, 4)}-12-31`;
  }
  return { period, date, from, to, start: from < startDate ? startDate : from, end: to < today ? to : today };
}

/** Các tháng YYYY-MM có ngày trong [start, end]. */
export function monthsBetween(start, end) {
  const out = [];
  if (end < start) return out;
  let [y, m] = start.slice(0, 7).split('-').map(Number);
  for (let guard = 0; guard < 400; guard++) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    if (key > end.slice(0, 7)) break;
    out.push(key);
    if (++m > 12) { m = 1; y += 1; }
  }
  return out;
}

const round = n => Math.round(Number(n) || 0);
const byDate = (a, b) => String(a.date).localeCompare(String(b.date)) || String(a.at || '').localeCompare(String(b.at || '')) || b.amount - a.amount;

/** Dòng hàng Sổ tay để hiện: tên, SL, giá, thành tiền, ảnh bill (đường dẫn — route đổi thành link xem). */
function noteLine(item) {
  const price = parsePrice(item.price), qty = parseQty(item.qty);
  return {
    name: String(item.name || '').trim(), qty: String(item.qty || '1'), price, amount: Math.round(price * qty),
    ...(typeof item.bill_photo === 'string' ? { bill: item.bill_photo } : {}),
    ...(String(item.no_bill || '').trim() ? { noBill: String(item.no_bill).trim() } : {}),
  };
}

function noteText(note) {
  if (!note?.content) return '';
  if (!note.content.includes('structured_expense')) return String(note.content).slice(0, 200);
  try { return String(JSON.parse(note.content).note || '').slice(0, 200); } catch { return ''; }
}

/**
 * months: [{ month, summary (summarizeMonth), notes, entries, categories, wages (payrollCost), spiceOrders }] của các tháng
 * chạm kỳ. noteCategories: loại Khác của Sổ tay. supplierNames: { id: tên chủ gia vị }. period: 'day'|'week'|'month'|'year'.
 * → { start, end, total, expected, diff, groups: [{ key, label, hint, total, expected, items: [...] }] }
 */
export function expenseBreakdown({ period = 'day', start, end, months = [], noteCategories = [], supplierNames = {} }) {
  const inRange = d => d >= start && d <= end;
  const known = new Set(noteCategories.map(c => c.id));
  const groups = new Map();
  const group = (key, label, hint) => {
    if (!groups.has(key)) groups.set(key, { key, label, hint, total: 0, expected: 0, items: [] });
    return groups.get(key);
  };
  const add = (g, item) => { g.items.push(item); g.total += item.amount; };
  // Thứ tự nhóm cố định (Sổ tay trước, như trang Hôm nay / Thống kê).
  group('shop', 'Đi chợ – hàng nhập (Sổ tay)', 'Phiếu đi chợ / nhập hàng nhân viên ghi ở Sổ tay (gồm cả phần còn nợ người bán).');
  for (const c of [...noteCategories, { id: OTHER_ID, name: categoryName(OTHER_ID) }]) group(`note:${c.id}`, `${c.name} (Sổ tay)`, 'Dòng loại Khác trong phiếu Sổ tay.');
  group('spices', 'Gia vị', 'Đơn gọi gia vị đã nhận, tính vào ngày nhận (ghi nợ chủ gia vị, trả gom).');
  group('daily', 'Chi trong ngày', 'Nước ngọt, đá, gas… ghi ở tab Hôm nay, và khoản chi hộ nhân viên đã được duyệt.');
  group('salary', 'Lương', 'Lương theo chấm công, cùng cách tính trang Lương. Thưởng / phạt / nước uống tính theo tháng.');
  group('fixed', 'Chi phí cố định', 'Tiền nhà, điện, nước, internet… nhập 1 lần mỗi tháng, chia đều cho từng ngày.');
  group('custom', 'Tab tự tạo', 'Các tab chi chủ quán tự tạo (theo ngày, hoặc theo tháng chia đều).');

  const expected = { shop: 0, spices: 0, daily: 0, salary: 0, fixed: 0, custom: 0 };
  let notesExpected = 0;

  for (const m of months) {
    const s = m.summary;
    if (!s) continue;
    const days = (s.days || []).filter(d => inRange(d.date));
    if (!days.length) continue;
    const { daysInMonth } = monthBounds(m.month);
    const categories = m.categories || [];
    const tabName = id => categories.find(c => c.id === id)?.name || FIXED_CATEGORIES.find(c => c.key === id)?.label || '';
    const monthlyTabs = new Set(categories.filter(c => c.scope === 'tab' && c.schedule === 'monthly').map(c => c.id));
    // Thưởng − phạt cả tháng chỉ tính khi kỳ phủ hết các ngày đã có số của tháng (như Thống kê → Tháng); ngày / tuần thì không.
    const wholeMonth = (period === 'month' || period === 'year') && start <= s.from && end >= s.to;
    for (const d of days) {
      notesExpected += Number(d.purchases) || 0;
      expected.spices += Number(d.spices) || 0;
      expected.daily += Number(d.drinks) || 0;
      expected.salary += Number(d.salary) || 0;
      expected.fixed += Number(d.fixedShare) || 0;
      expected.custom += Number(d.customTotal) || 0;
    }
    if (wholeMonth) expected.salary += Number(s.totals?.salaryExtra) || 0;

    // Sổ tay: mỗi phiếu → phần đi chợ (dòng không loại) + từng dòng loại Khác, chặn theo tổng phiếu như summarizeMonth.
    for (const note of m.notes || []) {
      const date = vnDate(note.created_at), cost = noteCost(note);
      if (!inRange(date) || cost <= 0) continue;
      const by = note.staff?.full_name || note.staff_name || null;
      const items = noteItems(note).filter(i => String(i?.name || '').trim());
      let left = cost, other = 0;
      for (const item of items) {
        const id = lineCategory(item);
        if (!id) continue;
        const amount = Math.min(left, Math.max(0, noteLineCost(item) || 0));
        if (!amount) continue;
        left -= amount; other += amount;
        const line = noteLine(item);
        add(group(`note:${known.has(id) ? id : OTHER_ID}`), { date, at: note.created_at, name: line.name, amount, by, noteId: note.id, lines: [{ ...line, amount }] });
      }
      const shop = cost - other;
      if (shop > 0) {
        const lines = items.filter(i => !lineCategory(i) && String(i.price ?? '').trim()).map(noteLine);
        const debt = Math.max(0, Number(note.debt) || 0);
        add(group('shop'), { date, at: note.created_at, name: lines.length ? lines.map(l => l.name).slice(0, 3).join(', ') + (lines.length > 3 ? ` +${lines.length - 3} món` : '') : (noteText(note) || 'Phiếu Sổ tay'),
          amount: shop, by, noteId: note.id, lines, ...(debt ? { note: `trong đó nợ ${round(debt).toLocaleString('vi-VN')}đ` } : {}) });
      }
    }

    // Gia vị: từng đơn đã nhận (theo ngày nhận), không tính đơn huỷ.
    for (const o of m.spiceOrders || []) {
      if (o.cancelled_at || !o.received_at) continue;
      const date = o.received_date || vnDate(o.received_at);
      if (!inRange(date)) continue;
      const lines = (o.items || []).map(l => ({ name: cleanName(l.name), qty: `${l.received_qty ?? l.qty ?? ''}${l.unit ? ` ${l.unit}` : ''}`.trim(), price: Number(l.price) || 0, amount: lineAmount(l) }))
        .filter(l => l.name);
      const amount = lines.reduce((t, l) => t + l.amount, 0);
      const waiting = missingPrices(o.items);
      add(group('spices'), { date, at: o.received_at, name: supplierNames[o.supplier_id] || 'Chủ gia vị', amount, by: o.received_by_name || o.delivered_to_name || null, lines,
        ...(waiting ? { note: `${waiting} món chưa có giá` } : {}) });
    }

    for (const e of m.entries || []) {
      if (!inRange(e.entry_date)) continue;
      const amount = Number(e.amount) || 0;
      if (e.kind === 'drink') add(group('daily'), { date: e.entry_date, at: e.created_at || null, name: e.label || tabName(e.category) || 'Chi trong ngày', amount, by: e.created_by_name || null, ...(e.note ? { note: e.note } : {}) });
      if (e.kind === 'custom' && !monthlyTabs.has(e.category)) add(group('custom'), { date: e.entry_date, at: e.created_at || null, name: `${tabName(e.category) || 'Khác'}${e.label && e.label !== tabName(e.category) ? ` · ${e.label}` : ''}`, amount, by: e.created_by_name || null, ...(e.note ? { note: e.note } : {}) });
    }

    // Chi cố định và tab theo tháng: tiền cả tháng × số ngày của kỳ trong tháng ÷ số ngày của tháng.
    const shareDays = days.length;
    const monthLabel = `${m.month.slice(5)}/${m.month.slice(0, 4)}`;
    for (const e of m.entries || []) {
      const fixed = e.kind === 'fixed', tab = e.kind === 'custom' && monthlyTabs.has(e.category);
      if (!fixed && !tab) continue;
      const full = Number(e.amount) || 0;
      if (!(full > 0)) continue;
      const name = fixed ? (e.label || tabName(e.category) || 'Chi cố định') : `${tabName(e.category) || 'Khác'} (theo tháng)`;
      add(group(fixed ? 'fixed' : 'custom'), { date: days[0].date, month: m.month, name, amount: full * shareDays / daysInMonth, by: e.created_by_name || null,
        note: shareDays === daysInMonth ? `cả tháng ${monthLabel}` : `${full.toLocaleString('vi-VN')}đ cả tháng ${monthLabel} ÷ ${daysInMonth} ngày × ${shareDays} ngày` });
    }

    // Lương: từng người — cộng lương từng ngày trong kỳ; tháng trọn kỳ thì thêm thưởng − phạt − nước của tháng.
    const people = new Map();
    for (const d of days) {
      for (const [id, x] of Object.entries(m.wages?.byDayStaff?.[d.date] || {})) {
        const p = people.get(id) || { name: x.name, amount: 0, days: [] };
        p.amount += Number(x.amount) || 0;
        p.days.push({ date: d.date, amount: Number(x.amount) || 0 });
        people.set(id, p);
      }
    }
    for (const [, p] of people) {
      add(group('salary'), { date: p.days[0].date, month: m.month, name: p.name, amount: p.amount,
        note: `${p.days.length} ngày công${months.length > 1 ? ` tháng ${monthLabel}` : ''}`, lines: p.days.map(x => ({ name: x.date, amount: x.amount })) });
    }
    if (wholeMonth) {
      for (const [, x] of Object.entries(m.wages?.extraByStaff || {})) {
        const parts = [x.bonus && `thưởng ${round(x.bonus).toLocaleString('vi-VN')}đ`, x.fines && `phạt ${round(x.fines).toLocaleString('vi-VN')}đ`,
          x.drinks && `nước ${round(x.drinks).toLocaleString('vi-VN')}đ`, x.adjust && `chỉnh tháng ${round(x.adjust).toLocaleString('vi-VN')}đ`].filter(Boolean);
        add(group('salary'), { date: s.to, month: m.month, name: `${x.name} · thưởng/phạt tháng ${monthLabel}`, amount: Number(x.amount) || 0, ...(parts.length ? { note: parts.join(' · ') } : {}) });
      }
    }
  }

  // Sổ tay so chung một lần (đi chợ + các loại Khác cộng lại = purchases).
  const noteKeys = [...groups.keys()].filter(k => k === 'shop' || k.startsWith('note:'));
  const notesTotal = noteKeys.reduce((t, k) => t + groups.get(k).total, 0);
  const fix = (g, want) => {
    g.expected = want;
    const diff = want - g.total;
    if (Math.abs(diff) >= 1) add(g, { date: end, name: 'Phần chưa tách được', amount: diff, unmatched: true, note: 'Số này có trong tổng chi nhưng không tách ra được từng khoản. Báo lại để kiểm tra.' });
  };
  fix(groups.get('shop'), groups.get('shop').total + (notesExpected - notesTotal));
  for (const k of noteKeys.filter(k => k !== 'shop')) groups.get(k).expected = groups.get(k).total;
  for (const k of Object.keys(expected).filter(k => k !== 'shop')) fix(groups.get(k), expected[k]);

  const list = [...groups.values()].filter(g => g.items.length).map(g => ({
    ...g, total: round(g.total), expected: round(g.expected),
    items: g.items.sort(byDate).map(i => ({ ...i, amount: round(i.amount) })),
  }));
  // Tổng làm tròn một lần từ số chưa làm tròn (chi cố định chia ngày có số lẻ) — đúng như trang Hôm nay / Thống kê.
  const total = round([...groups.values()].reduce((t, g) => t + g.total, 0));
  const want = round(notesExpected + Object.entries(expected).filter(([k]) => k !== 'shop').reduce((t, [, v]) => t + v, 0));
  return { start, end, days: end >= start ? daysBetween(start, end) : 0, total, expected: want, diff: total - want, groups: list };
}

/** Tổng chi của kỳ theo cách trang Hôm nay / Thống kê đang tính (để so). */
export function periodCostTotal({ period, start, end, months = [] }) {
  let t = 0;
  for (const m of months) {
    const s = m.summary;
    const days = (s?.days || []).filter(d => d.date >= start && d.date <= end);
    t += days.reduce((a, d) => a + dayCostTotal(d), 0);
    if (days.length && (period === 'month' || period === 'year') && start <= s.from && end >= s.to) t += Number(s.totals?.salaryExtra) || 0;
  }
  return t;
}
