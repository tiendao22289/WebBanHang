import test from 'node:test';
import assert from 'node:assert/strict';
import { dayCostTotal, summarizeMonth } from '../src/lib/ownerFinance.mjs';
import { spiceCostByDay } from '../src/lib/spiceOrders.mjs';
import { expenseBreakdown, expensePeriod, monthsBetween, periodCostTotal } from '../src/lib/expenseBreakdown.mjs';

const TODAY = '2026-11-12';
const noteCategories = [{ id: 'xang', name: 'Xăng xe' }];
const categories = [
  { id: 'gas', scope: 'tab', name: 'Gas', schedule: 'daily' },
  { id: 'ads', scope: 'tab', name: 'Quảng cáo', schedule: 'monthly' },
];
const sheet = (items, note = '') => JSON.stringify({ type: 'structured_expense', items, note });

// Hai tháng (10 từ ngày sổ bắt đầu 23/10, và 11 tới hôm nay) đủ mọi nguồn chi.
function monthData(month) {
  const oct = month === '2026-10';
  const notes = oct ? [
    { id: 'n1', note_type: 'expense', created_at: '2026-10-23T03:00:00Z', amount: 500000, debt: 0, staff: { full_name: 'Lan' },
      content: sheet([{ name: 'Ốc hương', qty: '2', price: '150k', bill_photo: '2026-10/notebill-a.jpg' }, { name: 'Xăng', qty: '1', price: '200k', category: 'xang' }]) },
  ] : [
    { id: 'n2', note_type: 'expense', created_at: '2026-11-03T02:00:00Z', amount: 300000, debt: 100000, staff: { full_name: 'Minh' },
      content: sheet([{ name: 'Sò điệp', qty: '4', price: '100k' }]) },
    // Dòng loại đã xoá → vào "Khác".
    { id: 'n3', note_type: 'expense', created_at: '2026-11-10T16:30:00Z', amount: 55000, debt: 0, staff: { full_name: 'Lan' },
      content: sheet([{ name: 'Sửa quạt', qty: '1', price: '55k', category: 'gone' }]) },
    { id: 'n4', note_type: 'expense', created_at: '2026-11-11T01:00:00Z', amount: 20000, debt: 0, staff: { full_name: 'Lan' }, content: 'Mua đá' },
  ];
  const entries = oct ? [
    { kind: 'fixed', entry_date: '2026-10-01', category: 'rent', label: '', amount: 3100000, created_by_name: 'Chủ' },
    { kind: 'drink', entry_date: '2026-10-24', label: 'Nước ngọt', amount: 120000, created_by_name: 'Lan' },
  ] : [
    { kind: 'fixed', entry_date: '2026-11-01', category: 'rent', label: '', amount: 3000000, created_by_name: 'Chủ' },
    { kind: 'fixed', entry_date: '2026-11-01', category: 'electricity', label: 'Tiền điện', amount: 1000000 },
    { kind: 'custom', entry_date: '2026-11-01', category: 'ads', label: 'Quảng cáo', amount: 900000 },
    { kind: 'custom', entry_date: '2026-11-05', category: 'gas', label: 'Gas', amount: 380000, created_by_name: 'Minh' },
    { kind: 'drink', entry_date: '2026-11-05', label: 'Đổ xăng', amount: 70000, note: 'Chi hộ: Minh · đã đưa tiền mặt' },
    { kind: 'drink', entry_date: '2026-11-12', label: 'Đá', amount: 30000 },
  ];
  const spiceOrders = oct ? [] : [
    { id: 's1', supplier_id: 'sup', received_at: '2026-11-04T05:00:00Z', received_date: '2026-11-04', received_by_name: 'Minh',
      items: [{ name: 'Sả', qty: 2, unit: 'kg', price: 30000 }, { name: 'Ớt', qty: 1, received_qty: 0.5, unit: 'kg', price: 80000 }] },
    { id: 's2', supplier_id: 'sup', received_at: '2026-11-06T05:00:00Z', received_date: '2026-11-06', cancelled_at: '2026-11-06T06:00:00Z', items: [{ name: 'Tỏi', qty: 1, price: 50000 }] },
  ];
  const wages = oct
    ? { byDay: { '2026-10-23': 300000, '2026-10-24': 300000 }, byDayStaff: { '2026-10-23': { a: { name: 'Lan', amount: 300000 } }, '2026-10-24': { a: { name: 'Lan', amount: 300000 } } },
      monthExtra: 50000, extraByStaff: { a: { name: 'Lan', amount: 50000, bonus: 50000 } } }
    : { byDay: { '2026-11-03': 500000, '2026-11-10': 250000 },
      byDayStaff: { '2026-11-03': { a: { name: 'Lan', amount: 250000 }, b: { name: 'Minh', amount: 250000 } }, '2026-11-10': { b: { name: 'Minh', amount: 250000 } } },
      monthExtra: -20000, extraByStaff: { b: { name: 'Minh', amount: -20000, fines: 20000 } } };
  const summary = summarizeMonth({ month, today: TODAY, notes, entries, categories, wages, spices: spiceCostByDay(spiceOrders) });
  return { month, summary, notes, entries, categories, wages, spiceOrders };
}

function run(period, date) {
  const p = expensePeriod(period, date, TODAY);
  const months = monthsBetween(p.start, p.end).map(monthData);
  return { p, months, out: expenseBreakdown({ period, start: p.start, end: p.end, months, noteCategories, supplierNames: { sup: 'Cô Ba' } }) };
}

test('periods: day, week (Mon–Sun), month, year clipped to the book start and today', () => {
  assert.deepEqual(expensePeriod('day', '2026-11-05', TODAY), { period: 'day', date: '2026-11-05', from: '2026-11-05', to: '2026-11-05', start: '2026-11-05', end: '2026-11-05' });
  const w = expensePeriod('week', '2026-11-12', TODAY);
  assert.equal(w.from, '2026-11-09'); assert.equal(w.to, '2026-11-15'); assert.equal(w.end, TODAY);
  const y = expensePeriod('year', '2026-11-12', TODAY);
  assert.equal(y.start, '2026-10-23'); assert.equal(y.end, TODAY);
  assert.deepEqual(monthsBetween('2026-10-23', '2027-01-02'), ['2026-10', '2026-11', '2026-12', '2027-01']);
});

test('every period: item lists add up to the cost total the Hôm nay / Thống kê pages show', () => {
  for (const [period, date] of [['day', '2026-11-05'], ['day', '2026-10-23'], ['week', '2026-11-04'], ['week', '2026-10-26'], ['month', '2026-11-12'], ['month', '2026-10-30'], ['year', '2026-11-12']]) {
    const { p, months, out } = run(period, date);
    const shown = periodCostTotal({ period, start: p.start, end: p.end, months });
    assert.equal(out.total, Math.round(shown), `${period} ${date}`);
    assert.equal(out.diff, 0, `${period} ${date}`);
    for (const g of out.groups) {
      assert.ok(!g.items.some(i => i.unmatched), `${period} ${date} ${g.key} has an unmatched line`);
      assert.ok(Math.abs(g.items.reduce((s, i) => s + i.amount, 0) - g.total) <= g.items.length, `${g.key} items ≈ total`);
    }
  }
});

test('day view equals dayCostTotal of that day and lists each item with who logged it', () => {
  const { months, out } = run('day', '2026-11-05');
  const day = months[0].summary.days.find(d => d.date === '2026-11-05');
  assert.equal(out.total, Math.round(dayCostTotal(day)));
  const daily = out.groups.find(g => g.key === 'daily');
  assert.deepEqual(daily.items.map(i => [i.name, i.amount, i.note]), [['Đổ xăng', 70000, 'Chi hộ: Minh · đã đưa tiền mặt']]);
  const custom = out.groups.find(g => g.key === 'custom');
  assert.deepEqual(custom.items.map(i => [i.name, i.amount, i.by || null]), [['Gas', 380000, 'Minh'], ['Quảng cáo (theo tháng)', 30000, null]]);
  const fixed = out.groups.find(g => g.key === 'fixed');
  assert.deepEqual(fixed.items.map(i => [i.name, i.amount]), [['Thuê nhà', 100000], ['Tiền điện', 33333]]);
});

test('month view: Sổ tay split into Đi chợ and each Khác kind, bill photos kept per line, spices per order, wages per person + month bonus/fines', () => {
  const { out } = run('month', '2026-11-12');
  const shop = out.groups.find(g => g.key === 'shop');
  assert.deepEqual(shop.items.map(i => [i.date, i.name, i.amount, i.by]), [['2026-11-03', 'Sò điệp', 400000, 'Minh'], ['2026-11-11', 'Mua đá', 20000, 'Lan']]);
  assert.match(shop.items[0].note, /nợ 100\.000đ/);
  const other = out.groups.find(g => g.key === 'note:other');
  assert.equal(other.label, 'Khác (Sổ tay)');
  assert.deepEqual(other.items.map(i => [i.date, i.name, i.amount]), [['2026-11-10', 'Sửa quạt', 55000]]);
  assert.ok(!out.groups.some(g => g.key === 'note:xang'), 'no empty groups');
  const spices = out.groups.find(g => g.key === 'spices');
  assert.deepEqual(spices.items.map(i => [i.name, i.amount, i.by]), [['Cô Ba', 100000, 'Minh']]);
  assert.deepEqual(spices.items[0].lines.map(l => [l.name, l.amount]), [['Sả', 60000], ['Ớt', 40000]]);
  const salary = out.groups.find(g => g.key === 'salary');
  assert.deepEqual(salary.items.map(i => [i.name, i.amount]), [['Minh', 500000], ['Lan', 250000], ['Minh · thưởng/phạt tháng 11/2026', -20000]]);
  assert.equal(salary.total, 730000);

  const oct = run('month', '2026-10-30').out;
  const octShop = oct.groups.find(g => g.key === 'shop');
  assert.equal(octShop.items[0].lines[0].bill, '2026-10/notebill-a.jpg');
  assert.deepEqual(oct.groups.find(g => g.key === 'note:xang').items.map(i => [i.name, i.amount]), [['Xăng', 200000]]);
  // Tháng 10 chỉ 9 ngày có số (23–31): tiền nhà 3.100.000 ÷ 31 × 9.
  assert.deepEqual(oct.groups.find(g => g.key === 'fixed').items.map(i => i.amount), [900000]);
});

test('week view leaves month bonus / fines out, like Thống kê → Tuần', () => {
  const { out } = run('week', '2026-11-04');
  const salary = out.groups.find(g => g.key === 'salary');
  assert.ok(!salary.items.some(i => /thưởng\/phạt/.test(i.name)));
  assert.equal(salary.total, 500000);
});

test('data the lists cannot explain shows as an unmatched line so the total still matches', () => {
  const { p, months } = run('day', '2026-11-03');
  months[0].wages.byDayStaff['2026-11-03'] = { a: { name: 'Lan', amount: 250000 } };
  const out = expenseBreakdown({ period: 'day', start: p.start, end: p.end, months, noteCategories });
  const salary = out.groups.find(g => g.key === 'salary');
  assert.equal(salary.total, 500000);
  assert.equal(salary.items.find(i => i.unmatched).amount, 250000);
  assert.equal(out.diff, 0);
});
