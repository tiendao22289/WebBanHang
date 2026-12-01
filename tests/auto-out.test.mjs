import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from './helpers/fakeSupabase.mjs';
import { AUTO_CLOSE_BY, AUTO_END_BY, autoClosedIds, closeForgottenSessions, normalizeRules } from '../src/lib/attendanceRules.mjs';

// Quán 14:00–23:00 giờ VN (07:00Z–16:00Z). Hai người quên bấm ra ca hôm 05/11; người A được chủ cho "không cần bấm ra ca".
const RULES = normalizeRules({ hours_from: '2026-10-25' }, [], [{ valid_from: '2000-01-01', opening_time: '14:00', closing_time: '23:00', grace_minutes: 10 }]);
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const open = (id, staff_id) => ({ id, staff_id, date: '2026-11-05', clock_in: '2026-11-05T07:00:00Z', clock_out: null });

test('staff the owner lets skip clocking out are closed at the end of the shift without counting as forgot', async () => {
  const state = { attendance_sessions: [open('s-a', A), open('s-b', B)], attendance_changes: [], attendance_auto_out: [{ staff_id: A, enabled: true }] };
  const db = fakeDb(state);
  assert.equal(await closeForgottenSessions(db, RULES, null, Date.parse('2026-11-05T18:00:00Z')), 0, 'not before the shop closed + a few hours');
  assert.equal(await closeForgottenSessions(db, RULES, null, Date.parse('2026-11-05T21:00:00Z')), 2);
  assert.deepEqual(state.attendance_sessions.map(s => s.clock_out), ['2026-11-05T16:00:00.000Z', '2026-11-05T16:00:00.000Z'], 'both end at the shift end');
  const by = Object.fromEntries(state.attendance_changes.map(c => [c.staff_id, c.changed_by]));
  assert.deepEqual(by, { [A]: AUTO_END_BY, [B]: AUTO_CLOSE_BY });
  assert.deepEqual(await autoClosedIds(db, {}), ['s-b'], 'only B counts as forgot (fine suggestion, bonus)');
});

test('before the migration nobody skips clocking out', async () => {
  const state = { attendance_sessions: [open('s-a', A)], attendance_changes: [], __noTable: ['attendance_auto_out'] };
  assert.equal(await closeForgottenSessions(fakeDb(state), RULES, null, Date.parse('2026-11-05T21:00:00Z')), 1);
  assert.equal(state.attendance_changes[0].changed_by, AUTO_CLOSE_BY);
});
