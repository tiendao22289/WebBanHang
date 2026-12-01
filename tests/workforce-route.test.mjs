import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import * as pin from '../src/lib/staffPin.mjs';
import * as token from '../src/lib/checkinToken.mjs';
import * as rules from '../src/lib/attendanceRules.mjs';
import * as payroll from '../src/lib/payroll.mjs';
import * as payrollMonth from '../src/lib/payrollMonth.mjs';
import * as clockApply from '../src/lib/clockApply.mjs';
import * as faceCheck from '../src/lib/faceCheck.mjs';
import * as departure from '../src/lib/staffDeparture.mjs';
import * as roles from '../src/lib/staffRoles.mjs';
import { fakeDb } from './helpers/fakeSupabase.mjs';

const source = readFileSync(new URL('../src/app/api/admin/workforce/route.js', import.meta.url), 'utf8')
  .replace(/^import [\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
const SECRET = 'service-role-test-key'.repeat(2);
const ADMIN = { id: '00000000-0000-4000-8000-00000000aaaa', full_name: 'Chủ quán', role: 'admin' };
const STAFF = { id: '00000000-0000-4000-8000-00000000bbbb', full_name: 'Phát', role: 'staff' };
const LAN = { id: '00000000-0000-4000-8000-00000000cccc', full_name: 'Lan', role: 'staff' };
const KIOSK = '00000000-0000-4000-8000-00000000eeee';
const SHOP_IP = '113.161.1.2';

// `now`: chạy route ở một giờ cố định (ca qua nửa đêm, quên ra ca). `internetAhead`: giờ internet đi
// trước đồng hồ máy tính bao nhiêu ms (máy tính ở quán chạy chậm).
function load(state, user, { now, internetAhead = 0 } = {}) {
  const NextResponse = { json: (body, init = {}) => {
    const res = { status: init.status || 200, body, cookies: {} };
    Object.defineProperty(res, 'cookies', { value: { set: (k, v) => { res.setCookies = { ...res.setCookies, [k]: v }; } }, enumerable: false });
    return res;
  } };
  const at = now ?? Date.now();
  class FixedDate extends Date {
    constructor(...a) { super(...(a.length ? a : [at])); }
    static now() { return at; }
  }
  return vm.runInNewContext(`${source}\n({ GET, POST })`, {
    NextResponse, ...pin, ...token, ...rules, ...payroll, ...payrollMonth, ...clockApply, ...faceCheck, ...departure, ...roles, createHmac, randomUUID, timingSafeEqual, Buffer, URL, Number, Math, String, JSON, Promise,
    Date: now ? FixedDate : Date,
    readKioskQrToken: (t, s, n) => token.readKioskQrToken(t, s, n ?? at),
    onKioskNetwork: (ip, k, n) => rules.onKioskNetwork(ip, k, n ?? at),
    closeForgottenSessions: (db, c, id, n) => rules.closeForgottenSessions(db, c, id, n ?? at),
    nowMs: () => (now ?? Date.now()) + internetAhead, refreshClock: async () => {}, clockStatus: () => ({ offsetMs: 0, synced: true, checkedAt: null, source: 'test' }),
    console: { error() {} }, process: { env: { SUPABASE_SERVICE_ROLE_KEY: SECRET } },
    getStaffSession: async () => (user ? { code: 200, user } : { code: 401 }), staffDatabase: () => fakeDb(state),
  });
}
const plain = v => JSON.parse(JSON.stringify(v));
const post = async (api, body, headers = new Map()) => plain(await api.POST({ json: async () => body, headers }));
// Yêu cầu từ điện thoại: địa chỉ mạng + cookie nhận diện máy.
const phone = (ip, device) => ({
  headers: new Map([['cf-connecting-ip', ip], ['user-agent', 'Mozilla/5.0 (iPhone)']]),
  cookies: { get: k => (k === token.DEVICE_COOKIE && device ? { value: device } : undefined) },
});
const scan = async (api, qr, ip = SHOP_IP, device = 'D'.repeat(24)) => {
  const r = phone(ip, device);
  const res = await api.POST({ json: async () => ({ action: 'clock', token: qr }), ...r });
  return { ...plain(res), setCookies: res.setCookies };
};
const shop = (extra = {}) => ({
  attendance_sessions: [], checkin_nonces: [], checkin_scans: [], staff_checkin_devices: [], attendance_changes: [],
  checkin_settings: [{ id: 1, enforce: false, closing_time: '23:00' }],
  checkin_kiosks: [{ id: KIOSK, name: 'Quầy', revoked_at: null, recent_ips: [{ ip: SHOP_IP, at: new Date().toISOString() }] }],
  staff: [{ ...STAFF }, { ...LAN }],
  ...extra,
});
const ago = ms => new Date(Date.now() - ms).toISOString();

test('staff clock in only with a fresh QR from a kiosk, and each QR works once', async () => {
  const state = shop();
  const staff = load(state, STAFF);
  assert.equal((await scan(staff, undefined)).status, 403, 'no QR');
  assert.equal((await scan(staff, String(Math.floor(Date.now() / 300000)))).status, 403, 'the old guessable token is refused');
  const forged = token.kioskQrToken('another-secret'.repeat(4), KIOSK);
  assert.equal((await scan(staff, forged)).status, 403, 'a QR not signed by this server is refused');
  assert.equal((await scan(staff, token.kioskQrToken(SECRET, KIOSK, Date.now() - 3 * 60000))).status, 403, 'a QR older than 2 minutes is refused');

  const qr = token.kioskQrToken(SECRET, KIOSK);
  const inRes = await scan(staff, qr);
  assert.deepEqual([inRes.status, inRes.body.clocked], [200, 'in']);
  assert.ok(inRes.setCookies === undefined, 'phone already had a device cookie');
  assert.equal((await scan(load(state, LAN), qr, SHOP_IP, 'L'.repeat(24))).status, 409, 'a photo of the same QR sent to a friend does not work');
  assert.equal(state.attendance_sessions.length, 1);
  assert.deepEqual(plain(state.checkin_scans.map(s => [s.action, s.warnings])), [['in', []]]);
  assert.equal(state.staff_checkin_devices[0].device_id, 'D'.repeat(24), 'first clock registers the phone');

  const again = await scan(staff, token.kioskQrToken(SECRET, KIOSK));
  assert.equal(again.status, 409, 'scanning twice in a row does not clock out at once');
  assert.match(again.body.error, /vừa vào ca/);
  // Qua mốc chống quét trùng (3 phút) là ra ca được. Không lùi 4 tiếng: từ 3h đến 7h sáng ca
  // vào lúc 23h hôm trước đã quá hạn "quên ra ca" (FORGOT_GRACE_MS) nên máy tự đóng, test hỏng theo giờ.
  state.attendance_sessions[0].clock_in = ago(rules.MIN_TOGGLE_MS + 60000);
  const out = await scan(staff, token.kioskQrToken(SECRET, KIOSK));
  assert.deepEqual([out.status, out.body.clocked], [200, 'out']);

  state.checkin_kiosks[0].revoked_at = new Date().toISOString();
  state.attendance_sessions[0].clock_out = ago(3600000);
  assert.equal((await scan(staff, token.kioskQrToken(SECRET, KIOSK))).status, 403, 'a switched-off kiosk no longer works');
});

test('trial mode only records other wifi and other phones; enforce mode blocks them', async () => {
  const state = shop({ staff_checkin_devices: [{ staff_id: STAFF.id, device_id: 'D'.repeat(24) }] });
  const staff = load(state, STAFF);
  const home = await scan(staff, token.kioskQrToken(SECRET, KIOSK), '14.0.0.9');
  assert.deepEqual([home.status, home.body.warnings], [200, ['other_network']]);

  state.checkin_settings[0].enforce = true;
  state.attendance_sessions[0].clock_in = ago(3600000);
  const qr = token.kioskQrToken(SECRET, KIOSK);
  const blocked = await scan(staff, qr, '14.0.0.9');
  assert.equal(blocked.status, 403);
  assert.match(blocked.body.error, /wifi quán/);
  assert.equal(state.checkin_nonces.length, 1, 'a blocked try does not use up the QR');
  assert.equal((await scan(staff, qr, SHOP_IP, 'X'.repeat(24))).status, 403, 'another phone is refused');
  const lanOnStaffPhone = await scan(load(state, LAN), qr, SHOP_IP, 'D'.repeat(24));
  assert.equal(lanOnStaffPhone.status, 403, 'logging a friend in on your phone to clock for them is refused');
  assert.match(lanOnStaffPhone.body.error, /người khác/);
  const ok = await scan(staff, qr, SHOP_IP, 'D'.repeat(24));
  assert.deepEqual([ok.status, ok.body.clocked], [200, 'out'], 'the same QR still works from the right phone on shop wifi');
  assert.deepEqual(plain(state.checkin_scans.map(s => s.action)), ['in', 'blocked', 'blocked', 'blocked', 'out']);

  // IPv6: mỗi máy trong nhà một địa chỉ riêng nhưng chung dải /64.
  state.checkin_kiosks[0].recent_ips = [{ ip: '2405:4802:1:2::a', at: new Date().toISOString() }];
  state.attendance_sessions.forEach(s => { s.clock_out = ago(3600000); });
  assert.equal((await scan(staff, token.kioskQrToken(SECRET, KIOSK), '2405:4802:1:2:abcd::9')).status, 200);
});

test('a new phone gets a device cookie and admins can let staff change phones', async () => {
  const state = shop();
  const first = await scan(load(state, STAFF), token.kioskQrToken(SECRET, KIOSK), SHOP_IP, null);
  assert.equal(first.status, 200);
  const cookie = first.setCookies?.[token.DEVICE_COOKIE];
  assert.ok(token.validDeviceId(cookie));
  assert.equal(state.staff_checkin_devices[0].device_id, cookie);
  assert.equal((await post(load(state, STAFF), { action: 'reset_device', staff_id: STAFF.id })).status, 403);
  assert.equal((await post(load(state, ADMIN), { action: 'reset_device', staff_id: STAFF.id })).status, 200);
  assert.equal(state.staff_checkin_devices.length, 0);
});

test('admins clock without a QR but it is recorded', async () => {
  const state = shop();
  const r = await post(load(state, ADMIN), { action: 'clock' });
  assert.deepEqual([r.status, r.body.clocked], [200, 'in']);
  assert.deepEqual(plain(state.checkin_scans[0].warnings), ['admin_no_qr']);
});

test('a shift past midnight is closed by the next scan, a forgotten one is closed at closing time', async () => {
  // 00:30 ngày 25/10 giờ VN; vào ca 20:00 ngày 24 → ra ca bình thường, không tạo ca mới.
  const now = Date.parse('2026-10-24T17:30:00Z');
  const state = shop({ attendance_sessions: [{ id: '00000000-0000-4000-8000-000000000001', staff_id: STAFF.id, date: '2026-10-24', clock_in: '2026-10-24T13:00:00Z', clock_out: null, note: null }] });
  state.checkin_kiosks[0].recent_ips[0].at = new Date(now).toISOString();
  const out = await scan(load(state, STAFF, { now }), token.kioskQrToken(SECRET, KIOSK, now));
  assert.deepEqual([out.status, out.body.clocked], [200, 'out']);
  assert.equal(state.attendance_sessions.length, 1);
  assert.equal(state.attendance_sessions[0].clock_out, new Date(now).toISOString());

  // Quên ra ca hôm 23: chiều 24 quét → ca 23 tự đóng lúc 23:00 VN, rồi vào ca mới.
  const later = Date.parse('2026-10-24T09:00:00Z');
  const st2 = shop({ attendance_sessions: [{ id: '00000000-0000-4000-8000-000000000002', staff_id: STAFF.id, date: '2026-10-23', clock_in: '2026-10-23T09:00:00Z', clock_out: null, note: null }] });
  st2.checkin_kiosks[0].recent_ips[0].at = new Date(later).toISOString();
  const r = await scan(load(st2, STAFF, { now: later }), token.kioskQrToken(SECRET, KIOSK, later));
  assert.deepEqual([r.status, r.body.clocked], [200, 'in']);
  assert.equal(st2.attendance_sessions[0].clock_out, '2026-10-23T16:00:00.000Z');
  assert.match(st2.attendance_changes[0].note, /Quên ra ca/);
  const me = JSON.parse(JSON.stringify(await load(st2, STAFF, { now: later }).GET({ url: 'http://x/api/admin/workforce?me=1' })));
  assert.deepEqual(me.body.auto_closed, [st2.attendance_sessions[0].id], 'staff see which shift was closed for them');
  assert.equal(st2.attendance_changes[0].changed_by, rules.AUTO_CLOSE_BY);
  assert.equal(st2.attendance_sessions[1].date, '2026-10-24');
});

test('staff ask to fix their own hours and the owner approves it with a log', async () => {
  const id = '00000000-0000-4000-8000-000000000003';
  const state = shop({ attendance_sessions: [{ id, staff_id: STAFF.id, date: '2026-10-23', clock_in: '2026-10-23T09:00:00.000Z', clock_out: '2026-10-23T16:00:00.000Z', note: 'Quên ra ca — máy tự tính ra ca lúc 23:00' }], attendance_fix_requests: [] });
  const staff = load(state, STAFF);
  assert.equal((await post(load(state, LAN), { action: 'request_fix', attendance_id: id, clock_out: '2026-10-23T16:45:00.000Z', reason: 'x' })).status, 404, 'not your shift');
  assert.equal((await post(staff, { action: 'request_fix', attendance_id: id, clock_out: '2026-10-23T08:00:00.000Z', reason: 'x' })).status, 400, 'out before in');
  assert.equal((await post(staff, { action: 'request_fix', attendance_id: id, clock_out: '2026-10-23T16:45:00.000Z', reason: 'dọn quán tới 23:45' })).status, 200);
  assert.equal((await post(staff, { action: 'request_fix', attendance_id: id, clock_out: '2026-10-23T16:50:00.000Z', reason: 'lại' })).status, 409, 'one pending request per shift');
  const fix = state.attendance_fix_requests[0];
  assert.equal((await post(staff, { action: 'decide_fix', id: fix.id, status: 'approved' })).status, 403);
  assert.equal(state.attendance_sessions[0].clock_out, '2026-10-23T16:00:00.000Z', 'nothing changes before the owner approves');
  assert.equal((await post(load(state, ADMIN), { action: 'decide_fix', id: fix.id, status: 'approved' })).status, 200);
  assert.equal(state.attendance_sessions[0].clock_out, '2026-10-23T16:45:00.000Z');
  assert.equal(state.attendance_fix_requests[0].status, 'approved');
  assert.match(state.attendance_changes.at(-1).changed_by, /duyệt đơn/);
  assert.equal((await post(load(state, ADMIN), { action: 'decide_fix', id: fix.id, status: 'rejected' })).status, 409, 'cannot decide twice');
});

test('only admins see the kiosk page data and change check-in settings', async () => {
  const state = shop();
  assert.equal(plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?checkin=1' })).status, 403);
  const me = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' }));
  assert.deepEqual([me.status, me.body.open, rules.hoursOn(me.body.rules, '2026-10-25').closing, 'enforce' in me.body.rules], [200, null, '23:00', false], 'staff are not told whether blocking is on');
  for (const body of [{ action: 'save_checkin_settings', enforce: true }, { action: 'revoke_kiosk', id: KIOSK }]) {
    assert.equal((await post(load(state, STAFF), body)).status, 403, body.action);
  }
  const admin = load(state, ADMIN);
  assert.equal((await post(admin, { action: 'save_checkin_settings', closing_time: '25:00' })).status, 400);
  assert.equal((await post(admin, { action: 'save_checkin_settings', grace_minutes: 90 })).status, 400);
  assert.equal((await post(admin, { action: 'save_checkin_settings', opening_time: '23:00' })).status, 400, 'opening and closing cannot be the same');
  const saved = await post(admin, { action: 'save_checkin_settings', enforce: true, opening_time: '15:00', closing_time: '00:30', grace_minutes: 5 });
  const s = saved.body.settings;
  const nowHours = rules.hoursOn(s, new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10));
  assert.deepEqual([s.enforce, nowHours.opening, nowHours.closing, nowHours.grace], [true, '15:00', '00:30', 5]);
  assert.deepEqual(plain(state.checkin_hours.map(h => h.valid_from)), [new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10)], 'new hours start today; older days keep the old hours');
  const overview = plain(await admin.GET({ url: 'http://x/api/admin/workforce?checkin=1' }));
  assert.deepEqual([overview.status, overview.body.kiosks.length], [200, 1]);
});

test('outside-shift time counts by itself from November; the owner can still not count a shift', async () => {
  const id = '00000000-0000-4000-8000-000000000004';
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const at = hm => new Date(`${today}T${hm}:00+07:00`).toISOString();
  const state = shop({ attendance_sessions: [{ id, staff_id: STAFF.id, date: today, clock_in: at('13:10'), clock_out: at('23:45') }], attendance_extra_reviews: [] });
  state.checkin_settings[0] = { id: 1, enforce: false, hours_from: today };
  state.checkin_hours = [{ valid_from: '2000-01-01', opening_time: '14:00', closing_time: '23:00', grace_minutes: 10 }];
  const admin = load(state, ADMIN);
  const overview = async () => plain(await admin.GET({ url: 'http://x/api/admin/workforce?checkin=1' })).body;
  const first = await overview();
  assert.deepEqual(first.extras, [], 'nothing waits for approval');
  const hours = review => rules.sessionHours(state.attendance_sessions[0], first.settings, review);
  assert.deepEqual([hours().earlyMs / 60000, hours().stayMs / 60000, hours().approvedMs / 60000, hours().pendingMs, hours().autoExtra], [50, 45, 95, 0, true]);
  assert.equal((await post(load(state, STAFF), { action: 'decide_extra', attendance_id: id, status: 'rejected' })).status, 403);
  assert.equal((await post(admin, { action: 'decide_extra', attendance_id: id, status: 'rejected' })).status, 200);
  assert.deepEqual(plain(state.attendance_extra_reviews.map(r => [r.status, r.minutes])), [['rejected', 0]]);
  assert.deepEqual([hours(state.attendance_extra_reviews[0]).approvedMs, hours(state.attendance_extra_reviews[0]).pendingMs], [0, 0], 'not counted');
  // Sửa giờ (hay duyệt đơn xin sửa giờ) vẫn giữ "không tính" của chủ: không tự mở lại tiền tăng ca.
  await post(admin, { action: 'edit_attendance', id, clock_in: at('13:30'), clock_out: at('23:45') });
  assert.deepEqual(plain(state.attendance_extra_reviews.map(r => r.status)), ['rejected']);
  assert.equal(hours(state.attendance_extra_reviews[0]).approvedMs, 0);
  // Lần "cho tính" (số phút cũ) thì bỏ đi khi sửa giờ: giờ ngoài ca mới tự tính đủ.
  assert.equal((await post(admin, { action: 'decide_extra', attendance_id: id, status: 'approved' })).status, 200);
  await post(admin, { action: 'edit_attendance', id, clock_in: at('13:00'), clock_out: at('23:45') });
  assert.equal(state.attendance_extra_reviews.length, 0);
  assert.equal(hours().approvedMs / 60000, 105);
});

test('owner sets a shift per person from today, or goes back to the shop hours', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  // Ca riêng từ trước: ngày cũ giữ ca đó.
  const state = shop({ staff_shifts: [{ staff_id: STAFF.id, valid_from: '2026-01-01', start_time: '16:00', end_time: '23:00' }] });
  assert.equal((await post(load(state, STAFF), { action: 'save_shift', staff_id: STAFF.id, start_time: '17:00', end_time: '23:00' })).status, 403);
  const admin = load(state, ADMIN);
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '17:00', end_time: '17:00' })).status, 400);
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '17:00', end_time: '23:00' })).status, 200);
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '18:00', end_time: '01:00' })).status, 200, 'changing again today replaces today\'s row');
  assert.deepEqual(plain(state.staff_shifts.map(s => [s.valid_from, s.start_time, s.end_time])), [['2026-01-01', '16:00', '23:00'], [today, '18:00', '01:00']]);
  const me = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  assert.deepEqual([rules.shiftOf(me.rules, STAFF.id, today).start, rules.shiftOf(me.rules, STAFF.id, '2026-06-01').start], ['18:00', '16:00']);
  const lan = plain(await load(state, LAN).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  assert.deepEqual(lan.rules.shifts, {}, 'staff only see their own shift');
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, clear: true })).status, 200);
  const after = (await load(state, ADMIN).GET({ url: 'http://x/api/admin/workforce?checkin=1' })).body.settings;
  assert.deepEqual([rules.shiftOf(after, STAFF.id, today).own, rules.shiftOf(after, STAFF.id, '2026-06-01').start], [false, '16:00'], 'from today back to the shop hours');
});

test('a shift can start on an earlier day this month (a new hire who worked before the shift was set); later shift rows give way', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const first = `${today.slice(0, 7)}-01`;
  const lastMonth = new Date(Date.parse(`${first}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const twoBack = new Date(Date.parse(`${lastMonth.slice(0, 7)}-01T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const state = shop({ staff_shifts: [{ staff_id: STAFF.id, valid_from: today, start_time: '22:00', end_time: '02:00' }] });
  const admin = load(state, ADMIN);
  assert.equal((await post(load(state, STAFF), { action: 'save_shift', staff_id: STAFF.id, start_time: '22:00', end_time: '02:00', valid_from: first })).status, 403);
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '22:00', end_time: '02:00', valid_from: twoBack })).status, 400, 'not before last month');
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '22:00', end_time: '02:00', valid_from: '2999-01-01' })).status, 400, 'not in the future');
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '22:00', end_time: '02:00', valid_from: 'x' })).status, 400);
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '22:00', end_time: '02:00', valid_from: first })).status, 200);
  assert.deepEqual(plain(state.staff_shifts.map(s => [s.valid_from, s.start_time, s.end_time])), [[first, '22:00', '02:00']], 'one row from the 1st; the later row is gone');
  const after = (await load(state, ADMIN).GET({ url: 'http://x/api/admin/workforce?checkin=1' })).body.settings;
  assert.deepEqual([rules.shiftOf(after, STAFF.id, first).start, rules.shiftOf(after, STAFF.id, today).start], ['22:00', '22:00']);
});

test('a shift can start late last month (e.g. from the 24th) unless that person month is already closed', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const first = `${today.slice(0, 7)}-01`;
  const lastMonth = new Date(Date.parse(`${first}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const from = `${lastMonth.slice(0, 7)}-24`, y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7));
  const state = shop({ staff_shifts: [{ staff_id: STAFF.id, valid_from: `${lastMonth.slice(0, 7)}-01`, start_time: '15:00', end_time: '00:00' }],
    payroll_closes: [{ staff_id: STAFF.id, year: y, month: m }] });
  const admin = load(state, ADMIN);
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '13:00', end_time: '00:00', valid_from: from })).status, 409, 'closed month');
  state.payroll_closes.length = 0;
  assert.equal((await post(admin, { action: 'save_shift', staff_id: STAFF.id, start_time: '13:00', end_time: '00:00', valid_from: from })).status, 200);
  const after = (await load(state, ADMIN).GET({ url: 'http://x/api/admin/workforce?checkin=1' })).body.settings;
  assert.deepEqual([rules.shiftOf(after, STAFF.id, `${lastMonth.slice(0, 7)}-23`).start, rules.shiftOf(after, STAFF.id, from).start, rules.shiftOf(after, STAFF.id, today).start], ['15:00', '13:00', '13:00']);
});

test('closing a month saves each person\'s salary; closing again replaces it; reopening clears it', async () => {
  const state = shop({
    payroll_config: [{ staff_id: STAFF.id, base_salary: 6000000, overtime_rate: 30000 }],
    attendance_sessions: [{ id: 's1', staff_id: STAFF.id, date: '2026-11-02', clock_in: '2026-11-02T07:00:00Z', clock_out: '2026-11-02T16:00:00Z' }],
    payroll_requests: [], payroll_violations: [], attendance_extra_reviews: [], payroll_closes: [],
  });
  state.checkin_settings[0] = { id: 1, enforce: false, hours_from: '2026-10-25' };
  assert.equal((await post(load(state, STAFF), { action: 'close_month', year: 2026, month: 11 })).status, 403);
  const admin = load(state, ADMIN);
  assert.equal((await post(admin, { action: 'close_month', year: 2026, month: 13 })).status, 400);
  const r = await post(admin, { action: 'close_month', year: 2026, month: 11 });
  assert.deepEqual([r.status, r.body.closed], [200, 1], 'only people with salary data are saved');
  const snap = state.payroll_closes[0].snapshot;
  assert.deepEqual([snap.name, snap.rule, snap.workUnits, snap.basePay, snap.net], ['Phát', 'days', 1, 200000, 200000]);
  assert.equal(state.payroll_closes[0].closed_by, 'Chủ quán');
  assert.equal(plain(await admin.GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' })).body.closes.length, 1);
  assert.equal(plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' })).status, 403);
  await post(admin, { action: 'close_month', year: 2026, month: 11 });
  assert.equal(state.payroll_closes.length, 1);
  assert.equal((await post(admin, { action: 'reopen_month', year: 2026, month: 11 })).status, 200);
  assert.equal(state.payroll_closes.length, 0);
});

test('a leave request carries its dates and belongs to the month of those dates', async () => {
  const state = { payroll_requests: [], payroll_leave_days: [] };
  const staff = load(state, STAFF);
  const monthAfter = n => { const d = new Date(Date.now() + 7 * 3600000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
  const ym = monthAfter(1), ym2 = monthAfter(2);
  const ask = body => post(staff, { action: 'request', type: 'absent', reason: 'về quê', ...body });
  assert.equal((await ask({})).status, 400, 'dates are required');
  assert.equal((await ask({ from_date: `${ym}-03`, to_date: `${ym}-02` })).status, 400, 'to before from');
  assert.equal((await ask({ from_date: '2026-02-30', to_date: '2026-02-30' })).status, 400, 'not a real date');
  assert.equal((await ask({ from_date: `${ym}-28`, to_date: `${ym2}-01` })).status, 400, 'one request per month');
  assert.equal((await ask({ from_date: `${ym}-02`, to_date: `${ym}-03` })).status, 200);
  const req = state.payroll_requests[0];
  assert.deepEqual([req.request_type, req.days, req.month, req.year], ['absent', 2, Number(ym.slice(5)), Number(ym.slice(0, 4))]);
  assert.deepEqual(plain(state.payroll_leave_days.map(l => [l.request_id, l.staff_id, l.from_date, l.to_date])), [[req.id, STAFF.id, `${ym}-02`, `${ym}-03`]]);
  const me = plain(await staff.GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  assert.equal(me.leave_days.length, 1);
});

test('staff cancel their own pending requests, but not approved ones or someone else\'s', async () => {
  const fixId = '00000000-0000-4000-8000-0000000000f1';
  const state = { payroll_requests: [], payroll_leave_days: [],
    attendance_fix_requests: [{ id: fixId, staff_id: STAFF.id, attendance_id: 'x', reason: 'quên', status: 'pending' }] };
  const staff = load(state, STAFF);
  const d = new Date(Date.now() + 7 * 3600000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  const ym = d.toISOString().slice(0, 7);
  await post(staff, { action: 'request', type: 'advance', amount: '300.000', reason: 'ứng' });
  await post(staff, { action: 'request', type: 'absent', from_date: `${ym}-05`, to_date: `${ym}-05`, reason: 'ốm' });
  const [advance, leave] = state.payroll_requests;
  assert.equal((await post(load(state, LAN), { action: 'cancel_request', id: advance.id })).status, 404, 'not your request');
  assert.equal((await post(staff, { action: 'cancel_request', id: leave.id })).status, 200);
  assert.deepEqual([state.payroll_requests.length, state.payroll_leave_days.length], [1, 0], 'the leave dates go too');
  state.payroll_requests[0].status = 'approved';
  assert.equal((await post(staff, { action: 'cancel_request', id: advance.id })).status, 409, 'approved requests stay');
  assert.equal((await post(staff, { action: 'cancel_request', id: fixId, kind: 'fix' })).status, 200);
  assert.equal(state.attendance_fix_requests.length, 0);
});

test('the same request sent twice in a row (a double tap) is saved once', async () => {
  const state = { payroll_requests: [] };
  const staff = load(state, STAFF);
  const body = { action: 'request', type: 'advance', amount: '300.000', reason: 'ứng' };
  const a = await post(staff, body), b = await post(staff, body);
  assert.deepEqual([a.status, b.status, b.body.duplicate], [200, 200, true]);
  assert.equal(state.payroll_requests.length, 1);
  assert.equal((await post(staff, { ...body, amount: '500.000' })).status, 200);
  assert.equal(state.payroll_requests.length, 2, 'a different amount is a new request');
});

test('staff see only their own salary for this month, or the closed numbers once the owner closes it', async () => {
  const now = new Date(Date.now() + 7 * 3600000), year = now.getUTCFullYear(), month = now.getUTCMonth() + 1;
  const date = `${year}-${String(month).padStart(2, '0')}-01`;
  const state = shop({
    payroll_config: [{ staff_id: STAFF.id, base_salary: 5200000, overtime_rate: 30000 }, { staff_id: LAN.id, base_salary: 9900000 }],
    attendance_sessions: [{ id: 's1', staff_id: STAFF.id, date, clock_in: `${date}T07:00:00Z`, clock_out: `${date}T16:00:00Z` }],
    payroll_requests: [{ id: 'r1', staff_id: STAFF.id, request_type: 'advance', amount: 100000, status: 'approved', month, year }],
    payroll_violations: [{ staff_id: STAFF.id, amount: 20000, reason: 'đi trễ', month, year }, { staff_id: LAN.id, amount: 70000, reason: 'x', month, year }],
    payroll_closes: [],
  });
  const me = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  assert.equal(me.salary.locked, false);
  assert.deepEqual([me.salary.base, me.salary.advAmt, me.salary.vioAmt, me.salary.year, me.salary.month], [5200000, 100000, 20000, year, month]);
  assert.equal(me.salary.net, me.salary.basePay + me.salary.otAmt - 100000 - 20000 - me.salary.absAmt);
  assert.deepEqual(me.violations.map(({ amount, reason, date, self }) => ({ amount, reason, date, self })), [{ amount: 20000, reason: 'đi trễ', date: null, self: false }], 'only their own fines');
  assert.equal(me.bonus, null, 'no attendance bonus line while the owner does not use it');
  assert.deepEqual(me.salary.marks, { lateCount: 0, forgot: [] }, 'pay summary marks: late count + forgotten clock-outs');

  state.payroll_closes.push({ year, month, staff_id: STAFF.id, snapshot: { name: 'Phát', net: 123456, rule: 'days' }, closed_at: '2026-11-30T12:00:00Z' });
  const closed = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' })).body.salary;
  assert.deepEqual([closed.locked, closed.net, closed.name], [true, 123456, undefined]);
  assert.deepEqual(closed.marks, { lateCount: 0, forgot: [] }, 'a closed month still carries the marks');
});

test('staff look back at an earlier month: their own pay, fines and shifts, closed numbers when closed', async () => {
  const now = new Date(Date.now() + 7 * 3600000);
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)), year = prev.getUTCFullYear(), month = prev.getUTCMonth() + 1;
  const date = `${year}-${String(month).padStart(2, '0')}-05`;
  const state = shop({
    payroll_config: [{ staff_id: STAFF.id, base_salary: 5200000, overtime_rate: 30000 }],
    attendance_sessions: [{ id: 's1', staff_id: STAFF.id, date, clock_in: `${date}T07:00:00Z`, clock_out: `${date}T16:00:00Z` },
      { id: 's2', staff_id: LAN.id, date, clock_in: `${date}T07:00:00Z`, clock_out: `${date}T16:00:00Z` }],
    payroll_requests: [],
    payroll_violations: [{ id: 'v1', staff_id: STAFF.id, amount: 30000, reason: 'quên đồ', month, year }, { id: 'v2', staff_id: LAN.id, amount: 70000, reason: 'x', month, year },
      { id: 'v3', staff_id: STAFF.id, amount: 10000, reason: 'tháng này', month: now.getUTCMonth() + 1, year: now.getUTCFullYear() }],
    payroll_closes: [],
  });
  const url = (y, m) => `http://x/api/admin/workforce?my_month=1&year=${y}&month=${m}`;
  const past = plain(await load(state, STAFF).GET({ url: url(year, month) }));
  assert.equal(past.status, 200);
  assert.deepEqual([past.body.year, past.body.month, past.body.salary.month, past.body.salary.vioAmt, past.body.salary.locked], [year, month, month, 30000, false]);
  assert.deepEqual(past.body.violations.map(v => v.reason), ['quên đồ'], 'only their own fines of that month');
  assert.deepEqual(past.body.sessions.map(x => x.id), ['s1'], 'only their own shifts');

  state.payroll_closes.push({ year, month, staff_id: STAFF.id, snapshot: { name: 'Phát', net: 4321000, rule: 'days' }, closed_at: '2026-11-30T12:00:00Z' });
  const closed = plain(await load(state, STAFF).GET({ url: url(year, month) })).body.salary;
  assert.deepEqual([closed.locked, closed.net, closed.name], [true, 4321000, undefined]);

  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  assert.equal(plain(await load(state, STAFF).GET({ url: url(next.getUTCFullYear(), next.getUTCMonth() + 1) })).status, 400, 'no future months');
  assert.equal(plain(await load(state, STAFF).GET({ url: url(2024, 12) })).status, 400);
  assert.equal(plain(await load(state, STAFF).GET({ url: url(year, 13) })).status, 400);
});

test('a fix request keeps only the times the staff actually changed', async () => {
  const id = '00000000-0000-4000-8000-000000000005';
  const state = shop({ attendance_sessions: [{ id, staff_id: STAFF.id, date: '2026-10-23', clock_in: '2026-10-23T07:05:00.000Z', clock_out: '2026-10-23T16:00:00.000Z' }], attendance_fix_requests: [] });
  const staff = load(state, STAFF);
  assert.equal((await post(staff, { action: 'request_fix', attendance_id: id, clock_in: '2026-10-23T07:05:00.000Z', clock_out: '2026-10-23T16:00:00.000Z', reason: 'x' })).status, 400, 'nothing changed');
  assert.equal((await post(staff, { action: 'request_fix', attendance_id: id, clock_in: '2026-10-23T07:05:00.000Z', clock_out: '2026-10-23T16:30:00.000Z', reason: 'dọn quán' })).status, 200);
  assert.deepEqual([state.attendance_fix_requests[0].clock_in, state.attendance_fix_requests[0].clock_out], [null, '2026-10-23T16:30:00.000Z']);
});

test('the overtime rate can be 0; left empty it is 25.000đ', async () => {
  const state = { payroll_config: [] };
  const admin = load(state, ADMIN);
  await post(admin, { action: 'save_config', staff_id: STAFF.id, base_salary: '5.000.000', overtime_rate: 0 });
  assert.deepEqual([state.payroll_config[0].base_salary, state.payroll_config[0].overtime_rate], [5000000, 0]);
  await post(admin, { action: 'save_config', staff_id: STAFF.id, base_salary: '5.000.000', overtime_rate: '' });
  assert.equal(state.payroll_config[0].overtime_rate, 25000);
});

test('only admins change salary, fines, approvals and accounts', async () => {
  const state = { payroll_requests: [], payroll_config: [], payroll_violations: [], staff: [{ ...ADMIN, pin: 'x' }, { ...STAFF, pin: 'y' }] };
  const staff = load(state, STAFF);
  for (const body of [
    { action: 'save_config', staff_id: STAFF.id, base_salary: 99000000 },
    { action: 'add_violation', staff_id: STAFF.id, amount: 1, reason: 'x', month: 10, year: 2026 },
    { action: 'set_pin', staff_id: ADMIN.id, pin: '1111' },
    { action: 'create_account', full_name: 'X', phone: '0900000000', pin: '1234', role: 'admin' },
    { action: 'delete_account', staff_id: ADMIN.id },
  ]) assert.equal((await post(staff, body)).status, 403, body.action);
  assert.equal((await post(staff, { action: 'request', type: 'advance', amount: '500.000', reason: 'ứng' })).status, 200);
  const req = state.payroll_requests[0];
  assert.deepEqual([req.staff_id, req.amount, req.status], [STAFF.id, 500000, 'pending']);
  assert.equal((await post(staff, { action: 'decide_request', id: req.id, status: 'approved' })).status, 403);
  assert.equal((await post(load(state, ADMIN), { action: 'decide_request', id: req.id, status: 'approved' })).status, 200);
  assert.equal(state.payroll_requests[0].status, 'approved');
});

test('PINs are stored hashed and plain old PINs can be hashed by the server job', async () => {
  const state = { staff: [{ id: STAFF.id, full_name: 'Phát', phone: '0911111111', role: 'staff', pin: '123456' }] };
  const admin = load(state, ADMIN);
  const created = await post(admin, { action: 'create_account', full_name: 'Lan', phone: '0922222222', pin: '4321', role: 'staff' });
  assert.equal(created.status, 200);
  const lan = state.staff.find(s => s.phone === '0922222222');
  assert.ok(pin.isHashedPin(lan.pin) && pin.pinMatches(lan.pin, lan.id, '4321', SECRET));
  assert.equal((await post(admin, { action: 'create_account', full_name: 'Lan 2', phone: '0922222222', pin: '4321' })).status, 409, 'phone must be unique');
  assert.equal((await post(admin, { action: 'set_pin', staff_id: lan.id, pin: '12' })).status, 400, 'PIN is 4–8 digits');
  assert.equal((await post(admin, { action: 'set_role', staff_id: lan.id, role: 'manager' })).status, 200);
  assert.equal(lan.role, 'manager', 'owner can make someone a manager');
  assert.equal((await post(admin, { action: 'set_role', staff_id: lan.id, role: 'owner' })).status, 200);
  assert.equal(lan.role, 'staff', 'unknown roles fall back to staff');
  assert.equal((await post(admin, { action: 'set_role', staff_id: ADMIN.id, role: 'staff' })).status, 400, 'no changing your own role');
  assert.equal((await post(load(state, STAFF), { action: 'set_role', staff_id: lan.id, role: 'admin' })).status, 403, 'staff cannot change roles');

  // Sửa tên / số đăng nhập: PIN giữ nguyên, số không trùng người khác, chỉ admin.
  assert.equal((await post(admin, { action: 'edit_account', staff_id: lan.id, full_name: '  Lan   Anh ', phone: '0933 333 333' })).status, 200);
  assert.deepEqual([lan.full_name, lan.phone], ['Lan Anh', '0933333333']);
  assert.ok(pin.pinMatches(lan.pin, lan.id, '4321', SECRET), 'the PIN still works after the phone changes');
  assert.equal((await post(admin, { action: 'edit_account', staff_id: lan.id, phone: '0911111111' })).status, 409, "someone else's number");
  assert.equal((await post(admin, { action: 'edit_account', staff_id: lan.id, phone: '0933333333' })).status, 200, 'keeping your own number is fine');
  for (const bad of [{ full_name: '   ' }, { phone: '12ab' }, {}]) assert.equal((await post(admin, { action: 'edit_account', staff_id: lan.id, ...bad })).status, 400, JSON.stringify(bad));
  assert.equal((await post(admin, { action: 'edit_account', staff_id: ADMIN.id, full_name: 'Chủ quán mới' })).status, 404, 'unknown id (the admin row is not in this state)');
  assert.equal((await post(load(state, STAFF), { action: 'edit_account', staff_id: lan.id, full_name: 'X' })).status, 403, 'staff cannot rename people');

  const nobody = load(state, null);
  assert.equal((await post(nobody, { action: 'hash_all_pins' })).status, 401);
  const key = createHmac('sha256', SECRET).update('staff-maintenance').digest('hex');
  const r = await post(nobody, { action: 'hash_all_pins' }, new Map([['x-server-key', key]]));
  assert.deepEqual([r.status, r.body.hashed], [200, 1]);
  assert.ok(pin.pinMatches(state.staff[0].pin, STAFF.id, '123456', SECRET));
  assert.equal((await post(admin, { action: 'delete_account', staff_id: ADMIN.id })).status, 400, 'cannot delete yourself');
});

test('admin attendance edits are logged and compared by time, not text', async () => {
  const state = { attendance_sessions: [{ id: '00000000-0000-4000-8000-000000000009', staff_id: STAFF.id, date: '2026-10-23', clock_in: '2026-10-23T01:00:00+00:00', clock_out: null }], attendance_changes: [] };
  const admin = load(state, ADMIN);
  const same = await post(admin, { action: 'edit_attendance', id: state.attendance_sessions[0].id, clock_in: '2026-10-23T01:00:00.000Z', clock_out: null });
  assert.equal(same.body.changed, 0, 'same moment written differently is not a change');
  const r = await post(admin, { action: 'edit_attendance', id: state.attendance_sessions[0].id, clock_in: '2026-10-23T01:00:00.000Z', clock_out: '2026-10-23T09:30:00.000Z' });
  assert.equal(r.body.changed, 1);
  assert.equal(state.attendance_sessions[0].clock_out, '2026-10-23T09:30:00.000Z');
  assert.deepEqual(plain(state.attendance_changes.map(l => [l.field_name, l.changed_by])), [['clock_out', 'Chủ quán']]);
});

const RULE = '00000000-0000-4000-8000-0000000000f1', RULE_LATE = '00000000-0000-4000-8000-0000000000f2';
const HOURS = { checkin_settings: [{ id: 1, enforce: false, hours_from: '2026-10-25' }], checkin_hours: [{ valid_from: '2000-01-01', opening_time: '14:00', closing_time: '23:00', grace_minutes: 10 }] };

test('the owner records a fine with a date and a mistake from the list; staff see the date', async () => {
  const state = shop({ payroll_violations: [], payroll_violation_meta: [], payroll_fine_rules: [{ id: RULE, name: 'Làm vỡ ly, chén, dĩa', amount: 30000, kind: null, active: true }] });
  const owner = load(state, ADMIN);
  assert.equal((await post(owner, { action: 'add_violation', staff_id: STAFF.id, date: '2026-11-05', rule_id: RULE, amount: '30.000' })).status, 200);
  const [v] = state.payroll_violations;
  assert.deepEqual([v.reason, v.amount, v.month, v.year], ['Làm vỡ ly, chén, dĩa', 30000, 11, 2026], 'the date picks the payroll month, the mistake is the reason');
  const meta = state.payroll_violation_meta[0];
  assert.deepEqual([meta.violation_id, meta.fine_date, meta.recorded_by, meta.rule_id], [v.id, '2026-11-05', 'Chủ quán', RULE]);
  assert.equal((await post(owner, { action: 'add_violation', staff_id: STAFF.id, date: '2026-11-05', amount: '10.000' })).status, 400, 'no mistake and no reason');
  assert.equal((await post(load(state, STAFF), { action: 'add_violation', staff_id: STAFF.id, date: '2026-11-05', reason: 'x', amount: '1' })).status, 403);
  assert.equal((await post(owner, { action: 'delete_violation', id: v.id })).status, 200);
  assert.deepEqual([state.payroll_violations.length, state.payroll_violation_meta.length], [0, 0], 'deleting removes the date too');

  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  await post(owner, { action: 'add_violation', staff_id: STAFF.id, date: today, reason: 'không mặc đồng phục', amount: '20.000' });
  const me = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  assert.deepEqual(me.violations.map(({ amount, reason, date, self }) => ({ amount, reason, date, self })), [{ amount: 20000, reason: 'không mặc đồng phục', date: today, self: false }], 'recorded by the owner, not self-reported');
});

test('fine suggestions: the owner fines with an amount or skips, once; deleting the fine brings it back', async () => {
  const sid = '00000000-0000-4000-8000-000000000101', night = '00000000-0000-4000-8000-000000000102';
  const state = shop({
    ...HOURS,
    attendance_sessions: [
      { id: sid, staff_id: STAFF.id, date: '2026-11-10', clock_in: '2026-11-10T07:40:00.000Z', clock_out: '2026-11-10T16:00:00.000Z' },
      // Ca 30/11, rồi quay lại dọn quán sau nửa đêm và quên ra ca (ghi ngày 1/12).
      { id: '00000000-0000-4000-8000-000000000103', staff_id: STAFF.id, date: '2026-11-30', clock_in: '2026-11-30T07:00:00.000Z', clock_out: '2026-11-30T16:00:00.000Z' },
      { id: night, staff_id: STAFF.id, date: '2026-12-01', clock_in: '2026-11-30T17:20:00.000Z', clock_out: '2026-11-30T17:20:00.000Z' },
    ],
    attendance_changes: [{ attendance_id: night, staff_id: STAFF.id, field_name: 'clock_out', changed_by: rules.AUTO_CLOSE_BY, changed_at: '2026-11-30T19:30:00.000Z' }],
    payroll_violations: [], payroll_violation_meta: [], payroll_fine_reviews: [], payroll_requests: [], attendance_fix_requests: [],
    payroll_fine_rules: [{ id: RULE_LATE, name: 'Đi trễ quá 30 phút', amount: 50000, kind: 'late', active: true }, { id: RULE, name: 'Quên bấm ra ca', amount: 0, kind: 'forgot', active: true }],
  });
  const owner = load(state, ADMIN, { now: Date.parse('2026-12-01T03:00:00Z') });
  const month = plain(await owner.GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' })).body;
  const R = rules.normalizeRules(state.checkin_settings[0], [], state.checkin_hours);
  const hints = payroll.fineSuggestions({ staffId: STAFF.id, tallies: payroll.monthTallies({ sessions: state.attendance_sessions, rules: R, key: '2026-11', autoClosed: month.autoClosed }), reviews: month.fineReviews });
  assert.deepEqual(hints.map(h => [h.kind, h.day, h.minutes ?? null]), [['late', '2026-11-10', 40], ['forgot', '2026-11-30', null]]);
  const stats = plain(await owner.GET({ url: 'http://x/api/admin/workforce?stats=1&year=2026&month=11' })).body;
  assert.equal(stats.pending.fines, 2);

  assert.equal((await post(owner, { action: 'decide_fine', attendance_id: sid, kind: 'late', status: 'fined' })).status, 400, 'the owner types the amount');
  assert.equal((await post(owner, { action: 'decide_fine', attendance_id: sid, kind: 'late', status: 'fined', amount: '50.000', reason: 'Đi trễ quá 30 phút (10/11, trễ 40 phút)' })).status, 200);
  assert.equal((await post(owner, { action: 'decide_fine', attendance_id: sid, kind: 'late', status: 'fined', amount: '50.000' })).status, 409, 'a second tap does not fine twice');
  assert.deepEqual(state.payroll_violations.map(v => [v.amount, v.month, v.year, v.reason]), [[50000, 11, 2026, 'Đi trễ quá 30 phút (10/11, trễ 40 phút)']]);
  const [v] = state.payroll_violations;
  assert.deepEqual([state.payroll_fine_reviews[0].status, state.payroll_fine_reviews[0].violation_id, state.payroll_violation_meta[0].kind, state.payroll_violation_meta[0].fine_date], ['fined', v.id, 'late', '2026-11-10']);
  // Ca dọn quán sau nửa đêm ngày 1/12 thuộc ca 30/11 → phạt vào lương tháng 11.
  assert.equal((await post(owner, { action: 'decide_fine', attendance_id: night, kind: 'forgot', status: 'fined', amount: '20.000' })).status, 200);
  assert.deepEqual([state.payroll_violations[1].month, state.payroll_violations[1].reason, state.payroll_violation_meta[1].fine_date], [11, 'Quên bấm ra ca (30/11)', '2026-11-30']);

  await post(owner, { action: 'delete_violation', id: v.id });
  assert.deepEqual([state.payroll_violations.length, state.payroll_fine_reviews.length, state.payroll_violation_meta.length], [1, 1, 1], 'the late suggestion comes back');
  assert.equal((await post(owner, { action: 'decide_fine', attendance_id: sid, kind: 'late', status: 'skipped' })).status, 200);
  assert.deepEqual([state.payroll_violations.length, state.payroll_fine_reviews.find(r => r.attendance_id === sid).status], [1, 'skipped']);
  assert.equal((await post(owner, { action: 'reopen_fine', attendance_id: sid, kind: 'late' })).status, 200);
  assert.equal(state.payroll_fine_reviews.some(r => r.attendance_id === sid), false);
  assert.equal((await post(load(state, STAFF), { action: 'decide_fine', attendance_id: sid, kind: 'late', status: 'skipped' })).status, 403);
});

test('attendance bonus: the owner sets the amount, approves once the month is over, and it goes into the closed pay', async () => {
  const state = shop({
    ...HOURS,
    payroll_config: [{ staff_id: STAFF.id, base_salary: 6000000, overtime_rate: 30000 }],
    attendance_sessions: [{ id: 's1', staff_id: STAFF.id, date: '2026-11-02', clock_in: '2026-11-02T07:00:00.000Z', clock_out: '2026-11-02T16:00:00.000Z' }],
    payroll_settings: [], payroll_bonuses: [], payroll_closes: [], payroll_requests: [], payroll_violations: [], attendance_fix_requests: [],
  });
  const during = load(state, ADMIN, { now: Date.parse('2026-11-20T03:00:00Z') });
  assert.equal((await post(during, { action: 'save_bonus_settings', bonus_amount: '300.000', bonus_min_days: '1' })).status, 200);
  assert.deepEqual([state.payroll_settings[0].bonus_amount, state.payroll_settings[0].bonus_min_days], [300000, 1]);
  assert.equal((await post(during, { action: 'save_bonus_settings', bonus_amount: '300.000', bonus_min_days: '40' })).status, 400);
  assert.equal((await post(during, { action: 'decide_bonus', staff_id: STAFF.id, year: 2026, month: 11, amount: '300.000' })).status, 400, 'not before the month is over');

  const after = load(state, ADMIN, { now: Date.parse('2026-12-01T02:00:00Z') });
  const before = plain(await after.GET({ url: 'http://x/api/admin/workforce?stats=1&year=2026&month=11' })).body;
  assert.deepEqual([before.pending.bonuses, before.people.find(p => p.staff_id === STAFF.id).bonus.eligible], [1, true]);
  assert.equal((await post(after, { action: 'decide_bonus', staff_id: STAFF.id, year: 2026, month: 11, amount: '' })).status, 400, 'the owner types the amount');
  assert.equal((await post(after, { action: 'decide_bonus', staff_id: STAFF.id, year: 2026, month: 11, amount: '250.000' })).status, 200);
  assert.equal((await post(after, { action: 'decide_bonus', staff_id: STAFF.id, year: 2026, month: 11, amount: '350.000' })).status, 200, 'a new amount replaces the old one');
  assert.deepEqual(state.payroll_bonuses.map(b => [b.amount, b.decided_by]), [[350000, 'Chủ quán']]);
  const m = plain(await after.GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' })).body;
  assert.deepEqual([m.bonuses.length, m.bonusSettings.bonus_amount, m.monthOver], [1, 300000, true]);
  const stats = plain(await after.GET({ url: 'http://x/api/admin/workforce?stats=1&year=2026&month=11' })).body;
  assert.deepEqual([stats.pending.bonuses, stats.totals.bonuses, stats.totals.gross], [0, 350000, 200000 + 350000]);

  assert.equal((await post(after, { action: 'close_month', year: 2026, month: 11 })).status, 200);
  const snap = state.payroll_closes.find(c => c.staff_id === STAFF.id).snapshot;
  assert.deepEqual([snap.bonusAmt, snap.net], [350000, 200000 + 350000]);
  assert.equal((await post(after, { action: 'remove_bonus', staff_id: STAFF.id, year: 2026, month: 11 })).status, 200);
  assert.equal(state.payroll_bonuses.length, 0);
  assert.equal((await post(load(state, STAFF, { now: Date.parse('2026-12-01T02:00:00Z') }), { action: 'decide_bonus', staff_id: STAFF.id, year: 2026, month: 11, amount: '1' })).status, 403);
});

test('the owner keeps the list of mistakes with suggested amounts and can hide one', async () => {
  const state = shop({ payroll_fine_rules: [{ id: RULE_LATE, name: 'Đi trễ quá 30 phút', amount: 0, kind: 'late', active: true, sort: 1 }] });
  const owner = load(state, ADMIN);
  assert.equal((await post(owner, { action: 'save_fine_rule', id: RULE_LATE, name: 'Đi trễ quá 30 phút', amount: '50.000' })).status, 200);
  assert.equal((await post(owner, { action: 'save_fine_rule', name: 'Quên đeo tạp dề', amount: '' })).status, 200);
  assert.equal((await post(owner, { action: 'save_fine_rule', id: RULE_LATE, name: 'Đi trễ quá 30 phút', amount: '50.000', active: false })).status, 200);
  assert.deepEqual(state.payroll_fine_rules.map(r => [r.name, r.amount, r.kind ?? null, r.active]), [['Đi trễ quá 30 phút', 50000, 'late', false], ['Quên đeo tạp dề', 0, null, true]]);
  assert.equal((await post(owner, { action: 'save_fine_rule', name: '', amount: '1' })).status, 400);
  assert.equal((await post(load(state, STAFF), { action: 'save_fine_rule', name: 'x' })).status, 403);
});

test('a slow shop computer clock does not move clock-in times: the internet time is recorded', async () => {
  const computer = Date.parse('2026-11-03T06:55:00.000Z'), internet = computer + 9.5 * 60000; // máy tính 13:55, giờ thật 14:04:30
  const state = shop({ checkin_kiosks: [{ id: KIOSK, name: 'Quầy', revoked_at: null, recent_ips: [{ ip: SHOP_IP, at: new Date(internet).toISOString() }] }] });
  const staff = load(state, STAFF, { now: computer, internetAhead: internet - computer });
  // Máy quầy tạo mã theo giờ internet; máy chủ kiểm mã cũng theo giờ internet nên mã vẫn hợp lệ.
  const r = await scan(staff, token.kioskQrToken(SECRET, KIOSK, internet));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.warnings, [], 'same wifi: the kiosk address time is internet time too');
  assert.equal(state.attendance_sessions[0].clock_in, new Date(internet).toISOString(), 'clock-in at the real 14:04:30, not the computer 13:55');
  assert.equal(state.checkin_scans[0].created_at, new Date(internet).toISOString());
  // Mã tạo theo đồng hồ máy tính chậm (9 phút rưỡi trước giờ thật) bị coi là quá 2 phút.
  const late = await scan(load(state, LAN, { now: computer, internetAhead: internet - computer }), token.kioskQrToken(SECRET, KIOSK, computer));
  assert.equal(late.status, 403);
});

test('staying to clean until 01:30 and scanning out closes the shift, it does not open a new one', async () => {
  const day = '2026-11-10', open = { id: '00000000-0000-4000-8000-000000000201', staff_id: STAFF.id, date: day, clock_in: '2026-11-10T07:00:00.000Z', clock_out: null };
  const at = Date.parse('2026-11-10T18:30:00.000Z'); // 01:30 ngày 11/11
  const state = shop({ ...{ checkin_settings: [{ id: 1, enforce: false, hours_from: '2026-10-25' }], checkin_hours: [{ valid_from: '2000-01-01', opening_time: '14:00', closing_time: '23:00', grace_minutes: 10 }] },
    attendance_sessions: [open], checkin_kiosks: [{ id: KIOSK, name: 'Quầy', revoked_at: null, recent_ips: [{ ip: SHOP_IP, at: new Date(at).toISOString() }] }] });
  const out = await scan(load(state, STAFF, { now: at }), token.kioskQrToken(SECRET, KIOSK, at));
  assert.deepEqual([out.status, out.body.clocked], [200, 'out']);
  assert.equal(state.attendance_sessions.length, 1);
  assert.equal(state.attendance_sessions[0].clock_out, new Date(at).toISOString(), 'left at 01:30 (2h30 outside time for the owner to approve)');
  assert.equal(state.attendance_changes.length, 0, 'not marked as a forgotten clock-out');
  // Hôm sau 14:00 quét → vào ca mới.
  const next = Date.parse('2026-11-11T07:00:00.000Z');
  state.checkin_kiosks[0].recent_ips = [{ ip: SHOP_IP, at: new Date(next).toISOString() }];
  const back = await scan(load(state, STAFF, { now: next }), token.kioskQrToken(SECRET, KIOSK, next));
  assert.deepEqual([back.status, back.body.clocked, state.attendance_sessions.length], [200, 'in', 2]);
});

test('reopening a month keeps whoever is already paid; editing at minute precision keeps the seconds', async () => {
  const sid = '00000000-0000-4000-8000-000000000301';
  const state = shop({ ...HOURS, payroll_config: [{ staff_id: STAFF.id, base_salary: 5200000 }, { staff_id: LAN.id, base_salary: 5200000 }],
    attendance_sessions: [{ id: sid, staff_id: STAFF.id, date: '2026-11-03', clock_in: '2026-11-03T07:10:30.000Z', clock_out: null }],
    payroll_closes: [], payroll_requests: [], payroll_violations: [], payroll_bonuses: [], attendance_changes: [] });
  const owner = load(state, ADMIN, { now: Date.parse('2026-12-01T03:00:00Z') });
  // Ô giờ chỉ đến phút: gửi lại giờ vào 14:10 (đang ghi 14:10:30) kèm giờ ra mới → chỉ đổi giờ ra.
  assert.equal((await post(owner, { action: 'edit_attendance', id: sid, clock_in: '2026-11-03T07:10:00.000Z', clock_out: '2026-11-03T16:00:00.000Z', note: '' })).status, 200);
  assert.equal(state.attendance_sessions[0].clock_in, '2026-11-03T07:10:30.000Z', 'late 10 minutes 30 seconds stays late');
  assert.deepEqual(state.attendance_changes.map(c => c.field_name), ['clock_out']);

  assert.equal((await post(owner, { action: 'close_month', year: 2026, month: 11 })).status, 200);
  assert.equal(state.payroll_closes.length, 2);
  assert.equal((await post(owner, { action: 'mark_paid', year: 2026, month: 11, staff_id: STAFF.id })).status, 200);
  assert.equal((await post(owner, { action: 'reopen_month', year: 2026, month: 11, staff_id: STAFF.id })).status, 409, 'unmark "paid" first');
  const reopened = await post(owner, { action: 'reopen_month', year: 2026, month: 11 });
  assert.deepEqual([reopened.status, reopened.body.reopened, reopened.body.keptPaid], [200, 1, 1]);
  assert.deepEqual(state.payroll_closes.map(c => [c.staff_id, !!c.paid_at]), [[STAFF.id, true]], 'the paid slip is kept');
});

test('owner pays someone by the hour from a chosen day; staff see their hourly pay; closing the month keeps it', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10), first = `${today.slice(0, 7)}-01`;
  const later = new Date(Date.parse(`${today}T00:00:00Z`) + 5 * 86400000).toISOString().slice(0, 10);
  const state = shop({ payroll_hourly_rates: [], payroll_config: [], payroll_requests: [], payroll_violations: [], attendance_extra_reviews: [], payroll_closes: [],
    staff_shifts: [{ staff_id: STAFF.id, valid_from: '2026-01-01', start_time: '14:30', end_time: '00:00' }],
    attendance_sessions: [{ id: 'h1', staff_id: STAFF.id, date: first, clock_in: `${first}T07:30:00Z`, clock_out: `${first}T17:00:00Z` }] });
  state.checkin_settings[0] = { id: 1, enforce: false, hours_from: '2026-10-25' };
  const admin = load(state, ADMIN);
  assert.equal((await post(load(state, STAFF), { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 25000 })).status, 403);
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 'abc' })).status, 400);
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 25000, valid_from: '2026-01-01' })).status, 400, 'not before this month');
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: '30.000', valid_from: later })).status, 200);
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: '25.000', valid_from: first })).status, 200);
  assert.deepEqual(plain(state.payroll_hourly_rates.map(r => [r.valid_from, r.hourly_rate, r.updated_by])), [[first, 25000, 'Chủ quán']], 'a rate from an earlier day replaces the later one');
  assert.deepEqual(plain(await admin.GET({ url: `http://x/api/admin/workforce?payroll=1&year=${first.slice(0, 4)}&month=${Number(first.slice(5, 7))}` })).body.hourlyRates.length, 1);

  const me = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  if (payroll.usesDayPay(Number(first.slice(0, 4)), Number(first.slice(5, 7)))) {
    assert.deepEqual(me.salary.hourly, { minutes: 570, amount: 237500, rates: [25000] });
    assert.equal(me.salary.net, 237500);
    await post(admin, { action: 'close_month', year: Number(first.slice(0, 4)), month: Number(first.slice(5, 7)) });
    assert.deepEqual(plain(state.payroll_closes[0].snapshot.hourly), { minutes: 570, amount: 237500, rates: [25000] });
  }
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 0, valid_from: today })).status, 200, 'back to monthly pay');
  assert.equal(state.payroll_hourly_rates.length, today === first ? 1 : 2);
});

test('owner pays someone by the day: the day wage is saved with unit "day"; staff see days × wage; switching back to hourly clears it', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10), first = `${today.slice(0, 7)}-01`;
  const state = shop({ payroll_hourly_rates: [], payroll_config: [], payroll_requests: [], payroll_violations: [], attendance_extra_reviews: [], payroll_closes: [],
    staff_shifts: [{ staff_id: STAFF.id, valid_from: '2026-01-01', start_time: '14:30', end_time: '00:00' }],
    attendance_sessions: [{ id: 'd1', staff_id: STAFF.id, date: first, clock_in: `${first}T07:30:00Z`, clock_out: `${first}T17:00:00Z` }] });
  state.checkin_settings[0] = { id: 1, enforce: false, hours_from: '2026-10-25' };
  const admin = load(state, ADMIN);
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 'abc', unit: 'day' })).body.error, 'Lương 1 ngày không hợp lệ.');
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: '120.000', unit: 'day', valid_from: first })).status, 200);
  assert.deepEqual(plain(state.payroll_hourly_rates.map(r => [r.valid_from, r.hourly_rate, r.unit])), [[first, 120000, 'day']]);
  const me = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  if (payroll.usesDayPay(Number(first.slice(0, 4)), Number(first.slice(5, 7)))) {
    assert.deepEqual([me.salary.dayWage, me.salary.hourly, me.salary.net], [{ days: 1, amount: 120000, rates: [120000] }, null, 120000]);
  }
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 25000, valid_from: first })).status, 200, 'no unit = hourly');
  assert.deepEqual(plain(state.payroll_hourly_rates.map(r => [r.valid_from, r.hourly_rate, r.unit])), [[first, 25000, 'hour']]);
});

test('before the day-pay column exists: hourly and monthly pay still save, a day wage asks to wait', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  // Như DB chưa chạy payroll_daily_rates.sql: chưa có cột unit.
  const state = shop({ payroll_hourly_rates: [], __noColumn: { payroll_hourly_rates: 'unit' } });
  const admin = load(state, ADMIN);
  const day = await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 120000, unit: 'day', valid_from: today });
  assert.deepEqual([day.status, day.body.error, state.payroll_hourly_rates.length], [503, 'Web đang cập nhật phần lương theo ngày, thử lại sau ít phút.', 0]);
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 25000, valid_from: today })).status, 200);
  assert.equal((await post(admin, { action: 'save_hourly', staff_id: STAFF.id, hourly_rate: 0, valid_from: today })).status, 200, 'back to monthly');
  assert.deepEqual(plain(state.payroll_hourly_rates.map(r => [r.hourly_rate, 'unit' in r])), [[0, false]]);
});

test('before the hourly table exists the payroll still loads with nobody paid by the hour', async () => {
  const query = { eq: () => query, order: async () => ({ data: null, error: { code: '42P01', message: 'relation "payroll_hourly_rates" does not exist' } }) };
  assert.deepEqual(await payrollMonth.readHourlyRates({ from: () => ({ select: () => query }) }), []);
  const broken = { eq: () => broken, order: async () => ({ data: null, error: { code: '57014', message: 'timeout' } }) };
  await assert.rejects(payrollMonth.readHourlyRates({ from: () => ({ select: () => broken }) }));
});

test('from the pay slip the owner adds a forgotten shift, deletes a mis-scan, records and edits advances and fines', async () => {
  const S = id => `00000000-0000-4000-8000-0000000005${id}`;
  const state = shop({
    attendance_sessions: [
      { id: S('01'), staff_id: STAFF.id, date: '2026-11-02', clock_in: '2026-11-02T09:18:00Z', clock_out: '2026-11-02T09:45:00Z' },
      { id: S('02'), staff_id: STAFF.id, date: '2026-11-03', clock_in: '2026-11-02T17:25:00Z', clock_out: null },
    ],
    attendance_extra_reviews: [{ attendance_id: S('02'), staff_id: STAFF.id, status: 'approved', minutes: 30 }],
    payroll_fine_reviews: [{ attendance_id: S('02'), kind: 'forgot', staff_id: STAFF.id, work_day: '2026-11-02', status: 'skipped', violation_id: null }],
    payroll_requests: [{ id: S('a1'), staff_id: STAFF.id, request_type: 'absent', days: 1, reason: 'ốm', status: 'approved', month: 11, year: 2026 }],
    payroll_leave_days: [{ request_id: S('a1'), staff_id: STAFF.id, from_date: '2026-11-05', to_date: '2026-11-05' }],
    payroll_violations: [{ id: S('f1'), staff_id: STAFF.id, amount: 50000, reason: 'Đi trễ', month: 11, year: 2026 }],
  });
  const admin = load(state, ADMIN), staff = load(state, STAFF);
  for (const body of [{ action: 'add_attendance', staff_id: STAFF.id, clock_in: '2026-11-02T09:45:00Z', clock_out: '2026-11-02T17:25:00Z' },
    { action: 'delete_attendance', id: S('02') }, { action: 'add_advance', staff_id: STAFF.id, amount: 100000 },
    { action: 'edit_request', id: S('a1'), reason: 'x' }, { action: 'delete_request', id: S('a1') }, { action: 'edit_violation', id: S('f1'), amount: 1 }]) {
    assert.equal((await post(staff, body)).status, 403, body.action);
  }

  const add = body => post(admin, { action: 'add_attendance', staff_id: STAFF.id, ...body });
  assert.equal((await add({ clock_in: '2026-11-02T17:25:00Z', clock_out: '2026-11-02T09:45:00Z' })).status, 400, 'out before in');
  assert.equal((await add({ clock_in: '2026-11-01T09:00:00Z', clock_out: '2026-11-02T10:00:00Z' })).status, 400, 'longer than a day');
  assert.equal((await add({ clock_in: '2026-11-02T09:30:00Z', clock_out: '2026-11-02T12:00:00Z' })).status, 409, 'overlaps 16:18–16:45');
  assert.equal((await add({ clock_in: '2026-11-02T10:00:00Z', clock_out: '2026-11-02T17:30:00Z' })).status, 409, 'overlaps the mis-scan still open');

  // Lượt 00:25 quét nhầm (đang mở): xoá; lần duyệt ngoài ca và gợi ý phạt chưa phạt của lượt đó đi theo.
  assert.equal((await post(admin, { action: 'delete_attendance', id: S('02') })).status, 200);
  assert.deepEqual(state.attendance_sessions.map(s => s.id), [S('01')]);
  assert.deepEqual([state.attendance_extra_reviews.length, state.payroll_fine_reviews.length], [0, 0]);
  const r = await add({ clock_in: '2026-11-02T09:45:00Z', clock_out: '2026-11-02T17:25:00Z', note: 'quét nhầm, làm tới 00:25' });
  assert.equal(r.status, 200);
  const added = state.attendance_sessions.find(s => s.id === r.body.id);
  assert.deepEqual([added.date, added.clock_in, added.clock_out], ['2026-11-02', '2026-11-02T09:45:00.000Z', '2026-11-02T17:25:00.000Z']);
  assert.deepEqual(plain(state.attendance_changes.map(c => [c.field_name, c.changed_by, c.note])),
    [['deleted', 'Chủ quán', 'Chủ xoá ca'], ['created', 'Chủ quán', 'quét nhầm, làm tới 00:25']]);
  assert.equal((await add({ clock_in: new Date(Date.now() + 3600000).toISOString(), clock_out: new Date(Date.now() + 7200000).toISOString() })).status, 400, 'not in the future');

  // Ứng lương chủ tự ghi: duyệt luôn, tháng theo ngày ứng; sửa số tiền; xoá.
  assert.equal((await post(admin, { action: 'add_advance', staff_id: STAFF.id, amount: '0' })).status, 400);
  const adv = await post(admin, { action: 'add_advance', staff_id: STAFF.id, amount: '1.500.000', date: '2026-11-02', reason: 'ứng tiền mặt' });
  const row = state.payroll_requests.find(x => x.id === adv.body.id);
  assert.deepEqual([row.request_type, row.amount, row.status, row.month, row.year, row.reason], ['advance', 1500000, 'approved', 11, 2026, 'ứng tiền mặt']);
  assert.equal((await post(admin, { action: 'edit_request', id: row.id, amount: '500.000' })).status, 200);
  assert.equal(row.amount, 500000);
  assert.equal((await post(admin, { action: 'edit_request', id: S('a1'), amount: 1000 })).status, 400, 'a leave request has no amount');
  assert.equal((await post(admin, { action: 'delete_request', id: S('a1') })).status, 200);
  assert.deepEqual([state.payroll_requests.map(x => x.id), state.payroll_leave_days.length], [[row.id], 0], 'the leave days go with the request');

  assert.equal((await post(admin, { action: 'edit_violation', id: S('f1'), amount: '30.000', reason: 'Đi trễ 20 phút' })).status, 200);
  assert.deepEqual([state.payroll_violations[0].amount, state.payroll_violations[0].reason], [30000, 'Đi trễ 20 phút']);
  assert.equal((await post(admin, { action: 'edit_violation', id: S('f9'), amount: 1000 })).status, 404);
});

test('the owner can set a fine to 0đ (waived: kept, not deducted, not waiting for a price) and back', async () => {
  const now = new Date(Date.now() + 7 * 3600000), year = now.getUTCFullYear(), month = now.getUTCMonth() + 1;
  const F = '00000000-0000-4000-8000-0000000000f1', G = '00000000-0000-4000-8000-0000000000f2';
  const state = shop({ payroll_config: [{ staff_id: STAFF.id, base_salary: 5200000 }],
    payroll_violations: [{ id: F, staff_id: STAFF.id, amount: 50000, reason: 'quên đồ', month, year }, { id: G, staff_id: STAFF.id, amount: 0, reason: 'lỗi khác', month, year }],
    payroll_closes: [], payroll_fine_waivers: [] });
  const admin = load(state, ADMIN);
  assert.equal((await post(admin, { action: 'edit_violation', id: F, amount: '' })).status, 400, 'an empty amount is not 0');
  assert.equal((await post(admin, { action: 'edit_violation', id: F, amount: '0' })).status, 200);
  assert.deepEqual([state.payroll_violations[0].amount, state.payroll_fine_waivers.map(w => w.violation_id)], [0, [F]]);
  const pending = plain(await admin.GET({ url: 'http://x/api/admin/workforce?inbox=1' })).body;
  assert.deepEqual((pending.unpriced || []).map(u => u.id), [G], 'a waived fine is not waiting for a price');
  const me = plain(await load(state, STAFF).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  assert.deepEqual(me.violations.map(v => [v.reason, v.waived]).sort(), [['lỗi khác', false], ['quên đồ', true]]);
  assert.equal(me.salary.vioAmt, 0);
  const month1 = plain(await admin.GET({ url: `http://x/api/admin/workforce?payroll=1&year=${year}&month=${month}` })).body;
  assert.deepEqual(month1.fineWaivers, [F]);
  assert.equal((await post(admin, { action: 'edit_violation', id: F, amount: '20.000' })).status, 200);
  assert.deepEqual([state.payroll_violations[0].amount, state.payroll_fine_waivers.length], [20000, 0], 'a price again ends the waiver');
  assert.equal((await post(admin, { action: 'edit_violation', id: F, amount: 0 })).status, 200);
  assert.equal((await post(admin, { action: 'delete_violation', id: F })).status, 200);
  assert.equal(state.payroll_fine_waivers.length, 0, 'deleting the fine drops the waiver');
  state.__noTable = ['payroll_fine_waivers'];
  assert.equal((await post(admin, { action: 'edit_violation', id: G, amount: 0 })).status, 503, 'before the migration 0đ cannot be saved as waived');
  assert.equal((await post(admin, { action: 'edit_violation', id: G, amount: 10000 })).status, 200, 'pricing still works before the migration');
});

test('the owner adds and edits drinks and records days off for a person; staff cannot', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const state = shop({ payroll_staff_drinks: [], payroll_closes: [], payroll_requests: [], payroll_leave_days: [] });
  const admin = load(state, ADMIN);
  assert.equal((await post(load(state, STAFF), { action: 'add_drink', staff_id: STAFF.id, name: 'Bia', qty: 1, unit_price: 20000 })).status, 403);
  const added = await post(admin, { action: 'add_drink', staff_id: STAFF.id, date: today, name: 'Bia Tiger', qty: 2, unit_price: '20.000' });
  assert.equal(added.status, 200);
  const d = state.payroll_staff_drinks[0];
  assert.deepEqual([d.staff_id, d.qty, d.unit_price, d.amount, d.created_by_name], [STAFF.id, 2, 20000, 40000, 'Chủ quán']);
  assert.equal((await post(admin, { action: 'edit_drink', id: d.id, qty: 3, unit_price: '15.000', name: 'Coca' })).status, 200);
  assert.deepEqual([d.name, d.qty, d.unit_price, d.amount], ['Coca', 3, 15000, 45000]);
  assert.equal((await post(admin, { action: 'edit_drink', id: d.id, qty: 0 })).status, 400);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  assert.equal((await post(admin, { action: 'add_drink', staff_id: STAFF.id, date: tomorrow, name: 'Bia', qty: 1, unit_price: 20000 })).status, 400, 'not a future day');
  state.payroll_closes.push({ year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)), staff_id: STAFF.id, snapshot: {} });
  assert.equal((await post(admin, { action: 'edit_drink', id: d.id, qty: 1 })).status, 409, 'closed month');

  assert.equal((await post(load(state, STAFF), { action: 'add_absence', staff_id: STAFF.id, from_date: '2026-11-03' })).status, 403);
  assert.equal((await post(admin, { action: 'add_absence', staff_id: STAFF.id, from_date: '2026-11-30', to_date: '2026-12-01' })).status, 400, 'one month at a time');
  const off = await post(admin, { action: 'add_absence', staff_id: STAFF.id, from_date: '2026-11-03', to_date: '2026-11-04', reason: 'ốm' });
  assert.equal(off.status, 200);
  const req = state.payroll_requests.find(r => r.id === off.body.id);
  assert.deepEqual([req.request_type, req.status, req.days, req.month, req.year, req.reason], ['absent', 'approved', 2, 11, 2026, 'ốm']);
  assert.deepEqual(plain(state.payroll_leave_days.map(l => [l.request_id, l.from_date, l.to_date])), [[req.id, '2026-11-03', '2026-11-04']]);
});

test('the owner turns "no need to clock out" on and off per person; staff cannot', async () => {
  const state = shop({ attendance_auto_out: [] });
  const admin = load(state, ADMIN);
  assert.equal((await post(load(state, STAFF), { action: 'save_auto_out', staff_id: STAFF.id, enabled: true })).status, 403);
  assert.equal((await post(admin, { action: 'save_auto_out', staff_id: 'x', enabled: true })).status, 400);
  assert.equal((await post(admin, { action: 'save_auto_out', staff_id: STAFF.id, enabled: true })).status, 200);
  assert.deepEqual(plain(state.attendance_auto_out.map(r => [r.staff_id, r.enabled, r.set_by])), [[STAFF.id, true, 'Chủ quán']]);
  const month = plain(await admin.GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' })).body;
  assert.deepEqual(month.autoOut, [STAFF.id]);
  assert.equal((await post(admin, { action: 'save_auto_out', staff_id: STAFF.id, enabled: false })).status, 200);
  assert.equal(state.attendance_auto_out.length, 0);
  state.__noTable = ['attendance_auto_out'];
  assert.equal((await post(admin, { action: 'save_auto_out', staff_id: STAFF.id, enabled: true })).status, 503, 'before the migration');
});

test('the owner types the paid hours and overtime of one day; leaving both empty goes back to the scans', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const state = shop({ payroll_day_overrides: [], payroll_closes: [] });
  const admin = load(state, ADMIN);
  const set = body => post(admin, { action: 'set_day_override', staff_id: STAFF.id, day: '2026-11-05', ...body });
  assert.equal((await post(load(state, STAFF), { action: 'set_day_override', staff_id: STAFF.id, day: '2026-11-05', in_shift_min: 480 })).status, 403);
  assert.equal((await set({ in_shift_min: 1500 })).status, 400, 'more than 24 hours');
  assert.equal((await set({ extra_min: 1.5 })).status, 400);
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  assert.equal((await set({ day: tomorrow, in_shift_min: 60 })).status, 400, 'not a future day');
  assert.equal((await set({ in_shift_min: 480, extra_min: '', note: 'quên quét' })).status, 200);
  assert.deepEqual(plain(state.payroll_day_overrides.map(o => [o.staff_id, o.day, o.in_shift_min, o.extra_min, o.note, o.set_by])),
    [[STAFF.id, '2026-11-05', 480, null, 'quên quét', 'Chủ quán']]);
  assert.equal((await set({ in_shift_min: 480, extra_min: 0 })).status, 200);
  assert.deepEqual([state.payroll_day_overrides.length, state.payroll_day_overrides[0].extra_min], [1, 0], 'same day updates the row');
  const month = plain(await admin.GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' })).body;
  assert.equal(month.dayOverrides.length, 1, 'the pay page gets the typed hours');
  assert.equal((await set({ in_shift_min: null, extra_min: null })).status, 200);
  assert.equal(state.payroll_day_overrides.length, 0, 'both empty = back to the scans');
  state.payroll_closes.push({ year: 2026, month: 11, staff_id: STAFF.id, snapshot: {} });
  assert.equal((await set({ in_shift_min: 300 })).status, 409, 'closed month');
  state.payroll_closes.length = 0;
  state.__noTable = ['payroll_day_overrides'];
  assert.equal((await set({ in_shift_min: 300 })).status, 503, 'before the migration');
});

test('the owner sets or waives the late / early cut of one day; typed hours keep it; all empty removes the row', async () => {
  const state = shop({ payroll_day_overrides: [], payroll_closes: [] });
  const admin = load(state, ADMIN);
  const cut = body => post(admin, { action: 'set_day_cut', staff_id: STAFF.id, day: '2026-11-05', ...body });
  assert.equal((await post(load(state, STAFF), { action: 'set_day_cut', staff_id: STAFF.id, day: '2026-11-05', kind: 'late', amount: 0 })).status, 403);
  assert.equal((await cut({ kind: 'x', amount: 0 })).status, 400);
  assert.equal((await cut({ kind: 'late', amount: -5 })).status, 400);
  assert.equal((await cut({ kind: 'late', amount: 0 })).status, 200);
  assert.equal((await cut({ kind: 'early', amount: 15000 })).status, 200);
  assert.deepEqual(plain(state.payroll_day_overrides.map(o => [o.day, o.late_cut, o.early_cut])), [['2026-11-05', 0, 15000]]);
  assert.equal((await post(admin, { action: 'set_day_override', staff_id: STAFF.id, day: '2026-11-05', in_shift_min: 480 })).status, 200);
  assert.equal((await post(admin, { action: 'set_day_override', staff_id: STAFF.id, day: '2026-11-05', in_shift_min: null, extra_min: null })).status, 200);
  assert.deepEqual(plain(state.payroll_day_overrides.map(o => [o.in_shift_min, o.late_cut, o.early_cut])), [[null, 0, 15000]], 'hour edits keep the cuts');
  assert.equal((await cut({ kind: 'late', amount: '' })).status, 200);
  assert.equal((await cut({ kind: 'early', amount: null })).status, 200);
  assert.equal(state.payroll_day_overrides.length, 0, 'everything back to the rule = no row');
  state.payroll_closes.push({ year: 2026, month: 11, staff_id: STAFF.id, snapshot: {} });
  assert.equal((await cut({ kind: 'late', amount: 0 })).status, 409, 'closed month');
  state.payroll_closes.length = 0;
  state.__noColumn = { payroll_day_overrides: 'late_cut' };
  assert.equal((await cut({ kind: 'late', amount: 0 })).status, 503, 'before the migration');
});

test('the owner sets the shop late rule and a rule per person from today; staff cannot', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const state = shop({ payroll_late_rules: [{ scope: 'shop', valid_from: '2026-11-04', allowed_minutes: 10, per_minute: true, fixed_amount: 50000, use_shop: false }] });
  const admin = load(state, ADMIN);
  assert.equal((await post(load(state, STAFF), { action: 'save_late_rule', scope: STAFF.id, allowed_minutes: 60, per_minute: false, fixed_amount: 0 })).status, 403);
  assert.equal((await post(admin, { action: 'save_late_rule', scope: 'abc', allowed_minutes: 10 })).status, 400);
  assert.equal((await post(admin, { action: 'save_late_rule', scope: STAFF.id, allowed_minutes: -1 })).status, 400);
  assert.equal((await post(admin, { action: 'save_late_rule', scope: LAN.id.toUpperCase(), allowed_minutes: 5, per_minute: true, fixed_amount: 0 })).status, 200);
  assert.ok(state.payroll_late_rules.some(r => r.scope === LAN.id), 'a staff id is saved in lower case');
  assert.equal((await post(admin, { action: 'save_late_rule', scope: STAFF.id, allowed_minutes: 30, per_minute: false, fixed_amount: '50.000' })).status, 200);
  assert.equal((await post(admin, { action: 'save_late_rule', scope: 'shop', allowed_minutes: 15, per_minute: true, fixed_amount: '30.000' })).status, 200);
  const rows = plain(state.payroll_late_rules.filter(r => r.valid_from === today && r.scope !== LAN.id).map(r => [r.scope, r.allowed_minutes, r.per_minute, r.fixed_amount, r.use_shop, r.updated_by]))
    .sort((x, y) => x[0].localeCompare(y[0]));
  assert.deepEqual(rows, [[STAFF.id, 30, false, 50000, false, 'Chủ quán'], ['shop', 15, true, 30000, false, 'Chủ quán']]);
  assert.deepEqual(payroll.lateRuleOn(state.payroll_late_rules, STAFF.id, today), { allowed: 30, perMinute: false, fixed: 50000, own: true, on: true, early: null });
  assert.equal((await post(admin, { action: 'save_late_rule', scope: STAFF.id, use_shop: true })).status, 200, 'back to the shop rule, same day replaces');
  assert.deepEqual(payroll.lateRuleOn(state.payroll_late_rules, STAFF.id, today), { allowed: 15, perMinute: true, fixed: 30000, own: false, on: true, early: null });
  const month = plain(await admin.GET({ url: `http://x/api/admin/workforce?payroll=1&year=${today.slice(0, 4)}&month=${Number(today.slice(5, 7))}` })).body;
  assert.equal(month.lateRules.length, state.payroll_late_rules.length);
});

test('editing a shift refuses an end before its start or longer than a day', async () => {
  const id = '00000000-0000-4000-8000-000000000777';
  const state = shop({ attendance_sessions: [{ id, staff_id: STAFF.id, date: '2026-11-05', clock_in: '2026-11-05T07:00:00.000Z', clock_out: '2026-11-05T17:00:00.000Z' }] });
  const admin = load(state, ADMIN);
  assert.equal((await post(admin, { action: 'edit_attendance', id, clock_out: '2026-11-05T06:00:00.000Z' })).status, 400);
  assert.equal((await post(admin, { action: 'edit_attendance', id, clock_in: '2026-11-04T06:00:00.000Z' })).status, 400, 'more than 24 hours');
  assert.equal(state.attendance_sessions[0].clock_out, '2026-11-05T17:00:00.000Z', 'nothing changed');
  assert.equal((await post(admin, { action: 'edit_attendance', id, clock_out: '2026-11-05T17:25:00.000Z' })).status, 200);
});

test('the owner sets shop closed days and who is paid for them; staff see the paid day in their pay', async () => {
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10), first = `${today.slice(0, 7)}-01`;
  const work = first === today ? null : first;
  const state = shop({ payroll_config: [{ staff_id: STAFF.id, base_salary: 7800000, overtime_rate: 30000 }], payroll_requests: [], payroll_violations: [], attendance_extra_reviews: [],
    staff: [{ ...STAFF, created_at: '2026-01-01T00:00:00Z' }, { ...LAN }],
    attendance_sessions: [{ id: 'w1', staff_id: STAFF.id, date: today, clock_in: new Date(`${today}T14:00:00+07:00`).toISOString(), clock_out: new Date(`${today}T22:00:00+07:00`).toISOString() }] });
  state.checkin_settings[0] = { id: 1, enforce: false, hours_from: '2026-10-25' };
  const admin = load(state, ADMIN), staff = load(state, STAFF);
  assert.equal((await post(staff, { action: 'save_closed_day', day: today })).status, 403);
  assert.equal((await post(admin, { action: 'save_closed_day', day: '2026-02-30' })).status, 400);
  assert.equal((await post(admin, { action: 'save_holiday_pay', staff_id: 'x', paid: true })).status, 400);
  if (work) {
    assert.equal((await post(admin, { action: 'save_closed_day', day: work, note: 'nghỉ định kỳ' })).status, 200);
    assert.deepEqual(plain(state.shop_closed_days.map(d => [d.day, d.note, d.created_by])), [[work, 'nghỉ định kỳ', 'Chủ quán']]);
    const me = plain(await staff.GET({ url: 'http://x/api/admin/workforce?me=1' })).body.salary;
    assert.equal(me.holidayDays, 1, 'a monthly person is paid the closed day by default');
    assert.equal((await post(admin, { action: 'save_holiday_pay', staff_id: STAFF.id.toUpperCase(), paid: false })).status, 200);
    assert.deepEqual(plain(state.payroll_holiday_pay.map(h => [h.staff_id, h.paid])), [[STAFF.id, false]]);
    assert.equal(plain(await staff.GET({ url: 'http://x/api/admin/workforce?me=1' })).body.salary.holidayDays, 0);
    assert.equal((await post(admin, { action: 'save_holiday_pay', staff_id: STAFF.id, paid: null })).status, 200, 'back to the default');
    assert.equal(state.payroll_holiday_pay.length, 0);
    const month = plain(await admin.GET({ url: `http://x/api/admin/workforce?payroll=1&year=${today.slice(0, 4)}&month=${Number(today.slice(5, 7))}` })).body;
    assert.deepEqual([month.closedRows.length, month.holidayPay.length], [1, 0]);
    // Lịch âm lịch: lưu từ hôm nay; ngày theo lịch mà quán mở được đánh dấu, bỏ dấu được.
    assert.equal((await post(admin, { action: 'save_closed_rule', lunar_days: [31] })).status, 400);
    assert.equal((await post(admin, { action: 'save_closed_rule', lunar_days: [15, 1, 1] })).status, 200);
    assert.deepEqual(plain(state.shop_closed_rules.map(r => [r.valid_from, r.lunar_days])), [[today, [1, 15]]]);
    assert.equal((await post(admin, { action: 'skip_closed_day', day: '2026-11-23' })).status, 200);
    assert.deepEqual(plain(state.shop_closed_days.filter(d => d.day === '2026-11-23').map(d => d.skip)), [true]);
    assert.equal((await post(staff, { action: 'save_closed_rule', lunar_days: [1] })).status, 403);
    assert.equal((await post(admin, { action: 'delete_closed_day', day: work })).status, 200);
    assert.deepEqual(plain(state.shop_closed_days.map(d => d.day)), ['2026-11-23'], 'only the open-day mark is left');
  }
});

test('the owner lets people without a phone clock with a button on the kiosk: label, small photo, take it back', async () => {
  const state = shop({ checkin_tap_staff: [] });
  const admin = load(state, ADMIN);
  assert.equal((await post(load(state, STAFF), { action: 'save_tap_staff', staff_id: STAFF.id, enabled: true })).status, 403);
  assert.equal((await post(admin, { action: 'save_tap_staff', staff_id: STAFF.id, enabled: true, photo: 'javascript:alert(1)' })).status, 400);
  assert.equal((await post(admin, { action: 'save_tap_staff', staff_id: STAFF.id, enabled: true, photo: `data:image/jpeg;base64,${'A'.repeat(160000)}` })).status, 400, 'too large');
  assert.equal((await post(admin, { action: 'save_tap_staff', staff_id: STAFF.id.toUpperCase(), enabled: true, label: 'Phát bếp', photo: 'data:image/jpeg;base64,QUJD' })).status, 200);
  assert.equal((await post(admin, { action: 'save_tap_staff', staff_id: LAN.id, enabled: true })).status, 200, 'several people can have a button');
  assert.equal((await post(admin, { action: 'save_tap_staff', staff_id: STAFF.id, enabled: true, label: 'Phát' })).status, 200, 'renaming keeps the photo');
  assert.deepEqual(plain(state.checkin_tap_staff.map(r => [r.staff_id, r.label, r.photo])), [[STAFF.id, 'Phát', 'data:image/jpeg;base64,QUJD'], [LAN.id, null, null]]);
  assert.equal(plain(await admin.GET({ url: 'http://x/api/admin/workforce?checkin=1' })).body.tapStaff.length, 2);
  assert.equal((await post(admin, { action: 'save_tap_staff', staff_id: LAN.id, enabled: false })).status, 200);
  assert.deepEqual(state.checkin_tap_staff.map(r => r.staff_id), [STAFF.id]);
});

test('"Sửa giờ" that moves a shift to another day moves its date too, also when approving a fix request', async () => {
  const id = '00000000-0000-4000-8000-000000000881', other = '00000000-0000-4000-8000-000000000882';
  const R = rules.normalizeRules(HOURS.checkin_settings[0], [], HOURS.checkin_hours);
  // 24/11 lỡ quét 10:00–10:05; chủ sửa lượt đó thành ca 22/11 14:00 → 23:00 (quên quét hôm đó).
  const state = shop({ ...HOURS, attendance_extra_reviews: [], attendance_fix_requests: [], attendance_sessions: [
    { id, staff_id: STAFF.id, date: '2026-11-24', clock_in: '2026-11-24T03:00:00.000Z', clock_out: '2026-11-24T03:05:00.000Z' },
    { id: other, staff_id: STAFF.id, date: '2026-11-25', clock_in: '2026-11-25T07:00:00.000Z', clock_out: '2026-11-25T16:00:00.000Z' }] });
  const now = Date.parse('2026-11-26T03:00:00Z'), admin = load(state, ADMIN, { now });
  assert.equal((await post(admin, { action: 'edit_attendance', id, clock_in: '2026-11-22T07:00:00.000Z', clock_out: '2026-11-22T16:00:00.000Z', note: 'quên quét 22/11' })).status, 200);
  const moved = state.attendance_sessions.find(s => s.id === id);
  assert.deepEqual([moved.date, rules.workDayOf(moved, R)], ['2026-11-22', '2026-11-22']);
  const pay = payroll.computeSalary({ year: 2026, month: 11, staffId: STAFF.id, sessions: [moved], config: { base_salary: 5200000, overtime_rate: 30000 }, rules: R });
  assert.deepEqual([Object.keys(pay.byDay), pay.workUnits, pay.otAmt], [['2026-11-22'], 1, 0], 'a normal day, not 24 hours early on the 23rd');
  assert.deepEqual(plain(state.attendance_changes.map(l => l.field_name)), ['clock_in', 'clock_out']);
  assert.equal((await post(admin, { action: 'edit_attendance', id, clock_out: '2026-11-22T15:30:00.000Z' })).status, 200);
  assert.equal(moved.date, '2026-11-22', 'only the clock-out changed: same day');
  // Nhân viên xin sửa lượt 25/11 thành ca 24/11, chủ duyệt.
  assert.equal((await post(load(state, STAFF, { now }), { action: 'request_fix', attendance_id: other, clock_in: '2026-11-24T07:00:00.000Z', clock_out: '2026-11-24T16:00:00.000Z',
    reason: 'quét nhầm ngày' })).status, 200);
  assert.equal((await post(admin, { action: 'decide_fix', id: state.attendance_fix_requests[0].id, status: 'approved' })).status, 200);
  assert.equal(state.attendance_sessions.find(s => s.id === other).date, '2026-11-24');
});

test('going back to work ("Đi làm lại") keeps the time away: closed days in between are not paid', async () => {
  const old = '2025-06-01T00:00:00Z';
  const state = shop({ ...HOURS, staff: [{ ...STAFF, created_at: old }, { ...LAN, created_at: old }], staff_returns: [],
    staff_departures: [{ staff_id: STAFF.id, last_day: '2026-10-20' }, { staff_id: LAN.id, last_day: '2026-11-30' }],
    shop_closed_days: [{ day: '2026-11-09' }, { day: '2026-11-17' }, { day: '2026-11-23' }],
    payroll_config: [{ staff_id: STAFF.id, base_salary: 9000000, overtime_rate: 30000 }], payroll_requests: [], payroll_violations: [], payroll_closes: [],
    attendance_sessions: [{ id: 'k20', staff_id: STAFF.id, date: '2026-11-20', clock_in: '2026-11-20T07:00:00.000Z', clock_out: '2026-11-20T16:00:00.000Z' }] });
  const admin = load(state, ADMIN, { now: Date.parse('2026-11-19T03:00:00Z') });
  assert.equal((await post(admin, { action: 'staff_return', staff_id: STAFF.id })).status, 200);
  assert.deepEqual(plain(state.staff_returns.map(r => [r.staff_id, r.left_day, r.return_day, r.decided_by])), [[STAFF.id, '2026-10-20', '2026-11-19', 'Chủ quán']]);
  // Huỷ cho nghỉ khi chưa tới ngày làm cuối: không có khoảng nghỉ nào.
  assert.equal((await post(admin, { action: 'staff_return', staff_id: LAN.id })).status, 200);
  assert.deepEqual([state.staff_returns.length, state.staff_departures.length], [1, 0]);
  // Phát tự xem lương 25/11: chỉ 23/11 (sau khi đi làm lại), không có 9/11, 17/11; điện thoại biết các ngày quán nghỉ.
  const me = plain(await load(state, STAFF, { now: Date.parse('2026-11-25T03:00:00Z') }).GET({ url: 'http://x/api/admin/workforce?me=1' })).body;
  assert.deepEqual([me.salary.holidayDays, me.salary.workUnits, me.rules.closedDays], [1, 2, ['2026-11-09', '2026-11-17', '2026-11-23']]);
  const month = load(state, ADMIN, { now: Date.parse('2026-12-01T03:00:00Z') });
  assert.equal(plain(await month.GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' })).body.returns.length, 1, 'the pay page gets it too');
  assert.equal((await post(month, { action: 'close_month', year: 2026, month: 11 })).status, 200);
  const slip = state.payroll_closes.find(c => c.staff_id === STAFF.id).snapshot;
  assert.deepEqual([slip.holidayDays, slip.workUnits, slip.basePay], [1, 2, 600000]);
});

test('before staff_returns.sql has run, going back to work still works and pay still loads', async () => {
  const state = shop({ staff_departures: [{ staff_id: STAFF.id, last_day: '2026-10-20' }], __noTable: ['staff_returns'] });
  const admin = load(state, ADMIN, { now: Date.parse('2026-11-19T03:00:00Z') });
  assert.equal((await post(admin, { action: 'staff_return', staff_id: STAFF.id })).status, 200);
  assert.equal(state.staff_departures.length, 0);
  const month = plain(await admin.GET({ url: 'http://x/api/admin/workforce?payroll=1&year=2026&month=11' }));
  assert.deepEqual([month.status, month.body.returns], [200, []]);
  assert.notEqual(plain(await load(state, STAFF, { now: Date.parse('2026-11-19T03:00:00Z') }).GET({ url: 'http://x/api/admin/workforce?me=1' })).body.salary, null);
});

test('closing a month keeps each day\'s pay with the slip: the finance book does not move when attendance is edited later', async () => {
  const id = '00000000-0000-4000-8000-000000000891';
  const state = shop({ ...HOURS, payroll_config: [{ staff_id: STAFF.id, base_salary: 6000000, overtime_rate: 30000 }], payroll_requests: [], payroll_violations: [], payroll_closes: [],
    attendance_extra_reviews: [], attendance_sessions: [{ id, staff_id: STAFF.id, date: '2026-11-02', clock_in: '2026-11-02T07:00:00.000Z', clock_out: '2026-11-02T16:00:00.000Z' }] });
  const admin = load(state, ADMIN, { now: Date.parse('2026-12-01T03:00:00Z') });
  assert.equal((await post(admin, { action: 'close_month', year: 2026, month: 11 })).status, 200);
  const snap = state.payroll_closes[0].snapshot;
  assert.deepEqual([snap.byDay, 'daily' in snap], [{ '2026-11-02': 200000 }, false]);
  // Sau khi chốt, chủ sửa giờ ra thành 01:00 (ở lại 2 giờ): Sổ thu chi vẫn theo phiếu đã chốt; mở chốt thì theo chấm công.
  assert.equal((await post(admin, { action: 'edit_attendance', id, clock_out: '2026-11-02T18:00:00.000Z' })).status, 200);
  const book = async () => payroll.payrollCost({ year: 2026, month: 11, ...await payrollMonth.loadPayrollMonth(fakeDb(state), 2026, 11, '2026-12-01') }).byDay;
  assert.deepEqual(await book(), { '2026-11-02': 200000 });
  assert.equal((await post(admin, { action: 'reopen_month', year: 2026, month: 11 })).status, 200);
  assert.deepEqual(await book(), { '2026-11-02': 200000 + 60000 });
});
