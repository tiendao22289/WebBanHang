'use client';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { workforce, workforceWithPhoto } from '@/lib/staffApi';
import CameraCapture from '@/lib/CameraCapture';
import { currentWorkDay, dayFlags, dayInShiftMs, durationText, flagTexts, groupByWorkDay, hhmm, hoursOn, sessionHours, shiftOf, validTime, workDayOf } from '@/lib/attendanceRules.mjs';
import { DEFAULT_OT_RATE, LATE_FINE_MINUTES, MAX_CYCLE_DAYS, STANDARD_DAYS, activeFineKinds, addDays, bonusCheck, computeSalary, fineSuggestions, holidayArgs, lateRuleOn, lateRulesOf, monthDays, monthTallies, offDays, paydayWeekday,
  payoutPartOfMonth, shopClosedDays, usesDayPay } from '@/lib/payroll.mjs';
import { activeInMonth } from '@/lib/staffDeparture.mjs';
import QrClockScanner from '@/components/QrClockScanner';
import { unlockSpeech } from '@/lib/speak';
import Link from 'next/link';
import { ROLES, normalizeRole, roleLabel } from '@/lib/staffRoles.mjs';
import { OPEN_REQUESTS_EVENT, PENDING_COUNT_EVENT, PENDING_REFRESH_EVENT, isPendingRequest, pendingRequestCounts, requestKind, takeOpenRequests, wantsRequestsTab } from '@/lib/payrollPending.mjs';
import { NOTICES_HREF } from '@/lib/errorNotices.mjs';
import { CheckCircle, XCircle, Clock, AlertTriangle, DollarSign, Calendar, Settings, Users } from 'lucide-react';
import './payroll.css';

const now = new Date();
const fmt = (n) => String(n).padStart(2, '0');
const formatMoney = (v) => Number(v || 0).toLocaleString('vi-VN') + 'đ';
const vnToday = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const ddmm = d => d.slice(8, 10) + '/' + d.slice(5, 7);
// Ngày 1 tháng trước (đổi ca lùi về cuối tháng trước được, nếu lương tháng đó chưa chốt).
const prevMonthFirst = d => { const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)); return m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`; };
// Giờ + ngày (giờ Việt Nam) của một mốc ISO: "21:05 06/11".
const whenText = iso => { const d = new Date(Date.parse(iso) + 7 * 3600000).toISOString(); return `${d.slice(11, 16)} ${d.slice(8, 10)}/${d.slice(5, 7)}`; };
// " (02/11 – 03/11)" cho đơn báo nghỉ có ngày nghỉ.
const leaveText = l => (l ? ` (${ddmm(l.from_date)}${l.to_date !== l.from_date ? ` – ${ddmm(l.to_date)}` : ''})` : '');
const fmtNum = n => String(n).replace('.', ',');
// Tiền gọn cho ô nhỏ trên điện thoại: 200.000đ → 200k, 63.889đ → 63,9k, 1.250.000đ → 1,25tr.
const shortMoney = n => { const v = Math.abs(Number(n) || 0), sign = Number(n) < 0 ? '−' : ''; return v >= 1e6 ? `${sign}${fmtNum(Math.round(v / 1e4) / 100)}tr` : `${sign}${fmtNum(Math.round(v / 100) / 10)}k`; };
// Supabase trả tối đa 1000 dòng mỗi lần: đọc từng trang (giờ công cả quán một tháng có thể quá 1000 lượt).
async function readAllRows(build) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) return { data: rows, error };
    rows.push(...(data || []));
    if (!data || data.length < 1000) return { data: rows, error: null };
  }
}
// Ô nhập tiền: chỉ giữ số, chấm hàng nghìn (50.000).
// Người trả theo giờ (c.hourly): lương "25.000đ/giờ", giờ tính lương "52 giờ 30 phút". Người trả theo ngày (c.dayWage):
// lương "120.000đ/ngày", "21 ngày công". Tháng có nhiều cách trả (đổi giữa tháng) thì hiện đủ các phần. Số chốt trước
// khi có lương theo giờ / theo ngày không có dayUnits / hourly / dayWage.
const rateText = c => (c.hourly?.rates?.length ? `${c.hourly.rates.map(formatMoney).join(' / ')}/giờ` : '');
const wageText = c => (c.dayWage?.rates?.length ? `${c.dayWage.rates.map(formatMoney).join(' / ')}/ngày` : '');
// monthPart: có phần trả theo tháng (lương cơ bản ÷ số ngày của tháng).
const monthPart = c => !(c.hourly || c.dayWage) || c.dayUnits > 0;
const hourOnly = c => !!c.hourly && !monthPart(c) && !(c.dayWage?.days > 0);
const baseText = c => [monthPart(c) && formatMoney(c.base), wageText(c), rateText(c)].filter(Boolean).join(' + ');
// Phần chỉnh lương tháng theo số ngày của tháng (tháng 31 ngày trừ 1 ngày, tháng 2 cộng 2 ngày) để đi làm đủ tháng = lương cơ bản.
const adjustText = c => (c.monthAdjust ? `tháng ${c.standardDays} ngày ${c.monthAdjust > 0 ? '+' : '−'}${formatMoney(Math.abs(c.monthAdjust))}` : '');
const daysText = c => (c.rule !== 'days' ? `${c.workDays} ngày`
  : hourOnly(c) ? `${durationText(c.hourly.minutes)} trong ca (${fmtNum(c.workUnits)} ngày)`
    : [monthPart(c) && `${fmtNum(c.dayUnits ?? c.workUnits)} / ${c.standardDays || STANDARD_DAYS} ngày`, c.dayWage && `${fmtNum(c.dayWage.days)} ngày công`,
      c.hourly?.minutes && `${durationText(c.hourly.minutes)} theo giờ`].filter(Boolean).join(' + '))
  + (c.holidayDays ? ` (gồm ${c.holidayDays} ngày quán nghỉ)` : '');
// Giờ trong ngày: 00:00 là nửa đêm, 12:00 là trưa (ô giờ của trình duyệt có máy hiện SA/CH, dễ chọn nhầm 12:00 trưa thay 00:00).
const partOfDay = t => {
  if (!validTime(t)) return '';
  const [h, m] = t.split(':').map(Number);
  if (!h && !m) return 'nửa đêm';
  return h < 5 ? 'đêm' : h < 11 ? 'sáng' : h < 13 ? 'trưa' : h < 18 ? 'chiều' : 'tối';
};
// Ca dài bao lâu: giờ hết ca trước (hoặc đúng) giờ vào ca là sang hôm sau. 14:00 → 00:00 = 10 tiếng.
const shiftSpan = (start, end) => {
  if (!validTime(start) || !validTime(end) || start === end) return null;
  const min = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const minutes = (min(end) - min(start) + 1440) % 1440, h = Math.floor(minutes / 60), m = minutes % 60;
  const night = end < start ? (end === '00:00' ? ', hết ca lúc nửa đêm' : `, qua nửa đêm, hết ca ${end} hôm sau`) : '';
  return { minutes, long: minutes > 14 * 60, text: `${h} tiếng${m ? ` ${m} phút` : ''}${night}` };
};
// 📋 Tổng kết lương: một khung gọn cho chủ và nhân viên xem chung — phần lương, phần cộng thêm, rồi từng loại lỗi / khoản trừ
// ghi rõ "Không" hoặc số lần + số tiền (bấm dòng có ›  để xem từng ngày), cuối cùng là thực lĩnh.
// c: kết quả computeSalary (hoặc phiếu đã chốt). fines: [{ date, reason, amount, waived, note }]. lateCount: số lần vào trễ
// (kể cả lần không bị trừ tiền). forgot: [{ day, clock_out }] ca máy tự đóng vì quên ra ca. advances: [{ day, amount }] (không bắt buộc).
function PaySummary({ c, name, fines = [], lateCount = null, forgot = [], advances = null, running = false, onClose }) {
  const [open, setOpen] = useState(null);
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (!c) return null;
  const lateN = lateCount ?? (c.lateList || []).length;
  const earlyList = c.earlyList || [], drinks = c.drinkList || [], claims = c.claimList || [];
  const fineSum = Number(c.vioAmt) || 0, unpriced = fines.filter(f => !(Number(f.amount) > 0) && !f.waived).length;
  const status = c.paid_at ? '✅ Đã nhận lương' : c.locked ? '🔒 Đã chốt' : running ? '⏳ Tạm tính đến hôm nay' : '⏳ Chưa chốt';
  const C = { ok: '#15803d', bad: '#dc2626', warn: '#b45309', muted: '#64748b', line: '#f1f5f9' };
  const dayLabel = d => (d ? `${['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][new Date(`${String(d).slice(0, 10)}T00:00:00Z`).getUTCDay()]} ${ddmm(String(d).slice(0, 10))}` : 'không rõ ngày');
  // Một dòng: tên trái, kết quả phải. has=false → "✅ Không". details: danh sách dòng nhỏ mở khi bấm.
  const item = (key, label, { has, value, tone, details }) => {
    const canOpen = has && details && details.length > 0, isOpen = open === key;
    return (
      <div key={key} style={{ borderBottom: `1px solid ${C.line}` }}>
        <button type="button" disabled={!canOpen} onClick={() => setOpen(isOpen ? null : key)} aria-expanded={canOpen ? isOpen : undefined}
          style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '8px 0', background: 'none', border: 0, cursor: canOpen ? 'pointer' : 'default', textAlign: 'left', font: 'inherit', color: 'inherit' }}>
          <span style={{ fontSize: '0.88rem', color: '#334155' }}>{label}</span>
          <span style={{ fontSize: '0.88rem', fontWeight: 700, textAlign: 'right', color: has ? (tone || '#0f172a') : C.ok }}>
            {has ? value : '✅ Không'}{canOpen && <span style={{ color: C.muted, marginLeft: 6 }}>{isOpen ? '▴' : '›'}</span>}
          </span>
        </button>
        {canOpen && isOpen && (
          <div style={{ fontSize: '0.78rem', color: '#475569', padding: '0 0 8px 8px', lineHeight: 1.6 }}>
            {details.map((d, i) => <div key={i}>• {d}</div>)}
          </div>
        )}
      </div>
    );
  };
  const group = t => <div style={{ fontSize: '0.74rem', fontWeight: 800, color: C.muted, textTransform: 'uppercase', letterSpacing: 0.4, margin: '14px 0 2px' }}>{t}</div>;

  // Phần lương chính: mỗi cách trả một dòng (tháng / theo ngày / theo giờ).
  const baseRows = [];
  if (c.rule === 'days') {
    if (monthPart(c)) baseRows.push(['Ngày công', `${fmtNum(c.dayUnits ?? c.workUnits)} / ${c.standardDays} ngày`, c.dayAmt ?? c.basePay]);
    if (c.monthAdjust) baseRows.push([`Chỉnh tháng ${c.standardDays} ngày`, '', c.monthAdjust]);
    if (c.dayWage) baseRows.push(['Lương theo ngày', `${fmtNum(c.dayWage.days)} ngày × ${wageText(c)}`, c.dayWage.amount]);
    if (c.hourly) baseRows.push(['Lương theo giờ', `${durationText(c.hourly.minutes)} × ${rateText(c)}`, c.hourly.amount]);
  } else baseRows.push(['Lương cơ bản', `${c.workDays} ngày làm`, c.base]);
  const plus = (Number(c.otAmt) || 0) + (Number(c.bonusAmt) || 0) + (Number(c.claimAmt) || 0);
  const minus = (Number(c.lateAmt) || 0) + (Number(c.earlyAmt) || 0) + fineSum + (Number(c.drinkAmt) || 0) + (Number(c.advAmt) || 0) + (Number(c.claimCut) || 0) + (Number(c.absAmt) || 0);
  const mistakes = (lateN > 0) + (earlyList.length > 0) + (forgot.length > 0) + (fines.length > 0);

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={`Tổng kết lương ${name || ''}`} onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '24px 12px', overflowY: 'auto' }}>
      <div style={{ background: 'white', borderRadius: 16, width: '100%', maxWidth: 460, padding: '16px 18px 18px', boxShadow: '0 20px 50px rgba(0,0,0,0.25)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
          <div>
            <div style={{ fontWeight: 800, fontSize: '1.05rem' }}>📋 Tổng kết lương tháng {c.month}/{c.year}</div>
            <div style={{ fontSize: '0.84rem', color: C.muted, marginTop: 2 }}>{name ? `${name} · ` : ''}{status}</div>
          </div>
          <button type="button" onClick={onClose} aria-label="Đóng" style={{ border: 0, background: '#f1f5f9', borderRadius: 8, width: 32, height: 32, fontSize: '1rem', cursor: 'pointer' }}>✕</button>
        </div>

        <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 10, background: mistakes ? '#fef2f2' : '#f0fdf4', color: mistakes ? C.bad : C.ok, fontSize: '0.84rem', fontWeight: 700 }}>
          {mistakes
            ? `Tháng này có lỗi: ${[lateN && `trễ ${lateN} lần`, earlyList.length && `về sớm ${earlyList.length} lần`, forgot.length && `quên ra ca ${forgot.length} lần`, fines.length && `${fines.length} lỗi vi phạm`].filter(Boolean).join(', ')}.`
            : '👍 Tháng này không có lỗi nào.'}
        </div>

        {group('💵 Lương')}
        {!c.base && !c.hourly && !c.dayWage
          ? <div style={{ fontSize: '0.84rem', color: C.warn, padding: '6px 0' }}>Chưa nhập lương cơ bản.</div>
          : baseRows.map(([label, sub, amt]) => (
            <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '8px 0', borderBottom: `1px solid ${C.line}`, fontSize: '0.88rem' }}>
              <span style={{ color: '#334155' }}>{label}{sub && <div style={{ fontSize: '0.76rem', color: C.muted }}>{sub}</div>}</span>
              <span style={{ fontWeight: 700 }}>{amt < 0 ? '−' : ''}{formatMoney(Math.abs(amt))}</span>
            </div>
          ))}
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: `1px solid ${C.line}`, fontSize: '0.84rem', color: C.muted }}>
          <span>Tổng giờ làm</span><span>{fmtNum(c.totalWorkH || 0)} giờ</span>
        </div>
        {c.pendingH > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: `1px solid ${C.line}`, fontSize: '0.84rem', color: C.warn }}>
            <span>Giờ ngoài ca chờ chủ duyệt</span><span>{fmtNum(c.pendingH)} giờ (chưa tính)</span>
          </div>
        )}

        {group('➕ Cộng thêm')}
        {item('ot', 'Tăng ca', { has: c.otAmt > 0 || c.otHours > 0, value: `${fmtNum(c.otHours || 0)} giờ · +${formatMoney(c.otAmt)}`, tone: C.ok })}
        {item('bonus', 'Thưởng chuyên cần', { has: c.bonusAmt > 0, value: `+${formatMoney(c.bonusAmt)}`, tone: C.ok })}
        {item('claim', 'Hoàn tiền chi hộ', { has: c.claimAmt > 0, value: `+${formatMoney(c.claimAmt)}`, tone: C.ok,
          details: claims.filter(x => x.pay > 0).map(x => `${dayLabel(x.day)} · ${x.item} — +${formatMoney(x.pay)}`) })}

        {group('⚠️ Lỗi & khoản trừ')}
        {item('late', 'Đi trễ', { has: lateN > 0, tone: C.bad,
          value: `${lateN} lần${c.lateAmt > 0 ? ` · −${formatMoney(c.lateAmt)}` : ' · không trừ tiền'}`,
          details: [...(c.lateList || []).map(x => `${dayLabel(x.day)} · trễ ${durationText(x.minutes)} — −${formatMoney(x.amount)}`),
            ...(lateN > (c.lateList || []).length ? [`${lateN - (c.lateList || []).length} lần trễ còn lại không bị trừ tiền`] : [])] })}
        {item('early', 'Về sớm', { has: earlyList.length > 0, tone: C.bad, value: `${earlyList.length} lần · −${formatMoney(c.earlyAmt)}`,
          details: earlyList.map(x => `${dayLabel(x.day)} · về sớm ${durationText(x.minutes)} — −${formatMoney(x.amount)}`) })}
        {item('forgot', 'Quên ra ca', { has: forgot.length > 0, tone: C.bad, value: `${forgot.length} lần`,
          details: forgot.map(f => `${dayLabel(f.day)} · máy tự đóng ca${f.clock_out ? ` lúc ${hhmm(f.clock_out)}` : ''}`) })}
        {item('fines', 'Vi phạm / phạt', { has: fines.length > 0, tone: C.bad,
          value: `${fines.length} lỗi${fineSum > 0 ? ` · −${formatMoney(fineSum)}` : ''}${unpriced ? ` · ${unpriced} chờ định tiền` : ''}`,
          details: fines.map(f => `${dayLabel(f.date)} · ${f.reason || 'lỗi'}${f.note ? ` (${f.note})` : ''} — ${Number(f.amount) > 0 ? `−${formatMoney(f.amount)}` : f.waived ? 'miễn phạt' : 'chờ chủ định tiền'}`) })}
        {item('drink', 'Nước uống / bia', { has: drinks.length > 0 || c.drinkAmt > 0, tone: C.bad, value: `${drinks.length} lần · −${formatMoney(c.drinkAmt)}`,
          details: drinks.map(d => `${dayLabel(d.day)} · ${d.name} × ${d.qty} — −${formatMoney(d.amount)}`) })}
        {item('adv', 'Ứng lương', { has: c.advAmt > 0, tone: C.bad, value: `−${formatMoney(c.advAmt)}`,
          details: (advances || []).map(a => `${dayLabel(a.day)} — ${formatMoney(a.amount)}`) })}
        {item('abs', 'Nghỉ có đơn', { has: c.absDays > 0, tone: c.absAmt > 0 ? C.bad : C.muted,
          value: c.absAmt > 0 ? `${fmtNum(c.absDays)} ngày · −${formatMoney(c.absAmt)}` : `${fmtNum(c.absDays)} ngày (không tính công)` })}
        {item('cut', 'Tiền thừa chi hộ chưa trả', { has: c.claimCut > 0, tone: C.bad, value: `−${formatMoney(c.claimCut)}`,
          details: claims.filter(x => x.pay < 0).map(x => `${dayLabel(x.day)} · ${x.item} — −${formatMoney(-x.pay)}`) })}

        <div style={{ marginTop: 14, padding: '12px 14px', borderRadius: 12, background: '#f8fafc', fontSize: '0.86rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', color: C.ok }}><span>Tổng cộng thêm</span><span style={{ fontWeight: 700 }}>+{formatMoney(plus)}</span></div>
          <div style={{ display: 'flex', justifyContent: 'space-between', color: C.bad, marginTop: 4 }}><span>Tổng bị trừ</span><span style={{ fontWeight: 700 }}>−{formatMoney(minus)}</span></div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginTop: 8, paddingTop: 8, borderTop: '1px solid #e2e8f0' }}>
            <span style={{ fontWeight: 800 }}>{c.locked ? 'Thực lĩnh' : 'Thực lĩnh tạm tính'}</span>
            <span style={{ fontWeight: 800, fontSize: '1.25rem', color: c.net >= 0 ? C.ok : C.bad }}>{formatMoney(c.net)}</span>
          </div>
        </div>
        <button type="button" onClick={onClose} style={{ marginTop: 14, width: '100%', padding: '10px', borderRadius: 10, border: '1.5px solid #cbd5e1', background: 'white', fontWeight: 700, cursor: 'pointer' }}>Đóng</button>
      </div>
    </div>,
    document.body,
  );
}

function SpanNote({ start, end, label = 'Ca dài' }) {
  const span = shiftSpan(start, end);
  if (!span) return null;
  return <span style={{ fontSize: '0.78rem', fontWeight: 600, color: span.long ? '#dc2626' : '#475569' }}>
    {span.long ? '⚠ ' : ''}{label} {span.text}{span.long ? ' — kiểm tra lại giờ hết ca' : ''}
  </span>;
}
// Ô giờ 24 giờ (giờ 00–23, phút 5 phút một nấc) kèm chữ sáng / trưa / chiều / tối / nửa đêm.
const pad2 = n => String(n).padStart(2, '0');
function Time24({ value, onChange, step = 5 }) {
  const [h, m] = (validTime(value) ? value : '00:00').split(':');
  const minutes = [...new Set([...Array.from({ length: 60 / step }, (_, i) => pad2(i * step)), m])].sort();
  const box = { padding: '4px 6px', border: '1.5px solid #cbd5e1', borderRadius: 6, fontSize: '0.86rem', background: 'white', fontVariantNumeric: 'tabular-nums' };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap' }}>
      <select aria-label="Giờ" value={h} onChange={e => onChange(`${e.target.value}:${m}`)} style={box}>
        {Array.from({ length: 24 }, (_, i) => <option key={i} value={pad2(i)}>{pad2(i)}</option>)}
      </select>
      <strong>:</strong>
      <select aria-label="Phút" value={m} onChange={e => onChange(`${h}:${e.target.value}`)} style={box}>
        {minutes.map(x => <option key={x} value={x}>{x}</option>)}
      </select>
      <span style={{ fontSize: '0.76rem', color: '#64748b' }}>{partOfDay(value)}</span>
    </span>
  );
}
// Ngày + giờ 24h ('YYYY-MM-DDTHH:MM', giờ trên máy) cho ô sửa / thêm ca, thay ô datetime-local (có máy hiện SA/CH).
// Ô còn trống (ca chưa ra) mà chỉ chọn giờ thì lấy ngày `fallback` (ngày vào ca), không lấy hôm nay.
function DateTime24({ value, onChange, fallback }) {
  const [d, t] = String(value || '').split('T');
  return (
    <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
      <input type="date" value={d || ''} onChange={e => onChange(`${e.target.value}T${t || '00:00'}`)}
        style={{ padding: '4px 6px', border: '1.5px solid #cbd5e1', borderRadius: 6, fontSize: '0.82rem' }} />
      <Time24 value={t || '00:00'} step={1} onChange={v => onChange(`${d || fallback || vnToday()}T${v}`)} />
    </span>
  );
}
// Bảng vào sớm / vào trễ / ra dư / về sớm theo ngày (c.daily của computeSalary): mỗi dòng một người (xem một ngày)
// hoặc một ngày (xem cả tháng của một người). Trễ / về sớm kèm tiền bị trừ; tiền ngày đã gồm tăng ca (vào sớm + ra dư).
function DayTable({ rows, first }) {
  const t = m => (m ? durationText(m) : '—');
  const note = (text, color) => <div style={{ fontSize: '0.72rem', color }}>{text}</div>;
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="payroll-table" style={{ minWidth: 620 }}>
        <thead><tr><th>{first}</th><th>Vào → Ra</th><th>Vào sớm</th><th>Vào trễ</th><th>Ra dư</th><th>Về sớm</th><th>Tiền ngày</th></tr></thead>
        <tbody>
          {rows.map(({ key, label, d }) => (
            <tr key={key}>
              <td style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{label}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{d.holiday ? '🏖 Quán nghỉ (có lương)' : <>{d.in ? hhmm(d.in) : '—'} → {d.out ? hhmm(d.out) : 'chưa ra'}{d.closed ? ' 🏖' : ''}</>}</td>
              <td>{t(d.early)}</td>
              <td style={{ color: d.late ? '#c2410c' : undefined }}>{t(d.late)}{d.lateCut > 0 && note(`−${formatMoney(d.lateCut)}`, '#dc2626')}</td>
              <td>{t(d.stay)}</td>
              <td style={{ color: d.leftEarly ? '#c2410c' : undefined }}>{t(d.leftEarly)}{d.earlyCut > 0 && note(`−${formatMoney(d.earlyCut)}`, '#dc2626')}</td>
              <td style={{ whiteSpace: 'nowrap' }}>
                <strong>{formatMoney(d.pay)}</strong>
                {d.extraAmt > 0 && note(`gồm tăng ca +${formatMoney(d.extraAmt)}`, '#16a34a')}
                {d.pendingMin > 0 && note(`${durationText(d.pendingMin)} ngoài ca chờ duyệt`, '#b45309')}
              </td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan="7" style={{ textAlign: 'center', color: '#94a3b8' }}>Không có ai chấm công</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
// Ảnh nút chấm công trên máy quầy: cắt vuông giữa ảnh, thu còn 160×160 JPEG (vài chục KB) trước khi gửi.
function shrinkPhoto(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const side = Math.min(img.width, img.height), canvas = document.createElement('canvas');
      canvas.width = canvas.height = 160;
      canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 160, 160);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Không đọc được ảnh này.')); };
    img.src = url;
  });
}
const typedMoney = v => { const raw = String(v ?? '').replace(/\./g, '').replace(/\D/g, ''); return raw ? Number(raw).toLocaleString('vi-VN') : ''; };
const shownMoney = n => (Number(n) > 0 ? Number(n).toLocaleString('vi-VN') : '');
// Cài đặt → chấm công: tên máy gọn từ user agent, giờ ngắn của lượt quét, chữ cảnh báo, màu nhãn vai trò.
const shortUa = ua => /iPhone/.test(ua || '') ? 'iPhone' : /iPad/.test(ua || '') ? 'iPad' : /Android/.test(ua || '') ? (String(ua).match(/;\s*([^;)]+?)\s+Build/)?.[1] || 'Android') : 'Máy khác';
const scanWhen = ts => ts ? new Date(ts).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }) : '—';
const SCAN_WARN = { other_network: 'không dùng wifi quán', unknown_device: 'máy lạ', shared_device: 'máy của người khác', admin_no_qr: 'admin chấm không quét mã', no_face: 'chưa có mặt mẫu' };
const roleStyleOf = role => (role === 'admin' ? { background: '#fef9c3', color: '#92400e' } : role === 'manager' ? { background: '#f5f3ff', color: '#6d28d9' } : { background: '#e0f2fe', color: '#0369a1' });
const smallBtn = { fontSize: '0.75rem', padding: '4px 10px', borderRadius: 6, cursor: 'pointer', border: '1px solid #e2e8f0', background: '#f8fafc', fontWeight: 700, whiteSpace: 'nowrap' };
const moneyBox = { width: 110, padding: '4px 8px', border: '1.5px solid #cbd5e1', borderRadius: 6, fontSize: '0.82rem' };

// Thưởng chuyên cần (Bảng lương): điều kiện + mức gợi ý (sửa được); người đủ điều kiện — chủ tự điền tiền rồi
// duyệt, chỉ khi đã hết tháng; người đã duyệt (bỏ được); người chưa đủ kèm lý do (vẫn thưởng được).
function BonusBox({ year, month, people, settings, monthOver, onAction, onSettings }) {
  const [amounts, setAmounts] = useState({});
  const [extra, setExtra] = useState({});
  const s = settings || { bonus_amount: 0, bonus_min_days: 22 };
  const suggested = shownMoney(s.bonus_amount);
  const approved = people.filter(p => p.approved);
  const eligible = people.filter(p => !p.approved && p.check.eligible);
  const others = people.filter(p => !p.approved && !p.check.eligible);
  const unused = !s.bonus_amount && !approved.length;
  const amountOf = p => amounts[p.s.id] ?? suggested;
  const approve = p => (amountOf(p) ? onAction('decide_bonus', { staff_id: p.s.id, year, month, amount: amountOf(p) }) : alert('Nhập số tiền thưởng.'));
  const amountInput = p => <input style={moneyBox} inputMode="numeric" placeholder="Số tiền" value={amountOf(p)} onChange={e => setAmounts(a => ({ ...a, [p.s.id]: typedMoney(e.target.value) }))} />;
  // Gọn một dòng (tên + tình trạng), bấm để mở; tự mở khi hết tháng mà còn người chờ duyệt thưởng.
  const needsAction = monthOver && eligible.length > 0;
  const [open, setOpen] = useState(needsAction);
  const status = unused ? 'chưa đặt mức thưởng'
    : [needsAction ? `${eligible.length} người chờ duyệt` : !monthOver ? (eligible.length ? `đang giữ được: ${eligible.length} người` : 'chưa ai giữ được') : '',
      approved.length ? `đã thưởng ${approved.length} người` : ''].filter(Boolean).join(' · ');
  return (
    <div className="bonus-box" style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 12, padding: '10px 14px', margin: '0 0 12px', fontSize: '0.84rem', color: '#334155', lineHeight: 1.7 }}>
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', border: 0, background: 'none', padding: 0, font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer' }}>
        <span style={{ fontWeight: 800 }}>⭐ Thưởng chuyên cần {month}/{year}</span>
        <span style={{ flex: 1, minWidth: 0, fontSize: '0.78rem', color: needsAction ? '#b45309' : '#64748b', fontWeight: needsAction ? 700 : 500 }}>{status}</span>
        <span style={{ color: '#b45309', fontSize: '0.8rem' }}>{open ? '▴' : '▾'}</span>
      </button>
      {open && <>
      <div>
        Điều kiện: cả tháng <strong>không đi trễ</strong>, <strong>không quên ra ca</strong>, đủ <strong>{fmtNum(s.bonus_min_days)} ngày công</strong>.
        {' '}{s.bonus_amount ? <>Mức gợi ý <strong>{formatMoney(s.bonus_amount)}</strong>, sửa được từng người.</> : 'Chưa đặt mức thưởng gợi ý.'}
        {' '}<button style={smallBtn} onClick={onSettings}>{unused ? 'Đặt mức thưởng ở Cài đặt' : 'Sửa ở Cài đặt'}</button>
      </div>
      {!unused && (
        <>
          {!monthOver && (eligible.length
            ? <div>⏳ Hết tháng mới duyệt được. Đang giữ được: <strong>{eligible.map(p => p.s.full_name).join(', ')}</strong>.</div>
            : <div style={{ color: '#64748b' }}>⏳ Hết tháng mới duyệt được. Chưa ai giữ được điều kiện tới hôm nay.</div>)}
          {monthOver && eligible.map(p => (
            <div key={p.s.id} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 }}>
              <span style={{ minWidth: 120, fontWeight: 700 }}>✅ {p.s.full_name}</span>
              <span style={{ color: '#64748b' }}>{fmtNum(p.c.workUnits)} ngày công</span>
              {amountInput(p)}
              <button style={{ ...smallBtn, background: '#16a34a', borderColor: '#16a34a', color: 'white' }} onClick={() => approve(p)}>Duyệt thưởng</button>
            </div>
          ))}
          {approved.map(p => (
            <div key={p.s.id} style={{ marginTop: 4 }}>
              🎁 <strong>{p.s.full_name}</strong>: +{formatMoney(p.approved.amount)}{p.approved.decided_by ? ` (${p.approved.decided_by} duyệt)` : ''}
              {' '}<button style={smallBtn} onClick={() => onAction('remove_bonus', { staff_id: p.s.id, year, month }, `Bỏ thưởng chuyên cần của ${p.s.full_name}?`)}>Bỏ</button>
            </div>
          ))}
          {others.length > 0 && (
            <div style={{ marginTop: 4, color: '#64748b' }}>
              Chưa đủ điều kiện: {others.map((p, i) => (
                <React.Fragment key={p.s.id}>
                  {i > 0 && ' · '}{p.s.full_name} ({p.check.reasons.join(', ')})
                  {monthOver && (extra[p.s.id]
                    ? <> {amountInput(p)} <button style={smallBtn} onClick={() => approve(p)}>Thưởng</button></>
                    : <> <button style={{ ...smallBtn, padding: '1px 6px', fontWeight: 600 }} onClick={() => setExtra(x => ({ ...x, [p.s.id]: true }))}>vẫn thưởng</button></>)}
                </React.Fragment>
              ))}
            </div>
          )}
        </>
      )}
      </>}
    </div>
  );
}

// Gợi ý phạt từ chấm công trong tháng (trễ quá 30 phút, quên ra ca): chủ điền tiền rồi Phạt, hoặc Bỏ qua.
function FineHints({ hints, nameOf, rules, reviews, onAction }) {
  const [amounts, setAmounts] = useState({});
  const ruleOf = kind => rules.find(r => r.kind === kind);
  const keyOf = h => `${h.attendance_id}:${h.kind}`;
  // Giờ ra là giờ đang ghi: máy tự ghi khi quên ra ca, hoặc giờ đã được duyệt sửa.
  const what = h => (h.kind === 'late' ? `trễ ${durationText(h.minutes)}` : `quên bấm ra ca${h.clock_out ? ` (giờ ra đang ghi ${hhmm(h.clock_out)})` : ''}`);
  const skipped = reviews.filter(r => r.status === 'skipped');
  return (
    <div className="payroll-form" style={{ background: '#fff7ed', border: '1px solid #fed7aa' }}>
      <h3>🔔 Máy gợi ý phạt ({hints.length})</h3>
      <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '0 0 8px' }}>Từ chấm công: đi trễ quá {LATE_FINE_MINUTES} phút, quên bấm ra ca. Máy không tự trừ tiền — bạn điền số tiền rồi bấm Phạt, hoặc Bỏ qua.</p>
      {hints.length === 0 && <div style={{ fontSize: '0.82rem', color: '#64748b' }}>Không có gợi ý nào chưa xử lý.</div>}
      {hints.map(h => {
        const rule = ruleOf(h.kind), amount = amounts[keyOf(h)] ?? shownMoney(rule?.amount);
        const reason = `${rule?.name || (h.kind === 'late' ? 'Đi trễ' : 'Quên bấm ra ca')} (${ddmm(h.day)}${h.kind === 'late' ? `, trễ ${durationText(h.minutes)}` : ''})`;
        return (
          <div key={keyOf(h)} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', padding: '6px 0', borderTop: '1px solid #fde7d3', fontSize: '0.84rem' }}>
            <span style={{ fontWeight: 700, minWidth: 100 }}>{nameOf(h.staff_id)}</span>
            <span style={{ color: '#64748b', minWidth: 42 }}>{ddmm(h.day)}</span>
            <span style={{ flex: 1, minWidth: 150 }}>{what(h)}</span>
            <input style={moneyBox} inputMode="numeric" placeholder="Số tiền" value={amount} onChange={e => setAmounts(a => ({ ...a, [keyOf(h)]: typedMoney(e.target.value) }))} />
            <button style={{ ...smallBtn, background: '#dc2626', borderColor: '#dc2626', color: 'white' }}
              onClick={() => (amount ? onAction('decide_fine', { attendance_id: h.attendance_id, kind: h.kind, status: 'fined', amount, reason }) : alert('Nhập số tiền phạt.'))}>Phạt</button>
            <button style={smallBtn} onClick={() => onAction('decide_fine', { attendance_id: h.attendance_id, kind: h.kind, status: 'skipped' })}>Bỏ qua</button>
          </div>
        );
      })}
      {skipped.length > 0 && (
        <details style={{ marginTop: 8, fontSize: '0.8rem', color: '#64748b' }}>
          <summary style={{ cursor: 'pointer' }}>Đã bỏ qua ({skipped.length})</summary>
          {skipped.map(r => (
            <div key={`${r.attendance_id}:${r.kind}`} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '3px 0' }}>
              <span>{nameOf(r.staff_id)} · {ddmm(r.work_day)} · {r.kind === 'late' ? 'đi trễ' : 'quên ra ca'}{r.decided_by ? ` (${r.decided_by} bỏ qua)` : ''}</span>
              <button style={{ ...smallBtn, padding: '1px 8px', fontWeight: 600 }} onClick={() => onAction('reopen_fine', { attendance_id: r.attendance_id, kind: r.kind })}>Xem lại</button>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

// ── Cài đặt: các mảnh giao diện dùng chung (ưu tiên điện thoại: nút to, ít chữ, giải thích ẩn sau dấu ?) ──
// Nút "?": chữ giải thích ẩn đi, bấm mới hiện ngay bên dưới; bấm lại (hoặc bấm vào khung chữ) để đóng.
const HintBtn = ({ open, onClick, label = 'Xem giải thích' }) => (
  <button type="button" className={`ps-hint ${open ? 'on' : ''}`} aria-label={label} aria-expanded={open} onClick={onClick}>?</button>
);
function Hint({ children, label }) {
  const [open, setOpen] = useState(false);
  return <>
    <HintBtn open={open} label={label} onClick={() => setOpen(o => !o)} />
    {open && <div className="ps-hint-box" role="note" onClick={() => setOpen(false)}>{children}</div>}
  </>;
}
// Công tắc bật / tắt.
function Switch({ on, onChange, label, disabled = false }) {
  return (
    <button type="button" role="switch" aria-checked={!!on} aria-label={label} disabled={disabled} className={`ps-sw ${on ? 'on' : ''}`} onClick={() => onChange(!on)}>
      <span />
    </button>
  );
}
// Chọn một trong vài lựa chọn: các nút liền nhau, nút đang chọn nổi lên.
function Seg({ value, options, onChange, label }) {
  return (
    <div className="ps-seg" role="radiogroup" aria-label={label}>
      {options.map(([v, t]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>{t}</button>
      ))}
    </div>
  );
}
// Một dòng cài đặt: tên (+ dòng nhỏ) bên trái, nút / ô bên phải; hint = nút ? dính ngay sau tên, bấm thì giải thích hiện cả bề ngang
// dưới dòng. stack = ô xuống hàng riêng (ô rộng). Màn hẹp: tên tự xuống dòng, nút / ô giữ bên phải.
function SetRow({ label, sub, hint, children, stack = false }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`ps-row ${stack ? 'stack' : ''}`}>
      <div className="ps-row-label">
        <span className="ps-row-t">{label}{hint ? <HintBtn open={open} onClick={() => setOpen(o => !o)} /> : null}</span>
        {sub ? <small>{sub}</small> : null}
      </div>
      <div className="ps-row-ctl">{children}</div>
      {hint && open ? <div className="ps-hint-box" role="note" onClick={() => setOpen(false)}>{hint}</div> : null}
    </div>
  );
}

// Cài đặt → Cài chung cả quán → Thưởng chuyên cần: mức thưởng gợi ý + số ngày công tối thiểu. Duyệt thưởng hằng tháng ở Bảng lương.
function BonusSettings({ settings, onAction }) {
  const s = settings || { bonus_amount: 0, bonus_min_days: 22 };
  const saved = { bonus_amount: shownMoney(s.bonus_amount), bonus_min_days: fmtNum(s.bonus_min_days) };
  const [edit, setEdit] = useState(null);
  const v = edit || saved;
  const changed = !!edit && (edit.bonus_amount !== saved.bonus_amount || String(edit.bonus_min_days) !== saved.bonus_min_days);
  return <>
    <SetRow label="Mức thưởng gợi ý" sub={s.bonus_amount ? 'sửa được từng người lúc duyệt' : 'để trống = chưa dùng thưởng'}>
      <input className="money" inputMode="numeric" placeholder="Chưa đặt" value={v.bonus_amount} onChange={e => setEdit({ ...v, bonus_amount: typedMoney(e.target.value) })} />
      <span className="unit">đ</span>
    </SetRow>
    <SetRow label="Đủ ít nhất" sub="ngày công trong tháng">
      <input className="num" inputMode="decimal" value={v.bonus_min_days} onChange={e => setEdit({ ...v, bonus_min_days: e.target.value })} />
      <span className="unit">ngày</span>
    </SetRow>
    {changed && (
      <div className="ps-save">
        <span>Chưa lưu</span>
        <button style={smallBtn} onClick={() => setEdit(null)}>Huỷ</button>
        <button className="btn-primary" onClick={async () => { if (await onAction('save_bonus_settings', { bonus_amount: edit.bonus_amount || '0', bonus_min_days: edit.bonus_min_days })) setEdit(null); }}>Lưu</button>
      </div>
    )}
  </>;
}

// Danh sách lỗi có sẵn: tên + tiền phạt gợi ý (trống = điền mỗi lần), ẩn / hiện. 🤖 = lỗi máy tự gợi ý từ chấm công.
// Ở Cài đặt → Cài chung cả quán (tab Vi phạm chỉ còn nút mở tới đây). Mỗi lỗi một dòng: tên | tiền | Lưu / Ẩn.
function FineRules({ rules, onAction }) {
  const [edits, setEdits] = useState({});
  const [draft, setDraft] = useState({ name: '', amount: '' });
  const valueOf = r => edits[r.id] || { name: r.name, amount: shownMoney(r.amount) };
  const change = (r, patch) => setEdits(e => ({ ...e, [r.id]: { ...valueOf(r), ...patch } }));
  const save = async (r, active = r.active) => {
    const v = valueOf(r);
    if (await onAction('save_fine_rule', { id: r.id, name: v.name, amount: v.amount, active })) setEdits(e => { const next = { ...e }; delete next[r.id]; return next; });
  };
  return (
    <div className="ps-fine-list">
      {rules.map(r => {
        const v = valueOf(r);
        return (
          <div key={r.id} className={`ps-fine-row ${r.active ? '' : 'off'}`}>
            <input className="ps-fine-name" value={v.name} aria-label="Tên lỗi" onChange={e => change(r, { name: e.target.value })} />
            <input className="ps-fine-amt" value={v.amount} placeholder="Tiền phạt" inputMode="numeric" aria-label="Tiền phạt" onChange={e => change(r, { amount: typedMoney(e.target.value) })} />
            <div className="ps-fine-act">
              {r.kind && <span title="Máy tự gợi ý từ chấm công">🤖</span>}
              {edits[r.id] && <button style={{ ...smallBtn, background: '#111827', borderColor: '#111827', color: 'white' }} onClick={() => save(r)}>Lưu</button>}
              <button style={smallBtn} onClick={() => save(r, !r.active)}>{r.active ? 'Ẩn' : 'Hiện'}</button>
            </div>
          </div>
        );
      })}
      <div className="ps-fine-row add">
        <input className="ps-fine-name" value={draft.name} placeholder="Thêm lỗi mới…" onChange={e => setDraft(d => ({ ...d, name: e.target.value }))} />
        <input className="ps-fine-amt" value={draft.amount} placeholder="Tiền phạt" inputMode="numeric" onChange={e => setDraft(d => ({ ...d, amount: typedMoney(e.target.value) }))} />
        <div className="ps-fine-act">
          <button style={{ ...smallBtn, background: '#111827', borderColor: '#111827', color: 'white' }}
            onClick={async () => { if (draft.name.trim() && await onAction('save_fine_rule', { name: draft.name, amount: draft.amount })) setDraft({ name: '', amount: '' }); }}>Thêm</button>
        </div>
      </div>
    </div>
  );
}

// Ở từng dòng bảng lương: kết toán người nghỉ việc trong tháng, đánh dấu đã trả lương khi đã chốt.
// Nút của từng người: chốt lương riêng người đó (Kết toán với người nghỉ việc), mở chốt riêng (khi chưa đánh dấu đã trả), đánh dấu đã trả.
function PayActions({ s, c, left, onClose, onReopen, onPaid, onRange, compact, canClose, monthOver }) {
  if (!left && !c.locked && !canClose) return null;
  const btn = { fontSize: '0.75rem', padding: '3px 10px', borderRadius: 6, cursor: 'pointer', whiteSpace: 'nowrap', border: '1px solid #e2e8f0', background: '#f8fafc' };
  const paidDay = c.paid_at ? ddmm(new Date(Date.parse(c.paid_at) + 7 * 3600000).toISOString().slice(0, 10)) : null;
  return (
    <div style={compact
      ? { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4, alignItems: 'flex-start' }
      : { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', padding: '8px 12px', borderTop: '1px solid #f1f5f9', fontSize: '0.8rem' }}>
      {left && <span style={{ color: '#9a3412', fontWeight: 600, fontSize: '0.75rem' }}>🚪 Nghỉ việc, làm đến {ddmm(left.last_day)}</span>}
      {canClose && onRange && (
        <button style={{ ...btn, background: '#eff6ff', borderColor: '#bfdbfe', color: '#1d4ed8', fontWeight: 700 }} onClick={() => onRange(s)}>💵 Trả lương theo ngày</button>
      )}
      {/* Chốt cả tháng của người này: khi hết tháng (giữa tháng trả theo ngày chọn), người nghỉ việc thì kết toán lúc nào cũng được. */}
      {!c.locked && (left || monthOver) && (
        <button style={{ ...btn, background: '#fff7ed', borderColor: '#fed7aa', color: '#9a3412', fontWeight: 700 }} onClick={() => onClose(s.id, s.full_name)}>🔒 {left ? 'Kết toán' : 'Chốt lương tháng'}</button>
      )}
      {c.locked && !c.paid_at && onReopen && (
        <button style={{ ...btn, color: '#475569' }} title="Mở chốt riêng người này: lương tính lại theo chấm công hiện tại" onClick={() => onReopen(s.id, s.full_name)}>🔓 Mở chốt</button>
      )}
      {c.locked && paidDay && (c.received_at
        ? <span style={{ fontSize: '0.74rem', color: '#15803d', fontWeight: 700 }}>🤝 NV đã xác nhận nhận {whenText(c.received_at)}</span>
        : <span style={{ fontSize: '0.74rem', color: '#b45309' }}>⏳ chờ NV bấm &quot;Tôi đã nhận&quot;</span>)}
      {/* Tháng đã chốt có khoản phạt: nhân viên nhận thông báo "lương tháng đã chốt: N lỗi, trừ X" ở mục Thông báo lỗi. */}
      {c.locked && c.vioAmt > 0 && (c.fines_seen_at
        ? <span style={{ fontSize: '0.74rem', color: '#15803d', fontWeight: 700 }}>👁 NV đã xem thông báo phạt {whenText(c.fines_seen_at)}</span>
        : <span style={{ fontSize: '0.74rem', color: '#b45309' }}>⏳ NV chưa xem thông báo phạt</span>)}
      {c.locked && (paidDay
        ? <button style={{ ...btn, background: '#dcfce7', borderColor: '#bbf7d0', color: '#15803d', fontWeight: 700 }} title={c.received_at ? 'Nhân viên đã xác nhận nhận lương' : 'Bấm để bỏ đánh dấu'}
          disabled={!!c.received_at} onClick={() => onPaid(s.id, false)}>✅ Đã trả {paidDay}</button>
        : <button style={{ ...btn, color: '#1d4ed8', fontWeight: 700 }} onClick={() => onPaid(s.id, true)}>💵 Đánh dấu đã trả</button>)}
    </div>
  );
}


// Trả lương theo ngày chọn (mọi người): chọn từ ngày → đến ngày, máy chủ tính số phải trả cho đúng các ngày đó (ngày đã trả không trả
// lại, ứng / phạt / thưởng / chi hộ chưa tính thì tính một lần), bấm "Đã trả lương" là lưu. Bấm lúc nào cũng được.
function RangeSheet({ staff, defaultFrom, defaultTo, today, onClose, onDone }) {
  const [from, setFrom] = useState(defaultFrom);
  const [to, setTo] = useState(defaultTo);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let off = false;
    setData(null); setErr('');
    const t = setTimeout(async () => {
      try {
        const r = await fetch(`/api/admin/workforce?range=1&staff_id=${staff.id}&from=${from}&to=${to}`, { cache: 'no-store' });
        const j = await r.json().catch(() => ({}));
        if (!off) { if (r.ok) setData(j); else setErr(j.error || 'Không tính được, thử lại.'); }
      } catch { if (!off) setErr('Không kết nối được máy chủ.'); }
    }, 250);
    return () => { off = true; clearTimeout(t); };
  }, [staff.id, from, to, reload]);
  const sum = xs => (xs || []).reduce((a, x) => a + x.amount, 0);
  const line = { display: 'flex', justifyContent: 'space-between', gap: 8, padding: '3px 0' };
  const box = { padding: '6px 8px', border: '1.5px solid #cbd5e1', borderRadius: 8, fontSize: '0.88rem', background: 'white' };
  const work = data ? data.days.filter(x => x.due !== 0) : [];
  const empty = data && !work.length && !data.advances.length && !data.fines.length && !data.bonuses.length && !(data.claims || []).length && !(data.drinks || []).length;
  const pay = async () => {
    if (!data || busy) return;
    if (!confirm(`Đã trả lương cho ${staff.full_name} ${formatMoney(data.amount)} (từ ${ddmm(from)} tới hết ${ddmm(to)})?`)) return;
    setBusy(true);
    try { await workforce('pay_range', { staff_id: staff.id, from_day: from, to_day: to, amount: data.amount }); onDone(); onClose(); }
    catch (e) { setErr(e.message); setReload(x => x + 1); }
    finally { setBusy(false); }
  };
  const undo = async p => {
    if (!confirm(`Bỏ lần trả ${formatMoney(p.amount)} (${ddmm(String(p.from_day))} – ${ddmm(String(p.to_day))}) của ${staff.full_name}?`)) return;
    try { await workforce('undo_payout', { id: p.id }); onDone(); setReload(x => x + 1); } catch (e) { setErr(e.message); }
  };
  return (
    <div role="dialog" aria-label="Trả lương theo ngày" onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}>
      <div style={{ background: 'white', width: '100%', maxWidth: 480, maxHeight: 'calc(100vh - 24px)', overflowY: 'auto', borderRadius: 16, padding: '16px 16px 20px', fontSize: '0.88rem', color: '#334155', boxShadow: '0 12px 32px rgba(15,23,42,0.25)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 }}>
          <strong style={{ fontSize: '1rem', color: '#0f172a' }}>💵 Trả lương theo ngày · {staff.full_name}</strong>
          <button onClick={onClose} aria-label="Đóng" style={{ border: 'none', background: '#f1f5f9', borderRadius: 8, padding: '4px 10px', cursor: 'pointer', fontSize: '1rem' }}>✕</button>
        </div>
        <div style={{ fontSize: '0.78rem', color: '#64748b', marginBottom: 10 }}>Chọn ngày cần trả: máy tính đúng các ngày đó, bấm lúc nào cũng được. Ngày đã trả rồi không tính lại.</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: '0.75rem', color: '#64748b' }}>Từ ngày
            <input type="date" style={box} value={from} max={today} onChange={e => e.target.value && setFrom(e.target.value)} /></label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: '0.75rem', color: '#64748b' }}>Đến hết ngày
            <input type="date" style={box} value={to} min={from} max={today} onChange={e => e.target.value && setTo(e.target.value)} /></label>
        </div>
        {err && <div style={{ color: '#dc2626', fontSize: '0.82rem', marginBottom: 8 }}>⚠ {err}</div>}
        {!data && !err && <div style={{ color: '#94a3b8' }}>Đang tính…</div>}
        {data && (
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, padding: '8px 12px' }}>
            {work.length > 0
              ? <div style={line}><span>{work.length} ngày ({work.map(x => x.day.slice(8, 10)).join(', ')}/{to.slice(5, 7)})</span><b>{formatMoney(sum(work.map(x => ({ amount: x.due }))))}</b></div>
              : <div style={{ ...line, color: '#64748b' }}><span>Không có ngày công chưa trả trong khoảng này</span></div>}
            {data.advances.length > 0 && <div style={{ ...line, color: '#dc2626' }}><span>Trừ ứng lương</span><b>−{formatMoney(sum(data.advances))}</b></div>}
            {data.fines.length > 0 && <div style={{ ...line, color: '#dc2626' }}><span>Trừ phạt</span><b>−{formatMoney(sum(data.fines))}</b></div>}
            {data.bonuses.length > 0 && <div style={{ ...line, color: '#16a34a' }}><span>Thưởng chuyên cần</span><b>+{formatMoney(sum(data.bonuses))}</b></div>}
            {(data.claims || []).length > 0 && <div style={{ ...line, color: sum(data.claims) < 0 ? '#dc2626' : '#16a34a' }}><span>Chi hộ</span><b>{sum(data.claims) < 0 ? '−' : '+'}{formatMoney(Math.abs(sum(data.claims)))}</b></div>}
            {(data.drinks || []).length > 0 && <div style={{ ...line, color: sum(data.drinks) < 0 ? '#16a34a' : '#dc2626' }}><span>{sum(data.drinks) < 0 ? 'Trả lại nước uống đã xoá' : 'Trừ nước uống'}</span><b>{sum(data.drinks) < 0 ? '+' : '−'}{formatMoney(Math.abs(sum(data.drinks)))}</b></div>}
            <div style={{ ...line, borderTop: '1px dashed #cbd5e1', marginTop: 4, paddingTop: 6, fontSize: '0.98rem' }}>
              <strong>Cần trả</strong><strong style={{ color: data.amount < 0 ? '#dc2626' : '#15803d' }}>{formatMoney(data.amount)}</strong>
            </div>
          </div>
        )}
        {data?.openDay && <div style={{ color: '#b45309', fontSize: '0.78rem', marginTop: 6 }}>⏳ Ngày {ddmm(data.openDay)} chưa ra ca nên chưa tính hết tiền ngày đó; phần còn lại tự vào lần trả sau.</div>}
        {data && (empty
          ? <div style={{ color: '#64748b', fontSize: '0.82rem', marginTop: 8 }}>Khoảng này chưa có gì để trả (hoặc đã trả hết rồi).</div>
          : data.amount < 0
            ? <div style={{ color: '#dc2626', fontSize: '0.82rem', marginTop: 8 }}>Tiền ứng / phạt nhiều hơn tiền công nên chưa phải trả.</div>
            : <button className="btn-primary" disabled={busy} style={{ marginTop: 10, width: '100%' }} onClick={pay}>{busy ? 'Đang lưu…' : `✅ Đã trả lương ${formatMoney(data.amount)} (${ddmm(from)} → ${ddmm(to)})`}</button>)}
        {data?.payouts?.length > 0 && (
          <div style={{ marginTop: 14 }}>
            <div style={{ fontWeight: 700, fontSize: '0.8rem', color: '#64748b', marginBottom: 4 }}>Các lần đã trả</div>
            {data.payouts.map((p, i) => (
              <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '5px 0', borderTop: '1px solid #f1f5f9', fontSize: '0.8rem' }}>
                <span>{ddmm(String(p.from_day))} → {ddmm(String(p.to_day))} · <b>{formatMoney(p.amount)}</b>{p.received_at ? ' · 🤝 NV đã nhận' : ''}</span>
                {i === 0 && !p.received_at && <button onClick={() => undo(p)} style={{ fontSize: '0.74rem', padding: '2px 8px', background: 'white', border: '1px solid #e2e8f0', borderRadius: 6, color: '#64748b', cursor: 'pointer' }}>Bỏ lần trả này</button>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Số ngày của kỳ trả lương có sẵn để chọn ở Cài đặt → tên người → Lương (trả lương: nút "💵 Trả lương theo ngày" ở từng người).
const CYCLE_PRESETS = [5, 7, 10, 15];

// Mục Đơn từ của nhân viên: mỗi loại một ô, bấm để mở đúng phần điền.
const FORM_TILES = [
  ['fine', '⚠️', 'Tự ghi lỗi', 'Làm vỡ ly, ghi sai món…'],
  ['claim', '🧾', 'Chi hộ quán', 'Xăng, đá… lấy lại tiền'],
  ['drink', '🍺', 'Uống nước / bia', 'Tự ghi, trừ vào lương'],
  ['advance', '💵', 'Ứng lương', 'Xin ứng trước tiền lương'],
  ['absent', '🏖', 'Báo nghỉ', 'Xin nghỉ ngày nào'],
  ['peer', '🚩', 'Báo lỗi người khác', 'Thấy bạn làm sai thì báo chủ'],
];

// staffSection 'forms': trang Đơn từ (/admin/payroll/don) — nhân viên / quản lý chỉ thấy phần gửi đơn.
// Loại đơn ở tab Yêu cầu (chủ): biểu tượng, tên đầy đủ trên thẻ, tên ngắn trên nút lọc / dòng đã xử lý.
const REQ_KINDS = {
  advance: { icon: '💵', label: 'Ứng lương', short: 'Ứng lương' },
  absent: { icon: '🏖', label: 'Báo nghỉ', short: 'Báo nghỉ' },
  claim: { icon: '🧾', label: 'Chi hộ quán', short: 'Chi hộ' },
  peer: { icon: '🚩', label: 'Bị báo lỗi', short: 'Báo lỗi' },
  fix: { icon: '✏️', label: 'Xin sửa giờ', short: 'Sửa giờ' },
  extra: { icon: '⏱', label: 'Giờ ngoài ca', short: 'Ngoài ca' },
  face: { icon: '🙂', label: 'Sai mặt 3 lần', short: 'Sai mặt' },
};

export default function PayrollPage({ staffSection = null } = {}) {
  const formsView = staffSection === 'forms';
  const [activeTab, setActiveTab] = useState('salary');
  // Tab Cài đặt: đang mở gì — 'shop' (cài chung cả quán), 'new' (thêm nhân viên), mã một nhân viên, hoặc null (chỉ danh sách).
  const [staffSel, setStaffSel] = useState(null);
  // Bảng lương: bấm một ô (Vào sớm, Vào trễ, Ra dư, Về sớm, Ứng lương, Nghỉ, Vi phạm) của một người để xem từng ngày / từng khoản
  // ngay dưới dòng đó. { id: staffId, kind } — mỗi lần mở một ô.
  const [detail, setDetail] = useState(null);
  const [staffList, setStaffList] = useState([]);
  const [configs, setConfigs] = useState({});
  const [requests, setRequests] = useState([]);
  const [violations, setViolations] = useState([]);
  const [attendanceRows, setAttendance] = useState([]);
  const [selMonth, setSelMonth] = useState(now.getMonth() + 1);
  const [selYear, setSelYear] = useState(now.getFullYear());
  const [loading, setLoading] = useState(false);
  const [hasSynced, setHasSynced] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  const router = useRouter();

  // Read current user from localStorage (set by admin layout)
  useEffect(() => {
    try {
      const saved = localStorage.getItem('staffUser');
      if (saved) {
        const u = JSON.parse(saved);
        setCurrentUser(u);
        if (u.role !== 'admin') fetchStaffData(u.id);
      }
    } catch {}
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Quét mã chấm công ngay trong app (nút ở đây hoặc trên thanh menu): xong thì tải lại giờ công hôm nay.
  const [scanOpen, setScanOpen] = useState(false);
  useEffect(() => {
    const refresh = () => { if (currentUser && currentUser.role !== 'admin') fetchStaffData(currentUser.id); };
    window.addEventListener('staff-clocked', refresh);
    return () => window.removeEventListener('staff-clocked', refresh);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser]);

  // Staff self-service state
  const [todaySessions, setTodaySessions]  = useState([]);
  const [empReqs,        setEmpReqs]        = useState([]);
  const [showAdvForm,    setShowAdvForm]    = useState(false);
  const [showAbsForm,    setShowAbsForm]    = useState(false);
  const [advForm,        setAdvForm]        = useState({ amount: '', reason: '' });
  const [absForm,        setAbsForm]        = useState({ from: '', to: '', reason: '' });
  const [myAllSessions,  setMyAllSessions]  = useState([]); // current month, for history

  const [myOpen,     setMyOpen]     = useState(null); // ca đang mở (có thể từ hôm qua, làm qua 12h đêm)
  const [myFixes,    setMyFixes]    = useState([]);
  const [myAuto,     setMyAuto]     = useState([]); // ca máy tự đóng vì quên ra ca
  const [mySummary,  setMySummary]  = useState(false); // 📋 Tổng kết lương của tôi đang mở
  const [fixForm,    setFixForm]    = useState(null); // { attendance_id, clock_in, clock_out, reason }
  const [myRules,    setMyRules]    = useState(null); // giờ làm + ca của mình
  const [myReviews,  setMyReviews]  = useState([]);   // chủ đã cho / không cho tính giờ ngoài ca
  const [myLeaveDays, setMyLeaveDays] = useState([]); // ngày nghỉ của các đơn báo nghỉ
  const [mySalary,   setMySalary]   = useState(null); // lương tạm tính tháng này (máy chủ tính)
  const [myFines,    setMyFines]    = useState([]);   // tiền phạt tháng này kèm lý do (self: tự ghi, peer: bị báo, note: ghi thêm)
  // Thông báo lỗi chưa bấm "Tôi đã xem" (lối nhanh sang mục 🔔 Thông báo lỗi). null = chưa có mục này (web chưa cập nhật).
  const [myNoticesUnseen, setMyNoticesUnseen] = useState(null);
  // Tự ghi lỗi của mình: danh sách lỗi chủ đặt (tiền có sẵn), ô đang điền.
  const [myFineRules, setMyFineRules] = useState([]);
  // Lương chủ quán đã đánh dấu trả cho mình: bấm "Tôi đã nhận" (không đổi lại được).
  const [myPayments, setMyPayments] = useState([]);
  const [selfFine, setSelfFine] = useState({ rule_id: '', reason: '', note: '' });
  const [showSelfFine, setShowSelfFine] = useState(false);
  // Khoản chi hộ quán của mình (máy chủ đọc): ready false = web chưa cài bảng, ẩn phần này.
  const [myClaims, setMyClaims] = useState({ ready: false, list: [] });
  // Nước / bia tự ghi, trừ vào lương: uống gì, mấy chai, giá 1 chai (tự ghi), ngày uống.
  const [myDrinks, setMyDrinks] = useState({ ready: false, list: [] });
  const emptyDrink = () => ({ name: '', qty: 1, price: '', date: vnToday() });
  const [drinkForm, setDrinkForm] = useState(emptyDrink);
  const emptyClaim = () => ({ item: '', amount: '', spent_on: vnToday(), note: '', payout: '', given: false, given_amount: '' });
  const [claimForm, setClaimForm] = useState(emptyClaim);
  const [showClaimForm, setShowClaimForm] = useState(false);
  // Báo lỗi đồng nghiệp: người chọn được + các lần mình đã báo (máy chủ đọc; ready false = web chưa cài bảng).
  const [myPeer, setMyPeer] = useState({ ready: false, colleagues: [], list: [] });
  const emptyPeer = () => ({ staff_id: '', rule_id: '', reason: '', note: '', date: '' });
  const [peerForm, setPeerForm] = useState(emptyPeer);
  // Ảnh làm chứng (không bắt buộc) kèm báo lỗi đồng nghiệp: { blob, url } để xem trước; peerCamera mở khung chụp.
  const [peerPhoto, setPeerPhotoState] = useState(null);
  const [peerCamera, setPeerCamera] = useState(false);
  const setPeerPhoto = blob => setPeerPhotoState(old => { if (old) URL.revokeObjectURL(old.url); return blob ? { blob, url: URL.createObjectURL(blob) } : null; });
  // Trang Đơn từ: loại đơn đang mở ('fine' | 'claim' | 'advance' | 'absent' | 'peer').
  const [formTab, setFormTab] = useState('');
  const pickForm = k => {
    setFormTab(t => (t === k ? '' : k));
    setShowSelfFine(k === 'fine'); setShowClaimForm(k === 'claim'); setShowAdvForm(k === 'advance'); setShowAbsForm(k === 'absent');
    setClaimForm(emptyClaim()); setPeerForm(emptyPeer()); setPeerPhoto(null); setDrinkForm(emptyDrink());
  };
  const [myMonth,    setMyMonth]    = useState({ y: now.getFullYear(), m: now.getMonth() + 1 }); // tháng của lịch sử chấm công
  const [myBonus,    setMyBonus]    = useState(null); // thưởng chuyên cần: đã trễ / quên ra ca chưa (khi chủ có dùng)
  // Nhân viên xem lại tháng cũ: { year, month, salary, violations, sessions } do máy chủ trả; null = tháng này.
  const [pastPay,    setPastPay]    = useState(null);
  const [pastBusy,   setPastBusy]   = useState(false);
  const [sending,    setSending]    = useState('');   // đang gửi đơn nào (chặn bấm 2 lần)
  const [notice,     setNotice]     = useState(null); // { text, ok } — báo ngay trên trang thay cho hộp thoại
  const noticeTimer = React.useRef(null);
  const say = (text, ok = true) => {
    setNotice({ text, ok });
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 5000);
  };
  // Gửi một đơn: không cho bấm lần 2 khi đang gửi (kể cả bấm đúp thật nhanh), báo kết quả ngay trên trang.
  const sendingRef = React.useRef('');
  const send = async (key, action, body, done, photo = null) => {
    if (sendingRef.current) return false;
    sendingRef.current = key;
    setSending(key);
    try {
      await (photo ? workforceWithPhoto(action, body, photo) : workforce(action, body));
      done?.();
      fetchStaffData(currentUser.id);
      return true;
    } catch (err) { say(err.message, false); return false; }
    finally { sendingRef.current = ''; setSending(''); }
  };
  // Đăng xuất thật (xoá phiên trên máy chủ), không chỉ xoá tên lưu trong máy.
  const logout = async () => {
    await fetch('/api/admin/session', { method: 'DELETE' }).catch(() => {});
    localStorage.removeItem('staffUser');
    window.location.reload();
  };

  const fetchStaffData = async (staffId) => {
    // Tháng của hôm nay lúc tải (app để mở qua cuối tháng thì sang tháng mới).
    const today = new Date(), m = today.getMonth() + 1, y = today.getFullYear();
    setMyMonth({ y, m });
    const mStart = `${y}-${fmt(m)}-01`;
    const mEnd   = m === 12 ? `${y + 1}-01-01` : `${y}-${fmt(m + 1)}-01`;
    // Hỏi máy chủ trước: lúc đó máy tự đóng các ca quên ra ca, rồi mới đọc lịch sử tháng (không thì vẫn hiện "đang làm").
    const meRes = await fetch('/api/admin/workforce?me=1', { cache: 'no-store' }).then(r => {
      if (r.status === 401) window.dispatchEvent(new Event('staff-session-expired'));
      return r.json();
    }).catch(() => ({}));
    fetch('/api/admin/workforce?notices=1&count=1', { cache: 'no-store' }).then(r => r.json()).then(j => setMyNoticesUnseen(j?.ready === false ? null : Number(j?.unseen) || 0))
      .catch(() => {});
    const [monthRes, reqRes] = await Promise.all([
      supabase.from('attendance_sessions').select('*').eq('staff_id', staffId).gte('date', mStart).lte('date', mEnd).order('clock_in'),
      // Đơn 60 ngày gần đây (đơn báo nghỉ thuộc tháng của ngày nghỉ, có thể là tháng sau).
      supabase.from('payroll_requests').select('*').eq('staff_id', staffId).gte('created_at', new Date(Date.now() - 60 * 86400000).toISOString()).order('created_at', { ascending: false }),
    ]);
    setTodaySessions(meRes.sessions || []);
    setMyOpen(meRes.open || null);
    setMyFixes(meRes.fixes || []);
    setMyAuto(meRes.auto_closed || []);
    setMyRules(meRes.rules || null);
    setMyReviews(meRes.reviews || []);
    setMyLeaveDays(meRes.leave_days || []);
    setMySalary(meRes.salary || null);
    setMyFines(meRes.violations || []);
    setMyFineRules(meRes.fineRules || []);
    setMyPayments(meRes.payments || []);
    setMyClaims(meRes.claims || { ready: false, list: [] });
    setMyDrinks(meRes.drinks || { ready: false, list: [] });
    setMyPeer(meRes.peer || { ready: false, colleagues: [], list: [] });
    setMyBonus(meRes.bonus || null);
    setMyAllSessions(monthRes.data || []);
    setEmpReqs(reqRes.data || []);
  };

  const pickPayMonth = async (year, month) => {
    if (year === myMonth.y && month === myMonth.m) { setPastPay(null); return; }
    setPastBusy(true);
    try {
      const r = await fetch(`/api/admin/workforce?my_month=1&year=${year}&month=${month}`, { cache: 'no-store' });
      if (r.status === 401) window.dispatchEvent(new Event('staff-session-expired'));
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Không tải được tháng này.');
      setPastPay(j);
    } catch (err) { say(err.message, false); } finally { setPastBusy(false); }
  };

  const handleSubmitFix = async () => {
    if (!fixForm?.reason?.trim()) return say('Ghi rõ lý do xin sửa giờ.', false);
    const iso = v => (v ? new Date(v).toISOString() : null);
    const ok = await send('fix', 'request_fix', { attendance_id: fixForm.attendance_id, clock_in: iso(fixForm.clock_in), clock_out: iso(fixForm.clock_out), reason: fixForm.reason },
      () => setFixForm(null));
    if (ok) say('Đã gửi đơn xin sửa giờ, chờ chủ quán duyệt.');
  };

  const handleSubmitAdvance = async () => {
    if (!advForm.amount || !advForm.reason.trim()) return say('Điền số tiền và lý do cần ứng.', false);
    const ok = await send('adv', 'request', { type: 'advance', amount: advForm.amount, reason: advForm.reason },
      () => { setAdvForm({ amount: '', reason: '' }); setShowAdvForm(false); });
    if (ok) say('Đã gửi yêu cầu ứng lương, chờ chủ quán duyệt.');
  };

  // Xác nhận đã nhận đủ một khoản lương chủ quán đánh dấu đã trả.
  const handleReceived = async p => {
    if (!confirm(`Xác nhận bạn đã nhận đủ ${formatMoney(p.amount)} (${p.label})?\n\nBấm rồi không đổi lại được.`)) return;
    const ok = await send(`recv:${p.kind}:${p.id || `${p.year}-${p.month}`}`, 'confirm_received', p.kind === 'payout' ? { kind: 'payout', id: p.id } : { kind: 'month', year: p.year, month: p.month });
    if (ok) say('Đã xác nhận nhận lương. Cảm ơn bạn!');
  };

  // Tự ghi lỗi của mình hôm nay: gửi rồi không sửa / xoá được (chỉ chủ quán).
  const handleSelfFine = async () => {
    const rule = myFineRules.find(r => r.id === selfFine.rule_id);
    const reason = rule ? rule.name : selfFine.reason.trim();
    if (!reason) return say('Chọn lỗi trong danh sách hoặc ghi rõ lỗi gì.', false);
    const money = rule ? (rule.amount ? `trừ ${formatMoney(rule.amount)}` : 'chủ quán định tiền sau') : 'chủ quán định tiền sau';
    if (!confirm(`Ghi lỗi "${reason}" (${money}) vào lương tháng này?

Gửi rồi bạn KHÔNG sửa hay xoá được. Ghi nhầm thì báo chủ quán.`)) return;
    const ok = await send('fine', 'report_violation', { rule_id: rule?.id || null, reason: rule ? '' : reason, note: selfFine.note },
      () => { setSelfFine({ rule_id: '', reason: '', note: '' }); setShowSelfFine(false); });
    if (ok) say('Đã ghi lỗi. Chủ quán đã thấy trong mục Vi phạm.');
  };

  const handleSubmitAbsent = async () => {
    if (!absForm.from) return say('Chọn ngày nghỉ.', false);
    if (!absForm.reason.trim()) return say('Ghi lý do nghỉ.', false);
    const ok = await send('abs', 'request', { type: 'absent', from_date: absForm.from, to_date: absForm.to || absForm.from, reason: absForm.reason },
      () => { setAbsForm({ from: '', to: '', reason: '' }); setShowAbsForm(false); });
    if (ok) say('Đã gửi báo nghỉ, chờ chủ quán duyệt.');
  };

  // Ghi khoản chi cho quán, gửi chủ duyệt. Tự bỏ tiền: chọn nhận lại bằng tiền mặt hay cộng vào lương. Chủ đưa trước: ghi chủ đưa
  // bao nhiêu; chi lố thì chọn nhận lại phần lố, còn thừa thì đưa lại chủ.
  const handleSubmitClaim = async () => {
    const item = claimForm.item.trim(), amount = Number(String(claimForm.amount).replace(/\D/g, ''));
    const given = claimForm.given ? Number(String(claimForm.given_amount).replace(/\D/g, '')) : 0;
    if (!item) return say('Ghi khoản chi gì (vd: Xăng đi chợ).', false);
    if (!(amount >= 1000)) return say('Nhập số tiền đã chi (từ 1.000đ).', false);
    if (claimForm.given && !(given >= 1000)) return say('Nhập số tiền chủ đã đưa trước.', false);
    if (amount > given && !claimForm.payout) return say(given ? 'Chọn nhận lại phần chi lố: lấy tiền mặt hay cộng vào lương.' : 'Chọn nhận lại tiền: lấy tiền mặt hay cộng vào lương.', false);
    const ok = await send('claim', 'claim_expense', { item, amount, given_amount: given, spent_on: claimForm.spent_on || vnToday(), note: claimForm.note,
      payout: amount > given ? claimForm.payout : 'cash' }, () => { setClaimForm(emptyClaim()); setShowClaimForm(false); });
    if (ok) say(given > amount ? `Đã gửi. Nhớ đưa lại chủ ${formatMoney(given - amount)} tiền thừa, chưa đưa thì chủ trừ vào lương.` : 'Đã gửi khoản chi, chờ chủ quán duyệt.');
  };

  // Báo lỗi đồng nghiệp: chưa trừ tiền, chủ quán xem rồi phạt hoặc bỏ qua; người bị báo không thấy tên người báo.
  const handleSubmitPeer = async () => {
    const who = myPeer.colleagues.find(c => c.id === peerForm.staff_id);
    const rule = myFineRules.find(r => r.id === peerForm.rule_id);
    const reason = rule ? rule.name : peerForm.reason.trim();
    if (!who) return say('Chọn người bạn muốn báo lỗi.', false);
    if (!reason) return say('Chọn lỗi trong danh sách hoặc ghi rõ lỗi gì.', false);
    const ok = await send('peer', 'report_peer', { staff_id: who.id, rule_id: rule?.id || null, reason: rule ? '' : reason, note: peerForm.note, date: peerForm.date || null },
      () => { setPeerForm(emptyPeer()); setPeerPhoto(null); }, peerPhoto?.blob || null);
    if (ok) say(`Đã báo lỗi của ${who.name}. Chủ quán sẽ xem và quyết định.`);
  };

  // Ghi nước / bia đã uống: trừ thẳng vào lương, không chờ duyệt (ghi sai thì nhờ chủ quán xoá).
  const handleSubmitDrink = async () => {
    const name = drinkForm.name.trim(), qty = Number(drinkForm.qty) || 0, price = Number(String(drinkForm.price).replace(/\D/g, ''));
    if (!name) return say('Ghi uống gì (vd: Bia Tiger, Coca).', false);
    if (!(qty >= 1 && qty <= 100)) return say('Số chai / lon phải từ 1 đến 100.', false);
    if (!(price >= 1000)) return say('Ghi giá 1 chai / lon (từ 1.000đ).', false);
    const ok = await send('drink', 'log_drink', { name, qty, unit_price: price, date: drinkForm.date || vnToday() },
      () => setDrinkForm(p => ({ ...emptyDrink(), date: p.date })));
    if (ok) say(`Đã ghi ${name} × ${qty} — trừ ${formatMoney(qty * price)} vào lương.`);
  };

  // Huỷ đơn của mình khi còn chờ duyệt (lỡ gửi nhầm).
  const handleCancel = async (id, kind) => {
    if (!confirm('Huỷ đơn này?')) return;
    if (await send(`cancel-${id}`, 'cancel_request', { id, kind })) say('Đã huỷ đơn.');
  };

  // Phần chấm công của tab Cài đặt: giờ làm, ca, máy quầy, chạy thử / chặn thật, điện thoại đã đăng ký, nút bấm, lịch sử quét, đơn sửa giờ.
  const [checkin, setCheckin] = useState(null);
  const [hoursEdit, setHoursEdit] = useState(null); // { opening_time, closing_time, grace_minutes }
  const [shiftEdit, setShiftEdit] = useState(null); // { staff_id, start, end }
  const [onlyWarnings, setOnlyWarnings] = useState(true);
  // quiet: chỉ tải lại danh sách (đơn mới ở tab Yêu cầu), không đặt lại ô giờ làm đang sửa.
  const fetchCheckin = useCallback(async (quiet = false) => {
    try {
      const r = await fetch('/api/admin/workforce?checkin=1', { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        setCheckin(j);
        if (quiet === true) return;
        const h = hoursOn(j.settings, vnToday());
        setHoursEdit({ opening_time: h.opening, closing_time: h.closing, grace_minutes: h.grace });
      }
    } catch { /* tab Cài đặt hiện "đang tải" và thử lại khi đồng bộ */ }
  }, []);
  // Số lương đã chốt của tháng đang xem, ngày nghỉ của các đơn báo nghỉ, thưởng chuyên cần, danh sách lỗi,
  // gợi ý phạt đã xử lý, ngày / người ghi của khoản phạt.
  const [payrollMonth, setPayrollMonth] = useState({ closes: [], leaveDays: [], autoClosed: [], bonuses: [], bonusSettings: null, fineRules: [], fineReviews: [], violationMeta: [], fineWaivers: [], dayOverrides: [], autoOut: [], hourlyRates: [], lateRules: [], closedRows: [], closedRules: [], holidayPay: [], returns: [], payouts: [], monthOver: false, claims: [], drinks: [], peerFines: [], peerDismissed: [] });
  const fetchPayrollMonth = useCallback(async () => {
    try {
      const r = await fetch(`/api/admin/workforce?payroll=1&year=${selYear}&month=${selMonth}`, { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) setPayrollMonth({ closes: j.closes || [], leaveDays: j.leaveDays || [], autoClosed: j.autoClosed || [], bonuses: j.bonuses || [],
        bonusSettings: j.bonusSettings || null, fineRules: j.fineRules || [], fineReviews: j.fineReviews || [], violationMeta: j.violationMeta || [], fineWaivers: j.fineWaivers || [], dayOverrides: j.dayOverrides || [], autoOut: j.autoOut || [], hourlyRates: j.hourlyRates || [], lateRules: j.lateRules || [], closedRows: j.closedRows || [], closedRules: j.closedRules || [], holidayPay: j.holidayPay || [], returns: j.returns || [], payouts: j.payouts || [], monthOver: !!j.monthOver, reviews: j.reviews || [], faceHolds: j.faceHolds || [], claims: j.claims || [], drinks: j.drinks || [], peerFines: j.peerFines || [], peerDismissed: j.peerDismissed || [] });
    } catch { /* bảng lương vẫn tính được, chỉ thiếu số đã chốt */ }
  }, [selMonth, selYear]);
  // So khuôn mặt ở máy quầy (app): cài đặt, ai có mặt mẫu, ca sai mặt 3 lần chờ duyệt.
  const [faces, setFaces] = useState(null);
  const fetchFaces = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/workforce?faces=1', { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) setFaces(j);
    } catch { /* phần so mặt hiện "đang tải" */ }
  }, []);
  // Người trả lương theo kỳ (5, 7, 10 ngày…): kỳ đang chạy, ngày phát, số còn phải trả — máy chủ tính, cùng công thức bảng lương.
  const [cycles, setCycles] = useState({ ready: true, today: null, people: [] });
  const fetchCycles = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/workforce?cycles=1', { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) setCycles({ ready: j.ready !== false, today: j.today || null, people: j.people || [] });
    } catch { /* khung trả lương theo kỳ chờ lần tải sau */ }
  }, []);
  // Khoản chi hộ nhân viên ghi: chờ duyệt + đã xử lý 60 ngày gần đây (máy chủ đọc).
  const [claims, setClaims] = useState({ ready: true, claims: [] });
  const fetchClaims = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/workforce?claims=1', { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) setClaims({ ready: j.ready !== false, claims: j.claims || [] });
    } catch { /* tab Yêu cầu chờ lần tải sau */ }
  }, []);
  // Báo lỗi đồng nghiệp: chờ chủ xem + đã xử lý 60 ngày gần đây (máy chủ đọc); ô tiền phạt từng lần báo (mặc định tiền gợi ý).
  const [peers, setPeers] = useState({ ready: true, reports: [] });
  const [peerAmounts, setPeerAmounts] = useState({});
  // Tab Yêu cầu: xem đơn chờ duyệt hay đã xử lý, lọc theo loại, dòng đang mở, số dòng đã xử lý đang hiện.
  const [reqView, setReqView] = useState('pending');
  const [reqKind, setReqKind] = useState('all');
  const [reqOpen, setReqOpen] = useState(null);
  const [reqLimit, setReqLimit] = useState(30);
  const fetchPeers = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/workforce?peer=1', { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.ok) setPeers({ ready: j.ready !== false, reports: j.reports || [] });
    } catch { /* tab Yêu cầu chờ lần tải sau */ }
  }, []);
  const claimAction = async (action, body, confirmText) => {
    if (confirmText && !confirm(confirmText)) return;
    try { await workforce(action, body); } catch (err) { alert(err.message); return; }
    // Duyệt / xoá khoản cộng lương: lương tháng và lần trả theo kỳ đổi theo.
    fetchClaims(); fetchPayrollMonth(); fetchCycles();
  };
  const peerAction = async body => {
    try { await workforce('decide_peer', body); } catch (err) { alert(err.message); return; }
    // Phạt: thêm một khoản ở Vi phạm của người bị báo → tải lại bảng lương.
    fetchPeers();
    if (body.status === 'approved') fetchAllRef.current?.();
  };
  const checkinAction = async (action, body, confirmText) => {
    if (confirmText && !confirm(confirmText)) return false;
    try { await workforce(action, body); } catch (err) { alert(err.message); return false; }
    fetchCheckin();
    if (action === 'decide_fix') fetchAll();
    return true;
  };
  const faceAction = async (action, body, confirmText) => {
    if (confirmText && !confirm(confirmText)) return;
    try { await workforce(action, body); } catch (err) { alert(err.message); return; }
    fetchFaces();
    // Duyệt ca sai mặt: ca được tính lương / bị bỏ → tải lại giờ công và lương.
    if (action === 'decide_face') fetchAll();
  };

  // Giờ làm theo ca (từ ngày bật): chỉ tính lương trong ca, giờ ngoài ca chờ chủ duyệt.
  const rules = checkin?.settings || null;
  // Lần duyệt giờ ngoài ca: của đúng tháng đang xem (máy chủ chốt bằng chính số này) + các lần gần đây.
  const reviewList = [...(checkin?.reviews || []), ...(payrollMonth.reviews || [])];
  const reviewMap = Object.fromEntries(reviewList.map(r => [r.attendance_id, r]));
  const hoursOf = s => sessionHours(s, rules, reviewMap[s.id]);
  // Các lượt thuộc ngày làm trong tháng đang xem: lượt dọn quán sau nửa đêm thuộc ca hôm trước
  // (ngày 1 tháng sau vẫn là ca cuối tháng này, ngày 1 tháng này có thể là ca cuối tháng trước).
  // Ca ghi sau 3 lần sai mặt (face_hold) chưa tính lương tới khi chủ duyệt.
  const faceHeld = new Set(payrollMonth.faceHolds || []);
  const attendance = attendanceRows.filter(a => workDayOf(a, rules).slice(0, 7) === `${selYear}-${fmt(selMonth)}`)
    .map(a => (faceHeld.has(a.id) ? { ...a, face_hold: true } : a));
  // Ngày ghi khác ngày làm thì ghi rõ ca của ngày nào.
  const dateLabel = a => { const d = workDayOf(a, rules); return d === a.date ? a.date : `${a.date} (ca ngày ${d.slice(8, 10)}/${d.slice(5, 7)})`; };
  const hoursText = ms => `${fmtNum(Math.round(ms / 360000) / 10)} giờ`;
  // Trễ / vào sớm ở ca đầu ngày, về sớm / ở lại ở ca cuối ngày.
  // Tiền trừ vì vào trễ / về sớm theo từng ngày (tính một lần mỗi người mỗi lần vẽ trang).
  const cutLists = {};
  const cutsOf = staffId => (cutLists[staffId] ||= calcSalary(staffId));
  const earlyCutOf = (staffId, day) => (cutsOf(staffId).earlyList || []).find(x => x.day === day) || null;
  const lateCutOf = (staffId, day) => (cutsOf(staffId).lateList || []).find(x => x.day === day) || null;
  const rowFlags = a => {
    const wd = workDayOf(a, rules);
    const day = attendance.filter(x => x.staff_id === a.staff_id && workDayOf(x, rules) === wd).sort((x, y) => String(x.clock_in).localeCompare(String(y.clock_in)));
    const f = dayFlags(day, rules), first = day[0]?.id === a.id, last = day[day.length - 1]?.id === a.id;
    // Hôm quán nghỉ (chủ gọi vào làm) không có trễ / về sớm.
    const closed = monthClosedDays.some(d => d.day === wd);
    const texts = flagTexts({ late: first && !closed ? f.late : 0, early: first ? f.early : 0, leftEarly: last && !closed ? f.leftEarly : 0, stayed: last ? f.stayed : 0 });
    // Vào trễ / về sớm bị trừ lương: ghi số tiền bị trừ của ngày đó.
    const lateCut = first ? lateCutOf(a.staff_id, wd) : null, cut = last ? earlyCutOf(a.staff_id, wd) : null;
    if (lateCut) texts.push(`trừ lương ${formatMoney(lateCut.amount)} vì vào trễ`);
    if (cut) texts.push(`trừ lương ${formatMoney(cut.amount)} vì về sớm`);
    if (a.face_hold) texts.push('sai mặt 3 lần — chờ duyệt, chưa tính lương');
    return (payrollMonth.autoClosed || []).includes(a.id) ? [...texts, 'quên ra ca (máy tự đóng)'] : texts;
  };
  const extraText = a => {
    const h = hoursOf(a), outside = h.earlyMs + h.stayMs;
    if (!outside) return '';
    const r = reviewMap[a.id];
    return `ngoài ca ${durationText(outside / 60000)}: ${r ? (r.status === 'approved' ? 'đã cho tính' : 'không tính') : h.autoExtra ? 'tự tính tăng ca' : 'chờ duyệt'}`;
  };

  // Violation form
  const [vForm, setVForm] = useState({ staff_id: '', date: '', rule_id: '', amount: '', reason: '' });
  // Config edit state
  const [configEdits, setConfigEdits] = useState({});
  // Account management
  const [accForm, setAccForm] = useState({ full_name: '', phone: '', pin: '', role: 'staff' });
  const [editingPin, setEditingPin] = useState({}); // { staffId: newPin }
  const [accMsg, setAccMsg] = useState('');

  // Search / filter state
  const [salarySearch,  setSalarySearch]  = useState('');
  const [attSearch,     setAttSearch]     = useState('');
  const [attDateFilter, setAttDateFilter] = useState('');
  // Tab Chấm công: mặc định xem ngày làm hôm nay ('auto', tự sang ngày mới); '' = cả tháng; 'DD' = ngày chủ chọn.
  const [attDayFilter,  setAttDayFilter]  = useState('auto');
  const [attNow, setAttNow] = useState(() => Date.now());
  useEffect(() => {
    if (activeTab !== 'attendance' || attDayFilter !== 'auto') return undefined;
    setAttNow(Date.now());
    const timer = setInterval(() => setAttNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, [activeTab, attDayFilter]);

  // Attendance edit state
  const [cutEdit, setCutEdit] = useState(null); // 'cut:staffId:ngày:late|early' — đang gõ tiền trừ trễ / về sớm của một ngày
  const [fixDay, setFixDay] = useState(null); // 'staffId:ngày' — đang ghi ngày có đi làm mà không quét được
  const [editingDay, setEditingDay] = useState(null); // { staffId, day } — đang gõ giờ tính lương của một ngày
  const [editingAtt, setEditingAtt] = useState(null); // { id, staff_id, date, clock_in, clock_out, work_hours, overtime_hours, note }

  const handleSaveAttEdit = async () => {
    if (!editingAtt) return;
    const orig = attendance.find(a => a.id === editingAtt.id);
    if (!orig) return;

    // Only clock_in, clock_out, note are editable (hours computed automatically)
    // Ô giờ là giờ trên máy (VN) → gửi giờ chuẩn để máy chủ không lưu lệch 7 tiếng.
    const iso = v => (v ? new Date(v).toISOString() : null);
    try {
      await workforce('edit_attendance', { id: orig.id, clock_in: iso(editingAtt.clock_in), clock_out: iso(editingAtt.clock_out), note: editingAtt.note ?? '' });
    } catch (err) { return alert(err.message); }

    setEditingAtt(null);
    fetchAll();
  };

  const [expandedSalaryStaff, setExpandedSalaryStaff] = useState(null);
  // Trả lương theo ngày chọn: người đang mở khung chọn từ ngày → đến ngày.
  const [rangeFor, setRangeFor] = useState(null);
  // Bảng lương: '' = cả tháng, hoặc một ngày (YYYY-MM-DD) để xem ai vào sớm / trễ, ra dư / về sớm ngày đó.
  const [viewDay, setViewDay] = useState('');
  // Phiếu lương trên điện thoại: gọn (tên · thực lĩnh · 1 dòng tóm tắt), bấm để xem chi tiết.
  const [openSalaryCard, setOpenSalaryCard] = useState(null);
  const [summaryFor, setSummaryFor] = useState(null); // 📋 Tổng kết lương đang mở (staff id)

  const fetchAll = useCallback(async () => {
    fetchCheckin();
    fetchPayrollMonth();
    fetchFaces();
    fetchCycles();
    fetchClaims();
    fetchPeers();
    setLoading(true);
    const [staffRes, cfgRes, reqRes, vioRes, attRes] = await Promise.all([
      supabase.from('staff').select('id, full_name, phone, role, created_at, last_login').order('full_name'),
      supabase.from('payroll_config').select('*'),
      supabase.from('payroll_requests').select('*, staff(full_name,phone)').order('created_at', { ascending: false }),
      supabase.from('payroll_violations').select('*, staff(full_name)').eq('month', selMonth).eq('year', selYear),
      // Lấy cả ngày 1 tháng sau: lượt dọn quán sau nửa đêm của ca cuối tháng (lọc theo ngày làm ở dưới).
      readAllRows(() => supabase.from('attendance_sessions').select('*').gte('date', `${selYear}-${fmt(selMonth)}-01`).lte('date', selMonth === 12 ? `${selYear + 1}-01-01` : `${selYear}-${fmt(selMonth + 1)}-01`).order('clock_in')),
    ]);
    setStaffList(staffRes.data || []);
    const cfgMap = {};
    (cfgRes.data || []).forEach(c => { cfgMap[c.staff_id] = c; });
    setConfigs(cfgMap);
    const edits = {};
    (cfgRes.data || []).forEach(c => { edits[c.staff_id] = { base_salary: c.base_salary, overtime_rate: c.overtime_rate, pay_day: c.pay_day }; });
    setConfigEdits(edits);
    setRequests(reqRes.data || []);
    setViolations(vioRes.data || []);
    setAttendance(attRes.data || []);
    setHasSynced(true);
    setLastSyncedAt(new Date());
    setLoading(false);
  }, [selMonth, selYear, fetchCheckin, fetchPayrollMonth, fetchCycles, fetchClaims, fetchPeers]);


  // Mở trang là tự tải (không còn nút Đồng bộ). Quay lại trang (mở lại app) sau ≥ 1 phút thì tải lại cho mới.
  const fetchAllRef = useRef(fetchAll);
  fetchAllRef.current = fetchAll;
  const syncedAtRef = useRef(null);
  syncedAtRef.current = lastSyncedAt;
  useEffect(() => {
    if (currentUser?.role !== 'admin') return;
    fetchAllRef.current();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - (syncedAtRef.current?.getTime() || 0) > 60000) fetchAllRef.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [currentUser?.role]);

  // Đổi tháng / năm sau khi đã tải thì tải lại ngay: trước đây vẫn dùng giờ công tháng cũ để tính.
  useEffect(() => {
    if (hasSynced) fetchAll();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selMonth, selYear]);

  // Đơn chờ duyệt ở tab Yêu cầu: cùng cách đếm với số trên biểu tượng ví ở thanh menu (src/lib/payrollPending.mjs).
  const isOwner = currentUser?.role === 'admin';
  const reqPending = pendingRequestCounts({ requests, fixes: checkin?.fixes, extras: checkin?.extras, faceReviews: faces?.reviews, claims: claims.claims, peers: peers.reports });
  // Số đơn chờ vừa đổi (duyệt / từ chối xong, tải lại) → thanh menu hỏi máy chủ lại ngay cho số trên ví khớp với tab.
  useEffect(() => {
    if (isOwner && hasSynced) window.dispatchEvent(new Event(PENDING_REFRESH_EVENT));
  }, [isOwner, hasSynced, reqPending.total]);
  // Chỉ tải lại các danh sách của tab Yêu cầu (đơn ứng / nghỉ, sửa giờ, ngoài ca, sai mặt, chi hộ, báo lỗi), không tải lại cả bảng lương.
  const requestListsAtRef = useRef(0);
  const refreshRequestLists = useCallback(async () => {
    requestListsAtRef.current = Date.now();
    fetchCheckin(true); fetchFaces(); fetchClaims(); fetchPeers();
    const { data, error } = await supabase.from('payroll_requests').select('*, staff(full_name,phone)').order('created_at', { ascending: false });
    if (!error) setRequests(data || []);
  }, [fetchCheckin, fetchFaces, fetchClaims, fetchPeers]);
  const hasSyncedRef = useRef(false);
  hasSyncedRef.current = hasSynced;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const reqTotalRef = useRef(0);
  reqTotalRef.current = reqPending.total;
  // Bấm biểu tượng ví (có đơn chờ): mở tab Yêu cầu — khi trang vừa mở (đường dẫn ?tab=requests / lời xin còn nhớ lúc chờ PIN)
  // hoặc khi đang ở trang Lương (sự kiện). Bỏ ?tab=requests khỏi đường dẫn: tải lại trang thì về Bảng lương như thường.
  useEffect(() => {
    if (!isOwner) return undefined;
    const open = () => {
      setActiveTab('requests'); setReqView('pending'); setReqKind('all'); setReqOpen(null);
      if (wantsRequestsTab(window.location.search)) window.history.replaceState(window.history.state, '', window.location.pathname);
    };
    if (takeOpenRequests() || wantsRequestsTab(window.location.search)) open();
    const onOpen = () => { if (!takeOpenRequests()) return; open(); if (hasSyncedRef.current) refreshRequestLists(); };
    // Thanh menu vừa có số mới mà tab Yêu cầu đang mở hiện số khác (đơn mới gửi / duyệt ở máy khác) → tải lại danh sách, tối đa 30 giây một lần.
    const onCount = e => {
      if (!hasSyncedRef.current || activeTabRef.current !== 'requests' || Number(e.detail) === reqTotalRef.current) return;
      if (Date.now() - requestListsAtRef.current < 30000) return;
      refreshRequestLists();
    };
    window.addEventListener(OPEN_REQUESTS_EVENT, onOpen);
    window.addEventListener(PENDING_COUNT_EVENT, onCount);
    return () => { window.removeEventListener(OPEN_REQUESTS_EVENT, onOpen); window.removeEventListener(PENDING_COUNT_EVENT, onCount); };
  }, [isOwner, refreshRequestLists]);

  // Ngày quán nghỉ của tháng đang xem tới hôm nay (lịch âm lịch + ngày thêm tay, bỏ ngày mở cửa) — ngày chưa tới chưa tính lương.
  const monthLastDay = `${selYear}-${fmt(selMonth)}-${fmt(new Date(Date.UTC(selYear, selMonth, 0)).getUTCDate())}`;
  const monthClosedDays = shopClosedDays({ rules: payrollMonth.closedRules, rows: payrollMonth.closedRows, from: `${selYear}-${fmt(selMonth)}-01`,
    to: monthLastDay < vnToday() ? monthLastDay : vnToday() });
  // Ngày nghỉ của một người trong tháng đang xem: quán mở mà không có lượt chấm công nào (tới hết ngày làm trước hôm nay), mỗi ngày kèm
  // đơn báo nghỉ phủ ngày đó (đã duyệt = nghỉ có phép; chờ duyệt / bị từ chối / không có đơn = ghi rõ). Ngày nghỉ không có công, không lương.
  const offInfo = staffId => {
    const person = staffList.find(x => x.id === staffId) || { id: staffId };
    const { employed } = holidayArgs(person, { departures: checkin?.departures || [], returns: payrollMonth.returns || [] });
    const worked = attendance.filter(a => a.staff_id === staffId).map(a => workDayOf(a, rules));
    const days = offDays({ key: `${selYear}-${fmt(selMonth)}`, worked, closedDays: monthClosedDays, employed, until: rules ? currentWorkDay(rules, null, Date.now()) : vnToday() });
    const leaveOf = day => {
      const reqs = (payrollMonth.leaveDays || []).filter(l => l.staff_id === staffId && day >= String(l.from_date).slice(0, 10) && day <= String(l.to_date).slice(0, 10))
        .map(l => requests.find(r => r.id === l.request_id)).filter(Boolean);
      return reqs.find(r => r.status === 'approved') || reqs.find(r => r.status === 'pending') || reqs.find(r => r.status === 'rejected') || null;
    };
    const list = days.map(day => ({ day, req: leaveOf(day) }));
    return { list, approved: list.filter(x => x.req?.status === 'approved').length, unexcused: list.filter(x => x.req?.status !== 'approved').length };
  };
  const offKind = req => (!req ? 'Nghỉ không phép · không quét mã' : req.status === 'approved' ? 'Nghỉ có phép · đơn đã duyệt'
    : req.status === 'pending' ? 'Nghỉ · đơn chờ duyệt' : 'Nghỉ · đơn bị từ chối');
  // Lương tháng đang xem (cùng công thức với nút "Chốt lương" trên máy chủ).
  const calcSalary = (staffId) => computeSalary({
    year: selYear, month: selMonth, staffId,
    sessions: attendance.filter(a => a.staff_id === staffId),
    config: configs[staffId] || null,
    requests: requests.filter(r => r.staff_id === staffId),
    violations: violations.filter(v => v.staff_id === staffId),
    bonuses: payrollMonth.bonuses.filter(b => b.staff_id === staffId),
    claims: (payrollMonth.claims || []).filter(x => x.staff_id === staffId),
    drinks: (payrollMonth.drinks || []).filter(x => x.staff_id === staffId),
    dayOverrides: payrollMonth.dayOverrides || [],
    rules, reviews: reviewList, hourlyRates: payrollMonth.hourlyRates.filter(r => r.staff_id === staffId),
    lateRules: lateRulesOf(payrollMonth.lateRules, staffId),
    // Ngày quán nghỉ chưa tới thì chưa tính (lương tạm tính đến hôm nay).
    // Nghỉ việc rồi đi làm lại (returns): khoảng đã nghỉ không có lương ngày quán nghỉ.
    ...holidayArgs(staffList.find(x => x.id === staffId) || { id: staffId }, { closedDays: monthClosedDays, holidayPay: payrollMonth.holidayPay, departures: checkin?.departures || [],
      returns: payrollMonth.returns || [], asOf: vnToday() }),
  });
  // Trễ / quên ra ca trong tháng (theo ngày làm; hôm quán nghỉ không tính trễ / về sớm) → xét thưởng chuyên cần và gợi ý phạt.
  const talliesOf = staffId => monthTallies({ sessions: attendance.filter(a => a.staff_id === staffId), rules, key: `${selYear}-${fmt(selMonth)}`, autoClosed: payrollMonth.autoClosed,
    closedDays: monthClosedDays });
  // Vào trễ theo từng ngày đã tính lương (gồm cả ngày luật riêng cho trễ ít hơn số phút cho lệch của quán).
  const lateTallyOf = staffId => {
    const late = (calcSalary(staffId).daily || []).filter(d => d.late > 0);
    return late.length ? { count: late.length, minutes: late.reduce((a, d) => a + d.late, 0) } : talliesOf(staffId).late;
  };
  const bonusOf = staffId => bonusCheck({ year: selYear, month: selMonth, salary: calcSalary(staffId), tallies: talliesOf(staffId), departure: departureOf(staffId), settings: payrollMonth.bonusSettings });
  const approvedBonusOf = staffId => payrollMonth.bonuses.find(b => b.staff_id === staffId) || null;
  // Đã có lương: lương cơ bản, hoặc lương 1 giờ áp dụng trong tháng đang xem.
  const hasPay = staffId => (configs[staffId]?.base_salary || 0) > 0 || !!calcSalary(staffId).hourly || !!calcSalary(staffId).dayWage;
  // Tháng đã chốt: hiện số đã chốt, kèm số tính lại bây giờ để thấy có gì thay đổi sau khi chốt.
  const closeOf = id => payrollMonth.closes.find(c => c.staff_id === id);
  const salaryOf = id => {
    const live = calcSalary(id), closed = closeOf(id);
    return closed ? { ...closed.snapshot, locked: true, liveNet: live.net, paid_at: closed.paid_at || null, received_at: closed.received_at || null,
      fines_seen_at: closed.fines_seen_at || null } : { ...live, locked: false };
  };
  // Kết toán riêng một người (vd. nghỉ việc giữa tháng) và đánh dấu đã trả lương.
  // Mở chốt riêng một người (chưa đánh dấu đã trả): lương người đó tính lại theo chấm công hiện tại, người khác giữ số đã chốt.
  const reopenOne = async (staffId, name) => {
    if (!confirm(`Mở chốt lương tháng ${selMonth}/${selYear} của ${name}? Lương người này tính lại theo chấm công hiện tại; người khác giữ nguyên.`)) return;
    try { await workforce('reopen_month', { year: selYear, month: selMonth, staff_id: staffId }); } catch (err) { return alert(err.message); }
    fetchPayrollMonth();
  };
  const closeOne = async (staffId, name) => {
    if (!confirm(`Kết toán (chốt lương) tháng ${selMonth}/${selYear} cho ${name}? Số lương lúc này sẽ được lưu lại.`)) return;
    try { await workforce('close_month', { year: selYear, month: selMonth, staff_id: staffId }); } catch (err) { return alert(err.message); }
    fetchPayrollMonth();
  };
  const markPaid = async (staffId, paid) => {
    try { await workforce('mark_paid', { year: selYear, month: selMonth, staff_id: staffId, paid }); } catch (err) { return alert(err.message); }
    fetchPayrollMonth();
  };
  // Phần lương tháng đang xem của một người đã trả theo kỳ (tiền các ngày của tháng + thưởng − ứng − phạt đã tính vào các lần trả).
  const cyclePaidOf = id => payoutPartOfMonth(payrollMonth.payouts.filter(p => p.staff_id === id), `${selYear}-${fmt(selMonth)}`);
  // Tải bảng lương tháng đang xem ra file Excel (để in / lưu / chuyển khoản).
  const exportPayroll = async rows => {
    const XLSX = await import('xlsx');
    const head = ['Nhân viên', 'Số điện thoại', 'Lương cơ bản', 'Ngày công', 'Lương ngày công', 'Chỉnh theo số ngày của tháng', 'Lương 1 ngày', 'Ngày theo ngày', 'Lương theo ngày', 'Lương 1 giờ', 'Giờ theo giờ', 'Lương theo giờ', 'Trừ vào trễ', 'Trừ về sớm', 'Giờ làm', 'Tăng ca (giờ)', 'Tiền tăng ca',
      'Thưởng chuyên cần', 'Ứng lương', 'Nghỉ có đơn (ngày)', 'Trừ nghỉ', 'Phạt', 'Chi hộ (cộng lương)', 'Chi hộ (trừ tiền thừa)', 'Nước uống (trừ lương)', 'Thực lĩnh', 'Đã trả theo kỳ', 'Còn phải trả', 'Trạng thái', 'Nghỉ việc'];
    const data = rows.map(({ s, c }) => {
      const d = departureOf(s.id);
      return [s.full_name, s.phone, c.base, c.rule === 'days' ? c.dayUnits ?? c.workUnits : c.workDays, c.dayAmt ?? c.basePay, c.monthAdjust || 0,
        c.dayWage?.rates?.join(' / ') || '', c.dayWage ? c.dayWage.days : '', c.dayWage?.amount || '',
        c.hourly?.rates?.join(' / ') || '', c.hourly ? Math.round(c.hourly.minutes / 6) / 10 : '', c.hourly?.amount || '', c.lateAmt || 0, c.earlyAmt || 0, c.totalWorkH, c.otHours, c.otAmt,
        c.bonusAmt || 0, c.advAmt, c.absDays, c.absAmt, c.vioAmt, c.claimAmt || 0, c.claimCut || 0, c.drinkAmt || 0, c.net, cyclePaidOf(s.id), c.net - cyclePaidOf(s.id), c.paid_at ? 'Đã trả' : c.locked ? 'Đã chốt' : 'Tạm tính',
        d ? `Làm đến ${d.last_day.split('-').reverse().join('/')}` : ''];
    });
    const sheet = XLSX.utils.aoa_to_sheet([[`Bảng lương tháng ${selMonth}/${selYear}`], [], head, ...data]);
    sheet['!cols'] = head.map((h, i) => ({ wch: i === 0 ? 22 : Math.max(10, h.length + 2) }));
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, `Lương ${selMonth}-${selYear}`);
    XLSX.writeFile(book, `bang-luong-${selYear}-${fmt(selMonth)}.xlsx`);
  };
  const closeMonth = async (reopen, rows = []) => {
    const label = `${selMonth}/${selYear}`;
    // Nhắc trước khi chốt những thứ sẽ nằm ngoài số chốt: ngày còn lại của tháng, giờ ngoài ca và đơn chưa duyệt.
    const lastDay = `${selYear}-${fmt(selMonth)}-${fmt(new Date(Date.UTC(selYear, selMonth, 0)).getUTCDate())}`;
    const pendingH = Math.round(rows.filter(r => !r.c.locked).reduce((a, r) => a + (r.c.pendingH || 0), 0) * 10) / 10;
    const waiting = requests.filter(r => r.status === 'pending' && r.month === selMonth && r.year === selYear).length
      + (checkin?.fixes || []).filter(f => f.status === 'pending' && attendance.some(a => a.id === f.attendance_id)).length;
    const bonusWaiting = payrollMonth.monthOver && payrollMonth.bonusSettings?.bonus_amount > 0
      ? rows.filter(r => !r.c.locked && hasPay(r.s.id) && !approvedBonusOf(r.s.id) && bonusOf(r.s.id).eligible).length : 0;
    const notes = reopen ? [] : [
      vnToday() <= lastDay && `• Tháng ${label} chưa hết: những ngày còn lại sẽ không có trong số chốt.`,
      pendingH > 0 && `• Còn ${fmtNum(pendingH)} giờ ngoài ca chưa duyệt (chưa được tính lương).`,
      waiting > 0 && `• Còn ${waiting} đơn chờ duyệt.`,
      bonusWaiting > 0 && `• Còn ${bonusWaiting} người đủ điều kiện thưởng chuyên cần chưa duyệt.`,
      fineHints.length > 0 && `• Còn ${fineHints.length} gợi ý phạt từ chấm công chưa xử lý.`,
    ].filter(Boolean);
    const ask = reopen
      ? `Mở chốt lương tháng ${label}? Bảng sẽ tính lại theo số mới nhất cho tới khi bạn chốt lại.`
      : `Chốt lương tháng ${label}? Số lương của từng người sẽ được lưu lại; sau này có gì thay đổi, máy sẽ báo.${notes.length ? `\n\nLưu ý:\n${notes.join('\n')}` : ''}`;
    if (!confirm(ask)) return;
    let result;
    try { result = await workforce(reopen ? 'reopen_month' : 'close_month', { year: selYear, month: selMonth }); }
    catch (err) { return alert(err.message); }
    if (reopen && result?.keptPaid) alert(`Đã mở chốt. ${result.keptPaid} người đã được đánh dấu đã trả nên vẫn giữ số đã chốt; muốn tính lại người nào thì bỏ dấu "Đã trả" của người đó trước.`);
    fetchPayrollMonth();
  };

  // --- Approve / Reject request ---
  const handleDecision = async (reqId, decision, adminNote = '') => {
    try { await workforce('decide_request', { id: reqId, status: decision, admin_note: adminNote }); } catch (err) { alert(err.message); }
    fetchAll();
  };

  // --- Ghi phạt: lỗi có sẵn (điền sẵn tiền) hoặc lý do tự ghi; ngày phạt quyết định tính vào lương tháng nào ---
  const fineDateDefault = () => {
    const today = vnToday(), key = `${selYear}-${fmt(selMonth)}`;
    if (today.slice(0, 7) === key) return today;
    return today > key ? `${key}-${fmt(new Date(Date.UTC(selYear, selMonth, 0)).getUTCDate())}` : `${key}-01`;
  };
  const handleAddViolation = async () => {
    const rule = payrollMonth.fineRules.find(r => r.id === vForm.rule_id);
    const note = vForm.reason.trim();
    const reason = rule ? (note ? `${rule.name} — ${note}` : rule.name) : note;
    if (!vForm.staff_id || !vForm.amount || !reason) return alert('Chọn nhân viên, lỗi (hoặc ghi lý do) và số tiền.');
    try { await workforce('add_violation', { staff_id: vForm.staff_id, date: vForm.date || fineDateDefault(), rule_id: rule?.id || null, reason, amount: vForm.amount }); }
    catch (err) { return alert(err.message); }
    setVForm({ staff_id: '', date: '', rule_id: '', amount: '', reason: '' });
    fetchAll();
  };

  // --- Save config ---
  // Trả theo giờ / theo ngày: mức lương đang áp dụng hôm nay (payroll_hourly_rates, unit 'hour' | 'day'), ô đang sửa, và
  // có đổi so với hiện tại không. type: 'month' | 'hour' | 'day'.
  const [hourlyEdits, setHourlyEdits] = useState({});
  const hourlyEditOf = staffId => {
    const rows = payrollMonth.hourlyRates.filter(r => r.staff_id === staffId && String(r.valid_from) <= vnToday());
    const last = rows.sort((a, b) => String(a.valid_from).localeCompare(String(b.valid_from))).pop();
    const current = Number(last?.hourly_rate) > 0 ? last : null;
    const currentType = current ? (current.unit === 'day' ? 'day' : 'hour') : 'month';
    const e = hourlyEdits[staffId] || {};
    const type = e.type || currentType, rate = e.rate ?? (type === currentType ? String(current?.hourly_rate || '') : '');
    const changed = type !== currentType || (type !== 'month' && Number(rate) !== Number(current?.hourly_rate || 0));
    return { type, rate, from: e.from || vnToday(), current, currentType, changed };
  };
  // Đổi cách trả lương: ô lương để trống (lương 1 giờ không thành lương 1 ngày), quay lại cách đang trả thì hiện lại số cũ.
  const setPayType = (staffId, pay, type) => setHourlyEdits(p => ({ ...p, [staffId]: { ...pay, type, rate: type === pay.currentType ? String(pay.current?.hourly_rate || '') : '' } }));
  const payUnitText = { hour: 'giờ', day: 'ngày' };
  // Tăng ca từng người: tắt = giá tăng ca 0đ (giờ vào sớm / ở lại ngoài ca không được trả); bật lại = 25.000đ/giờ, sửa giá
  // rồi bấm Lưu. Đổi là lưu ngay (theo số lương đã lưu của người đó).
  const overtimeOn = staffId => { const r = configs[staffId]?.overtime_rate; return r === null || r === undefined || Number(r) > 0; };
  const saveOvertime = async (staffId, on) => {
    const cfg = configs[staffId] || {};
    try { await workforce('save_config', { staff_id: staffId, base_salary: cfg.base_salary || 0, overtime_rate: on ? DEFAULT_OT_RATE : 0, pay_day: cfg.pay_day || 5 }); }
    catch (err) { return alert(err.message); }
    fetchAll();
  };
  // Lương 1 ngày / 1 giờ dưới 1.000đ: gần như chắc gõ thiếu số 0 (120 thay vì 120.000).
  const tinyWage = r => Number(r) > 0 && Number(r) < 1000;
  const tinyWageNote = (rate, unit) => (tinyWage(rate)
    ? <div style={{ color: '#dc2626', fontSize: '0.75rem', fontWeight: 600 }}>⚠ Đang là {formatMoney(rate)}/{unit}. Lương {rate} nghìn thì nhập {typedMoney(Number(rate) * 1000)}.</div>
    : null);
  const handleSaveConfig = async (staffId) => {
    const edit = configEdits[staffId] || { base_salary: 0, overtime_rate: 25000, pay_day: 5 };
    const pay = hourlyEditOf(staffId);
    if (pay.type !== 'month' && !(Number(pay.rate) > 0)) return alert(`Nhập lương 1 ${payUnitText[pay.type]}.`);
    try {
      await workforce('save_config', { staff_id: staffId, base_salary: edit.base_salary, overtime_rate: edit.overtime_rate, pay_day: edit.pay_day });
      if (pay.changed) {
        await workforce('save_hourly', { staff_id: staffId, hourly_rate: pay.type === 'month' ? 0 : Number(pay.rate), unit: pay.type === 'day' ? 'day' : 'hour', valid_from: pay.from });
      }
    } catch (err) { return alert(err.message); }
    setHourlyEdits(p => { const { [staffId]: _done, ...rest } = p; return rest; });
    fetchAll();
    alert(pay.changed
      ? `Đã lưu! Từ ${ddmm(pay.from)} ${pay.type === 'month' ? 'trả theo tháng' : `trả theo ${payUnitText[pay.type]} ${formatMoney(pay.rate)}/${payUnitText[pay.type]}`}.`
      : 'Đã lưu cấu hình!');
  };

  // --- Hộp "Sửa" của một người trong Bảng lương: sửa mọi thứ làm nên số lương, máy tự tính lại ---
  const [drafts, setDrafts] = useState({});
  const draftOf = (key, init) => drafts[key] ?? init;
  const setDraft = (key, value) => setDrafts(d => ({ ...d, [key]: value }));
  const dropDrafts = prefix => setDrafts(d => Object.fromEntries(Object.entries(d).filter(([k]) => !k.startsWith(prefix))));
  const editAction = async (action, body, confirmText, prefix) => {
    if (confirmText && !confirm(confirmText)) return false;
    try { await workforce(action, body); } catch (err) { alert(err.message); return false; }
    if (prefix) dropDrafts(prefix);
    fetchAll();
    return true;
  };
  const localDT = ts => (ts ? new Date(new Date(ts) - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
  const isoOf = v => (v ? new Date(v).toISOString() : null);
  // Luật đi trễ / về sớm: scope 'shop' = mặc định cả quán; mã nhân viên = theo quán hoặc luật riêng. Mỗi phần có công tắc
  // "trừ tiền" (bỏ tích = được phép đi trễ / về sớm: vẫn ghi lại, không trừ), số phút cho phép, trừ theo phút, tiền mỗi lần.
  // Áp dụng từ một ngày (đầu tháng này tới hôm nay) trở đi.
  const describeLate = r => {
    if (!r) return 'chưa đặt, không trừ';
    const how = (fixed, perMinute, amount, word) => [fixed ? `trừ ${formatMoney(fixed)} mỗi lần` : '',
      perMinute ? (amount ? `${formatMoney(amount)} mỗi phút ${word}` : `trừ theo phút ${word} (theo lương)`) : ''].filter(Boolean).join(' + ') || 'không trừ';
    const late = r.on === false ? 'Đi trễ: được phép (không trừ tiền)' : `Đi trễ: cho trễ ${r.allowed} phút; trễ quá thì ${how(r.fixed, r.perMinute, r.minuteAmount, 'trễ')}`;
    const e = r.early;
    const early = !e ? 'Về sớm: về sớm từ 30 phút thì trừ theo phút về sớm (mặc định)'
      : !e.on ? 'Về sớm: được phép (không trừ tiền)' : `Về sớm: cho về sớm ${e.allowed} phút; quá thì ${how(e.fixed, e.perMinute, e.minuteAmount, 'về sớm')}`;
    return `${late}. ${early}`;
  };
  const lateRuleEditor = scope => {
    const isShop = scope === 'shop', today = vnToday();
    const shopRule = lateRuleOn(payrollMonth.lateRules, '-', today), cur = isShop ? shopRule : lateRuleOn(payrollMonth.lateRules, scope, today);
    const k = f => `late:${scope}:${f}`;
    const mode = draftOf(k('mode'), isShop || cur?.own ? 'own' : 'shop');
    const lateOn = draftOf(k('on'), cur ? cur.on !== false : true);
    const allowed = draftOf(k('allowed'), String(cur?.allowed ?? 10)), perMinute = draftOf(k('per'), cur ? cur.perMinute : true), fixed = draftOf(k('fixed'), String(cur?.fixed || ''));
    const ce = cur?.early || null;
    const earlyOn = draftOf(k('eon'), ce ? ce.on : true);
    const earlyAllowed = draftOf(k('eallowed'), String(ce ? ce.allowed : 30)), earlyPer = draftOf(k('eper'), ce ? ce.perMinute : true), earlyFixed = draftOf(k('efixed'), String(ce?.fixed || ''));
    // Số tiền trừ mỗi phút (chủ tự điền); để trống = theo lương ngày ÷ số phút của ca.
    const lateMin = draftOf(k('pmin'), String(cur?.minuteAmount || '')), earlyMin = draftOf(k('epmin'), String(ce?.minuteAmount || ''));
    const from = draftOf(k('from'), today);
    // Ví dụ tính sẵn (trễ / về sớm quá số phút cho phép 5 phút thì bị trừ bao nhiêu) để chủ thấy ngay số tiền.
    const exampleText = (on, amount, word, allowedText, fixedText) => {
      const ex = (Number(allowedText) || 0) + 5, perMin = Number(amount) || 0, fixedNum = Number(fixedText) || 0;
      const parts = [on && perMin ? `${ex} × ${formatMoney(perMin)}` : '', fixedNum ? formatMoney(fixedNum) : ''].filter(Boolean);
      const text = on && !perMin ? `trừ ${fixedNum ? `${formatMoney(fixedNum)} + ` : ''}${ex} phút theo lương`
        : parts.length ? `trừ ${parts.join(' + ')}${on && perMin ? ` = ${formatMoney(ex * perMin + fixedNum)}` : ''}` : 'không trừ';
      return `Ví dụ ${word} ${ex} phút → ${text}.`;
    };
    const numIn = (key, value, money, placeholder) => (
      <input className={money ? 'money' : 'num'} inputMode="numeric" placeholder={placeholder} value={money ? typedMoney(value) : value}
        onChange={e => setDraft(k(key), e.target.value.replace(/\D/g, ''))} />
    );
    // Một phần (Đi trễ / Về sớm): công tắc trừ tiền, số phút cho phép, tiền mỗi lần, trừ theo phút (+ tiền mỗi phút), ví dụ.
    const part = (title, word, onKey, on, allowedKey, allowedVal, fixedKey, fixedVal, perKey, per, minKey, minVal) => (
      <div className="ps-late-part">
        <SetRow label={title} sub={on ? `trừ tiền khi ${word}` : `được phép ${word}, không trừ`}>
          <Switch label={`Trừ tiền khi ${word}`} on={!!on} onChange={v => setDraft(k(onKey), v)} />
        </SetRow>
        {on && <>
          <SetRow label={`Cho phép ${word}`}>{numIn(allowedKey, allowedVal, false, '0')}<span className="unit">phút</span></SetRow>
          <SetRow label="Trừ mỗi lần">{numIn(fixedKey, fixedVal, true, '0')}<span className="unit">đ</span></SetRow>
          <SetRow label="Trừ thêm theo phút"><Switch label={`Trừ thêm theo phút ${word}`} on={!!per} onChange={v => setDraft(k(perKey), v)} /></SetRow>
          {per && <SetRow label="Tiền mỗi phút" sub="trống = theo lương">{numIn(minKey, minVal, true, 'theo lương')}<span className="unit">đ</span></SetRow>}
          <div className="ps-ex">{exampleText(per, minVal, word, allowedVal, fixedVal)}</div>
        </>}
      </div>
    );
    const save = () => editAction('save_late_rule', mode === 'shop' ? { scope, use_shop: true, valid_from: from }
      : { scope, valid_from: from, late_on: !!lateOn, allowed_minutes: Number(allowed) || 0, per_minute: !!perMinute, fixed_amount: fixed || 0,
        minute_amount: perMinute && lateMin ? lateMin : null,
        early_on: !!earlyOn, early_allowed_minutes: Number(earlyAllowed) || 0, early_per_minute: !!earlyPer, early_fixed_amount: earlyFixed || 0,
        early_minute_amount: earlyPer && earlyMin ? earlyMin : null },
      from < today ? `Áp dụng từ ${ddmm(from)}: lương các ngày từ ${ddmm(from)} sẽ tính lại theo luật này. Đồng ý?` : null, `late:${scope}:`);
    return (
      <div className="ps-late">
        {!isShop && <Seg label="Luật đi trễ / về sớm" value={mode} onChange={v => setDraft(k('mode'), v)} options={[['shop', 'Theo quán'], ['own', 'Đặt riêng']]} />}
        {!isShop && mode === 'shop' && <div className="ps-status">Theo quán: {lateBrief(shopRule)}.</div>}
        {mode === 'own' && <>
          {part('Đi trễ', 'trễ', 'on', lateOn, 'allowed', allowed, 'fixed', fixed, 'per', perMinute, 'pmin', lateMin)}
          {part('Về sớm', 'về sớm', 'eon', earlyOn, 'eallowed', earlyAllowed, 'efixed', earlyFixed, 'eper', earlyPer, 'epmin', earlyMin)}
        </>}
        {(isShop || mode === 'own' || cur?.own) && (
          <div className="ps-apply">
            <label>Áp dụng từ <input type="date" value={from} min={`${today.slice(0, 7)}-01`} max={today} onChange={e => setDraft(k('from'), e.target.value || today)} /></label>
            <button className="btn-primary" onClick={save}>Lưu</button>
          </div>
        )}
      </div>
    );
  };
  // Chữ trong nút ? của phần đi trễ / về sớm: cách trừ + luật đang áp dụng.
  const lateHelp = scope => {
    const cur = lateRuleOn(payrollMonth.lateRules, scope === 'shop' ? '-' : scope, vnToday());
    return <>
      Trễ / về sớm trong số phút cho phép thì không trừ; mỗi ngày trễ / về sớm tính một lần. Trừ theo phút: mỗi phút trễ / về sớm (tính từ giờ vào ca /
      hết ca) trừ đúng số tiền ở ô &quot;Tiền mỗi phút&quot;; để trống thì theo lương (lương ngày ÷ số phút của ca). Người trả theo giờ chỉ bị trừ tiền mỗi
      lần (đã mất đúng số phút đó). Không trừ quá tiền của ngày đó.{scope === 'shop' ? ' Người nào cần luật riêng thì đặt trong trang của người đó.' : ''}
      <br /><strong>Đang áp dụng{scope !== 'shop' && cur ? (cur.own ? ' (riêng)' : ' (theo quán)') : ''}:</strong> {describeLate(cur)}.
    </>;
  };
  // Ngày quán nghỉ: lịch âm lịch mỗi tháng (vd. mùng 1 và rằm) + ngày thêm tay; ngày theo lịch mà quán mở thì bấm "Mở cửa".
  // Người được nhận lương ngày nghỉ có đủ 1 ngày công.
  const weekday = d => ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][new Date(`${d}T00:00:00Z`).getUTCDay()];
  const closedDaysEditor = () => {
    const today = vnToday(), shown = d => d.split('-').reverse().join('/');
    const from = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`) - 31 * 86400000).toISOString().slice(0, 10);
    const to = new Date(Date.parse(`${today}T00:00:00Z`) + 92 * 86400000).toISOString().slice(0, 10);
    const list = shopClosedDays({ rules: payrollMonth.closedRules, rows: payrollMonth.closedRows, from, to, withSkipped: true });
    const rules = [...(payrollMonth.closedRules || [])].sort((a, b) => String(a.valid_from).localeCompare(String(b.valid_from)));
    const rule = rules.filter(r => String(r.valid_from) <= today).pop() || null;
    const day = draftOf('closed:day', ''), note = draftOf('closed:note', '');
    const lunarText = draftOf('closed:lunar', (rule?.lunar_days || []).join(', '));
    const lunarLabel = ds => ds.map(n => (n === 1 ? 'mùng 1' : n === 15 ? 'rằm (15)' : n < 11 ? `mùng ${n}` : `${n}`)).join(' và ');
    const saveRule = () => {
      const days = lunarText.split(/[^\d]+/).filter(Boolean).map(Number);
      if (days.some(n => n < 1 || n > 30)) return alert('Ngày âm lịch từ 1 đến 30.');
      editAction('save_closed_rule', { lunar_days: days }, days.length ? null : 'Thôi nghỉ theo âm lịch từ hôm nay?', 'closed:lunar');
    };
    const lunarChanged = lunarText.split(/[^\d]+/).filter(Boolean).join(',') !== (rule?.lunar_days || []).join(',');
    return (
      <div className="ps-closed">
        <SetRow label="🌙 Nghỉ âm lịch mỗi tháng" sub={rule?.lunar_days?.length ? `đang nghỉ ${lunarLabel(rule.lunar_days)} (từ ${shown(String(rule.valid_from))})` : 'chưa đặt — gõ ngày, vd 1, 15'}>
          <input className="num wide" placeholder="1, 15" value={lunarText} onChange={e => setDraft('closed:lunar', e.target.value)} />
          {lunarChanged && <button className="btn-primary ps-sm" onClick={saveRule}>Lưu</button>}
        </SetRow>
        {list.length === 0 && <div className="ps-status">Không có ngày quán nghỉ nào từ tháng trước tới 3 tháng tới.</div>}
        {list.map(d => (
          <div key={d.day} className={`ps-row day ${d.skipped ? 'skipped' : ''}`}>
            <div className="ps-row-label">
              <span className="day-date">{weekday(d.day)} {shown(d.day)}</span>
              <small>
                {d.source === 'lunar' ? `${d.lunar.day === 1 ? 'Mùng 1' : d.lunar.day === 15 ? 'Rằm' : `Ngày ${d.lunar.day}`} tháng ${d.lunar.month}${d.lunar.leap ? ' nhuận' : ''} âm` : d.note || 'Thêm tay'}
                {d.skipped ? ' · quán mở' : ''}{d.day === today ? ' · hôm nay' : ''}
              </small>
            </div>
            <div className="ps-row-ctl">
              {d.source === 'lunar' && !d.skipped && <button style={smallBtn} onClick={() => editAction('skip_closed_day', { day: d.day }, `Ngày ${shown(d.day)} quán vẫn mở cửa (không tính ngày nghỉ)?`)}>Mở cửa</button>}
              {(d.source === 'manual' || d.skipped) && <button style={{ ...smallBtn, color: '#dc2626', borderColor: '#fecaca', background: '#fff5f5' }}
                onClick={() => editAction('delete_closed_day', { day: d.day }, d.skipped ? `Ngày ${shown(d.day)} quay lại nghỉ theo lịch?` : `Xoá ngày quán nghỉ ${shown(d.day)}?`)}>{d.skipped ? 'Nghỉ lại' : 'Xoá'}</button>}
            </div>
          </div>
        ))}
        <div className="ps-apply add">
          <input type="date" value={day} aria-label="Ngày quán nghỉ" onChange={e => setDraft('closed:day', e.target.value)} />
          <input className="grow" placeholder="Ghi chú (vd: nghỉ định kỳ)" value={note} onChange={e => setDraft('closed:note', e.target.value)} />
          <button className="btn-primary ps-sm" onClick={() => (day ? editAction('save_closed_day', { day, note }, null, 'closed:') : alert('Chọn ngày quán nghỉ.'))}>+ Thêm</button>
        </div>
      </div>
    );
  };
  // Từng người có nhận lương ngày quán nghỉ không (mặc định: lương tháng có, theo giờ / theo ngày không).
  const holidayEditor = staffId => {
    const flag = (payrollMonth.holidayPay || []).find(h => h.staff_id === staffId);
    const value = flag ? (flag.paid ? 'yes' : 'no') : 'default', type = hourlyEditOf(staffId).currentType;
    return (
      <select aria-label="Ngày quán nghỉ có lương không" value={value}
        onChange={e => editAction('save_holiday_pay', { staff_id: staffId, paid: e.target.value === 'yes' ? true : e.target.value === 'no' ? false : null })}>
        <option value="default">Mặc định ({type === 'month' ? 'lương tháng: có lương' : `theo ${payUnitText[type]}: không lương`})</option>
        <option value="yes">Có nhận lương (đủ 1 ngày công)</option>
        <option value="no">Không nhận lương</option>
      </select>
    );
  };
  // Kỳ trả lương của một người: chốt theo tháng như cũ, hoặc mỗi N ngày (5, 7, 10…) từ ngày bắt đầu. Đổi số ngày thì kỳ đang chạy
  // vẫn tính từ ngày sau lần trả gần nhất. Ngày bắt đầu mặc định: đầu tháng này (hoặc ngày bắt đầu trả theo ngày / giờ nếu muộn hơn)
  // để những ngày đã làm trong tháng vào kỳ đầu.
  const cycleOf = staffId => cycles.people.find(p => p.staff_id === staffId) || null;
  const showCycle = (staffId, pay) => pay.type !== 'month' || pay.currentType !== 'month' || !!cycleOf(staffId);
  const cycleEditor = staffId => {
    if (!cycles.ready) return <span style={{ color: '#64748b', fontSize: '0.8rem' }}>Web đang cập nhật phần trả lương theo kỳ, thử lại sau ít phút.</span>;
    const cur = cycleOf(staffId), curEvery = cur?.every_days || 0, k = f => `cycle:${staffId}:${f}`;
    const choice = draftOf(k('every'), !curEvery ? '0' : CYCLE_PRESETS.includes(curEvery) ? String(curEvery) : 'custom');
    const custom = draftOf(k('custom'), curEvery && !CYCLE_PRESETS.includes(curEvery) ? String(curEvery) : '');
    const pay = hourlyEditOf(staffId), monthStart = `${vnToday().slice(0, 7)}-01`, rateFrom = pay.current ? String(pay.current.valid_from).slice(0, 10) : '';
    const start = draftOf(k('start'), rateFrom > monthStart ? rateFrom : monthStart);
    const every = choice === 'custom' ? Number(custom) || 0 : Number(choice);
    const name = staffList.find(x => x.id === staffId)?.full_name || '';
    const box = {};
    // Ngày phát cố định (kỳ 7 ngày): thứ trong tuần; '' = theo lần trả (không cố định).
    const curWd = cur ? paydayWeekday(cur) : null;
    const wdChoice = draftOf(k('wd'), curWd === null ? '' : String(curWd));
    const wdChanged = every === 7 && wdChoice !== (curWd === null ? '' : String(curWd));
    const save = () => {
      if (choice === 'custom' && !(every >= 1 && every <= MAX_CYCLE_DAYS)) return alert(`Nhập số ngày của kỳ, từ 1 tới ${MAX_CYCLE_DAYS}.`);
      return editAction('save_pay_cycle', { staff_id: staffId, every_days: every, ...(cur ? {} : { start_day: start }), ...(every === 7 ? { payday_weekday: wdChoice } : { payday_anchor: '' }) },
        every ? null : `Thôi trả lương theo kỳ cho ${name}? Lương chốt cuối tháng như cũ (các lần đã trả vẫn được trừ ở bảng lương tháng).`, `cycle:${staffId}:`);
    };
    return (
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: '0.82rem' }}>
        <select style={box} value={choice} onChange={e => setDraft(k('every'), e.target.value)}>
          <option value="0">Chốt theo tháng</option>
          {CYCLE_PRESETS.map(n => <option key={n} value={n}>Mỗi {n} ngày{n === 7 ? ' (1 tuần)' : ''}</option>)}
          <option value="custom">Số ngày khác…</option>
        </select>
        {choice === 'custom' && <input style={{ ...box, width: 70 }} inputMode="numeric" placeholder="Số ngày" value={custom} onChange={e => setDraft(k('custom'), e.target.value.replace(/\D/g, ''))} />}
        {!cur && every > 0 && (
          <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>bắt đầu từ
            <input type="date" style={box} value={start} min="2026-11-01" onChange={e => setDraft(k('start'), e.target.value)} />
          </label>
        )}
        {every === 7 && (
          <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}>phát lương
            <select style={box} value={wdChoice} onChange={e => setDraft(k('wd'), e.target.value)}>
              <option value="">theo lần trả</option>
              {['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'].map((t, i) => <option key={i} value={i}>mỗi {t}</option>)}
            </select>
          </label>
        )}
        {(every !== curEvery || wdChanged) && <button style={{ ...smallBtn, background: '#111827', borderColor: '#111827', color: 'white' }} onClick={save}>Lưu kỳ</button>}
        <span style={{ color: '#64748b' }}>
          {cur ? `Kỳ này ${ddmm(cur.period.start)} → ${ddmm(cur.period.payday)}, phát lương ngày ${ddmm(cur.period.payday)}${cur.period.fixed ? ' (ngày phát cố định)' : ''}.`
            : every > 0 ? `Kỳ đầu ${ddmm(start)} → ${ddmm(addDays(start, every - 1))}, phát lương ngày ${ddmm(addDays(start, every - 1))}.` : 'Chốt lương cuối tháng như cũ.'}
        </span>
      </div>
    );
  };
  // Khung Sửa của Bảng lương chỉ còn số liệu tháng (từng ngày, chấm công, ứng, phạt, thưởng); cài đặt của người đó (lương, tăng ca,
  // kỳ trả lương, ca, đi trễ / về sớm, ngày quán nghỉ, chấm công) ở Cài đặt → tên người đó — một dòng tóm tắt + nút mở đúng người.
  // Các khoản phạt của một người trong tháng đang xem, mới nhất lên đầu (khoản cũ chưa có ngày nằm cuối).
  const finesOf = staffId => violations.filter(v => v.staff_id === staffId)
    .map(v => ({ v, m: payrollMonth.violationMeta.find(x => x.violation_id === v.id) || null }))
    .sort((a, b) => String(b.m?.fine_date || '').localeCompare(String(a.m?.fine_date || '')));
  // Ô Vi phạm của Bảng lương: tổng tiền + số lỗi, bấm để mở / đóng danh sách.
  // Lần bị báo lỗi chủ bỏ qua trong tháng (nhắc nhở, không trừ tiền) — vẫn lưu trong bảng lương để sau đối chiếu.
  const dismissedOf = staffId => (payrollMonth.peerDismissed || []).filter(x => x.staff_id === staffId).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const vioCell = (staffId, c) => {
    const list = finesOf(staffId), open = detail?.id === staffId && detail.kind === 'fines', unpriced = list.filter(x => !(Number(x.v.amount) > 0) && !waivedFine(x.v)).length;
    const warned = dismissedOf(staffId).length;
    if (!list.length && !warned) return cellBtn(staffId, 'fines', false, <span style={{ color: '#94a3b8' }}>—</span>);
    return (
      <button onClick={() => setDetail(open ? null : { id: staffId, kind: 'fines' })} title="Bấm để xem từng lỗi"
        style={{ border: '1px solid #fecaca', background: open ? '#fee2e2' : '#fff5f5', borderRadius: 6, padding: '3px 8px', cursor: 'pointer', textAlign: 'left', font: 'inherit' }}>
        <span style={{ color: '#ef4444', fontWeight: 700, whiteSpace: 'nowrap' }}>{c.vioAmt > 0 ? `-${formatMoney(c.vioAmt)}` : '0đ'}</span>
        <div style={{ fontSize: '0.72rem', color: '#b91c1c', whiteSpace: 'nowrap' }}>{list.length} lỗi {open ? '▴' : '▾'}</div>
        {unpriced > 0 && <div style={{ fontSize: '0.7rem', color: '#b45309', whiteSpace: 'nowrap' }}>{unpriced} chưa định tiền</div>}
        {warned > 0 && <div style={{ fontSize: '0.7rem', color: '#1d4ed8', whiteSpace: 'nowrap' }}>{warned} nhắc nhở</div>}
      </button>
    );
  };
  // Danh sách lỗi mở ra dưới dòng của người đó: ngày, lỗi (🤖 máy gợi ý, 🙋 nhân viên tự ghi), ghi chú, ai ghi lúc nào, số tiền.
  // Khoản phạt từ báo lỗi đồng nghiệp: ai báo, ghi thêm, ảnh làm chứng (chỉ chủ thấy; link ảnh hết hạn sau 1 giờ, tải lại trang là có link mới).
  // Người bị báo đã bấm "Tôi đã xem" ở mục Thông báo lỗi chưa (bằng chứng nhân viên đã biết).
  const seenText = at => (at
    ? <span style={{ color: '#15803d', fontWeight: 700 }}> · 👁 NV đã xem {whenText(at)}</span>
    : <span style={{ color: '#b45309' }}> · NV chưa xem</span>);
  const peerFineInfo = violationId => {
    const p = (payrollMonth.peerFines || []).find(x => x.violation_id === violationId);
    if (!p) return null;
    return <div style={{ fontSize: '0.72rem', color: '#991b1b' }}>🚩 đồng nghiệp báo{p.reporter ? `: ${p.reporter}` : ''}{p.note ? ` · ${p.note}` : ''}
      {p.photo && <> · <a href={p.photo} target="_blank" rel="noreferrer" style={{ color: '#2563eb', fontWeight: 700 }}>📷 Xem ảnh</a></>}
      {seenText(p.seen_at)}</div>;
  };
  // Sửa tiền / xoá từng khoản phạt ngay trong danh sách: lưu xong bảng lương tính lại. Lương tháng của người đó đã chốt thì chỉ xem
  // (máy chủ cũng chặn) — mở chốt trước rồi sửa.
  // Khoản phạt chủ sửa về 0đ = miễn phạt (khác 0đ chưa định tiền).
  const waivedIds = new Set(payrollMonth.fineWaivers || []);
  const waivedFine = v => !(Number(v.amount) > 0) && waivedIds.has(v.id);
  const fineMoneyCell = (v, m, locked) => {
    const waived = waivedFine(v), priced = Number(v.amount) > 0 || waived, key = `fine:${v.id}`, editing = drafts[key] !== undefined;
    // 0 = miễn phạt (giữ lỗi, không trừ tiền).
    const save = () => {
      const raw = String(draftOf(key, '')).replace(/\D/g, '');
      if (raw === '') { alert('Nhập số tiền phạt (0 = miễn phạt). Muốn bỏ hẳn khoản này thì bấm 🗑.'); return; }
      if (priced && Number(raw) === Number(v.amount)) { dropDrafts(key); return; }
      editAction('edit_violation', { id: v.id, amount: raw }, null, key);
    };
    const iconBtn = { border: 'none', background: 'none', cursor: 'pointer', padding: '2px 4px', fontSize: '0.85rem', lineHeight: 1 };
    if (locked) return <span style={{ color: waived ? '#1d4ed8' : priced ? '#dc2626' : '#b45309' }}>{waived ? '0đ · miễn phạt' : priced ? `-${formatMoney(v.amount)}` : 'chưa định tiền'}</span>;
    return (
      <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        {editing || !priced ? <>
          <input style={{ ...moneyBox, width: 88, textAlign: 'right' }} inputMode="numeric" placeholder={priced ? '' : 'Định tiền'} aria-label="Tiền phạt"
            autoFocus={editing} value={typedMoney(draftOf(key, ''))} onChange={e => setDraft(key, e.target.value.replace(/\D/g, ''))}
            onKeyDown={e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') dropDrafts(key); }} />
          <button style={{ ...smallBtn, background: '#111827', borderColor: '#111827', color: 'white' }} onClick={save}>Lưu</button>
          {editing && priced && <button style={smallBtn} onClick={() => dropDrafts(key)}>Huỷ</button>}
        </> : (
          <button onClick={() => setDraft(key, String(Math.round(Number(v.amount))))} title="Bấm để sửa số tiền"
            style={{ ...iconBtn, color: waived ? '#1d4ed8' : '#dc2626', fontWeight: 700, fontSize: 'inherit', borderBottom: '1px dashed #fca5a5', borderRadius: 0 }}>{waived ? '0đ · miễn phạt' : `-${formatMoney(v.amount)}`} ✏️</button>
        )}
        <button style={iconBtn} title="Xoá khoản phạt" aria-label="Xoá khoản phạt" onClick={() => handleDeleteViolation(v.id, !!m?.kind)}>🗑</button>
      </span>
    );
  };
  const finesPanel = s => {
    const list = finesOf(s.id), total = list.reduce((a, x) => a + Number(x.v.amount || 0), 0), warned = dismissedOf(s.id);
    const dayOf = iso => ddmm(new Date(Date.parse(iso) + 7 * 3600000).toISOString().slice(0, 10));
    const locked = !!calcSalary(s.id).locked;
    return (
      <div style={{ background: '#fffafa', borderTop: '1px solid #fee2e2', padding: '10px 12px' }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
          <strong style={{ fontSize: '0.85rem' }}>⚠️ Vi phạm tháng {selMonth}/{selYear} — {s.full_name}: {list.length} lỗi, trừ <span style={{ color: '#dc2626' }}>{formatMoney(total)}</span>
            {warned.length > 0 && <span style={{ color: '#1d4ed8' }}> · {warned.length} nhắc nhở</span>}</strong>
          <button style={smallBtn} onClick={() => setDetail(null)}>Đóng</button>
        </div>
        <div style={{ fontSize: '0.74rem', color: locked ? '#b45309' : '#64748b', marginBottom: 6 }}>
          {locked ? '🔒 Lương tháng này của người này đã chốt: mở chốt rồi mới sửa / xoá được.' : 'Bấm vào số tiền để sửa (0 = miễn phạt: giữ lỗi, không trừ lương), 🗑 để xoá. Lưu xong bảng lương tự tính lại.'}
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="payroll-table detail-list" style={{ width: '100%', maxWidth: 640, fontSize: '0.8rem' }}>
            <thead><tr><th style={{ padding: '6px 10px' }}>Ngày</th><th style={{ padding: '6px 10px' }}>Lỗi / lý do</th><th style={{ padding: '6px 10px', textAlign: 'right' }}>Số tiền</th></tr></thead>
            <tbody>
              {list.map(({ v, m }) => (
                <tr key={v.id}>
                  <td style={{ padding: '6px 10px', whiteSpace: 'nowrap', verticalAlign: 'top', fontWeight: 700 }}>{m?.fine_date ? `${weekday(m.fine_date)} ${ddmm(m.fine_date)}` : '—'}</td>
                  <td data-label="" className="detail-wide" style={{ padding: '6px 10px', verticalAlign: 'top' }}>
                    {m?.kind ? '🤖 ' : ''}{m?.self_reported ? '🙋 ' : ''}{v.reason || '(không ghi lý do)'}
                    {m?.note && <div style={{ fontSize: '0.74rem', color: '#475569' }}>{m.note}</div>}
                    {peerFineInfo(v.id)}
                    <div style={{ fontSize: '0.7rem', color: m?.self_reported ? '#b45309' : '#94a3b8' }}>
                      {m?.self_reported ? 'nhân viên tự ghi' : m?.recorded_by ? `ghi bởi ${m.recorded_by}` : 'chủ ghi'}{m?.kind && !m?.self_reported ? ' · lỗi máy gợi ý' : ''}
                      {v.created_at ? ` lúc ${hhmm(v.created_at)} ${dayOf(v.created_at)}` : ''}
                    </div>
                  </td>
                  <td className="detail-money" style={{ padding: '6px 10px', textAlign: 'right', whiteSpace: 'nowrap', verticalAlign: 'top', fontWeight: 700 }}>
                    {fineMoneyCell(v, m, locked)}
                  </td>
                </tr>
              ))}
              {/* Bị báo lỗi nhưng chủ bỏ qua: không trừ tiền, vẫn lưu (ai báo, ảnh, NV đã xem chưa) để sau đối chiếu. */}
              {warned.map(x => (
                <tr key={`warn-${x.id}`} style={{ background: '#f8fbff' }}>
                  <td style={{ padding: '6px 10px', whiteSpace: 'nowrap', verticalAlign: 'top', fontWeight: 700 }}>{x.date ? `${weekday(x.date)} ${ddmm(x.date)}` : '—'}</td>
                  <td data-label="" className="detail-wide" style={{ padding: '6px 10px', verticalAlign: 'top' }}>
                    🚩 {x.reason}
                    <div style={{ fontSize: '0.72rem', color: '#1e40af' }}>đồng nghiệp báo{x.reporter ? `: ${x.reporter}` : ''}{x.note ? ` · ${x.note}` : ''}
                      {x.photo && <> · <a href={x.photo} target="_blank" rel="noreferrer" style={{ color: '#2563eb', fontWeight: 700 }}>📷 Xem ảnh</a></>}{seenText(x.seen_at)}</div>
                    <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>bỏ qua{x.decided_by ? ` bởi ${x.decided_by}` : ''}{x.decided_at ? ` lúc ${whenText(x.decided_at)}` : ''}{x.admin_note ? ` · ${x.admin_note}` : ''}</div>
                  </td>
                  <td className="detail-money" style={{ padding: '6px 10px', textAlign: 'right', whiteSpace: 'nowrap', verticalAlign: 'top', color: '#1d4ed8', fontWeight: 700 }}>nhắc nhở</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 4 }}>🤖 lỗi máy gợi ý từ chấm công · 🙋 nhân viên tự ghi · 🚩 đồng nghiệp báo (nhắc nhở = chủ bỏ qua, không trừ tiền). 👁 = người bị báo đã bấm &quot;Tôi đã xem&quot; ở mục Thông báo lỗi. Tiền trừ vì đi trễ / về sớm tự động nằm ở cột Vào trễ / Về sớm, không ở đây.</div>
        {currentUser?.role === 'admin' && !locked && <div style={{ marginTop: 8, background: 'white', border: '1px solid #fee2e2', borderRadius: 10, padding: '6px 12px' }}>
          <strong style={{ fontSize: '0.8rem' }}>＋ Ghi lỗi mới</strong>{payParts(s).addFine}</div>}
      </div>
    );
  };
  // Đơn ứng lương / báo nghỉ của một người trong tháng đang xem (bỏ đơn đã từ chối).
  const monthRequests = (staffId, type) => requests.filter(r => r.staff_id === staffId && r.month === selMonth && r.year === selYear && r.request_type === type && r.status !== 'rejected');
  // 📋 Tổng kết lương của một người (chủ xem, cùng khung nhân viên xem ở Lương của tôi).
  const summaryBtn = (s, style) => (
    <button type="button" onClick={e => { e.stopPropagation(); setSummaryFor(s.id); }}
      style={{ border: '1px solid #bfdbfe', background: '#eff6ff', color: '#1d4ed8', borderRadius: 8, padding: '4px 10px', fontSize: '0.76rem', fontWeight: 700, cursor: 'pointer', ...style }}>📋 Tổng kết lương</button>
  );
  const ownerSummary = () => {
    const s = summaryFor && staffList.find(x => x.id === summaryFor);
    if (!s) return null;
    const c = salaryOf(s.id);
    return <PaySummary c={{ ...c, year: c.year || selYear, month: c.month || selMonth }} name={s.full_name} running={!c.locked && vnToday().slice(0, 7) === `${selYear}-${fmt(selMonth)}`} onClose={() => setSummaryFor(null)}
      lateCount={lateTallyOf(s.id).count} forgot={talliesOf(s.id).forgotten || []}
      fines={finesOf(s.id).map(({ v, m }) => ({ date: m?.fine_date || null, reason: v.reason, amount: v.amount, waived: waivedFine(v), note: m?.note || null }))}
      advances={monthRequests(s.id, 'advance').filter(r => r.status === 'approved').map(r => ({ day: String(r.created_at || '').slice(0, 10) || null, amount: r.amount }))} />;
  };
  // Một dòng của phiếu lương trên điện thoại: tên trái, số phải; có kind + has thì bấm được ("›") và mở chi tiết ngay dưới dòng.
  const slipRow = (s, { label, sub = null, value, tone = '', kind = null, has: hasItems = false }) => {
    const has = hasItems || (!!kind && currentUser?.role === 'admin');
    const open = has && detail?.id === s.id && detail.kind === kind;
    const body = <>
      <span className="slip-label">{label}{sub && <small>{sub}</small>}</span>
      <span className={`slip-value ${tone}`}>{value}</span>
      <span className={`slip-chev ${open ? 'open' : ''}`} aria-hidden="true">{has ? '›' : ''}</span>
    </>;
    return (
      <React.Fragment key={label}>
        {has
          ? <button type="button" className={`slip-row ${open ? 'open' : ''}`} aria-expanded={open} onClick={() => setDetail(open ? null : { id: s.id, kind })}>{body}</button>
          : <div className="slip-row">{body}</div>}
        {open && <div className="slip-detail">{detailPanel(s, kind)}</div>}
      </React.Fragment>
    );
  };
  // Ô bấm được của Bảng lương: giữ nguyên nội dung ô, thêm khung + mũi tên; không có gì để xem thì để nguyên.
  // Admin bấm được mọi ô (kể cả ô trống) để sửa / thêm ngay phần đó.
  const cellBtn = (staffId, kind, has, children) => {
    const canEdit = currentUser?.role === 'admin';
    if (!has && !canEdit) return children;
    const open = detail?.id === staffId && detail.kind === kind;
    return (
      <button onClick={() => setDetail(open ? null : { id: staffId, kind })} title={canEdit ? 'Bấm để xem, sửa, thêm' : 'Bấm để xem từng ngày'}
        style={{ border: '1px solid #cbd5e1', background: open ? '#dbeafe' : '#f8fafc', borderRadius: 6, padding: '3px 8px', cursor: 'pointer', textAlign: 'left', font: 'inherit', color: 'inherit' }}>
        {children}<div style={{ fontSize: '0.68rem', color: '#2563eb', whiteSpace: 'nowrap' }}>{open ? 'đóng ▴' : canEdit ? (has ? 'xem, sửa ▾' : 'sửa, thêm ▾') : 'xem ▾'}</div>
      </button>
    );
  };
  // Từng ngày làm của một người trong tháng: giờ vào / ra, ca, vào sớm / trễ / ra dư / về sớm (giống số đếm ở Bảng lương) và tiền trừ.
  const dayDetailsOf = staffId => {
    const key = `${selYear}-${fmt(selMonth)}`, daily = new Map((calcSalary(staffId).daily || []).map(d => [d.day, d]));
    const out = [];
    for (const [day, list] of groupByWorkDay(attendance.filter(a => a.staff_id === staffId && !a.face_hold), rules)) {
      if (day.slice(0, 7) !== key) continue;
      const f = dayFlags(list, rules), d = daily.get(day), closed = monthClosedDays.some(x => x.day === day);
      out.push({ day, list, d, shift: rules ? shiftOf(rules, staffId, day) : null, first: list[0], last: list[list.length - 1],
        early: f.early, stay: f.stayed, late: d ? d.late : closed ? 0 : f.late, leftEarly: closed ? 0 : f.leftEarly });
    }
    return out.sort((a, b) => b.day.localeCompare(a.day));
  };
  // Giờ ngoài ca của một lượt có được cộng tiền không (người không tăng ca thì không cộng).
  const extraStatus = (staffId, a) => {
    if (!a?.clock_out) return { text: 'chưa ra ca', color: '#94a3b8' };
    const h = hoursOf(a), r = reviewMap[a.id];
    if (!(h.earlyMs + h.stayMs)) return { text: 'trong số phút cho lệch', color: '#94a3b8' };
    if (!overtimeOn(staffId)) return { text: 'không tăng ca (không cộng tiền)', color: '#64748b' };
    if (r) return r.status === 'approved' ? { text: 'đã cho tính tăng ca', color: '#16a34a' } : { text: 'không tính', color: '#64748b' };
    return h.autoExtra ? { text: 'tự tính tăng ca', color: '#16a34a' } : { text: 'chờ duyệt', color: '#b45309' };
  };
  const DETAIL_TITLES = { early: '🌅 Vào sớm', late: '⏰ Vào trễ', stay: '🌙 Ra dư', leftEarly: '🚪 Về sớm', advance: '💵 Ứng lương', absent: '🛌 Nghỉ',
    claims: '🧾 Chi hộ quán', claimcut: '🧾 Chi hộ quán', drinks: '🍺 Nước uống', base: '💰 Lương cơ bản', days: '📅 Ngày công', hours: '🕒 Giờ làm', ot: '⏱ Tăng ca' };
  // Phần sửa / thêm của admin mở ngay dưới ô (replace: thay hẳn danh sách chỉ-xem vì phần sửa đã có đủ từng dòng).
  const DAY_KINDS = { early: 'Ngày có vào sớm', late: 'Ngày có vào trễ', stay: 'Ngày có ra dư', leftEarly: 'Ngày có về sớm' };
  const editorOf = (s, kind) => {
    const x = payParts(s);
    if (DAY_KINDS[kind]) return { replace: true, el: x.days(f => f[kind] > 0, `✏️ ${DAY_KINDS[kind]}: sửa giờ vào / ra, thêm lượt`) };
    if (kind === 'days' || kind === 'hours') return { replace: true, el: x.days() };
    if (kind === 'ot') return { replace: true, el: x.days(f => f.ot, '✏️ Ngày có giờ ngoài ca: cho tính / không tính tăng ca, sửa giờ') };
    if (kind === 'advance') return { replace: true, el: x.advances };
    if (kind === 'drinks') return { replace: true, el: x.drinks };
    if (kind === 'base') return { replace: true, el: x.base };
    if (kind === 'absent') return { replace: false, el: x.absences };
    return null;
  };
  // Danh sách mở dưới dòng của người đó khi bấm một ô của Bảng lương.
  const detailPanel = (s, kind) => {
    if (kind === 'fines') return finesPanel(s);
    const c = calcSalary(s.id), isAdmin = currentUser?.role === 'admin';
    const editor = isAdmin ? editorOf(s, kind) : null;
    const th = { padding: '6px 10px', whiteSpace: 'nowrap' }, td = { padding: '6px 10px', verticalAlign: 'top' };
    const dayCell = day => <td style={{ ...td, whiteSpace: 'nowrap', fontWeight: 700 }}>{weekday(day)} {ddmm(day)}</td>;
    const shiftText = x => (x.shift ? `${x.shift.start}–${x.shift.end}${x.shift.own ? ' riêng' : ''}` : '—');
    const vnDay = iso => new Date(Date.parse(iso) + 7 * 3600000).toISOString().slice(0, 10);
    let head = [], rows = [], summary = '', editHint = null;
    if (kind === 'base') summary = baseText(c) || 'chưa đặt lương';
    else if (kind === 'days') summary = daysText(c);
    else if (kind === 'hours') summary = `${fmtNum(c.totalWorkH)} giờ${c.pendingH > 0 ? `, +${fmtNum(c.pendingH)} giờ ngoài ca chờ duyệt` : ''}`;
    else if (kind === 'ot') summary = `${fmtNum(c.otHours)} giờ, +${formatMoney(c.otAmt)}${overtimeOn(s.id) ? '' : ' (người này không tăng ca)'}`;
    else if (['early', 'late', 'stay', 'leftEarly'].includes(kind)) {
      const days = dayDetailsOf(s.id).filter(x => x[kind] > 0), total = days.reduce((a, x) => a + x[kind], 0);
      const cutOf = x => (kind === 'late' ? x.d?.lateCut || 0 : kind === 'leftEarly' ? x.d?.earlyCut || 0 : 0);
      const cutTotal = days.reduce((a, x) => a + cutOf(x), 0);
      summary = `${days.length} lần, tổng ${durationText(total)}${cutTotal ? `, trừ ${formatMoney(cutTotal)}` : ''}`;
      const isIn = kind === 'early' || kind === 'late';
      head = ['Ngày', 'Ca', isIn ? 'Giờ vào' : 'Giờ ra', DETAIL_TITLES[kind].split(' ').slice(1).join(' '), kind === 'early' || kind === 'stay' ? 'Tiền' : 'Trừ lương'];
      rows = days.map(x => {
        const a = isIn ? x.first : x.last, cut = cutOf(x), st = extraStatus(s.id, a);
        const breakdown = kind === 'late' ? (c.lateList || []).find(l => l.day === x.day) : null;
        return (
          <tr key={x.day}>
            {dayCell(x.day)}
            <td data-label={head[1]} style={{ ...td, whiteSpace: 'nowrap' }}>{shiftText(x)}</td>
            <td data-label={head[2]} style={{ ...td, whiteSpace: 'nowrap', fontWeight: 600 }}>{isIn ? hhmm(a.clock_in) : a.clock_out ? hhmm(a.clock_out) : 'chưa ra'}</td>
            <td data-label={head[3]} style={{ ...td, whiteSpace: 'nowrap', color: kind === 'late' || kind === 'leftEarly' ? '#c2410c' : undefined }}>{durationText(x[kind])}</td>
            <td data-label={head[4]} className={kind === 'late' || kind === 'leftEarly' ? 'detail-money' : undefined} style={td}>
              {kind === 'early' || kind === 'stay'
                ? <span style={{ color: st.color }}>{st.text}{x.d?.extraAmt > 0 ? ` · tăng ca ngày đó +${formatMoney(x.d.extraAmt)}` : ''}</span>
                : cut > 0 ? <><strong style={{ color: '#dc2626' }}>−{formatMoney(cut)}</strong>
                  {breakdown && breakdown.fixed > 0 && breakdown.perMinute > 0 && <div style={{ fontSize: '0.7rem', color: '#64748b' }}>{formatMoney(breakdown.fixed)} mỗi lần + {formatMoney(breakdown.perMinute)} theo phút</div>}</>
                  : <span style={{ color: '#94a3b8' }}>không trừ{x.d?.closed ? ' (ngày quán nghỉ)' : ''}</span>}
            </td>
          </tr>
        );
      });
      editHint = 'Giờ vào / ra sai thì sửa ở ✏️ Sửa → Từng ngày trong tháng.';
    } else if (kind === 'advance') {
      const list = monthRequests(s.id, 'advance')
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      summary = `${list.length} lần, đã trừ ${formatMoney(c.advAmt)}`;
      head = ['Ngày', 'Lý do', 'Số tiền', 'Trạng thái'];
      rows = list.map(r => (
        <tr key={r.id}>
          {dayCell(vnDay(r.created_at))}
          <td data-label="Lý do" style={td}>{r.reason || '—'}</td>
          <td data-label="Số tiền" className="detail-money" style={{ ...td, whiteSpace: 'nowrap', fontWeight: 700, color: '#dc2626' }}>−{formatMoney(r.amount)}</td>
          <td data-label="Trạng thái" style={{ ...td, whiteSpace: 'nowrap', color: r.status === 'pending' ? '#b45309' : '#16a34a' }}>{r.status === 'pending' ? 'chờ duyệt (chưa trừ)' : 'đã duyệt, đã trừ'}</td>
        </tr>
      ));
      editHint = 'Sửa số tiền, duyệt hoặc xoá ở ✏️ Sửa → Ứng lương.';
    } else if (kind === 'absent') {
      // Từng ngày nghỉ (quán mở, không quét mã): có phép / không phép, lý do, 0đ. Sau đó các đơn báo nghỉ chưa thành ngày nghỉ ở trên
      // (chưa tới ngày, hoặc ngày đó vẫn đi làm).
      const list = monthRequests(s.id, 'absent'), off = offInfo(s.id);
      const leaveOf = id => (payrollMonth.leaveDays || []).find(l => l.request_id === id);
      const covered = new Set(off.list.map(x => x.req?.id).filter(Boolean));
      summary = `${off.list.length} ngày nghỉ${off.list.length ? ` (${off.approved} có phép, ${off.unexcused} không phép)` : ''} · không lương`;
      head = ['Ngày nghỉ', 'Loại', 'Lý do', 'Tiền ngày'];
      rows = [
        ...[...off.list].reverse().map(({ day, req }) => (
          <tr key={day}>
            {dayCell(day)}
            <td data-label="Loại" style={{ ...td, fontWeight: 600, color: req?.status === 'approved' ? '#1d4ed8' : '#b91c1c' }}>{offKind(req)}</td>
            <td data-label="Lý do" style={td}>{req?.reason || '—'}</td>
            <td data-label="Tiền ngày" className="detail-money" style={{ ...td, whiteSpace: 'nowrap', color: '#94a3b8', fontWeight: 700 }}>0đ · không lương</td>
          </tr>
        )),
        ...list.filter(r => !covered.has(r.id)).map(r => {
          const l = leaveOf(r.id), ahead = l && String(l.from_date).slice(0, 10) > vnToday();
          return (
            <tr key={r.id}>
              <td style={{ ...td, whiteSpace: 'nowrap', fontWeight: 700 }}>{l ? `${ddmm(l.from_date)}${l.to_date !== l.from_date ? ` – ${ddmm(l.to_date)}` : ''}` : `gửi ${ddmm(vnDay(r.created_at))}`}</td>
              <td data-label="Loại" style={{ ...td, color: r.status === 'pending' ? '#b45309' : '#16a34a' }}>Đơn báo nghỉ {fmtNum(r.days)} ngày · {r.status === 'pending' ? 'chờ duyệt' : 'đã duyệt'}{ahead ? ' · chưa tới ngày' : ' · ngày đó vẫn đi làm'}</td>
              <td data-label="Lý do" style={td}>{r.reason || '—'}</td>
              <td data-label="Tiền ngày" className="detail-money" style={{ ...td, color: '#94a3b8' }}>—</td>
            </tr>
          );
        }),
      ];
      editHint = c.rule === 'days' ? 'Ngày nghỉ không có ngày công nên không có lương ngày đó (đã trừ sẵn trong cột Ngày công, không trừ thêm khoản nào khác). Ngày quán nghỉ vẫn có lương. Xoá đơn ở ✏️ Sửa → Đơn báo nghỉ.' : 'Xoá đơn ở ✏️ Sửa → Đơn báo nghỉ.';
    } else if (kind === 'drinks') {
      // Nước / bia nhân viên tự ghi: ngày uống, lúc ghi, uống gì, mấy chai × giá; chủ xoá lần ghi sai.
      const list = c.drinkList || [];
      summary = `${list.length} lần, trừ ${formatMoney(c.drinkAmt || 0)}`;
      head = ['Ngày uống', 'Ghi lúc', 'Uống gì', 'Trừ lương'];
      rows = list.map(x => (
        <tr key={x.id}>
          {dayCell(x.day)}
          <td data-label="Ghi lúc" style={{ ...td, whiteSpace: 'nowrap' }}>{x.at ? `${hhmm(x.at)}${vnDay(x.at) !== x.day ? ` ${ddmm(vnDay(x.at))}` : ''}` : '—'}</td>
          <td data-label="Uống gì" style={td}><strong>{x.name}</strong> × {x.qty} · {formatMoney(x.price)}</td>
          <td data-label="Trừ lương" className="detail-money" style={{ ...td, whiteSpace: 'nowrap', fontWeight: 700, color: '#dc2626' }}>
            −{formatMoney(x.amount)}
            {isAdmin && !c.locked && <div><button style={{ ...smallBtn, marginTop: 4 }} onClick={() => payrollAction('delete_drink', { id: x.id }, `Xoá lần ghi "${x.name} × ${x.qty}" (${formatMoney(x.amount)}) của ${s.full_name}?`)}>Xoá</button></div>}
          </td>
        </tr>
      ));
      editHint = c.locked ? 'Lương tháng này đã chốt: mở chốt người này trước rồi mới xoá được.' : 'Nhân viên tự ghi, không tự xoá được. Ghi sai thì bấm Xoá.';
    } else if (kind === 'claims' || kind === 'claimcut') {
      // Từng khoản chi hộ tính vào lương tháng này: ngày chi, lúc nhân viên ghi, chi gì, cộng / trừ bao nhiêu.
      const list = c.claimList || [];
      summary = `${list.length} khoản${c.claimAmt > 0 ? `, cộng ${formatMoney(c.claimAmt)}` : ''}${c.claimCut > 0 ? `, trừ ${formatMoney(c.claimCut)}` : ''}`;
      head = ['Ngày chi', 'Ghi lúc', 'Chi gì', 'Lương'];
      rows = list.map(x => (
        <tr key={x.id}>
          {dayCell(x.day)}
          <td data-label="Ghi lúc" style={{ ...td, whiteSpace: 'nowrap' }}>{x.at ? `${hhmm(x.at)}${vnDay(x.at) !== x.day ? ` ${ddmm(vnDay(x.at))}` : ''}` : '—'}</td>
          <td data-label="Chi gì" style={td}><strong>{x.item}</strong> {formatMoney(x.amount)}{x.given > 0 ? ` · chủ đưa trước ${formatMoney(x.given)}` : ''}{x.note ? <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{x.note}</div> : null}</td>
          <td data-label="Lương" className="detail-money" style={{ ...td, whiteSpace: 'nowrap', fontWeight: 700, color: x.pay < 0 ? '#dc2626' : '#16a34a' }}>
            {x.pay < 0 ? `−${formatMoney(-x.pay)}` : `+${formatMoney(x.pay)}`}
            <div style={{ fontSize: '0.7rem', fontWeight: 400, color: '#64748b' }}>{x.pay < 0 ? 'tiền thừa chưa trả chủ' : x.given > 0 ? 'chi lố' : 'tự bỏ tiền'}</div>
          </td>
        </tr>
      ));
      editHint = 'Khoản ghi sai thì xoá ở Lương → Yêu cầu (mục Chi hộ quán).';
    }
    return (
      <div style={{ background: '#f8fbff', borderTop: '1px solid #dbeafe', padding: '10px 12px' }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
          <strong style={{ fontSize: '0.85rem' }}>{DETAIL_TITLES[kind]} tháng {selMonth}/{selYear} — {s.full_name}: {summary}</strong>
          {isAdmin && <button style={smallBtn} onClick={() => { setDetail(null); setExpandedSalaryStaff(s.id); }}>✏️ Mở Sửa cả người</button>}
          <button style={smallBtn} onClick={() => setDetail(null)}>Đóng</button>
        </div>
        {!editor?.replace && (rows.length === 0 ? <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>Không có gì trong tháng này.</div> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="payroll-table detail-list" style={{ width: '100%', maxWidth: 720, fontSize: '0.8rem' }}>
              <thead><tr>{head.map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
              <tbody>{rows}</tbody>
            </table>
          </div>
        ))}
        {!editor && editHint && <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 4 }}>{editHint}</div>}
        {editor && <div style={{ marginTop: 8 }}>{editor.el}</div>}
      </div>
    );
  };
  const settingsText = staffId => {
    const pay = hourlyEditOf(staffId), cycle = cycleOf(staffId), late = lateRuleOn(payrollMonth.lateRules, staffId, vnToday());
    const wage = pay.currentType === 'month' ? `Lương tháng ${formatMoney(Number(configs[staffId]?.base_salary) || 0)}` : `Lương 1 ${payUnitText[pay.currentType]} ${formatMoney(pay.current.hourly_rate)}`;
    const lateText = !late ? 'đi trễ không trừ' : late.on === false ? 'được phép đi trễ' : `trễ quá ${late.allowed} phút thì trừ`;
    return [wage, overtimeOn(staffId) ? 'có tăng ca' : 'không tăng ca', cycle?.every_days ? `trả mỗi ${cycle.every_days} ngày` : 'chốt cuối tháng', lateText].join(' · ');
  };
  // Một dòng ngắn của luật đi trễ / về sớm (vd "trễ quá 10 phút trừ 50.000đ + theo phút · về sớm quá 30 phút trừ theo phút").
  const lateBrief = (r, earlyDefault = 'về sớm từ 30 phút trừ theo phút') => {
    if (!r) return 'không trừ';
    const cut = (allowed, fixed, perMinute, amount, word) => (!fixed && !perMinute ? `${word} không trừ`
      : `${word} quá ${allowed} phút trừ ${[fixed ? formatMoney(fixed) : '', perMinute ? (amount ? `${formatMoney(amount)}/phút` : 'theo phút') : ''].filter(Boolean).join(' + ')}`);
    const late = r.on === false ? 'được phép đi trễ' : cut(r.allowed, r.fixed, r.perMinute, r.minuteAmount, 'trễ');
    const early = !r.early ? earlyDefault : r.early.on === false ? 'được phép về sớm' : cut(r.early.allowed, r.early.fixed, r.early.perMinute, r.early.minuteAmount, 'về sớm');
    return `${late} · ${early}`;
  };
  const lateShort = staffId => {
    const r = lateRuleOn(payrollMonth.lateRules, staffId, vnToday());
    if (!r || !r.own) return 'theo mặc định của quán';
    return `riêng: ${lateBrief(r, 'về sớm như mặc định')}`;
  };
  const payParts = s => {
    const live = calcSalary(s.id), closed = closeOf(s.id);
    const atts = attendance.filter(a => a.staff_id === s.id);
    const mine = requests.filter(r => r.staff_id === s.id && r.month === selMonth && r.year === selYear && r.status !== 'rejected');
    const advances = mine.filter(r => r.request_type === 'advance'), absences = mine.filter(r => r.request_type === 'absent');
    const fines = violations.filter(v => v.staff_id === s.id);
    const bonus = approvedBonusOf(s.id);
    const leaveOf = id => (payrollMonth.leaveDays || []).find(l => l.request_id === id);
    const fineDate = id => payrollMonth.violationMeta.find(m => m.violation_id === id)?.fine_date || null;
    // Ngày mặc định khi thêm: hôm nay nếu đang xem tháng này, không thì ngày 1 của tháng đang xem.
    const day = vnToday().slice(0, 7) === `${selYear}-${fmt(selMonth)}` ? vnToday() : `${selYear}-${fmt(selMonth)}-01`;
    const shift = shiftOf(rules, s.id, day);
    const nextDay = d => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const box = { padding: '5px 8px', border: '1.5px solid #cbd5e1', borderRadius: 6, fontSize: '0.82rem', background: 'white' };
    const section = { background: 'white', border: '1px solid #e2e8f0', borderRadius: 10, padding: '10px 12px', marginBottom: 8 };
    const row = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '6px 0', borderTop: '1px solid #f1f5f9', fontSize: '0.82rem' };
    const label = { display: 'flex', flexDirection: 'column', gap: 2, fontSize: '0.75rem', fontWeight: 600, color: '#475569' };
    const head = t => <div style={{ fontWeight: 800, fontSize: '0.85rem', marginBottom: 4 }}>{t}</div>;
    const btn = (text, onClick, kind) => (
      <button onClick={onClick} style={{ ...smallBtn, ...(kind === 'dark' ? { background: '#111827', borderColor: '#111827', color: 'white' } : kind === 'red' ? { color: '#dc2626', borderColor: '#fecaca', background: '#fff5f5' } : {}) }}>{text}</button>
    );
    const moneyIn = (key, init, placeholder = 'Số tiền') => (
      <input style={{ ...box, width: 110 }} inputMode="numeric" placeholder={placeholder} value={typedMoney(draftOf(key, init))} onChange={e => setDraft(key, e.target.value.replace(/\D/g, ''))} />
    );
    const textIn = (key, placeholder, width = 180) => <input style={{ ...box, width }} placeholder={placeholder} value={draftOf(key, '')} onChange={e => setDraft(key, e.target.value)} />;
    const dateIn = (key, init) => <input type="date" style={box} value={draftOf(key, init)} onChange={e => setDraft(key, e.target.value)} />;
    const newIn = draftOf(`att:${s.id}:in`, `${day}T${shift.start}`), newOut = draftOf(`att:${s.id}:out`, `${shift.end <= shift.start ? nextDay(day) : day}T${shift.end}`);
    // Từng ngày trong tháng: mỗi ngày làm một dòng gồm các lượt chấm công (sửa / xoá), đi trễ / về sớm (tiền bị trừ), giờ ngoài ca
    // (cho tính / không tính) và tiền của ngày. Lượt dọn quán sau nửa đêm nằm ở ngày của ca; ngày quán nghỉ có lương cũng có dòng.
    const dailyOf = new Map((live.daily || []).map(d => [d.day, d]));
    const byWorkDay = new Map();
    for (const a of atts) { const wd = workDayOf(a, rules); byWorkDay.set(wd, [...(byWorkDay.get(wd) || []), a]); }
    // Ngày nghỉ (quán mở, không quét mã) cũng có dòng: có phép (đơn đã duyệt) / không phép, 0đ — để thấy ngày nào không có lương.
    const off = offInfo(s.id), offOf = new Map(off.list.map(x => [x.day, x.req]));
    const dayKeys = [...new Set([...dailyOf.keys(), ...byWorkDay.keys(), ...offOf.keys()])].sort().reverse();
    const workedDays = [...byWorkDay.keys()].length;
    const mini = (text, onClick, kind) => (
      <button onClick={onClick} style={{ ...smallBtn, padding: '2px 8px', fontSize: '0.72rem', ...(kind === 'red' ? { color: '#dc2626', borderColor: '#fecaca', background: '#fff5f5' } : kind === 'green' ? { color: '#15803d', borderColor: '#bbf7d0', background: '#f0fdf4' } : {}) }}>{text}</button>
    );
    const small = (text, color = '#64748b') => <div style={{ fontSize: '0.72rem', color, marginTop: 2, lineHeight: 1.35 }}>{text}</div>;
    const none = <span style={{ color: '#cbd5e1' }}>—</span>;
    const offRow = wd => {
      const req = offOf.get(wd), ok = req?.status === 'approved', bg = ok ? '#f8fafc' : '#fef2f2';
      const cell = { verticalAlign: 'top', padding: '8px 10px', background: bg };
      const dayShift = rules ? shiftOf(rules, s.id, wd) : null;
      const fixOpen = fixDay === `${s.id}:${wd}`, fk = `fix:${s.id}:${wd}:`, sh = dayShift || { start: '08:00', end: '17:00' };
      const fixIn = draftOf(`${fk}in`, `${wd}T${sh.start}`), fixOut = draftOf(`${fk}out`, `${sh.end <= sh.start ? nextDay(wd) : wd}T${sh.end}`);
      return (
        <tr key={wd}>
          <td style={{ ...cell, whiteSpace: 'nowrap' }}><strong>{weekday(wd)} {ddmm(wd)}</strong>{dayShift && small(`ca ${dayShift.start}–${dayShift.end}${dayShift.own ? ' riêng' : ''}`)}</td>
          <td style={cell}><strong style={{ fontSize: '0.9rem', color: '#94a3b8' }}>0đ</strong>{small('không lương', '#b91c1c')}</td>
          <td style={cell}>
            <span style={{ fontWeight: 700, color: ok ? '#1d4ed8' : '#b91c1c' }}>🛌 {offKind(req)}</span>
            {req?.reason && small(`Lý do: ${req.reason}`)}
          </td>
          <td style={cell}>
            <div style={{ color: '#64748b' }}>Không có lượt chấm công</div>
            {/* Nhân viên có đi làm mà không quét được (máy hư, quên…): mở ngay tại dòng này ô giờ vào / ra (điền sẵn giờ ca, sửa
                được) + lý do, bấm Lưu là ngày đó có lượt chấm công và tính lương như ngày đi làm. */}
            {fixOpen
              ? <div style={{ marginTop: 6, padding: 8, border: '1px solid #bbf7d0', background: '#f0fdf4', borderRadius: 8, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'flex-end' }}>
                  <strong style={{ flexBasis: '100%', fontSize: '0.76rem', color: '#15803d' }}>✅ Có đi làm ngày {ddmm(wd)} — giờ vào / ra để tính lương</strong>
                  <label style={label}>Vào<DateTime24 value={fixIn} onChange={v => setDraft(`${fk}in`, v)} /></label>
                  <label style={label}>Ra<DateTime24 value={fixOut} onChange={v => setDraft(`${fk}out`, v)} /></label>
                  {textIn(`${fk}note`, 'Lý do (vd: máy hư không quét được)', 200)}
                  {btn('💾 Lưu ngày đi làm', async () => {
                    const note = draftOf(`${fk}note`, '').trim() || 'Có đi làm, không quét được';
                    if (await editAction('add_attendance', { staff_id: s.id, clock_in: isoOf(fixIn), clock_out: isoOf(fixOut), note }, null, fk)) setFixDay(null);
                  }, 'dark')}
                  {btn('Huỷ', () => setFixDay(null))}
                </div>
              : dayShift && <div style={{ marginTop: 3 }}>{mini('+ Có đi làm, không quét được', () => setFixDay(`${s.id}:${wd}`), 'green')}</div>}
          </td>
        </tr>
      );
    };
    // Gõ giờ tính lương của một ngày: giờ trong ca và phút tăng ca (giá tăng ca đã cài của người đó). Ô giữ nguyên số máy quét
    // thì vẫn theo giờ quét (không gửi lên) — sửa tăng ca không làm mất trừ trễ của ngày đó.
    const dayPayEditor = (wd, d) => {
      const ov = d.override || {}, k = `dov:${s.id}:${wd}:`;
      const initIn = ov.inShiftMin ?? d.realInShiftMin, initEx = ov.extraMin ?? d.realExtraMin;
      const num = (key, init) => { const v = draftOf(k + key, String(init)); return v === '' ? 0 : Number(v) || 0; };
      const inMin = num('inH', Math.floor(initIn / 60)) * 60 + num('inM', initIn % 60), exMin = num('exH', Math.floor(initEx / 60)) * 60 + num('exM', initEx % 60);
      const hmIn = (key, init) => (
        <input style={{ ...box, width: 52, textAlign: 'right' }} inputMode="numeric" value={draftOf(k + key, String(init))}
          onChange={e => setDraft(k + key, e.target.value.replace(/\D/g, '').slice(0, 2))} />
      );
      const pair = (prefix, init) => (
        <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>{hmIn(`${prefix}H`, Math.floor(init / 60))} giờ {hmIn(`${prefix}M`, init % 60)} phút</span>
      );
      const half = Math.round(d.shiftMin / 2);
      const inText = d.hourly ? `${durationText(inMin)} × ${formatMoney(d.hourRate)}/giờ = ${formatMoney(Math.round(inMin / 60 * d.hourRate))}`
        : inMin >= half ? '1 ngày công' : inMin > 0 ? '½ ngày công' : '0 ngày công';
      const save = (inShift, extra) => editAction('set_day_override', { staff_id: s.id, day: wd, in_shift_min: inShift, extra_min: extra, note: draftOf(`${k}note`, ov.note || '') }, null, k)
        .then(ok => ok && setEditingDay(null));
      const bad = inMin > 1440 || exMin > 1440 || num('inM', 0) > 59 || num('exM', 0) > 59;
      const keepIn = ov.inShiftMin === undefined || ov.inShiftMin === null, keepEx = ov.extraMin === undefined || ov.extraMin === null;
      return (
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <strong style={{ flexBasis: '100%', fontSize: '0.8rem' }}>⏱ Giờ tính lương ngày {weekday(wd)} {ddmm(wd)} (máy quét: trong ca {durationText(d.realInShiftMin)}, ngoài ca được tính {durationText(d.realExtraMin)})</strong>
          <label style={label}>Giờ trong ca{pair('in', initIn)}<span style={{ fontWeight: 400, color: '#64748b' }}>→ {inText}</span></label>
          <label style={label}>Tăng ca{pair('ex', initEx)}<span style={{ fontWeight: 400, color: '#15803d' }}>→ {durationText(exMin)} × {formatMoney(d.otRate)}/giờ = +{formatMoney(Math.round(exMin / 60 * d.otRate))}</span></label>
          <label style={label}>Ghi chú<input style={{ ...box, width: 170 }} value={draftOf(`${k}note`, ov.note || '')} placeholder="Lý do sửa…" onChange={e => setDraft(`${k}note`, e.target.value)} /></label>
          {btn('💾 Lưu', () => (bad ? alert('Giờ phải từ 0 đến 24 giờ, phút từ 0 đến 59.')
            : save(keepIn && inMin === d.realInShiftMin ? null : inMin, keepEx && exMin === d.realExtraMin ? null : exMin)), 'dark')}
          {btn('Không tính tăng ca ngày này', () => save(keepIn ? null : ov.inShiftMin, 0))}
          {d.override && btn('↺ Theo giờ quét', () => save(null, null), 'red')}
          {btn('Huỷ', () => { dropDrafts(k); setEditingDay(null); })}
          <div style={{ flexBasis: '100%', fontSize: '0.72rem', color: '#64748b', lineHeight: 1.45 }}>
            Giờ quét thật vẫn giữ để đối chiếu. Sửa giờ trong ca thì ngày này không trừ trễ / về sớm nữa{d.hourly ? '' : ` (lương tháng / ngày: từ ${durationText(half)} trở lên = 1 ngày công, ít hơn = ½)`}.
            Tăng ca tính theo giá tăng ca của người này; để 0 = không tính.
          </div>
        </div>
      );
    };
    // Trễ / về sớm của một ngày: số tiền bị trừ + nút ✏️ Sửa tiền (gõ số tiền trừ của riêng ngày này), Không trừ, ↺ Theo luật.
    const cutLine = (wd, d, kind, label) => {
      const now = kind === 'late' ? d?.lateCut || 0 : d?.earlyCut || 0, ruleAmt = kind === 'late' ? d?.ruleLateCut : d?.ruleEarlyCut;
      const typed = kind === 'late' ? d?.override?.lateCut ?? null : d?.override?.earlyCut ?? null;
      const key = `cut:${s.id}:${wd}:${kind}`, editing = cutEdit === key;
      const save = amount => editAction('set_day_cut', { staff_id: s.id, day: wd, kind, amount }, null, key).then(ok => { if (ok) setCutEdit(null); });
      return (
        <div style={{ color: '#c2410c', marginBottom: 3 }}>{label}
          {now > 0 ? <strong style={{ color: '#dc2626' }}> −{formatMoney(now)}</strong>
            : d ? <span style={{ color: '#94a3b8', fontSize: '0.72rem' }}> {typed === 0 ? '(chủ cho không trừ)' : d.halfDay ? '(nghỉ nửa buổi, không trừ)' : '(không trừ)'}</span> : null}
          {typed !== null && small(`✍️ Chủ đặt · theo luật: ${ruleAmt ? `−${formatMoney(ruleAmt)}` : 'không trừ'}`, '#7c3aed')}
          {d && !d.closed && (editing
            ? <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap', marginTop: 3 }}>
                <span style={{ fontSize: '0.72rem', color: '#475569' }}>Trừ</span>
                {moneyIn(key, String(now), 'Số tiền trừ')}
                {mini('💾 Lưu', () => save(Number(draftOf(key, String(now))) || 0), 'green')}
                {mini('Huỷ', () => setCutEdit(null))}
              </div>
            : <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 3 }}>
                {mini('✏️ Sửa tiền', () => setCutEdit(key))}
                {now > 0 && mini('Không trừ', () => save(0), 'green')}
                {typed !== null && mini('↺ Theo luật', () => save(null))}
              </div>)}
        </div>
      );
    };
    const dayRow = wd => {
      if (offOf.has(wd) && !byWorkDay.has(wd) && !dailyOf.has(wd)) return offRow(wd);
      const d = dailyOf.get(wd), list = [...(byWorkDay.get(wd) || [])].sort((x, y) => String(x.clock_in).localeCompare(String(y.clock_in)));
      // Ngày đã tính lương: số trễ / sớm theo bảng lương; ngày chưa tính (tháng cũ, ca sai mặt chờ duyệt): theo giờ quét.
      const f = d ? { late: d.late, leftEarly: d.leftEarly, early: d.early, stay: d.stay } : (x => ({ late: x.late, leftEarly: x.leftEarly, early: x.early, stay: x.stayed }))(dayFlags(list, rules));
      const autoClosed = id => (payrollMonth.autoClosed || []).includes(id);
      const outsideOf = a => { const h = hoursOf(a); return h.earlyMs + h.stayMs; };
      const extras = list.filter(a => a.clock_out && outsideOf(a) > 0);
      const waiting = extras.some(a => !reviewMap[a.id] && !hoursOf(a).autoExtra);
      const attention = waiting || list.some(a => a.face_hold || autoClosed(a.id));
      const editing = list.find(a => a.id === editingAtt?.id);
      const dayOpen = !!d && editingDay?.staffId === s.id && editingDay?.day === wd;
      const dayShift = rules ? shiftOf(rules, s.id, wd) : null;
      const cell = { verticalAlign: 'top', padding: '8px 10px', background: attention ? '#fffbeb' : undefined };
      const unitNote = !d || d.holiday || !list.some(a => a.clock_out) ? null
        : d.hourly ? small(`${durationText(d.inShiftMin)} trong ca`)
          : d.halfDay ? small('½ ngày công: nghỉ nửa buổi — trừ trễ / về sớm sẽ còn dưới nửa ngày, nên tính nửa ngày, không trừ', '#b45309')
          : d.unit === 0.5 ? small(`½ ngày công: trong ca ${durationText(d.inShiftMin)}, chưa tới nửa ca (${durationText(Math.round(d.shiftMin / 2))})`, '#b45309')
            : d.unit === 0 ? small('0 ngày công: không có phút nào trong ca', '#b45309') : small('1 ngày công');
      return (
        <React.Fragment key={wd}>
          <tr>
            <td style={{ ...cell, whiteSpace: 'nowrap' }}>
              <strong>{weekday(wd)} {ddmm(wd)}</strong>
              {dayShift && !d?.holiday && small(`ca ${dayShift.start}–${dayShift.end}${dayShift.own ? ' riêng' : ''}`)}
            </td>
            <td style={{ ...cell, minWidth: 110, maxWidth: 170 }}>
              {d ? <strong style={{ fontSize: '0.9rem', whiteSpace: 'nowrap' }}>{formatMoney(d.pay)}</strong> : <span style={{ color: '#94a3b8' }}>{list.some(a => a.face_hold) ? 'chưa tính' : '—'}</span>}
              {d?.holiday && small('quán nghỉ, có lương')}
              {d?.hourly && !d.holiday && d.hourRate > 0 && list.some(a => a.clock_out)
                ? small(`Trong ca ${durationText(d.inShiftMin)} × ${formatMoney(d.hourRate)}/giờ = ${formatMoney(Math.round(d.inShiftMin / 60 * d.hourRate))}`) : unitNote}
              {d?.extraMin > 0 && small(`Tăng ca ${durationText(d.extraMin)} × ${formatMoney(d.otRate)}/giờ = +${formatMoney(d.extraAmt)}`, '#16a34a')}
              {d?.override && small(`✍️ Chủ sửa giờ${d.override.inShiftMin !== null ? ` · máy quét trong ca ${durationText(d.realInShiftMin)}` : ''}${d.override.extraMin !== null ? ` · máy quét tăng ca ${durationText(d.realExtraMin)}` : ''}${d.override.note ? ` · ${d.override.note}` : ''}`, '#7c3aed')}
              {d && !d.holiday && list.some(a => a.clock_out) && <div style={{ marginTop: 4 }}>{dayOpen ? mini('Huỷ', () => setEditingDay(null))
                : mini('⏱ Sửa giờ tính lương', () => setEditingDay({ staffId: s.id, day: wd }))}</div>}
            </td>
            <td style={cell}>
              {d?.holiday && <span>🏖 Quán nghỉ</span>}
              {list.map(a => (
                <div key={a.id} style={{ padding: '2px 0' }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    {a.date !== wd && <span style={{ fontSize: '0.72rem', color: '#64748b' }}>rạng sáng {ddmm(a.date)}</span>}
                    <strong style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{a.clock_in ? hhmm(a.clock_in) : '—'} → {a.clock_out ? hhmm(a.clock_out) : 'chưa ra'}</strong>
                    <span style={{ color: '#16a34a', whiteSpace: 'nowrap' }}>{a.clock_out ? hoursText(Date.parse(a.clock_out) - Date.parse(a.clock_in)) : 'đang làm'}</span>
                    {(checkin?.scans || []).some(x => x.attendance_id === a.id && x.method === 'tap') && <span style={{ color: '#6d28d9', fontSize: '0.72rem' }}>🔘 bấm nút</span>}
                    {editing?.id === a.id ? mini('Huỷ', () => setEditingAtt(null))
                      : mini('✏️ Sửa', () => setEditingAtt({ ...a, clock_in: localDT(a.clock_in), clock_out: localDT(a.clock_out) }))}
                    {mini('Xoá', () => editAction('delete_attendance', { id: a.id }, `Xoá lượt ${dateLabel(a)} ${a.clock_in ? hhmm(a.clock_in) : ''} → ${a.clock_out ? hhmm(a.clock_out) : 'chưa ra'}? Giờ làm của lượt này sẽ không tính lương.`), 'red')}
                  </div>
                  {a.face_hold && small('⚠ Sai mặt 3 lần: chờ duyệt, chưa tính lương', '#c2410c')}
                  {autoClosed(a.id) && small('⚠ Quên ra ca, máy tự đóng: xem lại giờ ra', '#c2410c')}
                </div>
              ))}
            </td>
            <td style={cell}>
              {f.late > 0 && cutLine(wd, d, 'late', `Trễ ${durationText(f.late)}`)}
              {f.leftEarly > 0 && cutLine(wd, d, 'early', `Về sớm ${durationText(f.leftEarly)}`)}
              {f.early > 0 && <div>Vào sớm {durationText(f.early)}</div>}
              {f.stay > 0 && <div>Ra dư {durationText(f.stay)}</div>}
              {!f.late && !f.leftEarly && !f.early && !f.stay && (d?.holiday || !list.length ? none : <span style={{ color: '#16a34a' }}>Đúng giờ</span>)}
              {d?.closed && small('Ngày quán nghỉ: không tính trễ / về sớm')}
              {extras.map(a => {
                const h = hoursOf(a), r = reviewMap[a.id];
                const status = r ? (r.status === 'approved' ? 'đã cho tính' : 'không tính') : h.autoExtra ? 'tự tính tăng ca' : 'chờ duyệt';
                const color = status === 'chờ duyệt' ? '#b45309' : status === 'không tính' ? '#64748b' : '#16a34a';
                return (
                  <div key={a.id} style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap', marginTop: 3 }}>
                    <span style={{ fontSize: '0.74rem', fontWeight: 700, color }}>{extras.length > 1 ? `Lượt ${hhmm(a.clock_in)}: ` : ''}{durationText(outsideOf(a) / 60000)} {status}</span>
                    {r?.status !== 'approved' && !(h.autoExtra && !r) && mini('Cho tính', () => editAction('decide_extra', { attendance_id: a.id, status: 'approved' }), 'green')}
                    {r?.status !== 'rejected' && mini('Không tính', () => editAction('decide_extra', { attendance_id: a.id, status: 'rejected' }))}
                  </div>
                );
              })}
            </td>
          </tr>
          {dayOpen && <tr><td colSpan="4" style={{ background: '#f5f3ff', padding: '8px 10px' }}>{dayPayEditor(wd, d)}</td></tr>}
          {editing && (
            <tr>
              <td colSpan="4" style={{ background: '#eff6ff', padding: '8px 10px' }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                  <strong style={{ flexBasis: '100%', fontSize: '0.78rem' }}>✏️ Sửa lượt {hhmm(editing.clock_in)} → {editing.clock_out ? hhmm(editing.clock_out) : 'chưa ra'} (ngày {ddmm(wd)})</strong>
                  <label style={label}>Giờ vào<DateTime24 value={editingAtt.clock_in || ''} fallback={(editingAtt.clock_in || '').slice(0, 10)} onChange={v => setEditingAtt(p => ({ ...p, clock_in: v }))} /></label>
                  <label style={label}>Giờ ra<DateTime24 value={editingAtt.clock_out || ''} fallback={(editingAtt.clock_in || '').slice(0, 10)} onChange={v => setEditingAtt(p => ({ ...p, clock_out: v }))} /></label>
                  <label style={label}>Ghi chú<input style={{ ...box, width: 160 }} value={editingAtt.note || ''} placeholder="Lý do sửa…" onChange={e => setEditingAtt(p => ({ ...p, note: e.target.value }))} /></label>
                  {btn('💾 Lưu giờ', handleSaveAttEdit, 'dark')}
                  {btn('Huỷ', () => setEditingAtt(null))}
                </div>
              </td>
            </tr>
          )}
        </React.Fragment>
      );
    };
    // Từng phần của hộp Sửa: dùng trong hộp ✏️ Sửa và trong khung mở dưới mỗi ô của Bảng lương (bấm ô nào thì sửa / thêm ngay phần đó).
    // Ngày nào có vào sớm / trễ / ra dư / về sớm / giờ ngoài ca (để ô Vào trễ chỉ hiện những ngày có trễ…).
    const flagsOfDay = wd => {
      const d = dailyOf.get(wd), list = byWorkDay.get(wd) || [];
      if (!d && !list.length) return {};
      const f = d ? { late: d.late, leftEarly: d.leftEarly, early: d.early, stay: d.stay } : (x => ({ late: x.late, leftEarly: x.leftEarly, early: x.early, stay: x.stayed }))(dayFlags(list, rules));
      return { ...f, ot: d?.extraAmt > 0 || list.some(a => a.clock_out && hoursOf(a).earlyMs + hoursOf(a).stayMs > 0) };
    };
    const addShiftRow = (
      <div style={{ ...row, alignItems: 'flex-end' }}>
        <strong style={{ flexBasis: '100%', fontSize: '0.78rem' }}>+ Thêm lượt (nhân viên quên quét cả lúc vào)</strong>
        <label style={label}>Vào<DateTime24 value={newIn} onChange={v => setDraft(`att:${s.id}:in`, v)} /></label>
        <label style={label}>Ra<DateTime24 value={newOut} onChange={v => setDraft(`att:${s.id}:out`, v)} /></label>
        {textIn(`att:${s.id}:note`, 'Ghi chú (vd: quên quét mã)', 170)}
        {btn('Thêm lượt', () => editAction('add_attendance', { staff_id: s.id, clock_in: isoOf(newIn), clock_out: isoOf(newOut), note: draftOf(`att:${s.id}:note`, '') }, null, `att:${s.id}:`), 'dark')}
      </div>
    );
    // only(flags, ngày): chỉ những ngày cần; title: tiêu đề riêng của ô đó.
    const daysSection = (only = null, title = null) => {
      const keys = only ? dayKeys.filter(wd => only(flagsOfDay(wd), wd)) : dayKeys;
      return (
        <div style={section}>
          {head(title || `📅 Từng ngày trong tháng (${workedDays} ngày đi làm, ${off.list.length} ngày nghỉ, ${atts.length} lượt chấm công)`)}
          {!only && off.list.length > 0 && <div style={{ fontSize: '0.78rem', color: '#b91c1c', marginBottom: 4 }}>
            🛌 Nghỉ {off.list.length} ngày quán mở{off.approved ? ` · ${off.approved} có phép` : ''}{off.unexcused ? ` · ${off.unexcused} không phép (không quét mã)` : ''}: không có ngày công nên không có lương những ngày này.</div>}
          <div style={{ fontSize: '0.74rem', color: '#64748b', marginBottom: 6, lineHeight: 1.5 }}>
            {only ? 'Sửa giờ vào / ra, xoá lượt quét nhầm, cho tính hay không tính giờ ngoài ca ngay ở đây: ngày công, giờ làm, tăng ca và thực lĩnh tự tính lại.'
              : <>Mỗi ngày một dòng, ngày mới nhất ở trên. Lượt dọn quán sau nửa đêm nằm ở ngày của ca. Dòng nền vàng: ngày cần xem
                (giờ ngoài ca chờ duyệt, quên ra ca, sai mặt).</>}
          </div>
          {keys.length === 0 ? <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>{only ? 'Không có ngày nào trong tháng này.' : 'Chưa có lượt chấm công nào trong tháng.'}</div> : (
            <div style={{ overflowX: 'auto' }}>
              <table className="payroll-table day-merge" style={{ width: 'auto', minWidth: 600, fontSize: '0.8rem' }}>
                <thead>
                  <tr>
                    <th style={{ padding: '8px 10px' }}>Ngày</th>
                    <th style={{ padding: '8px 10px' }}>Tiền ngày</th>
                    <th style={{ padding: '8px 10px' }}>Giờ vào → ra</th>
                    <th style={{ padding: '8px 10px' }}>So với ca: trễ, về sớm, ngoài ca</th>
                  </tr>
                </thead>
                <tbody>{keys.map(dayRow)}</tbody>
              </table>
            </div>
          )}
          {addShiftRow}
        </div>
      );
    };
    const advancesSection = (
      <div style={section}>
        {head(`💵 Ứng lương (${formatMoney(advances.filter(r => r.status === 'approved').reduce((t, r) => t + Number(r.amount || 0), 0))})`)}
        {advances.map(r => {
          const key = `adv:${r.id}`, changed = drafts[key] !== undefined && Number(drafts[key]) !== Number(r.amount);
          return (
            <div key={r.id} style={row}>
              <span style={{ minWidth: 42, color: '#64748b' }}>{ddmm(new Date(Date.parse(r.created_at) + 7 * 3600000).toISOString().slice(0, 10))}</span>
              <span style={{ flex: 1, minWidth: 120 }}>{r.reason}{r.status === 'pending' ? <strong style={{ color: '#b45309' }}> · chờ duyệt</strong> : ''}</span>
              {moneyIn(key, String(r.amount || ''))}
              {changed && btn('Lưu', () => editAction('edit_request', { id: r.id, amount: drafts[key] }, null, key), 'dark')}
              {r.status === 'pending' && btn('Duyệt', () => editAction('decide_request', { id: r.id, status: 'approved' }))}
              {btn('Xoá', () => editAction('delete_request', { id: r.id }, `Xoá khoản ứng ${formatMoney(r.amount)} (${r.reason})?`), 'red')}
            </div>
          );
        })}
        <div style={row}>
          {moneyIn(`newadv:${s.id}:amount`, '')}
          {dateIn(`newadv:${s.id}:date`, day)}
          {textIn(`newadv:${s.id}:reason`, 'Lý do (vd: ứng tiền mặt)', 160)}
          {btn('+ Ghi ứng lương', () => (draftOf(`newadv:${s.id}:amount`, '') ? editAction('add_advance', { staff_id: s.id, amount: draftOf(`newadv:${s.id}:amount`, ''), date: draftOf(`newadv:${s.id}:date`, day), reason: draftOf(`newadv:${s.id}:reason`, '') }, null, `newadv:${s.id}:`) : alert('Nhập số tiền ứng.')), 'dark')}
        </div>
      </div>
    );
    const addFineRow = (
      <div style={row}>
        {moneyIn(`newfine:${s.id}:amount`, '')}
        {dateIn(`newfine:${s.id}:date`, day)}
        {textIn(`newfine:${s.id}:reason`, 'Lý do phạt', 160)}
        {btn('+ Ghi phạt', () => (draftOf(`newfine:${s.id}:amount`, '') && draftOf(`newfine:${s.id}:reason`, '').trim()
          ? editAction('add_violation', { staff_id: s.id, amount: draftOf(`newfine:${s.id}:amount`, ''), date: draftOf(`newfine:${s.id}:date`, day), reason: draftOf(`newfine:${s.id}:reason`, '') }, null, `newfine:${s.id}:`)
          : alert('Nhập số tiền và lý do phạt.')), 'dark')}
      </div>
    );
    const finesSection = (
      <div style={section}>
        {head(`⚠️ Phạt (${formatMoney(fines.reduce((t, v) => t + Number(v.amount || 0), 0))})`)}
        {fines.map(v => {
          const key = `fine:${v.id}`, changed = drafts[key] !== undefined && drafts[key] !== '' && Number(drafts[key]) !== Number(v.amount);
          return (
            <div key={v.id} style={row}>
              <span style={{ minWidth: 42, color: '#64748b' }}>{fineDate(v.id) ? ddmm(fineDate(v.id)) : ''}</span>
              <span style={{ flex: 1, minWidth: 120 }}>{v.reason}{waivedFine(v) ? <strong style={{ color: '#1d4ed8' }}> · miễn phạt</strong> : !(Number(v.amount) > 0) ? <strong style={{ color: '#b45309' }}> · chưa định tiền</strong> : ''}</span>
              {moneyIn(key, String(v.amount ?? ''))}
              {changed && btn('Lưu', () => editAction('edit_violation', { id: v.id, amount: drafts[key] }, null, key), 'dark')}
              {btn('Xoá', () => editAction('delete_violation', { id: v.id }, `Xoá khoản phạt ${formatMoney(v.amount)} (${v.reason})?`), 'red')}
            </div>
          );
        })}
        {addFineRow}
        <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 4 }}>Sửa số tiền về 0 = miễn phạt: vẫn giữ lỗi để đối chiếu, không trừ lương.</div>
      </div>
    );
    const bonusSection = (
      <div style={section}>
        {head('⭐ Thưởng chuyên cần')}
        {bonus || payrollMonth.monthOver ? (
          <div style={{ ...row, borderTop: 'none' }}>
            {moneyIn(`bonus:${s.id}`, bonus ? String(bonus.amount) : '')}
            {btn(bonus ? 'Lưu' : 'Thưởng', () => (draftOf(`bonus:${s.id}`, bonus ? String(bonus.amount) : '') ? editAction('decide_bonus', { staff_id: s.id, year: selYear, month: selMonth, amount: draftOf(`bonus:${s.id}`, bonus ? String(bonus.amount) : '') }, null, `bonus:${s.id}`) : alert('Nhập số tiền thưởng.')), 'dark')}
            {bonus && btn('Bỏ thưởng', () => editAction('remove_bonus', { staff_id: s.id, year: selYear, month: selMonth }, `Bỏ thưởng chuyên cần của ${s.full_name}?`, `bonus:${s.id}`), 'red')}
          </div>
        ) : <div style={{ fontSize: '0.8rem', color: '#64748b' }}>Hết tháng mới duyệt thưởng chuyên cần được.</div>}
      </div>
    );
    const absencesSection = (
      <div style={section}>
        {head('🛌 Ngày nghỉ, đơn báo nghỉ')}
        {absences.map(r => (
          <div key={r.id} style={row}>
            <span style={{ flex: 1, minWidth: 140 }}>{fmtNum(r.days)} ngày{leaveText(leaveOf(r.id))} — {r.reason}{r.status === 'pending' ? <strong style={{ color: '#b45309' }}> · chờ duyệt</strong> : ''}</span>
            {r.status === 'pending' && btn('Duyệt', () => editAction('decide_request', { id: r.id, status: 'approved' }))}
            {btn('Xoá đơn', () => editAction('delete_request', { id: r.id }, 'Xoá đơn báo nghỉ này?'), 'red')}
          </div>
        ))}
        <div style={{ ...row, alignItems: 'flex-end' }}>
          <label style={label}>Nghỉ từ ngày{dateIn(`newoff:${s.id}:from`, day)}</label>
          <label style={label}>Đến ngày{dateIn(`newoff:${s.id}:to`, draftOf(`newoff:${s.id}:from`, day))}</label>
          {textIn(`newoff:${s.id}:reason`, 'Lý do (vd: nghỉ ốm)', 160)}
          {btn('+ Ghi ngày nghỉ', () => editAction('add_absence', { staff_id: s.id, from_date: draftOf(`newoff:${s.id}:from`, day),
            to_date: draftOf(`newoff:${s.id}:to`, draftOf(`newoff:${s.id}:from`, day)), reason: draftOf(`newoff:${s.id}:reason`, '') }, null, `newoff:${s.id}:`), 'dark')}
        </div>
        <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 4 }}>Chủ ghi = nghỉ có phép (đã duyệt). Ngày nghỉ không có ngày công nên không có lương; có đi làm thì thêm lượt chấm công ở ô Ngày công.</div>
      </div>
    );
    const drinkRows = live.drinkList || [];
    const qtyIn = (key, init) => <input style={{ ...box, width: 52 }} inputMode="numeric" aria-label="Số chai / lon" value={draftOf(key, init)} onChange={e => setDraft(key, e.target.value.replace(/\D/g, ''))} />;
    const drinksSection = (
      <div style={section}>
        {head(`🍺 Nước uống (${formatMoney(live.drinkAmt || 0)})`)}
        {drinkRows.map(x => {
          const key = `drink:${x.id}:`, name = draftOf(`${key}name`, x.name), qty = draftOf(`${key}qty`, String(x.qty)), price = draftOf(`${key}price`, String(x.price));
          const changed = name !== x.name || Number(qty) !== Number(x.qty) || Number(price) !== Number(x.price);
          return (
            <div key={x.id} style={row}>
              <span style={{ minWidth: 42, color: '#64748b' }}>{ddmm(x.day)}</span>
              <input style={{ ...box, width: 130 }} aria-label="Uống gì" value={name} onChange={e => setDraft(`${key}name`, e.target.value)} />
              {qtyIn(`${key}qty`, String(x.qty))}<span>×</span>{moneyIn(`${key}price`, String(x.price), 'Giá 1 chai')}
              <strong style={{ color: '#dc2626', whiteSpace: 'nowrap' }}>−{formatMoney((Number(qty) || 0) * (Number(price) || 0))}</strong>
              {changed && btn('Lưu', () => editAction('edit_drink', { id: x.id, name, qty: Number(qty), unit_price: price }, null, key), 'dark')}
              {btn('Xoá', () => editAction('delete_drink', { id: x.id }, `Xoá lần ghi "${x.name} × ${x.qty}" (${formatMoney(x.amount)}) của ${s.full_name}?`), 'red')}
            </div>
          );
        })}
        <div style={row}>
          {dateIn(`newdrink:${s.id}:date`, day)}
          {textIn(`newdrink:${s.id}:name`, 'Uống gì (vd: Bia Tiger)', 140)}
          {qtyIn(`newdrink:${s.id}:qty`, '1')}<span>×</span>{moneyIn(`newdrink:${s.id}:price`, '', 'Giá 1 chai')}
          {btn('+ Ghi nước uống', () => editAction('add_drink', { staff_id: s.id, date: draftOf(`newdrink:${s.id}:date`, day), name: draftOf(`newdrink:${s.id}:name`, ''),
            qty: Number(draftOf(`newdrink:${s.id}:qty`, '1')), unit_price: draftOf(`newdrink:${s.id}:price`, '') }, null, `newdrink:${s.id}:`), 'dark')}
        </div>
      </div>
    );
    const settingsSection = (
      <div style={{ ...section, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: '0.8rem', color: '#475569' }}>
        <span>⚙️ {settingsText(s.id)}</span>
        <button style={smallBtn} onClick={() => openStaffSettings(s.id, 'pay')}>💰 Đổi lương, kỳ trả lương</button>
        <button style={smallBtn} onClick={() => openStaffSettings(s.id, 'shift')}>⏰ Đổi ca, đi trễ / về sớm</button>
        <button style={smallBtn} onClick={() => openStaffSettings(s.id)}>⚙️ Mọi cài đặt của người này</button>
      </div>
    );
    // Lương cơ bản / cách trả (Tháng, Ngày, Giờ), tăng ca, ngày phát: đúng thẻ 💰 Lương ở trang của người đó, lưu ngay tại đây.
    const baseSection = <div style={section}>{head('💰 Lương, cách trả lương, tăng ca')}{payCard(s)}</div>;
    return { live, closed, days: daysSection, advances: advancesSection, fines: finesSection, addFine: addFineRow, bonus: bonusSection,
      absences: absencesSection, drinks: drinksSection, settings: settingsSection, base: baseSection };
  };
  const payEditor = s => {
    const x = payParts(s), { live, closed } = x;
    return (
      <div style={{ background: '#f8fafc', borderTop: '1px solid #e2e8f0', padding: '10px 12px' }}>
        <div style={{ fontSize: '0.8rem', color: '#334155', marginBottom: 8, lineHeight: 1.6 }}>
          ✏️ <strong>Sửa lương tháng {selMonth}/{selYear} — {s.full_name}</strong>. Sửa ở đây thì ngày công, giờ làm, tăng ca và thực lĩnh tự tính lại.
          {' '}Hiện tính ra: <strong>{daysText(live)}</strong> → {formatMoney(live.basePay)}, tăng ca {formatMoney(live.otAmt)}, thực lĩnh <strong>{formatMoney(live.net)}</strong>.
          {closed && <div style={{ color: '#b45309' }}>🔒 Tháng này đã chốt lương cho người này: sửa xong thì bấm Mở chốt rồi chốt lại để lấy số mới.</div>}
        </div>
        {x.settings}
        {x.days()}
        {x.advances}
        {x.fines}
        {x.bonus}
        {x.absences}
        {x.drinks}
      </div>
    );
  };
  // --- Delete violation ---
  const handleDeleteViolation = async (id, fromHint = false) => {
    if (!confirm(fromHint ? 'Xoá khoản phạt này? Gợi ý phạt sẽ hiện lại để bạn xử lý lại.' : 'Xoá khoản phạt này?')) return;
    try { await workforce('delete_violation', { id }); } catch (err) { alert(err.message); }
    fetchAll();
  };

  // --- Account management ---
  const handleCreateAccount = async () => {
    if (!accForm.full_name || !accForm.phone || !accForm.pin) return setAccMsg('Vui lòng điền đầy đủ!');
    if (accForm.pin.length < 4) return setAccMsg('PIN cần ít nhất 4 ký tự!');
    let made;
    try { made = await workforce('create_account', { full_name: accForm.full_name, phone: accForm.phone, pin: accForm.pin, role: accForm.role }); }
    catch (err) { setAccMsg(err.message); return; }
    setAccForm({ full_name: '', phone: '', pin: '', role: 'staff' });
    setAccMsg('✅ Tạo tài khoản thành công!');
    // Mở luôn trang của người mới để đặt lương, ca, chấm công (hiện ra khi danh sách tải lại xong).
    if (made?.id) setStaffSel(made.id);
    fetchAll();
    setTimeout(() => setAccMsg(''), 3000);
  };

  const handleUpdatePin = async (staffId) => {
    const newPin = editingPin[staffId];
    if (!newPin || newPin.length < 4) return alert('PIN cần ít nhất 4 ký tự!');
    try { await workforce('set_pin', { staff_id: staffId, pin: newPin }); } catch (err) { return alert(err.message); }
    setEditingPin(p => ({ ...p, [staffId]: '' }));
    fetchAll();
    alert('Đã cập nhật PIN!');
  };

  const handleSetRole = async (s, role) => {
    if (role === normalizeRole(s.role)) return;
    if (!confirm(`Đổi ${s.full_name} thành ${roleLabel(role)}?`)) return;
    try { await workforce('set_role', { staff_id: s.id, role }); } catch (err) { return alert(err.message); }
    fetchAll();
  };

  const handleDeleteAccount = async (staffId, name) => {
    if (!confirm(`Xoá tài khoản "${name}"? Hành động này không thể hoàn tác.`)) return;
    try { await workforce('delete_account', { staff_id: staffId }); }
    catch (err) { return alert(`${err.message} Người đã có giờ công thì bấm "Cho nghỉ việc" thay vì xoá.`); }
    fetchAll();
  };

  // Nghỉ việc: qua ngày làm cuối thì không đăng nhập / chấm công được, lương tháng cuối tính tới ngày đó.
  const [departForm, setDepartForm] = useState(null); // { staff_id, name, last_day, reason }
  const departureOf = id => (checkin?.departures || []).find(d => d.staff_id === id) || null;
  // Gợi ý phạt chưa xử lý của cả quán trong tháng (người nghỉ việc trước tháng này không tính).
  const fineHints = staffList.filter(s => activeInMonth(departureOf(s.id), `${selYear}-${fmt(selMonth)}`))
    .flatMap(s => fineSuggestions({ staffId: s.id, tallies: talliesOf(s.id), reviews: payrollMonth.fineReviews, kinds: activeFineKinds(payrollMonth.fineRules),
      autoLateDays: [...(calcSalary(s.id).lateList || []).map(x => x.day), ...(calcSalary(s.id).lateFree || [])] }));
  // Thưởng / phạt: gửi lên máy chủ rồi tải lại (khoản phạt đọc lại cả bảng lương).
  const payrollAction = async (action, body, confirmText) => {
    if (confirmText && !confirm(confirmText)) return false;
    try { await workforce(action, body); } catch (err) { alert(err.message); return false; }
    if (['decide_fine', 'add_violation', 'delete_violation'].includes(action)) fetchAll(); else fetchPayrollMonth();
    return true;
  };
  const handleDepart = async () => {
    if (!departForm?.last_day) return alert('Chọn ngày làm việc cuối cùng.');
    if (!confirm(`Cho ${departForm.name} nghỉ việc, làm đến hết ngày ${departForm.last_day.split('-').reverse().join('/')}?`)) return;
    try { await workforce('staff_depart', { staff_id: departForm.staff_id, last_day: departForm.last_day, reason: departForm.reason }); }
    catch (err) { return alert(err.message); }
    setDepartForm(null);
    fetchAll();
  };
  const handleReturn = async (staffId, name) => {
    if (!confirm(`Cho ${name} đi làm lại? Người này đăng nhập và chấm công lại được.`)) return;
    try { await workforce('staff_return', { staff_id: staffId }); } catch (err) { return alert(err.message); }
    fetchAll();
  };

  // ── Cài đặt: MỘT chỗ. Danh sách: "Cài chung cả quán" + từng nhân viên (+ thêm người mới, người đã / sắp nghỉ). Bấm tên mở trang của
  // người đó có đủ mọi thứ — lương, ca làm, đi trễ / về sớm, chấm công (điện thoại, nút bấm, lượt quét gần đây), tài khoản, nghỉ việc —
  // không phải chuyển tab. Máy tính: danh sách bên trái, trang của người đang chọn bên phải. Điện thoại: bấm tên thì danh sách nhường
  // chỗ cho trang của người đó (nút ‹ quay lại danh sách).
  // jump = mở từ tab khác: trang còn đổi chiều cao lúc vừa chuyển tab, nên cuộn thẳng (không trượt) và chỉnh lại một lần cho đúng chỗ.
  const scrollToPanel = (id = 'staff-panel', always = false, jump = false) => {
    const go = (smooth, check) => {
      const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      if (check ? Math.abs(top) > 24 : always || top < 0) el.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    };
    setTimeout(() => go(!jump, false), 150);
    if (jump) setTimeout(() => go(false, true), 700);
  };
  const pickStaffSel = sel => { setStaffSel(sel); setShiftEdit(null); setDepartForm(null); scrollToPanel(); };
  // Từ chỗ khác (khung Sửa của Bảng lương): mở trang cài đặt của người đó, cuộn tới phần cần sửa ('pay' | 'shift' | 'clock' | 'account').
  const openStaffSettings = (staffId, part) => {
    setActiveTab('accounts'); setStaffSel(staffId); setShiftEdit(null); setDepartForm(null);
    scrollToPanel(part ? `sp-${part}` : 'staff-panel', true, true);
  };
  // Mở Cài chung cả quán, cuộn tới một phần ('hours' | 'closed' | 'bonus' | 'fines' | 'kiosk' …).
  const openShopSettings = part => { setActiveTab('accounts'); setStaffSel('shop'); scrollToPanel(part ? `sp-${part}` : 'staff-panel', true, true); };
  // Một dòng dưới tên ở danh sách: đang trả lương thế nào + ca.
  const staffSummary = s => {
    const pay = hourlyEditOf(s.id), base = Number(configs[s.id]?.base_salary) || 0;
    const wage = pay.currentType !== 'month' ? `${formatMoney(pay.current.hourly_rate)}/${payUnitText[pay.currentType]}` : base ? `Lương tháng ${formatMoney(base)}` : 'Chưa đặt lương';
    const shift = rules ? shiftOf(rules, s.id, vnToday()) : null;
    return [wage, shift && `ca ${shift.start}–${shift.end}${shift.own ? '' : ' (giờ quán)'}`].filter(Boolean).join(' · ');
  };

  // 💰 Lương: cách trả (Tháng / Ngày / Giờ), mức lương (áp dụng từ ngày nào), tăng ca, ngày phát; có thay đổi thì hiện thanh Lưu.
  // Ngày quán nghỉ có lương không và kỳ trả lương lưu ngay khi chọn.
  const payCard = s => {
    const cfg = configs[s.id] || null;
    const edit = configEdits[s.id] || { base_salary: 0, overtime_rate: 25000, pay_day: 5 };
    const pay = hourlyEditOf(s.id), ot = overtimeOn(s.id), unit = payUnitText[pay.type];
    const setEdit = patch => setConfigEdits(p => ({ ...p, [s.id]: { ...edit, ...patch } }));
    const dirty = pay.changed || Number(edit.base_salary || 0) !== Number(cfg?.base_salary || 0)
      || Number(edit.overtime_rate ?? 25000) !== Number(cfg ? (cfg.overtime_rate ?? 25000) : 25000)
      || Number(edit.pay_day || 5) !== Number(cfg?.pay_day || 5);
    const revert = () => {
      setConfigEdits(p => { const n = { ...p }; if (cfg) n[s.id] = { base_salary: cfg.base_salary, overtime_rate: cfg.overtime_rate, pay_day: cfg.pay_day }; else delete n[s.id]; return n; });
      setHourlyEdits(p => { const { [s.id]: _undo, ...rest } = p; return rest; });
    };
    return <>
      <div className="ps-seg-label">Trả lương theo</div>
      <Seg label="Trả lương theo" value={pay.type} onChange={v => setPayType(s.id, pay, v)} options={[['month', 'Tháng'], ['day', 'Ngày'], ['hour', 'Giờ']]} />
      {pay.type === 'month' ? (
        <SetRow label="Lương cơ bản" sub="đủ tháng nhận đúng số này">
          <input className="money" inputMode="numeric" placeholder="5.000.000" value={edit.base_salary ? Number(edit.base_salary).toLocaleString('vi-VN') : ''}
            onChange={e => setEdit({ base_salary: e.target.value.replace(/\D/g, '') || 0 })} /><span className="unit">đ</span>
        </SetRow>
      ) : (
        <SetRow label={`Lương 1 ${unit}`}>
          <input className="money" inputMode="numeric" placeholder={pay.type === 'day' ? '120.000' : '25.000'} value={typedMoney(pay.rate)}
            onChange={e => setHourlyEdits(p => ({ ...p, [s.id]: { ...pay, rate: e.target.value.replace(/\D/g, '') } }))} /><span className="unit">đ</span>
        </SetRow>
      )}
      {pay.type !== 'month' && tinyWage(pay.rate) && tinyWageNote(pay.rate, unit)}
      {pay.changed && (
        <SetRow label="Áp dụng từ" sub="ngày trước đó giữ mức cũ">
          <input type="date" value={pay.from} min={`${vnToday().slice(0, 7)}-01`} onChange={e => setHourlyEdits(p => ({ ...p, [s.id]: { ...pay, from: e.target.value } }))} />
        </SetRow>
      )}
      <SetRow label="Tăng ca" sub={ot ? 'giờ ngoài ca được trả tiền' : 'giờ ngoài ca không trả tiền'}>
        <Switch label="Tăng ca" on={ot} onChange={v => saveOvertime(s.id, v)} />
      </SetRow>
      {ot && (
        <SetRow label="Giá tăng ca" sub="mỗi giờ">
          <input className="money" inputMode="numeric" value={typedMoney(edit.overtime_rate ?? 25000)} onChange={e => setEdit({ overtime_rate: e.target.value.replace(/\D/g, '') })} /><span className="unit">đ</span>
        </SetRow>
      )}
      <SetRow label="Ngày phát lương" sub="hằng tháng">
        <span className="unit">ngày</span><input className="num" inputMode="numeric" placeholder="5" value={edit.pay_day || ''} onChange={e => setEdit({ pay_day: e.target.value.replace(/\D/g, '').slice(0, 2) })} />
      </SetRow>
      {dirty && (
        <div className="ps-save">
          <span>Chưa lưu</span>
          <button style={smallBtn} onClick={revert}>Huỷ</button>
          <button className="btn-primary" onClick={() => handleSaveConfig(s.id)}>💾 Lưu lương</button>
        </div>
      )}
      <div className="ps-status">
        Đang trả: <strong>{pay.current ? `${formatMoney(pay.current.hourly_rate)}/${payUnitText[pay.currentType]}` : `${formatMoney(Number(cfg?.base_salary) || 0)}/tháng`}</strong>
        {pay.current ? ` từ ${ddmm(String(pay.current.valid_from))}` : ''}{ot ? ` · tăng ca ${formatMoney(Number(cfg ? (cfg.overtime_rate ?? 25000) : 25000))}/giờ` : ' · không tăng ca'}
        {pay.current && tinyWage(pay.current.hourly_rate) && <strong style={{ color: '#dc2626' }}> · ⚠ số rất nhỏ, có thể gõ thiếu số 0</strong>}
      </div>
      <SetRow label="Ra ca" stack hint="Bật: người này không cần bấm ra ca — máy tự chốt ra ca đúng giờ hết ca của ngày đó (sau khi quán đóng cửa vài giờ), không tính là quên ra ca, không gợi ý phạt. Có bấm ra ca thì vẫn lấy giờ bấm. Giờ ở lại sau ca không tự có: muốn tính thì sửa ở Bảng lương.">
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontWeight: 600, cursor: 'pointer' }}>
          <input type="checkbox" checked={(payrollMonth.autoOut || []).includes(s.id)} style={{ width: 20, height: 20 }}
            onChange={e => editAction('save_auto_out', { staff_id: s.id, enabled: e.target.checked })} />
          {(payrollMonth.autoOut || []).includes(s.id) ? '✅ Không cần bấm ra ca — máy tự chốt theo ngày' : 'Phải bấm ra ca (như cũ)'}
        </label>
      </SetRow>
      <SetRow label="Ngày quán nghỉ" stack hint="Ngày cả quán đóng cửa (đặt ở Cài chung cả quán). Người được nhận lương ngày đó có đủ 1 ngày công. Mặc định: lương tháng có, theo ngày / theo giờ không.">
        {holidayEditor(s.id)}
      </SetRow>
      {showCycle(s.id, pay) && (
        <SetRow label="Kỳ trả lương" stack hint="Chốt theo tháng như cũ, hoặc trả mỗi N ngày (5, 7, 10…). Đổi số ngày thì kỳ đang chạy vẫn tính từ ngày sau lần trả gần nhất. Trả lương: nút 💵 Trả lương theo ngày ở Bảng lương.">
          {cycleEditor(s.id)}
        </SetRow>
      )}
    </>;
  };

  // 🕑 Ca làm (riêng hoặc theo giờ quán, chọn được ngày bắt đầu trong tháng) + ⏰ đi trễ / về sớm (theo quán hoặc riêng).
  const shiftCard = s => {
    if (!checkin) return <div className="ps-status">Đang tải phần ca làm…</div>;
    const shift = shiftOf(checkin.settings, s.id, vnToday()), own = shift.own, editing = shiftEdit?.staff_id === s.id;
    const saveShift = async () => {
      const from = shiftEdit.from || vnToday(), past = from < vnToday();
      if (!await checkinAction('save_shift', { staff_id: s.id, start_time: shiftEdit.start, end_time: shiftEdit.end, valid_from: from },
        past ? `Ca ${shiftEdit.start} → ${shiftEdit.end} áp dụng từ ${ddmm(from)}: giờ công và lương các ngày từ ${ddmm(from)} sẽ tính lại theo ca này. Đồng ý?` : null)) return;
      setShiftEdit(null);
      if (past) fetchAll();
    };
    return <>
      {editing ? (
        <div className="ps-edit">
          <SetRow label="Vào ca"><Time24 value={shiftEdit.start} onChange={v => setShiftEdit(p => ({ ...p, start: v }))} /></SetRow>
          <SetRow label="Hết ca"><Time24 value={shiftEdit.end} onChange={v => setShiftEdit(p => ({ ...p, end: v }))} /></SetRow>
          <SetRow label="Áp dụng từ" sub="từ ngày 1 tháng trước">
            <input type="date" value={shiftEdit.from || vnToday()} min={prevMonthFirst(vnToday())} max={vnToday()} onChange={e => setShiftEdit(p => ({ ...p, from: e.target.value || vnToday() }))} />
          </SetRow>
          <div className="ps-ex"><SpanNote start={shiftEdit.start} end={shiftEdit.end} /></div>
          <div className="ps-save plain">
            <button style={smallBtn} onClick={() => setShiftEdit(null)}>Huỷ</button>
            <button className="btn-primary" onClick={saveShift}>Lưu ca</button>
          </div>
        </div>
      ) : (
        <SetRow label={<span className="ps-time">{shift.start} → {shift.end}</span>} sub={<>{own ? 'ca riêng' : 'theo giờ quán'} · <SpanNote start={shift.start} end={shift.end} /></>}>
          {own && <button className="ps-link" onClick={() => checkinAction('save_shift', { staff_id: s.id, clear: true })}>Dùng giờ quán</button>}
          <button style={smallBtn} onClick={() => setShiftEdit({ staff_id: s.id, start: shift.start, end: shift.end })}>{own ? 'Sửa ca' : 'Đặt ca riêng'}</button>
        </SetRow>
      )}
      <div className="ps-title sub"><h4>⏰ Đi trễ / về sớm</h4><Hint>{lateHelp(s.id)}</Hint></div>
      {lateRuleEditor(s.id)}
    </>;
  };

  // 📱 Chấm công: điện thoại đã đăng ký (cho đổi máy), chấm bằng nút trên máy quầy (tên / ảnh trên nút), lượt quét gần đây.
  const clockCard = s => {
    if (!checkin) return <div className="ps-status">Đang tải phần chấm công…</div>;
    const d = checkin.devices.find(x => x.staff_id === s.id);
    const row = (checkin.tapStaff || []).find(t => t.staff_id === s.id);
    const label = draftOf(`tap:${s.id}:label`, row?.label || '');
    const pick = async e => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try { await editAction('save_tap_staff', { staff_id: s.id, enabled: true, label, photo: await shrinkPhoto(file) }); } catch (err) { alert(err.message); }
    };
    const all = checkin.scans.filter(x => x.staff_id === s.id), more = !!draftOf(`scans:${s.id}`, false), scans = all.slice(0, more ? 30 : 4);
    return <>
      <SetRow label="Điện thoại" sub={d ? `${shortUa(d.user_agent)} · đăng ký ${scanWhen(d.created_at)}` : 'chưa đăng ký'}
        hint="Mỗi người một máy: lần quét mã đầu tiên tự ghi máy đó. Đổi / mất điện thoại thì bấm Cho đổi máy, lần quét tới ghi máy mới.">
        {d && <button style={smallBtn} onClick={() => checkinAction('reset_device', { staff_id: s.id }, `Cho ${s.full_name} đổi điện thoại? Lần chấm công tới sẽ ghi máy mới.`)}>Cho đổi máy</button>}
      </SetRow>
      <SetRow label="Chấm bằng nút" sub={row ? 'đang bật trên máy quầy' : 'cho người không có điện thoại'}
        hint="Bật thì dưới mã QR trên máy quầy có nút tên / ảnh của người này: bấm tên rồi xác nhận là chấm công, giờ công tính như quét mã. Ai đứng ở máy quầy cũng bấm được nên chỉ bật cho người không có điện thoại. Lượt bấm nút ghi 🔘.">
        <Switch label="Chấm công bằng nút" on={!!row} onChange={v => editAction('save_tap_staff', { staff_id: s.id, enabled: v }, v ? null : `Thôi cho ${s.full_name} chấm công bằng nút?`)} />
      </SetRow>
      {row && (
        <div className="ps-tap">
          {row.photo ? <img src={row.photo} alt="" /> : <span className="ps-tap-ph">ảnh</span>}
          <input value={label} placeholder={`Tên trên nút (${s.full_name})`} maxLength={30} aria-label="Tên trên nút" onChange={e => setDraft(`tap:${s.id}:label`, e.target.value)} />
          {label !== (row.label || '') && <button className="btn-primary ps-sm" onClick={() => editAction('save_tap_staff', { staff_id: s.id, enabled: true, label }, null, `tap:${s.id}:`)}>Lưu tên</button>}
          <label style={{ ...smallBtn, display: 'inline-flex', alignItems: 'center' }}>📷 {row.photo ? 'Đổi ảnh' : 'Thêm ảnh'}
            <input type="file" accept="image/*" onChange={pick} style={{ display: 'none' }} />
          </label>
          {row.photo && <button style={smallBtn} onClick={() => editAction('save_tap_staff', { staff_id: s.id, enabled: true, label: row.label || '', photo: null }, 'Xoá ảnh trên nút?')}>Xoá ảnh</button>}
        </div>
      )}
      <div className="ps-title sub"><h4>📜 Lượt chấm gần đây</h4><Hint>14 ngày gần nhất. Giờ vào / ra sai thì sửa ở Bảng lương → ✏️ Sửa → Từng ngày trong tháng.</Hint></div>
      {all.length === 0 ? <div className="ps-status">Chưa có lượt nào trong 14 ngày.</div> : scans.map(x => (
        <div key={x.id} className="ps-scan">
          <span className="when">{scanWhen(x.created_at)}</span>
          <span style={{ fontWeight: 700, color: x.action === 'blocked' ? '#dc2626' : x.action === 'out' ? '#b45309' : '#15803d' }}>
            {x.action === 'blocked' ? '⛔ Bị chặn' : x.action === 'out' ? 'Ra ca' : 'Vào ca'}
          </span>
          {x.method === 'tap' && <span style={{ color: '#6d28d9' }}>🔘</span>}
          {x.warnings?.length > 0 && <span className="warn">⚠ {x.warnings.map(w => SCAN_WARN[w] || w).join(', ')}</span>}
        </div>
      ))}
      {all.length > 4 && <button className="ps-link more" onClick={() => setDraft(`scans:${s.id}`, !more)}>{more ? 'Thu gọn' : `Xem thêm (${all.length - 4})`}</button>}
    </>;
  };

  // 👤 Tài khoản: tên / số đăng nhập, mã PIN, vai trò, cho nghỉ việc (hoặc cho đi làm lại), xoá tài khoản.
  const accountCard = s => {
    const self = s.id === currentUser?.id, role = normalizeRole(s.role), dep = departureOf(s.id);
    const name = draftOf(`acct:${s.id}:name`, s.full_name || ''), phone = draftOf(`acct:${s.id}:phone`, s.phone || '');
    const phoneChanged = phone.replace(/\s+/g, '') !== String(s.phone || '').replace(/\s+/g, '');
    const changed = name.trim() !== (s.full_name || '') || phoneChanged;
    // Sửa tên / số điện thoại đăng nhập (mã PIN giữ nguyên; đổi số thì lần sau đăng nhập bằng số mới).
    const saveInfo = () => (!changed ? alert('Chưa đổi gì.') : editAction('edit_account', { staff_id: s.id, full_name: name, ...(phoneChanged ? { phone } : {}) },
      phoneChanged ? `Đổi số đăng nhập của ${s.full_name} từ ${s.phone} thành ${phone.replace(/\s+/g, '')}?\n\nMã PIN giữ nguyên; lần sau đăng nhập bằng số mới.` : null, `acct:${s.id}:`));
    return (
      <div className="ps-acct">
        <div className="acct-field">Họ và tên
          <div className="acct-line"><input type="text" value={name} maxLength={80} aria-label="Họ và tên" onChange={e => setDraft(`acct:${s.id}:name`, e.target.value)} /></div>
        </div>
        <div className="acct-field">Số điện thoại đăng nhập
          <div className="acct-line"><input type="tel" inputMode="numeric" value={phone} maxLength={16} aria-label="Số điện thoại" onChange={e => setDraft(`acct:${s.id}:phone`, e.target.value.replace(/[^\d+ ]/g, ''))} /></div>
        </div>
        {changed && (
          <div className="ps-save">
            <span>Chưa lưu</span>
            <button style={smallBtn} onClick={() => dropDrafts(`acct:${s.id}:`)}>Huỷ</button>
            <button className="btn-primary" onClick={saveInfo}>Lưu tên / số</button>
          </div>
        )}
        <div className="acct-field">Đổi mã PIN
          <div className="acct-line">
            <input type="text" inputMode="numeric" maxLength={8} placeholder="PIN mới (4–8 số)" value={editingPin[s.id] || ''} aria-label="Mã PIN mới"
              onChange={e => setEditingPin(p => ({ ...p, [s.id]: e.target.value.replace(/\D/g, '') }))} />
            {(editingPin[s.id] || '').length > 0 && <button className="btn-primary" style={{ marginTop: 0, padding: '6px 16px' }} onClick={() => handleUpdatePin(s.id)}>Lưu PIN</button>}
          </div>
        </div>
        <div className="acct-field">Vai trò
          {self
            ? <span style={{ fontWeight: 500, color: '#64748b' }}>{roleLabel(s.role)} — tài khoản bạn đang dùng, không tự đổi vai trò.</span>
            : <div className="acct-line">
                <select value={role} onChange={e => handleSetRole(s, e.target.value)} aria-label={`Vai trò của ${s.full_name}`}>
                  {ROLES.map(r => <option key={r} value={r}>{roleLabel(r)}</option>)}
                </select>
              </div>}
        </div>
        {dep && (
          <div className="ps-status warn">
            🚪 Làm đến hết <strong>{dep.last_day.split('-').reverse().join('/')}</strong>{dep.reason ? ` · ${dep.reason}` : ''}{dep.last_day >= vnToday() ? ' (vẫn đang làm tới ngày đó)' : ''}
          </div>
        )}
        <div className="acct-actions">
          {!self && !dep && (
            <button className="act-warn" onClick={() => setDepartForm({ staff_id: s.id, name: s.full_name, last_day: vnToday(), reason: '' })}>🚪 Cho nghỉ việc</button>
          )}
          {dep && <button className="act-plain" onClick={() => handleReturn(s.id, s.full_name)}>↩ Cho đi làm lại</button>}
          <button className="act-danger" onClick={() => handleDeleteAccount(s.id, s.full_name)}>🗑 Xoá tài khoản</button>
          <Hint>Cho nghỉ việc: qua ngày làm cuối, người này không đăng nhập, không chấm công được nữa; lịch sử và lương các tháng đã làm vẫn giữ, tháng cuối kết toán ở Bảng lương. Xoá tài khoản chỉ dùng cho người chưa có giờ công.</Hint>
        </div>
        {departForm?.staff_id === s.id && (
          <div className="ps-depart">
            <strong>Cho {s.full_name} nghỉ việc</strong>
            <SetRow label="Ngày làm cuối cùng">
              <input type="date" value={departForm.last_day} onChange={e => setDepartForm(p => ({ ...p, last_day: e.target.value }))} />
            </SetRow>
            <input type="text" className="full" placeholder="Lý do (tuỳ chọn)" value={departForm.reason} onChange={e => setDepartForm(p => ({ ...p, reason: e.target.value }))} />
            <div className="ps-save plain">
              <button style={smallBtn} onClick={() => setDepartForm(null)}>Huỷ</button>
              <button className="btn-danger" style={{ marginTop: 0, padding: '9px 16px' }} onClick={handleDepart}>Xác nhận nghỉ việc</button>
            </div>
          </div>
        )}
      </div>
    );
  };

  // Một thẻ (phần) của trang cài đặt: tiêu đề + nút ? (giải thích ẩn), rồi nội dung.
  const spCard = (id, title, hint, body, extra = {}) => (
    <section key={id || title} className={`ps-card ${extra.className || ''}`} id={id ? `sp-${id}` : undefined} style={extra.style}>
      <div className="ps-title"><h3>{title}</h3>{hint ? <Hint>{hint}</Hint> : null}</div>
      {body}
    </section>
  );
  const STAFF_PARTS = [['pay', '💰 Lương'], ['shift', '🕑 Ca · đi trễ'], ['clock', '📱 Chấm công'], ['account', '👤 Tài khoản']];
  const SHOP_PARTS = [['hours', '🕑 Giờ quán'], ['late', '⏰ Đi trễ'], ['closed', '🏖 Ngày nghỉ'], ['bonus', '⭐ Thưởng'], ['fines', '📋 Lỗi phạt'], ['enforce', '🔒 Chặn'], ['kiosk', '📱 Máy quầy'], ['history', '📜 Lịch sử']];
  // Trang của một nhân viên: đầu trang (tên, vai trò, số) rồi 4 phần mở sẵn.
  const staffPanel = s => {
    const dep = departureOf(s.id), role = normalizeRole(s.role);
    return (
      <div className="sp">
        <div className="ps-head">
          <span className="ps-avatar" aria-hidden="true">{(s.full_name || '?').trim().charAt(0).toUpperCase()}</span>
          <div className="ps-who">
            <div className="ps-name">{s.full_name}{s.id === currentUser?.id ? ' (bạn)' : ''}<span className="acct-role" style={roleStyleOf(role)}>{roleLabel(s.role)}</span></div>
            <div className="ps-meta">{s.phone}{dep ? ` · làm đến hết ${ddmm(dep.last_day)}` : ''}</div>
          </div>
        </div>
        <div className="ps-grid">
          {spCard('pay', '💰 Lương', <>
            <strong>Theo tháng:</strong> đi làm đủ tháng nhận đúng lương cơ bản; mỗi ngày nghỉ trừ lương cơ bản ÷ 30 (tháng nào cũng vậy); ngày quán nghỉ vẫn có công.
            <br /><strong>Theo ngày:</strong> ngày có chấm công được đủ lương 1 ngày (làm dưới nửa ca tính nửa ngày, đi trễ / về sớm trừ như lương tháng); ngày không chấm công là nghỉ, không lương.
            <br /><strong>Theo giờ:</strong> chỉ tính giờ có mặt trong ca.
            <br /><strong>Tăng ca:</strong> giờ vào sớm / ở lại ngoài ca trả theo giá tăng ca; tắt thì giờ ngoài ca không được trả. Đổi mức lương thì chọn ngày áp dụng, các ngày trước giữ mức cũ.
          </>, payCard(s))}
          {spCard('shift', '🕑 Ca làm', 'Ai làm khác giờ quán (ví dụ 17:00–23:00) thì đặt ca riêng. Giờ theo 24 giờ: 00:00 là nửa đêm, 12:00 là trưa; giờ hết ca trước giờ vào ca là làm qua nửa đêm (14:00 → 00:00 là ca 10 tiếng). Chỉ tính lương giờ trong ca; vào sớm / ở lại là giờ ngoài ca (tính tăng ca nếu bật).', shiftCard(s))}
          {spCard('clock', '📱 Chấm công', null, clockCard(s))}
          {spCard('account', '👤 Tài khoản', null, accountCard(s))}
        </div>
      </div>
    );
  };

  // Cài chung cả quán: giờ quán, đi trễ mặc định, ngày quán nghỉ, thưởng chuyên cần, danh sách lỗi, chặn thật, máy quầy, lịch sử chấm công.
  const shopSettings = () => {
    if (!checkin || !hoursEdit) return <div className="empty-state">Đang tải phần cài chung… (mở lại trang nếu lâu)</div>;
    const nameOf = id => staffList.find(x => x.id === id)?.full_name || 'Không rõ';
    const serverNow = Date.parse(checkin.now) || Date.now();
    const kiosks = checkin.kiosks.filter(k => !k.revoked_at);
    const scans = checkin.scans.filter(x => !onlyWarnings || x.warnings?.length || x.action === 'blocked' || x.method === 'tap');
    const st = checkin.settings, enforce = !!st.enforce;
    const nowHours = hoursOn(st, vnToday());
    const hoursChanged = hoursEdit.opening_time !== nowHours.opening || hoursEdit.closing_time !== nowHours.closing || Number(hoursEdit.grace_minutes) !== nowHours.grace;
    // Chấm công theo giờ internet; chỉ báo khi đồng hồ máy tính chạy web lệch hoặc chưa so được giờ (bill, báo cáo vẫn theo giờ máy).
    const c = checkin.clock, skew = c ? -c.offsetMs : 0, mins = Math.round(Math.abs(skew) / 60000), bad = !!c && (!c.synced || Math.abs(skew) > 60000);
    return (
      <div className="sp">
        <div className="ps-head">
          <span className="ps-avatar shop" aria-hidden="true">🏪</span>
          <div className="ps-who">
            <div className="ps-name">Cài chung cả quán</div>
            <div className="ps-meta">Áp dụng cho mọi người; ai cần khác thì đặt riêng trong trang của người đó.</div>
          </div>
        </div>
        {bad && (
          <div className="ps-status warn" style={{ marginBottom: 12 }}>
            {!c.synced
              ? '⚠ Chưa so được giờ với internet: chấm công tạm theo giờ máy tính ở quán. Kiểm tra mạng của máy tính chạy web.'
              : <>🕒 Đồng hồ máy tính chạy web đang <strong>{skew < 0 ? 'chậm' : 'nhanh'} {mins} phút</strong> — nên bật &quot;Đặt giờ tự động&quot;. Chấm công vẫn theo giờ internet, nhưng bill và báo cáo theo giờ máy tính.</>}
          </div>
        )}
        <div className="ps-grid">
          {spCard('hours', '🕑 Giờ mở cửa', <>
            Nhân viên quét mã lúc nào cũng được, nhưng <strong>chỉ tính lương giờ trong ca</strong>. Vào sớm / ở lại quá số phút cho lệch là giờ ngoài ca: tự tính tăng ca.
            Quên ra ca thì máy tính ra ca lúc hết ca. Đổi giờ quán thì áp dụng từ hôm nay, ngày đã làm giữ giờ cũ. Tính giờ theo ca từ ngày {st.hours_from.split('-').reverse().join('/')}.
            Chấm công theo giờ internet{c?.synced && !bad ? ' (đồng hồ máy tính ở quán đang đúng giờ)' : ''}.
          </>, <>
            <SetRow label="Mở cửa"><Time24 value={hoursEdit.opening_time} onChange={v => setHoursEdit(p => ({ ...p, opening_time: v }))} /></SetRow>
            <SetRow label="Đóng cửa"><Time24 value={hoursEdit.closing_time} onChange={v => setHoursEdit(p => ({ ...p, closing_time: v }))} /></SetRow>
            <SetRow label="Cho lệch" sub="vào sớm / về muộn không tính">
              <input className="num" type="number" min="0" max="60" value={hoursEdit.grace_minutes} onChange={e => setHoursEdit(p => ({ ...p, grace_minutes: e.target.value }))} /><span className="unit">phút</span>
            </SetRow>
            <div className="ps-ex"><SpanNote start={hoursEdit.opening_time} end={hoursEdit.closing_time} label="Quán mở" /></div>
            {hoursChanged && (
              <div className="ps-save">
                <span>Chưa lưu</span>
                <button style={smallBtn} onClick={() => setHoursEdit({ opening_time: nowHours.opening, closing_time: nowHours.closing, grace_minutes: nowHours.grace })}>Huỷ</button>
                <button className="btn-primary" onClick={() => checkinAction('save_checkin_settings', { opening_time: hoursEdit.opening_time, closing_time: hoursEdit.closing_time, grace_minutes: Number(hoursEdit.grace_minutes) })}>Lưu giờ</button>
              </div>
            )}
          </>)}
          {spCard('late', '⏰ Đi trễ / về sớm', lateHelp('shop'), lateRuleEditor('shop'))}
          {spCard('closed', '🏖 Ngày quán nghỉ', 'Ngày cả quán đóng cửa. Người được nhận lương ngày nghỉ (mặc định: lương tháng có, theo ngày / theo giờ không — đổi ở phần Lương của từng người) được đủ 1 ngày công. Nghỉ theo âm lịch tính cả tháng nhuận; đổi thì áp dụng từ hôm nay. Ngày theo lịch mà quán vẫn mở thì bấm Mở cửa. Danh sách hiện từ tháng trước tới 3 tháng tới.', closedDaysEditor())}
          {spCard('bonus', '⭐ Thưởng chuyên cần', 'Điều kiện: cả tháng không đi trễ, không quên ra ca, đủ số ngày công đặt ở đây. Hết tháng, người đủ điều kiện hiện ở Bảng lương → ⭐ Thưởng chuyên cần để bạn duyệt (sửa được số tiền từng người).',
            <BonusSettings settings={payrollMonth.bonusSettings} onAction={payrollAction} />)}
          {spCard('fines', `📋 Lỗi & tiền phạt (${(payrollMonth.fineRules || []).filter(r => r.active).length})`, 'Đặt sẵn tiền phạt cho từng lỗi để ghi phạt nhanh (để trống thì điền mỗi lần). 🤖 là lỗi máy tự gợi ý từ chấm công — ẩn đi thì máy thôi gợi ý lỗi đó. Sửa tên / tiền rồi bấm Lưu ở dòng đó.',
            <FineRules rules={payrollMonth.fineRules || []} onAction={payrollAction} />)}
          {spCard('enforce', '🔒 Chặn chấm công sai', 'Chạy thử: máy chỉ ghi lại ai không dùng wifi quán / dùng máy lạ, chưa chặn — chạy khoảng 1 tuần, xem Lịch sử không ai bị cảnh báo oan thì bật chặn thật. Chặn thật: không vào wifi quán, hoặc dùng điện thoại khác máy đã đăng ký thì KHÔNG chấm được. Mã QR luôn đổi liên tục và mỗi mã chỉ dùng 1 lần (phần này không có chạy thử).', <>
            <SetRow label="Chặn thật" sub={enforce ? '🔒 đang chặn: sai wifi / máy lạ không chấm được' : '🧪 đang chạy thử: chỉ ghi lại, chưa chặn'}>
              <Switch label="Chặn thật" on={enforce} onChange={v => checkinAction('save_checkin_settings', { enforce: v }, v ? 'Bật chặn thật? Nhân viên không vào wifi quán hoặc dùng máy lạ sẽ không chấm được.' : 'Tắt chặn, quay về chạy thử?')} />
            </SetRow>
          </>)}
          {spCard('kiosk', '📱 Máy quầy hiện mã QR', <>
            1️⃣ Lấy một điện thoại / máy tính bảng cố định ở quầy, cắm sạc, cho vào <strong>wifi quán</strong>.<br />
            2️⃣ Trên máy đó mở <strong>{typeof window !== 'undefined' ? window.location.host : 'ocbaokhang.online'}/chamcong</strong>, đăng nhập admin để bật. Xong máy tự đăng xuất admin.<br />
            3️⃣ Nhân viên vào wifi quán, mở app bấm nút 📷 xanh trên thanh menu (hoặc camera điện thoại) quét mã trên máy quầy.
          </>, <>
            {kiosks.length === 0 && <div className="ps-status warn">Chưa có máy quầy nào — nhân viên chưa chấm công được.</div>}
            {kiosks.map(k => {
              const online = k.last_seen_at && serverNow - Date.parse(k.last_seen_at) < 90000;
              return (
                <SetRow key={k.id} label={<><span className={`ps-dot ${online ? 'on' : ''}`} />{k.name}</>} sub={online ? 'đang mở' : `mở lần cuối ${scanWhen(k.last_seen_at)}`}>
                  <button style={{ ...smallBtn, color: '#dc2626', borderColor: '#fecaca', background: '#fff5f5' }}
                    onClick={() => checkinAction('revoke_kiosk', { id: k.id }, `Tắt máy quầy "${k.name}"? Mã trên máy đó sẽ không dùng được nữa.`)}>Tắt máy</button>
                </SetRow>
              );
            })}
          </>)}
          {spCard('history', '📜 Lịch sử chấm công 14 ngày', null, <>
            <SetRow label="Chỉ lần có cảnh báo / bấm nút"><Switch label="Chỉ lần có cảnh báo" on={onlyWarnings} onChange={setOnlyWarnings} /></SetRow>
            {scans.length === 0 && <div className="ps-status">{onlyWarnings ? '✅ Không có lần nào bị cảnh báo.' : 'Chưa có ai chấm công.'}</div>}
            {scans.slice(0, 150).map(x => (
              <div key={x.id} className="ps-scan">
                <span className="when">{scanWhen(x.created_at)}</span>
                <strong className="who">{nameOf(x.staff_id)}</strong>
                <span style={{ fontWeight: 700, color: x.action === 'blocked' ? '#dc2626' : x.action === 'out' ? '#b45309' : '#15803d' }}>
                  {x.action === 'blocked' ? '⛔ Bị chặn' : x.action === 'out' ? 'Ra ca' : 'Vào ca'}
                </span>
                {x.method === 'tap' && <span style={{ color: '#6d28d9' }}>🔘</span>}
                {x.warnings?.length > 0 && <span className="warn">⚠ {x.warnings.map(w => SCAN_WARN[w] || w).join(', ')}</span>}
              </div>
            ))}
          </>, { className: 'ps-wide' })}
        </div>
      </div>
    );
  };

  const newAccountForm = () => (
    <div className="sp">
      {spCard(null, '➕ Thêm nhân viên mới', 'Tạo xong mở luôn trang của người đó để đặt lương, ca, chấm công. Nhân viên đăng nhập bằng số điện thoại + mã PIN.', <>
        {accMsg && <div className="ps-status" style={{ background: accMsg.startsWith('✅') ? '#dcfce7' : '#fee2e2', color: accMsg.startsWith('✅') ? '#15803d' : '#dc2626', fontWeight: 600, marginBottom: 8 }}>{accMsg}</div>}
        <div className="ps-acct">
          <div className="acct-field">Họ và tên<div className="acct-line"><input type="text" placeholder="Nguyễn Văn A" value={accForm.full_name} onChange={e => setAccForm(p => ({ ...p, full_name: e.target.value }))} /></div></div>
          <div className="acct-field">Số điện thoại<div className="acct-line"><input type="tel" inputMode="numeric" placeholder="0909123456" value={accForm.phone} onChange={e => setAccForm(p => ({ ...p, phone: e.target.value }))} /></div></div>
          <div className="acct-field">Mã PIN (4–8 số)<div className="acct-line"><input type="text" inputMode="numeric" placeholder="1234" maxLength={8} value={accForm.pin} onChange={e => setAccForm(p => ({ ...p, pin: e.target.value.replace(/\D/g, '') }))} /></div></div>
          <div className="acct-field">Vai trò
            <Seg label="Vai trò" value={accForm.role} onChange={v => setAccForm(p => ({ ...p, role: v }))} options={[['staff', 'Nhân viên'], ['manager', 'Quản lý'], ['admin', 'Admin']]} />
          </div>
          <button className="btn-primary" style={{ minHeight: 44 }} onClick={handleCreateAccount}>Tạo tài khoản</button>
        </div>
      </>)}
    </div>
  );

  const settingsView = () => {
    // Nhân viên / quản lý lên trước, tài khoản admin xuống cuối nhóm (ít khi phải cài lương, ca).
    const adminLast = list => [...list.filter(x => normalizeRole(x.role) !== 'admin'), ...list.filter(x => normalizeRole(x.role) === 'admin')];
    const working = adminLast(staffList.filter(x => !departureOf(x.id))), gone = staffList.filter(x => departureOf(x.id));
    const person = staffSel && staffSel !== 'shop' && staffSel !== 'new' ? staffList.find(x => x.id === staffSel) || null : null;
    const sel = staffSel === 'shop' || staffSel === 'new' || person ? staffSel : null;
    const parts = person ? STAFF_PARTS : sel === 'shop' ? SHOP_PARTS : [];
    const item = x => {
      const dep = departureOf(x.id), role = normalizeRole(x.role), on = sel === x.id;
      return (
        <button key={x.id} type="button" className={`sset-item ${on ? 'active' : ''} ${dep ? 'gone' : ''}`} onClick={() => pickStaffSel(x.id)} aria-pressed={on}>
          <span className="acct-avatar" aria-hidden="true">{(x.full_name || '?').trim().charAt(0).toUpperCase()}</span>
          <span className="sset-name">{x.full_name}{x.id === currentUser?.id ? ' (bạn)' : ''}
            <small>{dep ? `Làm đến hết ${dep.last_day.split('-').reverse().join('/')}` : staffSummary(x)}</small></span>
          {role !== 'staff' && <span className="acct-role" style={roleStyleOf(role)}>{roleLabel(x.role)}</span>}
          <span className="sset-chev" aria-hidden="true">›</span>
        </button>
      );
    };
    return (
      <div className={`sset ${sel ? 'has-sel' : ''}`}>
        <div className="sset-list" id="staff-list">
          <button type="button" className={`sset-item shop ${sel === 'shop' ? 'active' : ''}`} onClick={() => pickStaffSel('shop')} aria-pressed={sel === 'shop'}>
            <span className="acct-avatar" aria-hidden="true">🏪</span>
            <span className="sset-name">Cài chung cả quán<small>Giờ mở cửa, ngày nghỉ, thưởng, lỗi phạt, máy quầy</small></span>
            <span className="sset-chev" aria-hidden="true">›</span>
          </button>
          <div className="sset-group">Nhân viên đang làm ({working.length})</div>
          {working.map(item)}
          {staffList.length === 0 && <div className="empty-state">Chưa có nhân viên nào</div>}
          <button type="button" className={`sset-item add ${sel === 'new' ? 'active' : ''}`} onClick={() => pickStaffSel('new')} aria-pressed={sel === 'new'}>＋ Thêm nhân viên</button>
          {gone.length > 0 && <div className="sset-group">Đã / sắp nghỉ việc ({gone.length})</div>}
          {gone.map(item)}
        </div>
        <div className="sset-panel" id="staff-panel">
          {/* Thanh dính trên đầu khi cuộn: ‹ quay lại danh sách (điện thoại) + nút nhảy tới từng phần. */}
          {sel && (
            <div className={`ps-bar ${parts.length ? '' : 'only-back'}`}>
              <button type="button" className="back" onClick={() => { setStaffSel(null); scrollToPanel('staff-list'); }}>‹ Danh sách</button>
              {parts.map(([id, t]) => <button key={id} type="button" onClick={() => scrollToPanel(`sp-${id}`, true)}>{t}</button>)}
            </div>
          )}
          {!sel
            ? <div className="sset-empty">👈 Bấm tên một nhân viên để cài <strong>mọi thứ của người đó ở một chỗ</strong>: lương, ca làm, đi trễ / về sớm, chấm công, tài khoản.
                <br />Giờ mở cửa, ngày nghỉ, thưởng, lỗi phạt, máy quầy: bấm <strong>🏪 Cài chung cả quán</strong>.</div>
            : sel === 'shop' ? shopSettings() : sel === 'new' ? newAccountForm() : staffPanel(person)}
        </div>
      </div>
    );
  };
  const months = Array.from({ length: 12 }, (_, i) => i + 1);
  const years = [2025, 2026, 2027];


  // ── STAFF VIEW ──────────────────────────────────────────────────────────────
  if (currentUser && currentUser.role !== 'admin') {
    // Tháng đang xem (ô chọn tháng ở phiếu lương): lương, lỗi bị phạt, lịch sử chấm công theo tháng đó.
    const viewMonth = pastPay ? { y: pastPay.year, m: pastPay.month } : myMonth;
    const viewSalary = pastPay ? pastPay.salary : mySalary;
    const viewFines = pastPay ? pastPay.violations || [] : myFines;
    const viewBonus = pastPay ? null : myBonus;
    const viewSessions = pastPay ? pastPay.sessions || [] : myAllSessions;
    const payMonths = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(Date.UTC(myMonth.y, myMonth.m - 1 - i, 1));
      return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 };
    }).filter(({ y }) => y >= 2025);
    const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : null;
    return (
      <div className="payroll-page">
        {scanOpen && <QrClockScanner onClose={() => setScanOpen(false)} />}
        {notice && (
          <div role="status" onClick={() => setNotice(null)}
            style={{ position: 'fixed', left: 16, right: 16, bottom: 96, zIndex: 60, maxWidth: 480, margin: '0 auto', background: notice.ok ? '#15803d' : '#b91c1c', color: 'white', borderRadius: 12, padding: '12px 16px', fontSize: '0.88rem', fontWeight: 600, boxShadow: '0 8px 24px rgba(0,0,0,0.2)', textAlign: 'center' }}>
            {notice.ok ? '✅ ' : '⚠ '}{notice.text}
          </div>
        )}
        <div className="payroll-header">
          <div className="payroll-title">{formsView ? '📝 Đơn từ' : '💰 Tính Lương của tôi'}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 12px', background: '#dbeafe', borderRadius: 20, fontSize: '0.78rem', fontWeight: 700, color: '#1d4ed8', flexShrink: 0 }}>
            <span>👤</span>
            <span>{currentUser.full_name}</span>
            <button
              onClick={logout}
              title="Đăng xuất"
              style={{ marginLeft: 4, background: 'none', border: 'none', cursor: 'pointer', fontSize: '0.9rem', lineHeight: 1, padding: '2px 4px', borderRadius: 6, opacity: 0.7 }}
            >🚪</button>
          </div>
        </div>

        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>

          {/* Trang Đơn từ: 4 ô chọn nhanh, rồi phần điền của ô đã chọn. */}
          {formsView && (() => {
            const pendingOf = k => k === 'claim' ? myClaims.list.filter(x => x.status === 'pending').length
              : k === 'peer' ? myPeer.list.filter(x => x.status === 'pending').length
              : k === 'fine' ? 0 : empReqs.filter(r => r.request_type === k && r.status === 'pending').length;
            return (
              <div className="form-tiles">
                {FORM_TILES.filter(([k]) => (k !== 'claim' || myClaims.ready) && (k !== 'peer' || myPeer.ready) && (k !== 'drink' || myDrinks.ready)).map(([k, icon, title, sub]) => (
                  <button key={k} type="button" className={`form-tile${formTab === k ? ' on' : ''}`} onClick={() => pickForm(k)} aria-pressed={formTab === k}>
                    <span className="form-tile-icon" aria-hidden="true">{icon}</span>
                    <span className="form-tile-title">{title}</span>
                    <span className="form-tile-sub">{sub}</span>
                    {pendingOf(k) > 0 && <span className="form-tile-badge">{pendingOf(k)} chờ duyệt</span>}
                  </button>
                ))}
              </div>
            );
          })()}

          {/* ⏰ Chấm công hôm nay — multi-session */}
          {!formsView && (() => {
            const fmtTime = ts => ts ? new Date(ts).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
            // Format duration from milliseconds → Vietnamese "X giờ Y phút Z giây"
            const fmtDurMs = (ms) => {
              if (!ms || ms < 0) return '0 giây';
              const totalSec = Math.floor(ms / 1000);
              const h   = Math.floor(totalSec / 3600);
              const m   = Math.floor((totalSec % 3600) / 60);
              const sec = totalSec % 60;
              const parts = [];
              if (h   > 0) parts.push(`${h} giờ`);
              if (m   > 0) parts.push(`${m} phút`);
              if (sec > 0 || parts.length === 0) parts.push(`${sec} giây`);
              return parts.join(' ');
            };
            const fmtDurMin = (minutes) => fmtDurMs(minutes * 60000);

            const openSession = myOpen || todaySessions.find(s => !s.clock_out);
            const isWorking   = !!openSession;
            const toLocalDT = ts => ts ? new Date(new Date(ts) - new Date().getTimezoneOffset()*60000).toISOString().slice(0,16) : '';
            const forgot = s => myAuto.includes(s.id);
            // Giờ tính lương theo ca của mình; giờ ngoài ca chỉ tính khi chủ cho.
            const myReviewMap = Object.fromEntries(myReviews.map(r => [r.attendance_id, r]));
            const myHours = s => sessionHours(s, myRules, myReviewMap[s.id]);
            const myExtra = s => {
              const h = myHours(s), outside = h.earlyMs + h.stayMs;
              if (!outside) return '';
              const r = myReviewMap[s.id];
              return `ngoài ca ${durationText(outside / 60000)}: ${r ? (r.status === 'approved' ? 'được tính' : 'không tính') : h.autoExtra ? 'tính tăng ca' : 'chờ chủ duyệt'}`;
            };
            const myShift = myRules && currentUser ? shiftOf(myRules, currentUser.id, vnToday()) : null;
            const pendingFix = id => myFixes.some(f => f.attendance_id === id && f.status === 'pending');
            const fixFormFor = s => fixForm?.attendance_id === s.id && (
              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, padding: 10, margin: '6px 0 8px', display: 'flex', flexDirection: 'column', gap: 8, fontSize: '0.8rem' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>Giờ vào đúng
                  <DateTime24 value={fixForm.clock_in} fallback={(fixForm.clock_in || '').slice(0, 10)} onChange={v => setFixForm(p => ({ ...p, clock_in: v }))} /></label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>Giờ ra đúng
                  <DateTime24 value={fixForm.clock_out} fallback={(fixForm.clock_in || '').slice(0, 10)} onChange={v => setFixForm(p => ({ ...p, clock_out: v }))} /></label>
                <input type="text" value={fixForm.reason} placeholder="Lý do (vd: quên bấm ra ca, về lúc 23:30)" onChange={e => setFixForm(p => ({ ...p, reason: e.target.value }))} style={{ padding: '6px 8px', border: '1.5px solid #cbd5e1', borderRadius: 6 }} />
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={handleSubmitFix} disabled={sending === 'fix'} style={{ flex: 1, padding: 8, background: '#111827', color: 'white', border: 'none', borderRadius: 8, fontWeight: 700, cursor: 'pointer', opacity: sending === 'fix' ? 0.6 : 1 }}>{sending === 'fix' ? 'Đang gửi…' : 'Gửi chủ quán duyệt'}</button>
                  <button onClick={() => setFixForm(null)} style={{ padding: '8px 12px', background: '#fee2e2', color: '#dc2626', border: 'none', borderRadius: 8, fontWeight: 700, cursor: 'pointer' }}>Huỷ</button>
                </div>
              </div>
            );
            const closedCount = todaySessions.filter(s => s.clock_out).length;

            // Total work ms (closed sessions only)
            const totalWorkMs = todaySessions.filter(s => s.clock_out).reduce((acc, s) =>
              acc + (new Date(s.clock_out) - new Date(s.clock_in)), 0);
            const totalWorkH = Math.round((totalWorkMs / 3600000) * 10) / 10;

            // Lịch sử tháng này theo ngày làm (lượt dọn quán sau nửa đêm nằm chung ca hôm trước).
            const thisMonth = `${viewMonth.y}-${fmt(viewMonth.m)}`;
            const histDays = [...groupByWorkDay(viewSessions, myRules).entries()].filter(([d]) => d.slice(0, 7) === thisMonth).sort((a, b) => b[0].localeCompare(a[0]));

            // Header status text
            const headerStatus = isWorking
              ? `🟢 Đang làm từ ${fmtTime(openSession.clock_in)}`
              : totalWorkMs > 0
                ? `✅ Đã làm ${fmtDurMs(totalWorkMs)}`
                : '⚪ Chưa bắt đầu';

            return (
              <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, overflow: 'hidden' }}>
                {/* Header */}
                <div style={{ background: isWorking ? '#dcfce7' : '#f1f5f9', padding: '14px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ fontWeight: 800, fontSize: '0.97rem' }}>⏰ Chấm công hôm nay</div>
                  <div style={{ fontSize: '0.75rem', fontWeight: 600, color: isWorking ? '#15803d' : '#64748b', textAlign: 'right' }}>{headerStatus}</div>
                </div>

                <div style={{ padding: '14px 18px' }}>
                  {todaySessions.length > 0 && (
                    <div style={{ marginBottom: 12 }}>
                      {todaySessions.map((s, i) => {
                        const durMs   = s.clock_out ? new Date(s.clock_out) - new Date(s.clock_in) : null;
                        const breakMs = i > 0 && todaySessions[i - 1].clock_out
                          ? new Date(s.clock_in) - new Date(todaySessions[i - 1].clock_out) : null;

                        return (
                          <React.Fragment key={s.id}>
                            {/* Break indicator */}
                            {breakMs !== null && breakMs > 0 && (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0 3px 6px', fontSize: '0.73rem', color: '#94a3b8' }}>
                                <div style={{ width: 2, height: 16, background: '#e2e8f0', borderRadius: 2 }}/>
                                ☕ Ra ngoài {fmtDurMs(breakMs)}
                              </div>
                            )}
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 0', borderBottom: i < todaySessions.length - 1 ? '1px solid #f1f5f9' : 'none', fontSize: '0.83rem' }}>
                              <span style={{ minWidth: 36, color: '#94a3b8', fontWeight: 700, fontSize: '0.74rem' }}>Ca {i + 1}</span>
                              <div style={{ flex: 1, color: '#0f172a', fontWeight: 600 }}>
                                Vào {fmtTime(s.clock_in)}
                                {s.clock_out
                                  ? <> → Ra {fmtTime(s.clock_out)}</>
                                  : <span style={{ color: '#f59e0b', fontWeight: 700 }}> → Đang làm...</span>}
                              </div>
                              <span style={{ fontWeight: 700, color: durMs ? '#16a34a' : '#f59e0b', fontSize: '0.78rem', whiteSpace: 'nowrap' }}>
                                {durMs ? fmtDurMs(durMs) : '—'}
                              </span>
                            </div>
                          </React.Fragment>
                        );
                      })}

                      {/* Summary row */}
                      {closedCount > 0 && (() => {
                        let totalBreakMs = 0;
                        for (let i = 1; i < todaySessions.length; i++) {
                          if (todaySessions[i - 1].clock_out)
                            totalBreakMs += new Date(todaySessions[i].clock_in) - new Date(todaySessions[i - 1].clock_out);
                        }
                        // Tháng cũ: giờ quá 8 tiếng là tăng ca. Từ tháng 11 tăng ca là giờ ngoài ca chủ duyệt (hiện ở từng ca).
                        const otMs = !usesDayPay(viewMonth.y, viewMonth.m) && totalWorkMs > 8 * 3600000 ? totalWorkMs - 8 * 3600000 : 0;
                        return (
                          <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1.5px solid #e2e8f0', fontSize: '0.82rem' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, color: '#0f172a', marginBottom: 3 }}>
                              <span>⏱ Tổng giờ làm việc</span>
                              <span style={{ color: '#16a34a' }}>
                                {fmtDurMs(totalWorkMs)}
                                {otMs > 0 && <span style={{ color: '#f59e0b', fontWeight: 600 }}> (+{fmtDurMs(otMs)} tăng ca)</span>}
                              </span>
                            </div>
                            {totalBreakMs > 0 && (
                              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#94a3b8', fontSize: '0.78rem' }}>
                                <span>☕ Tổng thời gian ra ngoài</span>
                                <span>{fmtDurMs(totalBreakMs)}</span>
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  {/* Chấm công chỉ bằng mã QR trên máy quầy (máy chủ kiểm mã, wifi quán, điện thoại). */}
                  {isWorking && !todaySessions.some(s => s.id === openSession.id) && (
                    <div style={{ fontSize: '0.8rem', color: '#15803d', marginBottom: 8 }}>🟢 Ca bắt đầu hôm qua lúc {fmtTime(openSession.clock_in)} vẫn đang mở.</div>
                  )}
                  <button onClick={() => { unlockSpeech(); setScanOpen(true); }}
                    style={{ width: '100%', padding: '14px', marginBottom: 10, borderRadius: 12, border: 'none', background: isWorking ? '#dc2626' : '#16a34a', color: 'white', fontWeight: 800, fontSize: '1.02rem', cursor: 'pointer' }}>
                    📷 Quét mã chấm công — {isWorking ? 'ra ca' : 'vào ca'}
                  </button>
                  <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 10, padding: '12px 14px', fontSize: '0.85rem', color: '#1e3a8a', lineHeight: 1.6 }}>
                    📶 Vào <strong>wifi quán</strong> → bấm nút trên rồi đưa camera vào mã QR trên <strong>máy quầy</strong>. Dùng app Camera của điện thoại quét cũng được.
                    {myShift && (
                      <div style={{ marginTop: 6 }}>🕑 Ca của bạn: <strong>{myShift.start} – {myShift.end}</strong> (cho lệch {hoursOn(myRules, vnToday()).grace} phút). Vào sớm / ở lại quá số phút cho lệch được tính tăng ca; đi trễ bị trừ lương theo luật đi trễ của quán.</div>
                    )}
                    <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 4 }}>Quên ra ca thì máy tự tính ra ca lúc hết ca; bấm "Xin sửa giờ" để chủ quán sửa lại.</div>
                  </div>
                </div>

                {/* Lịch sử chấm công tháng này: mỗi ngày một hàng — Ngày | Vào → Ra (từng lượt) | Giờ làm. */}
                {histDays.length > 0 && (() => {
                  const hm = ts => (ts ? new Date(ts).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '…');
                  const short = ms => { const m = Math.round(Math.max(0, ms) / 60000); return `${Math.floor(m / 60)}g${String(m % 60).padStart(2, '0')}`; };
                  const DAY = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
                  const monthMs = histDays.reduce((t, [, ss]) => t + ss.filter(x => x.clock_out).reduce((a, x) => a + (new Date(x.clock_out) - new Date(x.clock_in)), 0), 0);
                  return (
                    <details open style={{ borderTop: '1px solid #e5e7eb' }}>
                      <summary style={{ padding: '10px 18px', fontSize: '0.82rem', fontWeight: 700, color: '#64748b', cursor: 'pointer', listStyle: 'none', display: 'flex', alignItems: 'center', gap: 6 }}>
                        📋 Lịch sử chấm công tháng {viewMonth.m}{viewMonth.y !== myMonth.y ? `/${viewMonth.y}` : ''} · {histDays.length} ngày · {short(monthMs)}
                      </summary>
                      <div style={{ padding: '0 12px 14px' }}>
                        <div className="hist-table">
                          <div className="hist-head"><span>Ngày</span><span>Vào → Ra</span><span>Giờ làm</span></div>
                          {histDays.map(([date, daySessions]) => {
                            const dayMs = daySessions.filter(x => x.clock_out).reduce((t, x) => t + (new Date(x.clock_out) - new Date(x.clock_in)), 0);
                            // Giờ trong ca gộp cả ngày (quét nhầm rồi vào lại không tính trùng) + giờ ngoài ca được tính.
                            const dayCounted = dayInShiftMs(daySessions, myRules) + daySessions.reduce((t, x) => t + myHours(x).approvedMs, 0);
                            // Hôm quán nghỉ (chủ gọi vào làm) không có trễ / về sớm.
                            const flags = { ...dayFlags(daySessions, myRules), ...((myRules?.closedDays || []).includes(date) ? { late: 0, leftEarly: 0 } : {}) };
                            const dayWarn = flagTexts(flags);
                            const working = dayMs === 0 && daySessions.some(x => !x.clock_out);
                            // Nền cam: ngày đi trễ / về sớm / quên ra ca. Ghi chú (trễ, sớm, ngoài ca) gom một dòng nhỏ dưới giờ.
                            const bad = flags.late > 0 || flags.leftEarly > 0 || daySessions.some(forgot);
                            const notes = [...(dayWarn.length ? [`⚠ ${dayWarn.join(', ')}`] : []), ...daySessions.map(myExtra).filter(Boolean).map(t => `⏱ ${t}`)];
                            return (
                              <div key={date} className={`hist-row${bad ? ' warn' : ''}`}>
                                <div className="hist-day"><b>{DAY[new Date(`${date}T00:00:00Z`).getUTCDay()]}</b><span>{ddmm(date)}</span></div>
                                <div className="hist-times">
                                  {daySessions.map(x => (
                                    <div key={x.id} className="hist-time">
                                      <span>{hm(x.clock_in)} → {x.clock_out ? hm(x.clock_out) : '…'}</span>
                                      {forgot(x) && <span className="hist-tag bad">quên ra ca</span>}
                                      {pendingFix(x.id)
                                        ? <span className="hist-tag amber" title="Đơn sửa giờ chờ chủ duyệt">⏳ chờ sửa</span>
                                        : <button type="button" className="hist-fix" aria-label="Xin sửa giờ lượt này" title="Xin sửa giờ"
                                            onClick={() => setFixForm({ attendance_id: x.id, clock_in: toLocalDT(x.clock_in), clock_out: toLocalDT(x.clock_out), reason: '' })}>✏️</button>}
                                    </div>
                                  ))}
                                </div>
                                <div className="hist-hours">
                                  <b>{working ? 'đang làm' : short(dayMs)}</b>
                                  {!working && dayCounted !== dayMs && <small>tính {short(dayCounted)}</small>}
                                </div>
                                {notes.length > 0 && <div className="hist-note">{notes.join(' · ')}</div>}
                                {daySessions.some(x => fixForm?.attendance_id === x.id) && <div className="hist-fixform">{daySessions.map(x => <React.Fragment key={x.id}>{fixFormFor(x)}</React.Fragment>)}</div>}
                              </div>
                            );
                          })}
                        </div>
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 6 }}>"tính" = giờ được tính lương (trong ca + giờ ngoài ca được cho tính). Bấm ✏️ để xin sửa giờ lượt đó.</div>
                      </div>
                    </details>
                  );
                })()}

                {myFixes.length > 0 && (
                  <div style={{ borderTop: '1px solid #e5e7eb', padding: '10px 18px 14px' }}>
                    <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#64748b', marginBottom: 6 }}>✏️ Đơn xin sửa giờ</div>
                    {myFixes.slice(0, 8).map(f => (
                      <div key={f.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: '0.78rem', color: '#475569', padding: '3px 0' }}>
                        <span>{f.clock_in ? `Vào ${fmtTime(f.clock_in)} ` : ''}{f.clock_out ? `Ra ${fmtTime(f.clock_out)} ` : ''}— {f.reason}</span>
                        <span style={{ fontWeight: 700, whiteSpace: 'nowrap', color: f.status === 'approved' ? '#15803d' : f.status === 'rejected' ? '#dc2626' : '#92400e' }}>
                          {f.status === 'approved' ? '✅ Đã sửa' : f.status === 'rejected' ? '❌ Từ chối' : '⏳ Chờ duyệt'}
                          {f.status === 'pending' && (
                            <button onClick={() => handleCancel(f.id, 'fix')} disabled={!!sending}
                              style={{ marginLeft: 6, fontSize: '0.7rem', padding: '1px 6px', background: 'none', border: '1px solid #e2e8f0', borderRadius: 6, color: '#64748b', cursor: 'pointer', fontWeight: 400 }}>
                              {sending === `cancel-${f.id}` ? '…' : 'Huỷ'}
                            </button>
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          {/* 💰 Lương tạm tính tháng này (máy chủ tính bằng cùng công thức với bảng lương của chủ quán) */}
          {/* Lương chủ quán đã trả: chưa xác nhận thì nổi bật ở trên, bấm "Tôi đã nhận". */}
          {!formsView && myPayments.length > 0 && (
            <div style={{ background: myPayments.some(p => !p.received_at) ? '#fffbeb' : 'white', border: `1px solid ${myPayments.some(p => !p.received_at) ? '#fde68a' : '#e5e7eb'}`, borderRadius: 14, padding: 18 }}>
              <div style={{ fontWeight: 800, marginBottom: 8 }}>💵 Lương đã trả</div>
              {myPayments.slice(0, 6).map(p => {
                const key = `recv:${p.kind}:${p.id || `${p.year}-${p.month}`}`;
                return (
                  <div key={key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid #f1f5f9' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '0.88rem' }}>{p.label} · {formatMoney(p.amount)}</div>
                      <div style={{ fontSize: '0.74rem', color: '#64748b' }}>Chủ quán trả lúc {whenText(p.paid_at)}{p.received_at ? ` · bạn đã xác nhận ${whenText(p.received_at)}` : ''}</div>
                    </div>
                    {p.received_at
                      ? <span style={{ fontSize: '0.78rem', color: '#15803d', fontWeight: 700, whiteSpace: 'nowrap' }}>✅ Đã nhận</span>
                      : <button onClick={() => handleReceived(p)} disabled={sending === key}
                          style={{ background: '#15803d', color: 'white', border: 'none', borderRadius: 9, padding: '8px 12px', fontWeight: 800, fontSize: '0.8rem', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                          {sending === key ? 'Đang gửi…' : 'Tôi đã nhận'}
                        </button>}
                  </div>
                );
              })}
            </div>
          )}

          {/* Xem lại lương, lỗi, giờ công của tháng cũ. */}
          {!formsView && (mySalary || pastPay) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: '10px 14px' }}>
              <span style={{ fontWeight: 700, fontSize: '0.88rem' }}>📅 Xem tháng</span>
              <select value={`${viewMonth.y}-${viewMonth.m}`} aria-label="Chọn tháng xem lương" disabled={pastBusy}
                onChange={e => { const [y, m] = e.target.value.split('-').map(Number); pickPayMonth(y, m); }}
                style={{ flex: 1, padding: '8px 10px', border: '1.5px solid #cbd5e1', borderRadius: 9, fontSize: '0.9rem', fontWeight: 700, background: 'white' }}>
                {payMonths.map(({ y, m }, i) => <option key={`${y}-${m}`} value={`${y}-${m}`}>Tháng {m}/{y}{i === 0 ? ' (tháng này)' : ''}</option>)}
              </select>
              {pastBusy && <span style={{ fontSize: '0.78rem', color: '#64748b' }}>Đang tải…</span>}
            </div>
          )}

          {!formsView && pastPay && !pastPay.salary && (
            <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18, fontSize: '0.86rem', color: '#64748b' }}>
              Không tải được phiếu lương tháng {pastPay.month}/{pastPay.year}.
            </div>
          )}

          {!formsView && viewSalary && (() => {
            const c = viewSalary;
            const row = (label, value, color) => (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '6px 0', borderBottom: '1px solid #f1f5f9', fontSize: '0.86rem' }}>
                <span style={{ color: '#475569' }}>{label}</span>
                <span style={{ fontWeight: 700, color: color || '#0f172a', textAlign: 'right' }}>{value}</span>
              </div>
            );
            return (
              <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18 }}>
                <button type="button" onClick={() => setMySummary(true)}
                  style={{ width: '100%', marginBottom: 12, padding: '10px', borderRadius: 10, border: '1.5px solid #bfdbfe', background: '#eff6ff', color: '#1d4ed8', fontWeight: 800, fontSize: '0.92rem', cursor: 'pointer' }}>
                  📋 Xem tổng kết lương tháng {c.month}/{c.year}
                </button>
                {mySummary && <PaySummary c={c} name={currentUser?.full_name || currentUser?.name || ''} running={!pastPay && !c.locked} onClose={() => setMySummary(false)}
                  lateCount={c.marks?.lateCount ?? null} forgot={c.marks?.forgot || []}
                  fines={viewFines.map(v => ({ date: v.date, reason: v.reason, amount: v.amount, waived: v.waived, note: v.note }))} />}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, gap: 8 }}>
                  <div style={{ fontWeight: 800 }}>💰 Lương tháng {c.month}/{c.year}</div>
                  <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 8px', borderRadius: 6, background: c.locked ? '#dcfce7' : '#fef9c3', color: c.locked ? '#15803d' : '#92400e' }}>
                    {c.paid_at ? `✅ Đã nhận lương ${ddmm(new Date(Date.parse(c.paid_at) + 7 * 3600000).toISOString().slice(0, 10))}` : c.locked ? '🔒 Đã chốt' : pastPay ? '⏳ Chưa chốt' : '⏳ Tạm tính đến hôm nay'}
                  </span>
                </div>
                {!c.base && !c.hourly && !c.dayWage && <div style={{ fontSize: '0.8rem', color: '#b45309', marginBottom: 6 }}>Chủ quán chưa nhập lương cơ bản của bạn.</div>}
                {c.rule === 'days'
                  ? <>
                      {monthPart(c) && row('Ngày công', `${fmtNum(c.dayUnits ?? c.workUnits)} / ${c.standardDays} ngày → ${formatMoney(c.dayAmt ?? c.basePay)}`)}
                      {c.monthAdjust ? row(`Tháng ${c.standardDays} ngày`, `${c.monthAdjust > 0 ? '+' : '−'}${formatMoney(Math.abs(c.monthAdjust))}`) : null}
                      {c.dayWage && row('Ngày công', `${fmtNum(c.dayWage.days)} ngày × ${wageText(c)} → ${formatMoney(c.dayWage.amount)}`)}
                      {c.hourly && row('Giờ trong ca', `${durationText(c.hourly.minutes)} × ${rateText(c)} → ${formatMoney(c.hourly.amount)}`)}
                    </>
                  : <>{row('Lương cơ bản', formatMoney(c.base))}{row('Ngày công', `${c.workDays} ngày`)}</>}
                {c.lateAmt > 0 && row(`Trừ vào trễ (${c.lateList?.length || 0} lần)`, `−${formatMoney(c.lateAmt)}`, '#dc2626')}
                {c.lateAmt > 0 && (
                  <div style={{ fontSize: '0.76rem', color: '#64748b', padding: '2px 0 6px', borderBottom: '1px solid #f1f5f9' }}>
                    {(c.lateList || []).map(x => <div key={x.day}>• {ddmm(x.day)} · trễ {durationText(x.minutes)} — −{formatMoney(x.amount)}</div>)}
                  </div>
                )}
                {c.earlyAmt > 0 && row(`Trừ về sớm (${c.earlyList?.length || 0} lần)`, `−${formatMoney(c.earlyAmt)}`, '#dc2626')}
                {c.earlyAmt > 0 && (
                  <div style={{ fontSize: '0.76rem', color: '#64748b', padding: '2px 0 6px', borderBottom: '1px solid #f1f5f9' }}>
                    {(c.earlyList || []).map(x => <div key={x.day}>• {ddmm(x.day)} · về sớm {durationText(x.minutes)} — −{formatMoney(x.amount)}</div>)}
                  </div>
                )}
                {row('Giờ làm', `${fmtNum(c.totalWorkH)} giờ`)}
                {row('Tăng ca', `${fmtNum(c.otHours)} giờ → +${formatMoney(c.otAmt)}`, '#15803d')}
                {c.bonusAmt > 0 && row('⭐ Thưởng chuyên cần', `+${formatMoney(c.bonusAmt)}`, '#15803d')}
                {c.claimAmt > 0 && row('🧾 Hoàn tiền chi hộ', `+${formatMoney(c.claimAmt)}`, '#15803d')}
                {c.claimCut > 0 && row('🧾 Tiền thừa chi hộ chưa trả chủ', `−${formatMoney(c.claimCut)}`, '#dc2626')}
                {c.drinkAmt > 0 && row(`🍺 Nước uống (${c.drinkList?.length || 0} lần)`, `−${formatMoney(c.drinkAmt)}`, '#dc2626')}
                {(c.drinkList || []).length > 0 && (
                  <div style={{ fontSize: '0.76rem', color: '#64748b', padding: '2px 0 6px', borderBottom: '1px solid #f1f5f9' }}>
                    {c.drinkList.map(d => <div key={d.id}>• {weekday(d.day)} {ddmm(d.day)} · {d.name} × {d.qty} · {formatMoney(d.price)} — −{formatMoney(d.amount)}</div>)}
                  </div>
                )}
                {(c.claimList || []).length > 0 && (
                  <div style={{ fontSize: '0.76rem', color: '#64748b', padding: '2px 0 6px', borderBottom: '1px solid #f1f5f9' }}>
                    {c.claimList.map(x => <div key={x.id}>• {ddmm(x.day)}{x.at ? ` · ghi ${hhmm(x.at)}` : ''} · {x.item} {formatMoney(x.amount)}{x.given > 0 ? ` (chủ đưa ${formatMoney(x.given)})` : ''} — <span style={{ color: x.pay < 0 ? '#dc2626' : '#15803d', fontWeight: 600 }}>{x.pay < 0 ? `−${formatMoney(-x.pay)}` : `+${formatMoney(x.pay)}`}</span></div>)}
                  </div>
                )}
                {c.pendingH > 0 && row('Ngoài ca chờ chủ duyệt', `${fmtNum(c.pendingH)} giờ (chưa tính)`, '#b45309')}
                {c.advAmt > 0 && row('Ứng lương', `−${formatMoney(c.advAmt)}`, '#dc2626')}
                {c.absDays > 0 && (c.rule === 'days'
                  ? row('Nghỉ có đơn', `${fmtNum(c.absDays)} ngày (không tính công)`, '#64748b')
                  : row('Nghỉ có đơn', `−${formatMoney(c.absAmt)} (${fmtNum(c.absDays)} ngày)`, '#dc2626'))}
                {(c.vioAmt > 0 || viewFines.length > 0) && row(`Phạt (${viewFines.length} lỗi)`, `−${formatMoney(c.vioAmt)}`, '#dc2626')}
                {viewFines.length > 0 && (
                  <div style={{ fontSize: '0.76rem', color: '#64748b', padding: '2px 0 6px', borderBottom: '1px solid #f1f5f9' }}>
                    {viewFines.map((v, i) => <div key={v.id || i}>• {v.date ? `${weekday(v.date)} ${ddmm(v.date)} · ` : ''}{v.self ? '🙋 ' : v.peer ? '🚩 bị báo · ' : ''}{v.reason}{v.note ? ` (${v.note})` : ''} — {Number(v.amount) > 0 ? `trừ ${formatMoney(v.amount)}` : v.waived ? 'chủ quán miễn phạt, không trừ tiền' : 'chờ chủ quán định tiền'}</div>)}
                    {viewFines.some(v => v.peer) && <div>🚩 = bị đồng nghiệp báo, chủ quán đã duyệt — xem chi tiết ở <Link href={NOTICES_HREF} style={{ color: '#2563eb', fontWeight: 700 }}>Thông báo lỗi</Link>.</div>}
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, paddingTop: 10 }}>
                  <span style={{ fontWeight: 800 }}>{c.locked ? 'Thực lĩnh' : 'Thực lĩnh tạm tính'}</span>
                  <span style={{ fontWeight: 800, fontSize: '1.2rem', color: c.net >= 0 ? '#15803d' : '#dc2626' }}>{formatMoney(c.net)}</span>
                </div>
                {viewBonus && !c.locked && !viewBonus.approved && (
                  <div style={{ fontSize: '0.8rem', marginTop: 8, padding: '8px 10px', borderRadius: 8, background: viewBonus.late || viewBonus.forgot ? '#f8fafc' : '#fffbeb', color: '#475569', lineHeight: 1.5 }}>
                    {viewBonus.late || viewBonus.forgot
                      ? `⭐ Chuyên cần: tháng này đã ${[viewBonus.late && `trễ ${viewBonus.late} lần`, viewBonus.forgot && `quên ra ca ${viewBonus.forgot} lần`].filter(Boolean).join(', ')} nên không được xét thưởng chuyên cần.`
                      : `⭐ Chuyên cần: chưa trễ, chưa quên ra ca. Giữ tới cuối tháng và đủ ${fmtNum(viewBonus.minDays)} ngày công (đang ${fmtNum(viewBonus.units)}) để được chủ quán xét thưởng.`}
                  </div>
                )}
                <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 6, lineHeight: 1.5 }}>
                  {c.rule === 'days'
                    ? hourOnly(c)
                      ? 'Lương = số giờ có mặt trong ca × lương 1 giờ (đi trễ / về sớm thì không tính phần đó). Tăng ca là giờ vào sớm / ở lại ngoài ca.'
                      : `Lương = ${monthPart(c) ? `lương cơ bản ÷ ${c.dayBase || c.standardDays}` : 'lương 1 ngày'} × số ngày công (ngày làm dưới nửa ca tính nửa ngày${monthPart(c) ? (c.dayBase ? '; ngày quán nghỉ cũng được tính công; tháng 31 ngày trừ bớt 1 ngày, tháng 2 cộng thêm, nên đi làm đủ tháng = đúng lương cơ bản' : '') : '; ngày không chấm công là nghỉ, không lương'}). Đi trễ bị trừ theo luật đi trễ của quán; về sớm từ 30 phút bị trừ theo số phút về sớm. Có mặt từ nửa ca trở lên mà trừ trễ / về sớm làm ngày đó còn dưới nửa ngày công thì tính nghỉ nửa buổi: nửa ngày công, không trừ.${monthPart(c) && c.dayWage ? ' Ngày trả theo ngày: lương 1 ngày mỗi ngày công.' : ''}${c.hourly ? ' Ngày làm theo giờ: số giờ trong ca × lương 1 giờ.' : ''} Tăng ca là giờ vào sớm / ở lại ngoài ca.`
                    : 'Tháng này tính theo cách cũ: đủ lương cơ bản, tăng ca là giờ làm quá 8 tiếng mỗi ngày.'}
                  {!c.locked && ' Số còn thay đổi tới khi chủ quán chốt lương cuối tháng.'}
                </div>
              </div>
            );
          })()}

          {/* Trang Lương: lối nhanh sang Thông báo lỗi (lần bị báo đã xử lý, tháng chốt có phạt) — số chưa xem nổi bật. */}
          {!formsView && myNoticesUnseen !== null && (
            <Link href={NOTICES_HREF} className={`forms-shortcut${myNoticesUnseen > 0 ? ' alert' : ''}`}>
              <span><b>🔔 Thông báo lỗi</b><small>Lần bị báo lỗi chủ quán đã xử lý · Chốt lương có phạt</small></span>
              <span className="forms-shortcut-end">{myNoticesUnseen > 0 && <em className="red">{myNoticesUnseen} chưa xem</em>}›</span>
            </Link>
          )}

          {/* Trang Lương: lối nhanh sang Đơn từ (tự ghi lỗi, chi hộ, ứng lương, báo nghỉ). */}
          {!formsView && (() => {
            const waiting = empReqs.filter(r => r.status === 'pending').length + myClaims.list.filter(x => x.status === 'pending').length + myPeer.list.filter(x => x.status === 'pending').length;
            return (
              <Link href="/admin/payroll/don" className="forms-shortcut">
                <span><b>📝 Đơn từ</b><small>Tự ghi lỗi · Chi hộ quán · Ứng lương · Báo nghỉ</small></span>
                <span className="forms-shortcut-end">{waiting > 0 && <em>{waiting} chờ duyệt</em>}›</span>
              </Link>
            );
          })()}

          {/* Tự ghi lỗi của mình */}
          {formsView && formTab === 'fine' && <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: showSelfFine ? 12 : 0, gap: 8 }}>
              <div>
                <div style={{ fontWeight: 800 }}>⚠️ Tự ghi lỗi</div>
                <div style={{ fontSize: '0.75rem', color: '#64748b' }}>Làm vỡ ly, ghi sai món… tự ghi trung thực. Gửi rồi không sửa / xoá được.</div>
              </div>
              <button onClick={() => setShowSelfFine(p => !p)} style={{ fontSize: '0.8rem', background: showSelfFine ? '#f3f4f6' : '#111827', color: showSelfFine ? '#374151' : 'white', border: 'none', borderRadius: 8, padding: '6px 12px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                {showSelfFine ? 'Huỷ' : '+ Ghi lỗi'}
              </button>
            </div>
            {showSelfFine && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <select value={selfFine.rule_id} onChange={e => setSelfFine(p => ({ ...p, rule_id: e.target.value }))}
                  style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem', background: 'white' }}>
                  <option value="">Lỗi khác (tự ghi lỗi gì)</option>
                  {myFineRules.map(r => <option key={r.id} value={r.id}>{r.name}{r.amount ? ` — ${formatMoney(r.amount)}` : ''}</option>)}
                </select>
                {!selfFine.rule_id && <input type="text" placeholder="Lỗi gì? vd: làm đổ nồi lẩu" value={selfFine.reason} maxLength={200} onChange={e => setSelfFine(p => ({ ...p, reason: e.target.value }))}
                  style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />}
                <input type="text" placeholder="Ghi thêm (không bắt buộc): bàn nào, mấy cái…" value={selfFine.note} maxLength={300} onChange={e => setSelfFine(p => ({ ...p, note: e.target.value }))}
                  style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />
                <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
                  {(() => { const r = myFineRules.find(x => x.id === selfFine.rule_id); return r ? (r.amount ? `Trừ ${formatMoney(r.amount)} vào lương tháng này.` : 'Chủ quán sẽ định số tiền.') : 'Lỗi khác: chủ quán sẽ định số tiền.'; })()}
                </div>
                <button onClick={handleSelfFine} disabled={sending === 'fine'} style={{ background: '#b91c1c', color: 'white', border: 'none', borderRadius: 9, padding: '11px', fontWeight: 800, cursor: 'pointer' }}>
                  {sending === 'fine' ? 'Đang gửi…' : 'Gửi (không sửa được)'}
                </button>
              </div>
            )}
            {myFines.some(f => f.self) && (
              <div style={{ marginTop: 12 }}>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#64748b', marginBottom: 4 }}>Lỗi bạn đã tự ghi tháng này</div>
                {myFines.filter(f => f.self).map(f => (
                  <div key={f.id} className="form-row">
                    <span><b>{f.reason}</b><small>{f.date ? ddmm(f.date) : ''}{f.note ? ` · ${f.note}` : ''}</small></span>
                    <span className="form-row-end" style={{ color: f.amount > 0 ? '#dc2626' : '#92400e' }}>{f.amount > 0 ? `−${formatMoney(f.amount)}` : 'chờ định tiền'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>}

          {/* Chi hộ quán: tự bỏ tiền chi cho quán (xăng, đá…) thì ghi vào, chủ duyệt rồi trả lại — tự chọn lấy tiền mặt hay cộng vào lương. */}
          {formsView && formTab === 'claim' && myClaims.ready && (
            <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: showClaimForm ? 12 : 0 }}>
                <div>
                  <div style={{ fontWeight: 800 }}>🧾 Chi hộ quán</div>
                  <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 2 }}>Bạn chi tiền cho quán (tự bỏ tiền hay chủ đưa trước) thì ghi vào đây, chủ duyệt.</div>
                </div>
                <button onClick={() => { setShowClaimForm(p => !p); setClaimForm(emptyClaim()); }} style={{ fontSize: '0.8rem', background: showClaimForm ? '#f3f4f6' : '#111827', color: showClaimForm ? '#374151' : 'white', border: 'none', borderRadius: 8, padding: '6px 12px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  {showClaimForm ? 'Huỷ' : '+ Ghi khoản chi'}
                </button>
              </div>
              {showClaimForm && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {['Xăng', 'Đá', 'Gas', 'Rau củ', 'Gửi xe', 'Ship hàng'].map(x => (
                      <button key={x} type="button" onClick={() => setClaimForm(p => ({ ...p, item: x }))}
                        style={{ fontSize: '0.78rem', padding: '5px 10px', borderRadius: 999, cursor: 'pointer', fontWeight: 600,
                          border: `1.5px solid ${claimForm.item === x ? '#111827' : '#e5e7eb'}`, background: claimForm.item === x ? '#111827' : 'white', color: claimForm.item === x ? 'white' : '#374151' }}>{x}</button>
                    ))}
                  </div>
                  <input type="text" placeholder="Chi gì? (vd: Xăng đi chợ)" value={claimForm.item} maxLength={80} onChange={e => setClaimForm(p => ({ ...p, item: e.target.value }))}
                    style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input type="text" inputMode="numeric" placeholder="Số tiền đã chi (đ)" value={claimForm.amount}
                      onChange={e => { const r = e.target.value.replace(/\./g, '').replace(/\D/g, ''); setClaimForm(p => ({ ...p, amount: r ? Number(r).toLocaleString('vi-VN') : '' })); }}
                      style={{ flex: 1, minWidth: 0, padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />
                    <label style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, fontSize: '0.72rem', color: '#64748b' }}>Ngày chi
                      <input type="date" value={claimForm.spent_on} max={vnToday()} min={new Date(Date.parse(`${vnToday()}T00:00:00Z`) - 31 * 86400000).toISOString().slice(0, 10)}
                        onChange={e => setClaimForm(p => ({ ...p, spent_on: e.target.value }))}
                        style={{ padding: '6px 8px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.85rem' }} /></label>
                  </div>
                  <input type="text" placeholder="Ghi thêm (tuỳ chọn): mua ở đâu, cho việc gì…" value={claimForm.note} maxLength={300} onChange={e => setClaimForm(p => ({ ...p, note: e.target.value }))}
                    style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.88rem' }} />
                  {/* Tiền tự bỏ ra hay chủ đưa trước; chủ đưa trước thì máy tính phần thừa (đưa lại chủ) / phần lố (nhận lại). */}
                  {(() => {
                    const choice = (key, on, t, sub, pick) => (
                      <button key={key} type="button" onClick={pick} aria-pressed={on}
                        style={{ textAlign: 'left', padding: '10px 12px', borderRadius: 10, cursor: 'pointer', border: `2px solid ${on ? '#16a34a' : '#e5e7eb'}`, background: on ? '#f0fdf4' : 'white' }}>
                        <div style={{ fontWeight: 800, fontSize: '0.86rem', color: '#111827' }}>{t}</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: 2 }}>{sub}</div>
                      </button>
                    );
                    const ask = text => <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#374151' }}>{text}</div>;
                    const payoutChoices = <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      {[['cash', '💵 Lấy tiền mặt', 'chủ đưa khi duyệt'], ['salary', '💰 Cộng vào lương', 'trả cùng tiền lương']].map(([k, t, sub]) =>
                        choice(k, claimForm.payout === k, t, sub, () => setClaimForm(p => ({ ...p, payout: k }))))}
                    </div>;
                    const spent = Number(String(claimForm.amount).replace(/\D/g, '')) || 0, given = Number(String(claimForm.given_amount).replace(/\D/g, '')) || 0;
                    const box = (bg, color, children) => <div style={{ background: bg, color, borderRadius: 9, padding: '9px 12px', fontSize: '0.84rem', lineHeight: 1.45 }}>{children}</div>;
                    return <>
                      {ask('Tiền ở đâu ra?')}
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                        {choice('own', !claimForm.given, '🙋 Tôi tự bỏ tiền', 'chủ trả lại sau', () => setClaimForm(p => ({ ...p, given: false, given_amount: '' })))}
                        {choice('given', claimForm.given, '💵 Chủ đưa trước', 'thừa thì đưa lại chủ', () => setClaimForm(p => ({ ...p, given: true })))}
                      </div>
                      {claimForm.given && <input type="text" inputMode="numeric" placeholder="Chủ đưa bao nhiêu (đ)" value={claimForm.given_amount} aria-label="Chủ đưa bao nhiêu"
                        onChange={e => { const r = e.target.value.replace(/\./g, '').replace(/\D/g, ''); setClaimForm(p => ({ ...p, given_amount: r ? Number(r).toLocaleString('vi-VN') : '' })); }}
                        style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />}
                      {!claimForm.given && <>{ask('Duyệt xong bạn muốn nhận lại tiền thế nào?')}{payoutChoices}</>}
                      {claimForm.given && given > 0 && spent > 0 && (given > spent
                        ? box('#f0fdf4', '#166534', <>Còn thừa <b>{formatMoney(given - spent)}</b> → đưa lại chủ. Chưa đưa thì chủ trừ vào lương.</>)
                        : given === spent ? box('#f8fafc', '#334155', <>Chi vừa đủ số chủ đưa, không ai nợ ai.</>)
                        : <>{box('#fff7ed', '#9a3412', <>Chi lố <b>{formatMoney(spent - given)}</b> so với số chủ đưa.</>)}{ask('Bạn muốn nhận lại phần lố thế nào?')}{payoutChoices}</>)}
                    </>;
                  })()}
                  <button onClick={handleSubmitClaim} disabled={sending === 'claim'} style={{ background: '#16a34a', color: 'white', border: 'none', borderRadius: 9, padding: '11px', fontWeight: 800, cursor: 'pointer', opacity: sending === 'claim' ? 0.6 : 1 }}>
                    {sending === 'claim' ? 'Đang gửi…' : 'Gửi chủ duyệt'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Uống nước / bia: tự ghi uống gì, mấy chai, giá 1 chai, ngày uống — trừ thẳng vào lương; ghi sai thì nhờ chủ quán xoá. */}
          {formsView && formTab === 'drink' && myDrinks.ready && (() => {
            const qty = Number(drinkForm.qty) || 0, price = Number(String(drinkForm.price).replace(/\D/g, '')) || 0;
            const monthKey = vnToday().slice(0, 7), mine = myDrinks.list.filter(d => d.date.slice(0, 7) === monthKey);
            const input = { padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' };
            const step = { width: 38, height: 38, borderRadius: 8, border: '1.5px solid #e5e7eb', background: 'white', fontSize: '1.1rem', fontWeight: 800, cursor: 'pointer' };
            return (
              <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div>
                  <div style={{ fontWeight: 800 }}>🍺 Uống nước / bia</div>
                  <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 2 }}>Uống nước, bia ở quán thì tự ghi vào đây. Tiền trừ thẳng vào lương, ghi sai thì nhờ chủ quán xoá.</div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {['Bia Tiger', 'Bia Sài Gòn', 'Bia Heineken', 'Coca', 'Pepsi', 'Sting', 'Nước suối', 'Trà xanh'].map(x => (
                    <button key={x} type="button" onClick={() => setDrinkForm(p => ({ ...p, name: x }))}
                      style={{ fontSize: '0.78rem', padding: '5px 10px', borderRadius: 999, cursor: 'pointer', fontWeight: 600,
                        border: `1.5px solid ${drinkForm.name === x ? '#111827' : '#e5e7eb'}`, background: drinkForm.name === x ? '#111827' : 'white', color: drinkForm.name === x ? 'white' : '#374151' }}>{x}</button>
                  ))}
                </div>
                <input type="text" placeholder="Uống gì? (vd: Bia Tiger)" value={drinkForm.name} maxLength={60} aria-label="Uống gì" onChange={e => setDrinkForm(p => ({ ...p, name: e.target.value }))} style={input} />
                <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: '0.72rem', color: '#64748b' }}>Số chai / lon
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <button type="button" style={step} onClick={() => setDrinkForm(p => ({ ...p, qty: Math.max(1, (Number(p.qty) || 1) - 1) }))} aria-label="Bớt 1">−</button>
                      <input type="text" inputMode="numeric" value={drinkForm.qty} aria-label="Số chai" onChange={e => setDrinkForm(p => ({ ...p, qty: e.target.value.replace(/\D/g, '').slice(0, 3) }))}
                        style={{ ...input, width: 52, textAlign: 'center', padding: '9px 4px' }} />
                      <button type="button" style={step} onClick={() => setDrinkForm(p => ({ ...p, qty: Math.min(100, (Number(p.qty) || 0) + 1) }))} aria-label="Thêm 1">+</button>
                    </span></label>
                  <label style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, fontSize: '0.72rem', color: '#64748b' }}>Giá 1 chai (đ)
                    <input type="text" inputMode="numeric" placeholder="vd: 15.000" value={drinkForm.price} aria-label="Giá 1 chai"
                      onChange={e => { const r = e.target.value.replace(/\./g, '').replace(/\D/g, ''); setDrinkForm(p => ({ ...p, price: r ? Number(r).toLocaleString('vi-VN') : '' })); }}
                      style={{ ...input, minWidth: 0 }} /></label>
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.8rem', color: '#475569' }}>Ngày uống
                  <input type="date" value={drinkForm.date} max={vnToday()} min={new Date(Date.parse(`${vnToday()}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10)}
                    onChange={e => setDrinkForm(p => ({ ...p, date: e.target.value }))} style={{ padding: '6px 8px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.85rem' }} /></label>
                {qty > 0 && price > 0 && <div style={{ background: '#fef2f2', color: '#991b1b', borderRadius: 9, padding: '9px 12px', fontSize: '0.86rem' }}>
                  {qty} × {formatMoney(price)} = <b>{formatMoney(qty * price)}</b> · trừ vào lương tháng {Number((drinkForm.date || vnToday()).slice(5, 7))}</div>}
                <button onClick={handleSubmitDrink} disabled={sending === 'drink'} style={{ background: '#b91c1c', color: 'white', border: 'none', borderRadius: 9, padding: '11px', fontWeight: 800, cursor: 'pointer', opacity: sending === 'drink' ? 0.6 : 1 }}>
                  {sending === 'drink' ? 'Đang ghi…' : 'Ghi vào lương'}
                </button>
                {mine.length > 0 && <div style={{ borderTop: '1px solid #f1f5f9', paddingTop: 8 }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#374151', marginBottom: 4 }}>Tháng này đã ghi: {mine.length} lần · trừ {formatMoney(mine.reduce((a, d) => a + d.amount, 0))}</div>
                  <div style={{ fontSize: '0.78rem', color: '#64748b' }}>
                    {mine.map(d => <div key={d.id}>• {weekday(d.date)} {ddmm(d.date)} · {d.name} × {d.qty} · {formatMoney(d.price)} — trừ {formatMoney(d.amount)}</div>)}
                  </div>
                </div>}
              </div>
            );
          })()}

          {/* Ứng lương */}
          {formsView && formTab === 'advance' && <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: showAdvForm ? 12 : 0 }}>
              <div style={{ fontWeight: 800 }}>💵 Xin Ứng Lương</div>
              <button onClick={() => setShowAdvForm(p => !p)} style={{ fontSize: '0.8rem', background: showAdvForm ? '#f3f4f6' : '#111827', color: showAdvForm ? '#374151' : 'white', border: 'none', borderRadius: 8, padding: '5px 12px', fontWeight: 700, cursor: 'pointer' }}>
                {showAdvForm ? 'Huỷ' : '+ Tạo yêu cầu'}
              </button>
            </div>
            {showAdvForm && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <input type="text" inputMode="numeric" placeholder="Số tiền ứng (đ)" value={advForm.amount}
                  onChange={e => { const r = e.target.value.replace(/\./g, '').replace(/\D/g, ''); setAdvForm(p => ({ ...p, amount: r ? Number(r).toLocaleString('vi-VN') : '' })); }}
                  style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />
                <textarea placeholder="Lý do cần ứng..." value={advForm.reason} onChange={e => setAdvForm(p => ({ ...p, reason: e.target.value }))}
                  style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem', minHeight: 70, resize: 'vertical', fontFamily: 'inherit' }} />
                <button onClick={handleSubmitAdvance} disabled={sending === 'adv'} style={{ background: '#16a34a', color: 'white', border: 'none', borderRadius: 9, padding: '11px', fontWeight: 800, cursor: 'pointer', opacity: sending === 'adv' ? 0.6 : 1 }}>
                  {sending === 'adv' ? 'Đang gửi…' : 'Gửi yêu cầu'}
                </button>
              </div>
            )}
          </div>}

          {/* Báo nghỉ */}
          {formsView && formTab === 'absent' && <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: showAbsForm ? 12 : 0 }}>
              <div style={{ fontWeight: 800 }}>🏖 Báo Nghỉ</div>
              <button onClick={() => setShowAbsForm(p => !p)} style={{ fontSize: '0.8rem', background: showAbsForm ? '#f3f4f6' : '#111827', color: showAbsForm ? '#374151' : 'white', border: 'none', borderRadius: 8, padding: '5px 12px', fontWeight: 700, cursor: 'pointer' }}>
                {showAbsForm ? 'Huỷ' : '+ Báo nghỉ'}
              </button>
            </div>
            {showAbsForm && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <label style={{ flex: 1, minWidth: 130, display: 'flex', flexDirection: 'column', gap: 3, fontSize: '0.8rem', color: '#475569' }}>Nghỉ từ ngày
                    <input type="date" value={absForm.from} onChange={e => setAbsForm(p => ({ ...p, from: e.target.value, to: p.to && p.to >= e.target.value ? p.to : e.target.value }))}
                      style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} /></label>
                  <label style={{ flex: 1, minWidth: 130, display: 'flex', flexDirection: 'column', gap: 3, fontSize: '0.8rem', color: '#475569' }}>Đến ngày
                    <input type="date" value={absForm.to} min={absForm.from || undefined} onChange={e => setAbsForm(p => ({ ...p, to: e.target.value }))}
                      style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} /></label>
                </div>
                <textarea placeholder="Lý do nghỉ..." value={absForm.reason} onChange={e => setAbsForm(p => ({ ...p, reason: e.target.value }))}
                  style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem', minHeight: 70, resize: 'vertical', fontFamily: 'inherit' }} />
                <button onClick={handleSubmitAbsent} disabled={sending === 'abs'} style={{ background: '#f59e0b', color: 'white', border: 'none', borderRadius: 9, padding: '11px', fontWeight: 800, cursor: 'pointer', opacity: sending === 'abs' ? 0.6 : 1 }}>
                  {sending === 'abs' ? 'Đang gửi…' : 'Gửi báo nghỉ'}
                </button>
              </div>
            )}
          </div>}

          {/* Báo lỗi đồng nghiệp: chọn người, lỗi, ngày; chủ quán xem rồi phạt hoặc bỏ qua. */}
          {formsView && formTab === 'peer' && myPeer.ready && (
            <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <div style={{ fontWeight: 800 }}>🚩 Báo lỗi người khác</div>
                <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 2 }}>Chưa trừ tiền ngay: chủ quán xem rồi mới quyết định. Người bị báo không thấy tên bạn và phần ghi thêm của bạn.</div>
              </div>
              <select value={peerForm.staff_id} onChange={e => setPeerForm(p => ({ ...p, staff_id: e.target.value }))}
                style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem', background: 'white' }}>
                <option value="">— Chọn người —</option>
                {myPeer.colleagues.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <select value={peerForm.rule_id} onChange={e => setPeerForm(p => ({ ...p, rule_id: e.target.value }))}
                style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem', background: 'white' }}>
                <option value="">Lỗi khác (tự ghi lỗi gì)</option>
                {myFineRules.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
              {!peerForm.rule_id && <input type="text" placeholder="Lỗi gì? vd: để khách chờ lâu không ra món" value={peerForm.reason} maxLength={200}
                onChange={e => setPeerForm(p => ({ ...p, reason: e.target.value }))} style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />}
              <input type="text" placeholder="Ghi thêm: bàn nào, lúc mấy giờ, chuyện gì…" value={peerForm.note} maxLength={300}
                onChange={e => setPeerForm(p => ({ ...p, note: e.target.value }))} style={{ padding: '9px 12px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.9rem' }} />
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.8rem', color: '#475569' }}>Ngày xảy ra
                <input type="date" value={peerForm.date || myPeer.workDay || vnToday()} max={vnToday()} min={new Date(Date.parse(`${vnToday()}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10)}
                  onChange={e => setPeerForm(p => ({ ...p, date: e.target.value }))} style={{ padding: '6px 8px', border: '1.5px solid #e5e7eb', borderRadius: 8, fontSize: '0.85rem' }} /></label>
              {/* Ảnh làm chứng: không bắt buộc, chỉ chủ quán xem (người bị báo không thấy). */}
              {peerPhoto
                ? <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 8, border: '1px solid #e5e7eb', borderRadius: 10 }}>
                    <img src={peerPhoto.url} alt="Ảnh làm chứng" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 8 }} />
                    <span style={{ flex: 1, fontSize: '0.8rem', color: '#475569' }}>📷 Đã có ảnh làm chứng<br /><small style={{ color: '#94a3b8' }}>Chỉ chủ quán xem</small></span>
                    <button type="button" onClick={() => setPeerPhoto(null)} style={{ fontSize: '0.78rem', padding: '6px 10px', background: 'white', border: '1px solid #e2e8f0', borderRadius: 8, color: '#64748b', cursor: 'pointer' }}>Xoá ảnh</button>
                  </div>
                : <button type="button" onClick={() => setPeerCamera(true)} style={{ padding: '10px', border: '1.5px dashed #cbd5e1', borderRadius: 9, background: '#f8fafc', fontWeight: 700, color: '#334155', cursor: 'pointer', fontSize: '0.86rem' }}>
                    📷 Chụp ảnh làm chứng <span style={{ fontWeight: 400, color: '#64748b' }}>(không bắt buộc)</span>
                  </button>}
              {peerCamera && <CameraCapture title="Chụp ảnh làm chứng" subtitle='Chụp rõ chỗ làm sai (ly vỡ, món ghi sai…) · ảnh có sẵn thì bấm "Chọn ảnh có sẵn"'
                gallery="Chọn ảnh có sẵn" closeText="Huỷ" onClose={() => setPeerCamera(false)} onCapture={blob => setPeerPhoto(blob)} />}
              <button onClick={handleSubmitPeer} disabled={sending === 'peer'} style={{ background: '#b91c1c', color: 'white', border: 'none', borderRadius: 9, padding: '11px', fontWeight: 800, cursor: 'pointer', opacity: sending === 'peer' ? 0.6 : 1 }}>
                {sending === 'peer' ? 'Đang gửi…' : 'Gửi chủ quán xem'}
              </button>
            </div>
          )}

          {/* Đơn đã gửi: ứng lương, báo nghỉ, chi hộ quán — mới nhất trước; còn chờ duyệt thì tự huỷ được. */}
          {formsView && (empReqs.length > 0 || myClaims.list.length > 0 || myPeer.list.length > 0) && (() => {
            const items = [
              ...empReqs.map(r => ({ key: `r-${r.id}`, id: r.id, kind: undefined, at: r.created_at, status: r.status, admin_note: r.admin_note,
                title: r.request_type === 'advance' ? `💵 Ứng ${formatMoney(r.amount)}` : `🏖 Nghỉ ${r.days} ngày${leaveText(myLeaveDays.find(l => l.request_id === r.id))}`, sub: r.reason })),
              ...myClaims.list.map(x => ({ key: `c-${x.id}`, id: x.id, kind: 'claim', at: x.created_at, status: x.status, admin_note: x.admin_note,
                title: `🧾 ${x.item} · ${formatMoney(x.amount)}`,
                sub: `Chi hộ ngày ${ddmm(x.spent_on)} · ${x.given_amount ? `💵 ${x.settle}` : x.payout === 'cash' ? '💵 lấy tiền mặt' : `💰 cộng vào lương${x.status === 'approved' && x.month ? ` tháng ${x.month}/${x.year}` : ''}`}${x.note ? ` · ${x.note}` : ''}` })),
              ...myPeer.list.map(x => ({ key: `p-${x.id}`, id: x.id, kind: 'peer', at: x.created_at, status: x.status, admin_note: x.admin_note,
                title: `🚩 Báo lỗi ${x.staff_name}: ${x.reason}`, sub: `Ngày ${ddmm(x.date)}${x.has_photo ? ' · 📷 có ảnh' : ''}${x.note ? ` · ${x.note}` : ''}`,
                label: x.status === 'approved' ? '✅ Chủ đã xử lý' : x.status === 'rejected' ? 'Chủ bỏ qua' : null })),
            ].sort((a, b) => String(b.at).localeCompare(String(a.at)));
            return (
              <div style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 14, padding: '14px 16px' }}>
                <div style={{ fontWeight: 800, marginBottom: 4 }}>📄 Đơn đã gửi</div>
                {items.map(it => (
                  <div key={it.key} className="form-row">
                    <span>
                      <b>{it.title}</b>
                      {it.sub && <small>{it.sub}</small>}
                      {it.admin_note && <small style={{ color: '#9ca3af' }}>💬 {it.admin_note}</small>}
                    </span>
                    <span className="form-row-end">
                      <span className={`form-status ${it.status}`}>{it.status === 'pending' ? '⏳ Chờ duyệt' : it.label || (it.status === 'approved' ? '✅ Đã duyệt' : '❌ Từ chối')}</span>
                      {it.status === 'pending' && (
                        <button onClick={() => handleCancel(it.id, it.kind)} disabled={!!sending} className="form-cancel">
                          {sending === `cancel-${it.id}` ? 'Đang huỷ…' : 'Huỷ'}
                        </button>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            );
          })()}
        </div>
      </div>
    );
  }

  const rangeDefaults = staffId => {
    const monthStart = `${selYear}-${fmt(selMonth)}-01`, monthEnd = `${selYear}-${fmt(selMonth)}-${fmt(new Date(Date.UTC(selYear, selMonth, 0)).getUTCDate())}`;
    const to = monthEnd < vnToday() ? monthEnd : vnToday();
    const lastTo = payrollMonth.payouts.filter(p => p.staff_id === staffId).map(p => String(p.to_day).slice(0, 10)).sort().pop();
    let from = lastTo && lastTo >= monthStart ? addDays(lastTo, 1) : monthStart;
    if (from > to) from = to;
    return { from, to };
  };

  // ── ADMIN VIEW ───────────────────────────────────────────────────────────────
  return (
    <div className="payroll-page wide">
      {rangeFor && <RangeSheet staff={rangeFor} defaultFrom={rangeDefaults(rangeFor.id).from} defaultTo={rangeDefaults(rangeFor.id).to} today={vnToday()}
        onClose={() => setRangeFor(null)} onDone={() => { fetchPayrollMonth(); fetchCycles(); }} />}
      {/* Gọn cho điện thoại: tên trang; người dùng + lúc cập nhật một dòng nhỏ. Dữ liệu tự tải. */}
      <div className="payroll-header">
        <div className="payroll-title">💰 Lương nhân viên</div>
      </div>
      {currentUser && (
        <div className="payroll-who">
          <span>{roleLabel(currentUser.role)} · {currentUser.full_name}</span>
          {loading ? <span>· đang cập nhật…</span> : lastSyncedAt && <span>· cập nhật {lastSyncedAt.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</span>}
          <button onClick={logout} title="Đăng xuất">🚪 Thoát</button>
        </div>
      )}

      {/* Mục chia 2 nhóm: việc hằng ngày, rồi Cài đặt (MỘT tab: cài chung cả quán + từng nhân viên, bấm tên là có đủ lương, ca,
          đi trễ, chấm công, tài khoản). Máy tính: 2 hàng có chữ nhóm. Điện thoại: một hàng 5 nút (4 việc hằng ngày + Cài đặt). */}
      {(() => {
        const groups = [
        ['Việc hằng ngày', [
          { key: 'salary', icon: '📊', label: 'Bảng lương' },
          { key: 'attendance', icon: '⏰', label: 'Chấm công' },
          { key: 'requests', icon: '📋', label: 'Yêu cầu', badge: reqPending.total },
          // Gợi ý phạt chưa xử lý + lỗi nhân viên tự ghi chưa có tiền (chờ chủ định tiền).
          { key: 'violations', icon: '⚠️', label: 'Vi phạm', badge: fineHints.length + violations.filter(v => !(Number(v.amount) > 0)).length },
        ]],
        ['Cài đặt', [
          { key: 'accounts', icon: '⚙️', label: 'Nhân viên & cài đặt' },
        ]],
        ];
        const daily = groups[0][1];
        const inSettings = activeTab === 'accounts';
        const go = key => setActiveTab(key);
        return <>
          {groups.map(([group, tabs]) => (
            <div key={group} className="payroll-tab-group">
              <div className="payroll-tab-group-label">{group}</div>
              <div className="payroll-tabs" role="group" aria-label={group}>
                {tabs.map(tab => (
                  <button key={tab.key} className={`payroll-tab ${activeTab === tab.key ? 'active' : ''}`} onClick={() => go(tab.key)} aria-pressed={activeTab === tab.key}>
                    <span className="tab-icon" aria-hidden="true">{tab.icon}</span>
                    <span className="tab-label">{tab.label}</span>
                    {tab.badge > 0 && <span className="badge">{tab.badge}</span>}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <nav className="pnav" aria-label="Mục lương">
            <div className="pnav-main">
              {daily.map(tab => (
                <button key={tab.key} className={`pnav-btn ${activeTab === tab.key ? 'active' : ''}`} onClick={() => go(tab.key)} aria-pressed={activeTab === tab.key}>
                  <span className="pnav-ic" aria-hidden="true">{tab.icon}</span>{tab.label}
                  {tab.badge > 0 && <span className="pnav-badge">{tab.badge}</span>}
                </button>
              ))}
              <button className={`pnav-btn ${inSettings ? 'active' : ''}`} onClick={() => go('accounts')} aria-pressed={inSettings}>
                <span className="pnav-ic" aria-hidden="true">⚙️</span>Cài đặt
              </button>
            </div>
          </nav>
        </>;
      })()}

      {!hasSynced ? (
        <div className="empty-state">Đang tải dữ liệu lương…</div>
      ) : (
        <>
          {/* === BẢNG LƯƠNG === */}
          {activeTab === 'salary' && (() => {
            const isAdmin = currentUser?.role === 'admin';
            const dayPay = usesDayPay(selYear, selMonth);
            const today = vnToday(), thisMonth = `${selYear}-${fmt(selMonth)}`;
            const running = today.slice(0, 7) === thisMonth;
            // Người nghỉ việc trước tháng này không hiện; nghỉ trong tháng thì vẫn hiện để kết toán. Tài khoản Admin (chủ quán) không
            // hiện — trừ khi tháng này người đó có tiền thật (lương, giờ làm, ứng, phạt, phiếu đã chốt) để bảng không thiếu khoản nào.
            const adminNoPay = s => normalizeRole(s.role) === 'admin'
              && !(c => c.locked || c.base || c.totalWorkH || c.advAmt || c.vioAmt || c.absDays || c.hourly || c.dayWage)(salaryOf(s.id));
            const activeStaff = staffList.filter(s => activeInMonth(departureOf(s.id), thisMonth) && !adminNoPay(s));
            const filtered = activeStaff.filter(s => !salarySearch || s.full_name === salarySearch);
            const rows = activeStaff.map(s => ({ s, c: salaryOf(s.id) }));
            const withData = rows.filter(({ c }) => c.locked || c.base || c.totalWorkH || c.advAmt || c.vioAmt || c.absDays);
            const closedCount = withData.filter(r => r.c.locked).length, fullyClosed = withData.length > 0 && closedCount === withData.length;
            const closes = payrollMonth.closes, closedAt = closes[0]?.closed_at, closedBy = closes[0]?.closed_by;
            const changed = rows.filter(x => x.c.locked && x.c.liveNet !== x.c.net);
            const leftThisMonth = s => { const d = departureOf(s.id); return d && d.last_day.slice(0, 7) === thisMonth ? d : null; };
            // Xem một ngày của tháng đang xem (tới hôm nay); cộng dồn cả tháng ở các cột Vào sớm / trễ / Ra dư / Về sớm.
            const lastDay = new Date(Date.UTC(selYear, selMonth, 0)).getUTCDate();
            const dayOptions = Array.from({ length: lastDay }, (_, i) => `${thisMonth}-${fmt(i + 1)}`).filter(d => d <= today).reverse();
            const shownDay = dayOptions.includes(viewDay) ? viewDay : '';
            const tally = (t, cut) => (t?.count
              ? <>{durationText(t.minutes)}<div style={{ fontSize: '0.72rem', color: cut ? '#ef4444' : '#94a3b8' }}>{t.count} lần{cut ? ` · −${formatMoney(cut)}` : ''}</div></>
              : <span style={{ color: '#94a3b8' }}>—</span>);
            const tallyText = (t, cut) => (t?.count ? `${durationText(t.minutes)} (${t.count} lần)${cut ? ` · −${formatMoney(cut)}` : ''}` : '—');
            return (
              <div>
                {/* Filter bar */}
                {/* Một hàng: người · tháng (tháng + năm chung một ô, mới nhất ở trên) · ngày. */}
                <div className="filter-bar one-row">
                  <select value={salarySearch} onChange={e => setSalarySearch(e.target.value)} aria-label="Nhân viên">
                    <option value="">👥 Tất cả</option>
                    {activeStaff.map(s => <option key={s.id} value={s.full_name}>{s.full_name}</option>)}
                  </select>
                  <select value={`${selYear}-${selMonth}`} aria-label="Tháng" onChange={e => { const [y, m] = e.target.value.split('-').map(Number); setSelYear(y); setSelMonth(m); }}>
                    {[...years].reverse().flatMap(y => [...months].reverse().map(m => ({ y, m })))
                      .filter(({ y, m }) => `${y}-${fmt(m)}` <= today.slice(0, 7) || (y === selYear && m === selMonth))
                      .map(({ y, m }) => <option key={`${y}-${m}`} value={`${y}-${m}`}>{fmt(m)}/{y}</option>)}
                  </select>
                  {dayPay && (
                    <select value={shownDay} onChange={e => setViewDay(e.target.value)} aria-label="Ngày">
                      <option value="">Cả tháng</option>
                      {dayOptions.map(d => <option key={d} value={d}>Ngày {ddmm(d)}</option>)}
                    </select>
                  )}
                </div>

                {/* Một ngày: ai vào sớm / trễ, ra dư / về sớm, tiền ngày đó */}
                {shownDay && (
                  <div style={{ margin: '0 0 12px' }}>
                    <div style={{ fontWeight: 800, margin: '2px 0 6px' }}>📅 Chấm công ngày {ddmm(shownDay)}</div>
                    <DayTable first="Nhân viên" rows={filtered.map(s => ({ key: s.id, label: s.full_name, d: (calcSalary(s.id).daily || []).find(x => x.day === shownDay) })).filter(r => r.d)} />
                  </div>
                )}

                {/* Cách tính + chốt lương tháng */}
                <div className="pay-close" style={{ background: closes.length ? '#f0fdf4' : 'white', border: `1px solid ${closes.length ? '#bbf7d0' : '#e5e7eb'}`, borderRadius: 12, padding: '12px 14px', margin: '0 0 12px', fontSize: '0.84rem', color: '#334155', lineHeight: 1.6 }}>
                  <details className="pay-rules">
                    <summary>📐 <strong>{dayPay ? 'Cách tính lương theo ngày công' : 'Cách tính lương tháng này'}</strong> <span>(bấm để xem)</span></summary>
                    {dayPay
                      ? <><strong>Tính theo ngày công:</strong> 1 ngày công = lương cơ bản ÷ 30 (tháng nào cũng vậy) × số ngày công (ngày làm dưới nửa ca tính nửa ngày; ngày quán nghỉ cũng được 1 công). Tháng 31 ngày trừ bớt 1 ngày, tháng 2 cộng thêm 2 ngày (năm nhuận 1 ngày), nên đi làm đủ tháng = đúng lương cơ bản và mỗi ngày nghỉ tháng nào cũng trừ bằng nhau{monthDays(selYear, selMonth) !== 30 ? ` (tháng này ${monthDays(selYear, selMonth)} ngày)` : ''}. Đi trễ: trừ theo luật đi trễ (mặc định của quán hoặc riêng từng người — tiền cố định mỗi lần và / hoặc theo phút trễ); về sớm từ 30 phút: trừ số phút về sớm (lương ngày ÷ số phút của ca). Vào sớm / ra dư quá số phút cho lệch: tự tính tăng ca (bấm "Sửa" để bỏ một ca nếu không trả). Ngày quán bán mà không chấm công (có đơn báo nghỉ hay không) không có ngày công nên không có lương ngày đó; đơn báo nghỉ chỉ ghi lý do, không trừ thêm. Người trả theo ngày: lương 1 ngày × số ngày đi làm (cách tính ngày, trễ / về sớm như trên; ngày không chấm công là nghỉ, không lương). Người trả theo giờ: số giờ trong ca × lương 1 giờ (trễ / về sớm mất đúng số phút đó), giờ ngoài ca trả theo giá tăng ca.</>
                      : <>Tháng này tính theo cách cũ: đủ lương cơ bản, tăng ca = giờ quá 8 tiếng/ngày, trừ ngày nghỉ có đơn.</>}
                  </details>
                  {isAdmin && (
                    <div className="pay-close-actions" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 8 }}>
                      {fullyClosed
                        ? <span className="pay-close-status">🔒 <strong>Đã chốt lương tháng {selMonth}/{selYear}</strong> lúc {new Date(closedAt).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}{closedBy ? ` (${closedBy})` : ''}</span>
                        : closedCount > 0
                          ? <span className="pay-close-status">🔒 Đã chốt {closedCount}/{withData.length} người, còn lại chưa chốt.</span>
                          : <span className="pay-close-status">{running ? '⏳ Tháng đang chạy: số dưới đây là tạm tính đến hôm nay.' : 'Tháng này chưa chốt lương.'}</span>}
                      {!fullyClosed && payrollMonth.monthOver && <button className="btn-primary" style={{ marginTop: 0 }} onClick={() => closeMonth(false, rows)}>🔒 Chốt lương<span className="long"> tháng {selMonth}/{selYear}</span>{closedCount > 0 ? ' (người còn lại)' : ''}</button>}
                      {!fullyClosed && !payrollMonth.monthOver && <span style={{ fontSize: '0.78rem', color: '#64748b' }}>Giữa tháng: trả lương ở từng người bằng <b>💵 Trả lương theo ngày</b> (chọn từ ngày → đến ngày). Hết tháng mới chốt cả tháng.</span>}
                      {closes.length > 0 && <button className="btn-danger" style={{ marginTop: 0 }} onClick={() => closeMonth(true)}>Mở chốt{fullyClosed ? '' : ' tất cả'}</button>}
                      <button className="pay-excel" style={{ padding: '6px 12px', background: '#f1f5f9', border: '1px solid #e2e8f0', borderRadius: 8, cursor: 'pointer', fontWeight: 600 }}
                        onClick={() => exportPayroll(rows)}>⬇️ <span className="long">Tải bảng lương (Excel)</span><span className="short">Excel</span></button>
                    </div>
                  )}
                  {isAdmin && fullyClosed && (
                    <div style={{ marginTop: 6, fontSize: '0.8rem', color: '#475569' }}>
                      Đã trả lương: {withData.filter(r => r.c.paid_at).length}/{withData.length} người. Trả xong người nào thì bấm "Đánh dấu đã trả" ở người đó.
                    </div>
                  )}
                  {changed.length > 0 && (
                    <div style={{ marginTop: 8, color: '#b45309' }}>
                      ⚠ Có số thay đổi sau khi chốt: {changed.map(x => `${x.s.full_name} (đã chốt ${formatMoney(x.c.net)}, nay tính ra ${formatMoney(x.c.liveNet)})`).join('; ')}. Muốn lấy số mới thì bấm Mở chốt rồi chốt lại.
                    </div>
                  )}
                </div>

                {isAdmin && dayPay && (
                  <BonusBox year={selYear} month={selMonth} settings={payrollMonth.bonusSettings} monthOver={payrollMonth.monthOver} onAction={payrollAction} onSettings={() => openShopSettings('bonus')}
                    people={activeStaff.filter(s => hasPay(s.id)).map(s => ({ s, c: calcSalary(s.id), check: bonusOf(s.id), approved: approvedBonusOf(s.id) }))} />
                )}

                {ownerSummary()}
                {/* Mobile cards */}
                <div className="mobile-cards">
                  {filtered.length > 0 && (
                    <div className="sc-row sc-head" aria-hidden="true">
                      <span>Nhân viên</span><span>Công</span><span>Trễ</span><span>Ứng</span><span>Phạt</span><span>Nước</span><span>{running ? 'Tạm tính' : 'Thực lĩnh'}</span>
                    </div>
                  )}
                  {filtered.length === 0 && <div className="empty-state">Chưa có nhân viên</div>}
                  {filtered.map(s => {
                    const c = salaryOf(s.id), paidCycle = cyclePaidOf(s.id);
                    const cardOpen = openSalaryCard === s.id;
                    return (
                      <div key={s.id} className="salary-card">
                        {/* Một hàng: tên · công · trễ · ứng · phạt · nước uống · thực lĩnh (tên cột ghi một lần ở đầu danh sách). Bấm để mở phiếu lương. */}
                        {(() => {
                          const lt = lateTallyOf(s.id), advN = monthRequests(s.id, 'advance').length, fines = finesOf(s.id);
                          const unpriced = fines.filter(x => !(Number(x.v.amount) > 0) && !waivedFine(x.v)).length;
                          const days = c.rule === 'days' ? c.workUnits : c.workDays;
                          const none = <span className="sc-none">—</span>;
                          return (
                            <button type="button" className={`salary-card-header sc-row ${cardOpen ? 'open' : ''}`} onClick={() => setOpenSalaryCard(cardOpen ? null : s.id)} aria-expanded={cardOpen}>
                              <span className="sc-name">{c.locked ? '🔒 ' : ''}{s.full_name}{paidCycle !== 0 && <small>đã trả kỳ {shortMoney(paidCycle)}</small>}</span>
                              <span className="sc-num">{fmtNum(days || 0)}</span>
                              <span className="sc-num orange">{lt.count ? lt.count : none}</span>
                              <span className="sc-num red">{c.advAmt ? shortMoney(c.advAmt) : advN ? <small>chờ</small> : none}</span>
                              <span className="sc-num red">{c.vioAmt ? shortMoney(c.vioAmt) : unpriced ? <small>chưa định</small> : none}</span>
                              <span className="sc-num red">{c.drinkAmt ? shortMoney(c.drinkAmt) : none}</span>
                              <span className={`sc-net ${c.net < 0 ? 'negative' : ''}`}>{formatMoney(c.net)}<i aria-hidden="true">{cardOpen ? '▴' : '▾'}</i></span>
                            </button>
                          );
                        })()}
                        {cardOpen && (() => {
                          // Phiếu lương trên điện thoại: mỗi khoản một dòng (tên trái, số phải). Dòng có "›" bấm được — chi tiết từng
                          // ngày / từng khoản mở ngay dưới dòng đó.
                          const t = talliesOf(s.id), lateT = lateTallyOf(s.id), adv = monthRequests(s.id, 'advance'), abs = monthRequests(s.id, 'absent');
                          const fines = finesOf(s.id), unpriced = fines.filter(x => !(Number(x.v.amount) > 0) && !waivedFine(x.v)).length, advPending = adv.filter(r => r.status === 'pending').length;
                          const tallyValue = (x, cut) => (x.count ? <>{durationText(x.minutes)}{cut ? <div className="slip-cut">−{formatMoney(cut)}</div> : null}</> : '—');
                          return (
                            <div className="slip">
                              {summaryBtn(s, { width: '100%', padding: '8px 10px', fontSize: '0.86rem', marginBottom: 6 })}
                              <div className="slip-group">Lương</div>
                              {slipRow(s, { label: hourOnly(c) ? 'Lương 1 giờ' : monthPart(c) ? 'Lương cơ bản' : 'Lương 1 ngày', value: baseText(c), kind: 'base' })}
                              {slipRow(s, { label: hourOnly(c) ? 'Giờ tính lương' : 'Ngày công', sub: c.monthAdjust ? `gồm ${adjustText(c)}` : null,
                                value: <>{daysText(c)}{c.rule === 'days' && <div className="slip-sub">{formatMoney(c.basePay)}</div>}</>, kind: 'days' })}
                              {slipRow(s, { label: 'Tổng giờ làm', value: `${fmtNum(c.totalWorkH)} giờ`, kind: 'hours' })}
                              <div className="slip-group">Giờ giấc</div>
                              {slipRow(s, { label: 'Vào sớm', sub: t.early.count ? `${t.early.count} lần` : null, value: tallyValue(t.early), tone: t.early.count ? '' : 'muted', kind: 'early', has: t.early.count > 0 })}
                              {slipRow(s, { label: 'Vào trễ', sub: lateT.count ? `${lateT.count} lần` : null, value: tallyValue(lateT, c.lateAmt), tone: lateT.count ? 'orange' : 'muted', kind: 'late', has: lateT.count > 0 })}
                              {slipRow(s, { label: 'Ra dư', sub: t.stayed.count ? `${t.stayed.count} lần` : null, value: tallyValue(t.stayed), tone: t.stayed.count ? '' : 'muted', kind: 'stay', has: t.stayed.count > 0 })}
                              {slipRow(s, { label: 'Về sớm', sub: t.leftEarly.count ? `${t.leftEarly.count} lần` : null, value: tallyValue(t.leftEarly, c.earlyAmt), tone: t.leftEarly.count ? 'orange' : 'muted', kind: 'leftEarly', has: t.leftEarly.count > 0 })}
                              {c.pendingH > 0 && slipRow(s, { label: 'Ngoài ca chờ duyệt', value: `${fmtNum(c.pendingH)} giờ`, sub: 'chưa tính tiền', tone: 'amber' })}
                              <div className="slip-group">Cộng / trừ</div>
                              {slipRow(s, { label: 'Tăng ca', sub: c.otHours ? `${fmtNum(c.otHours)} giờ ngoài ca` : null,
                                value: !c.otAmt && !overtimeOn(s.id) ? 'không tính' : `+${formatMoney(c.otAmt)}`, tone: !c.otAmt && !overtimeOn(s.id) ? 'muted' : 'green', kind: 'ot' })}
                              {c.bonusAmt > 0 && slipRow(s, { label: 'Thưởng chuyên cần', value: `+${formatMoney(c.bonusAmt)}`, tone: 'green' })}
                              {c.claimAmt > 0 && slipRow(s, { label: 'Hoàn tiền chi hộ', sub: 'cộng vào lương', value: `+${formatMoney(c.claimAmt)}`, tone: 'green', kind: 'claims', has: !!c.claimList?.length })}
                              {c.claimCut > 0 && slipRow(s, { label: 'Tiền thừa chi hộ', sub: 'chưa trả chủ, trừ lương', value: `−${formatMoney(c.claimCut)}`, tone: 'red', kind: 'claimcut', has: !!c.claimList?.length })}
                              {slipRow(s, { label: 'Ứng lương', sub: adv.length ? `${adv.length} lần${advPending ? ` · ${advPending} chờ duyệt` : ''}` : null,
                                value: adv.length ? `−${formatMoney(c.advAmt)}` : '—', tone: adv.length ? 'red' : 'muted', kind: 'advance', has: adv.length > 0 })}
                              {(() => {
                                // Ngày nghỉ (quán mở, không quét mã): có phép / không phép, không lương.
                                const off = c.rule === 'days' ? offInfo(s.id) : null;
                                return slipRow(s, { label: 'Nghỉ',
                                  sub: off ? (off.list.length ? [off.approved && `${off.approved} có phép`, off.unexcused && `${off.unexcused} không phép`, 'không lương'].filter(Boolean).join(' · ') : abs.length ? `${abs.length} đơn` : null)
                                    : abs.length ? `${abs.length} đơn` : null,
                                  value: off ? (off.list.length ? `${off.list.length} ngày` : abs.length ? 'có đơn' : '—') : `−${formatMoney(c.absAmt)}`,
                                  tone: off ? (off.list.length ? 'red' : 'muted') : !c.absAmt ? 'muted' : 'red', kind: 'absent', has: abs.length > 0 || !!off?.list.length });
                              })()}
                              {(() => {
                                // Lần bị báo mà chủ bỏ qua (nhắc nhở) cũng mở được danh sách, để đối chiếu.
                                const warned = dismissedOf(s.id).length;
                                const sub = [fines.length && `${fines.length} lỗi`, unpriced && `${unpriced} chưa định tiền`, warned && `${warned} nhắc nhở`].filter(Boolean).join(' · ') || null;
                                return slipRow(s, { label: 'Vi phạm', sub, value: fines.length ? `−${formatMoney(c.vioAmt)}` : '—', tone: fines.length ? 'red' : 'muted', kind: 'fines', has: fines.length + warned > 0 });
                              })()}
                              {(c.drinkAmt > 0 || isAdmin) && slipRow(s, { label: 'Nước uống', sub: c.drinkList?.length ? `${c.drinkList.length} lần` : null, value: c.drinkAmt > 0 ? `−${formatMoney(c.drinkAmt)}` : '—', tone: c.drinkAmt > 0 ? 'red' : 'muted', kind: 'drinks', has: !!c.drinkList?.length })}
                              <div className={`slip-total ${c.net < 0 ? 'negative' : ''}`}>
                                <span>{c.locked ? 'Thực lĩnh (đã chốt)' : running ? 'Thực lĩnh (tạm tính)' : 'Thực lĩnh'}</span>
                                <strong>{formatMoney(c.net)}</strong>
                              </div>
                              {c.locked && c.liveNet !== c.net && <div className="slip-note" style={{ color: '#b45309' }}><span>Nay tính ra</span><strong>{formatMoney(c.liveNet)}</strong></div>}
                              {paidCycle !== 0 && <>
                                <div className="slip-note"><span>Đã trả trước (theo ngày)</span><strong>{formatMoney(paidCycle)}</strong></div>
                                <div className="slip-note"><span>Còn phải trả tháng này</span><strong style={{ color: c.net - paidCycle >= 0 ? '#16a34a' : '#dc2626' }}>{formatMoney(c.net - paidCycle)}</strong></div>
                              </>}
                            </div>
                          );
                        })()}
                        {isAdmin && <PayActions s={s} c={c} left={leftThisMonth(s)} onClose={closeOne} onReopen={reopenOne} onPaid={markPaid} onRange={setRangeFor} monthOver={payrollMonth.monthOver} canClose={hasPay(s.id) || c.net !== 0} />}
                        {isAdmin && cardOpen && (
                          <button
                            onClick={() => setExpandedSalaryStaff(expandedSalaryStaff === s.id ? null : s.id)}
                            style={{ width: '100%', marginTop: 4, padding: '7px', background: expandedSalaryStaff === s.id ? '#dbeafe' : '#f8fafc', border: '1px solid #e2e8f0', borderBottomLeftRadius: 12, borderBottomRightRadius: 12, fontSize: '0.8rem', fontWeight: 700, color: '#1d4ed8', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
                            {expandedSalaryStaff === s.id ? '▴ Đóng' : '✏️ Sửa lương & chấm công'}
                          </button>
                        )}
                        {isAdmin && expandedSalaryStaff === s.id && payEditor(s)}
                      </div>
                    );
                  })}
                </div>

                {/* Desktop table */}
                <div className="desktop-table">
                  <table className="payroll-table">
                    <thead><tr>
                      <th>Nhân viên</th><th>Lương CB</th><th>Ngày công</th><th>Giờ làm</th><th>Vào sớm</th><th>Vào trễ</th><th>Ra dư</th><th>Về sớm</th>
                      <th>Tăng ca</th><th>Thưởng</th><th>Ứng lương</th><th>Nghỉ</th><th>Vi phạm</th>
                      <th title="Nước ngọt / bia nhân viên tự ghi ở Đơn từ, trừ thẳng vào lương">Nước uống</th>
                      <th style={{color:'#16a34a'}}>Thực lĩnh</th>
                      {isAdmin && <th></th>}
                    </tr></thead>
                    <tbody>
                      {filtered.map(s => {
                        const c = salaryOf(s.id), paidCycle = cyclePaidOf(s.id);
                        return (
                          <React.Fragment key={s.id}>
                            <tr>
                            <td><div style={{fontWeight:700}}>{c.locked ? '🔒 ' : ''}{s.full_name}</div><div style={{fontSize:'0.73rem',color:'#94a3b8'}}>{s.phone}</div>{summaryBtn(s, { marginTop: 4, whiteSpace: 'nowrap' })}</td>
                            <td>{cellBtn(s.id, 'base', false, <>{baseText(c) || <span style={{color:'#94a3b8'}}>chưa đặt</span>}</>)}</td>
                            <td>{cellBtn(s.id, 'days', false, <>{daysText(c)}{c.rule === 'days' && <div style={{fontSize:'0.72rem',color:'#94a3b8'}}>= {formatMoney(c.basePay)}{c.monthAdjust ? ` (gồm ${adjustText(c)})` : ''}</div>}</>)}</td>
                            <td>{cellBtn(s.id, 'hours', false, <>{fmtNum(c.totalWorkH)} giờ{c.pendingH > 0 && <div style={{ fontSize: '0.72rem', color: '#b45309' }}>+{fmtNum(c.pendingH)} giờ ngoài ca chờ duyệt</div>}</>)}</td>
                            <td>{cellBtn(s.id, 'early', talliesOf(s.id).early.count > 0, tally(talliesOf(s.id).early))}</td>
                            <td>{cellBtn(s.id, 'late', lateTallyOf(s.id).count > 0, tally(lateTallyOf(s.id), c.lateAmt))}</td>
                            <td>{cellBtn(s.id, 'stay', talliesOf(s.id).stayed.count > 0, tally(talliesOf(s.id).stayed))}</td>
                            <td>{cellBtn(s.id, 'leftEarly', talliesOf(s.id).leftEarly.count > 0, tally(talliesOf(s.id).leftEarly, c.earlyAmt))}</td>
                            <td>{cellBtn(s.id, 'ot', false, <>{!c.otAmt && !overtimeOn(s.id) ? <span style={{color:'#94a3b8'}}>Không tính</span> : <span style={{color:'#16a34a'}}>+{formatMoney(c.otAmt)}</span>}<div style={{fontSize:'0.72rem',color:'#94a3b8'}}>{fmtNum(c.otHours)} giờ</div></>)}</td>
                            <td>{c.bonusAmt > 0 ? <span style={{color:'#16a34a'}}>+{formatMoney(c.bonusAmt)}</span> : <span style={{color:'#94a3b8'}}>—</span>}
                              {(c.claimAmt > 0 || c.claimCut > 0) && <div style={{ fontSize: '0.72rem', marginTop: 2 }}>{cellBtn(s.id, 'claims', !!c.claimList?.length, <>
                                {c.claimAmt > 0 && <div style={{ color: '#16a34a' }}>+{formatMoney(c.claimAmt)} chi hộ</div>}
                                {c.claimCut > 0 && <div style={{ color: '#dc2626' }}>−{formatMoney(c.claimCut)} tiền thừa chi hộ</div>}</>)}</div>}</td>
                            <td>{cellBtn(s.id, 'advance', monthRequests(s.id, 'advance').length > 0, <span style={{color:'#ef4444'}}>-{formatMoney(c.advAmt)}</span>)}</td>
                            <td>{(() => {
                              const off = c.rule === 'days' ? offInfo(s.id) : null, reqs = monthRequests(s.id, 'absent').length;
                              return cellBtn(s.id, 'absent', reqs > 0 || !!off?.list.length, c.rule === 'days'
                              ? (off.list.length ? <span><span style={{ color: '#b91c1c', fontWeight: 700, whiteSpace: 'nowrap' }}>{off.list.length} ngày nghỉ</span>
                                  <div style={{ fontSize: '0.72rem', color: '#64748b', whiteSpace: 'nowrap' }}>{[off.approved && `${off.approved} có phép`, off.unexcused && `${off.unexcused} không phép`].filter(Boolean).join(' · ')}</div>
                                  <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>không lương</div></span>
                                : <span style={{color:'#94a3b8'}}>{reqs ? 'có đơn sắp tới' : '—'}</span>)
                              : <><span style={{color:'#ef4444'}}>-{formatMoney(c.absAmt)}</span><div style={{fontSize:'0.72rem',color:'#94a3b8'}}>{fmtNum(c.absDays)} ngày</div></>);
                            })()}</td>
                            <td>{vioCell(s.id, c)}</td>
                            {/* Nước ngọt / bia nhân viên tự ghi: tổng tiền trừ + số lần, bấm để xem từng lần (chủ xoá lần ghi sai ở đó). */}
                            <td>{c.drinkAmt > 0
                              ? cellBtn(s.id, 'drinks', !!c.drinkList?.length, <><span style={{ color: '#dc2626' }}>−{formatMoney(c.drinkAmt)}</span>
                                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{c.drinkList?.length || 0} lần</div></>)
                              : cellBtn(s.id, 'drinks', false, <span style={{ color: '#94a3b8' }}>—</span>)}</td>
                            <td>
                              <strong style={{color: c.net >= 0 ? '#16a34a' : '#ef4444', fontSize:'0.95rem'}}>{formatMoney(c.net)}</strong>
                              {c.locked && c.liveNet !== c.net && <div style={{ fontSize: '0.72rem', color: '#b45309' }}>nay tính ra {formatMoney(c.liveNet)}</div>}
                              {!c.locked && running && <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>tạm tính</div>}
                              {paidCycle !== 0 && <div style={{ fontSize: '0.72rem', color: '#475569' }}>đã trả trước {formatMoney(paidCycle)} · còn {formatMoney(c.net - paidCycle)}</div>}
                            </td>
                            {isAdmin && <td><button onClick={() => setExpandedSalaryStaff(expandedSalaryStaff === s.id ? null : s.id)}
                              style={{ fontSize: '0.75rem', padding: '3px 10px', background: expandedSalaryStaff === s.id ? '#dbeafe' : '#f1f5f9', border: '1px solid #e2e8f0', borderRadius: 6, cursor: 'pointer', color: '#1d4ed8', whiteSpace: 'nowrap' }}>{expandedSalaryStaff === s.id ? '▴ Ẩn' : '✏️ Sửa'}</button>
                              <PayActions s={s} c={c} left={leftThisMonth(s)} onClose={closeOne} onReopen={reopenOne} onPaid={markPaid} onRange={setRangeFor} monthOver={payrollMonth.monthOver} canClose={hasPay(s.id) || c.net !== 0} compact /></td>}
                          </tr>
                          {detail?.id === s.id && (
                            <tr><td colSpan="16" style={{ padding: 0, borderBottom: `2px solid ${detail.kind === 'fines' ? '#fca5a5' : '#93c5fd'}` }}>{detailPanel(s, detail.kind)}</td></tr>
                          )}
                          {isAdmin && expandedSalaryStaff === s.id && (
                            <tr><td colSpan="16" style={{ padding: 0, borderBottom: '2px solid #3b82f6' }}>{payEditor(s)}</td></tr>
                          )}
                          </React.Fragment>
                        );
                      })}
                      {filtered.length === 0 && <tr><td colSpan={isAdmin ? '16' : '15'} style={{textAlign:'center',color:'#94a3b8',padding:24}}>Chưa có nhân viên</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}

          {/* === YÊU CẦU === */}
          {/* Yêu cầu: đơn chờ duyệt (thẻ đủ chi tiết + nút) ở trên; đơn đã xử lý gom thành danh sách gọn, bấm để xem / xoá. Lọc theo loại. */}
          {activeTab === 'requests' && (() => {
            const nameOf = id => staffList.find(st => st.id === id)?.full_name || 'Không rõ';
            // Giờ / ngày theo giờ VN, dạng "08:05 10/11".
            const dayOf = ts => (ts ? ddmm(new Date(new Date(ts).getTime() + 7 * 3600000).toISOString().slice(0, 10)) : '');
            const at = ts => (ts ? `${hhmm(ts)} ${dayOf(ts)}` : '');
            const ms = ts => Date.parse(ts || '') || 0;
            const hm = ts => new Date(ts).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
            const dmy = d => String(d || '').split('-').reverse().join('/');
            // Bấm Huỷ ở hộp ghi chú thì không làm gì.
            const askNote = (label, run) => { const note = prompt(label); if (note === null) return; run(note); };
            const items = [];

            // Báo lỗi đồng nghiệp: chủ phạt (số tiền tự định) hoặc bỏ qua. Người bị báo không thấy tên người báo.
            peers.reports.forEach(x => {
              const pending = isPendingRequest('peer', x);
              const typed = peerAmounts[x.id] ?? (x.suggested_amount ? x.suggested_amount.toLocaleString('vi-VN') : '');
              const amount = Number(String(typed).replace(/\D/g, '')) || 0;
              items.push({ key: `peer-${x.id}`, kind: 'peer', pending, at: ms(x.created_at), who: nameOf(x.staff_id),
                // Số tiền theo khoản phạt hiện tại (máy chủ): sửa / xoá ở Bảng lương hay tab Vi phạm thì ở đây đổi theo.
                head: x.status === 'approved' && !x.dropped && x.amount ? formatMoney(x.amount) : null,
                status: pending ? null : x.status !== 'approved' ? { text: 'Bỏ qua', tone: 'muted' } : x.dropped ? { text: 'Đã bỏ phạt', tone: 'muted' }
                  : { text: x.amount ? 'Đã phạt' : 'Chưa định tiền', tone: 'bad' },
                rows: [
                  ['Lỗi', <><strong>{x.reason}</strong> · ngày {ddmm(x.date)}</>],
                  x.note && ['Ghi thêm', x.note],
                  x.photo && ['Ảnh', <a href={x.photo} target="_blank" rel="noreferrer" title="Bấm để xem ảnh lớn"><img src={x.photo} alt="Ảnh làm chứng" className="rq-photo" /></a>],
                  ['Người báo', <><strong>{x.reporter_name || nameOf(x.reporter_id)}</strong> <span className="rq-muted">(chỉ bạn thấy)</span></>],
                  ['Báo lúc', at(x.created_at)],
                  !pending && x.decided_by && ['Xử lý', `${x.decided_by} · ${at(x.decided_at)}`],
                  !pending && ['NV xem', x.seen_at ? <span style={{ color: '#15803d', fontWeight: 700 }}>👁 đã xem {at(x.seen_at)}</span> : <span className="rq-muted">chưa bấm &quot;Tôi đã xem&quot;</span>],
                  x.admin_note && ['Ghi chú', x.admin_note],
                ],
                actions: pending && <>
                  <div className="rq-pair">
                    <input className="rq-money" type="text" inputMode="numeric" placeholder="Tiền phạt" value={typed} aria-label="Tiền phạt"
                      onChange={e => { const r = e.target.value.replace(/\D/g, ''); setPeerAmounts(m => ({ ...m, [x.id]: r ? Number(r).toLocaleString('vi-VN') : '' })); }} />
                    <button className="rq-btn danger" onClick={() => peerAction({ id: x.id, status: 'approved', amount })}>{amount ? `✓ Phạt ${formatMoney(amount)}` : '✓ Ghi lỗi (định tiền sau)'}</button>
                  </div>
                  <button className="rq-btn ghost" onClick={() => askNote('Ghi chú khi bỏ qua (tuỳ chọn):', note => peerAction({ id: x.id, status: 'rejected', admin_note: note }))}>Bỏ qua</button>
                </> });
            });

            // Chi hộ quán: duyệt → vào Sổ thu chi (Chi trong ngày, đúng ngày chi); tiền mặt thì đưa ngay, cộng lương thì vào lương tháng đó.
            claims.claims.forEach(x => {
              const who = staffList.find(st => st.id === x.staff_id)?.full_name || x.created_by_name || 'Không rõ', cash = x.payout === 'cash', pending = isPendingRequest('claim', x);
              // Chủ đưa trước: duyệt = đã nhận lại tiền thừa (chưa trả thì chủ chọn trừ lương) / chi vừa đủ / trả phần chi lố.
              const given = x.given_amount > 0, owed = given ? x.owed : x.amount;
              const approveLabel = x.left > 0 ? `✓ Duyệt · đã nhận lại ${formatMoney(x.left)}` : given && !owed ? '✓ Duyệt · chi vừa đủ'
                : cash ? `✓ Duyệt · đưa ${given ? formatMoney(owed) : 'tiền mặt'}` : '✓ Duyệt · cộng lương';
              const done = x.left > 0 && !cash ? `Trừ lương ${x.month}/${x.year}` : given && (x.left > 0 || !owed) ? 'Đã duyệt'
                : cash ? 'Đã đưa tiền mặt' : `Cộng lương ${x.month}/${x.year}`;
              items.push({ key: `claim-${x.id}`, kind: 'claim', pending, at: ms(x.created_at), who, head: formatMoney(x.amount),
                status: pending ? null : x.status === 'approved' ? { text: done, tone: 'ok' } : { text: 'Từ chối', tone: 'no' },
                rows: [
                  ['Khoản chi', <><strong>{x.item}</strong> · chi ngày {ddmm(x.spent_on)}</>],
                  given ? ['Chủ đưa trước', <><strong>{formatMoney(x.given_amount)}</strong> → {x.left > 0 ? (x.status === 'approved' && !cash ? `trừ ${formatMoney(x.left)} tiền thừa vào lương` : `đưa lại chủ ${formatMoney(x.left)}`)
                    : !owed ? 'chi vừa đủ' : `chi lố ${formatMoney(owed)}, ${cash ? 'lấy tiền mặt' : 'cộng vào lương'}`}</>]
                    : ['Nhận lại', <strong>{cash ? '💵 Lấy tiền mặt tại chủ' : '💰 Cộng vào lương'}</strong>],
                  x.note && ['Ghi thêm', x.note],
                  ['Ghi lúc', at(x.created_at)],
                  !pending && x.decided_by && [x.status === 'approved' ? 'Duyệt' : 'Từ chối', `${x.decided_by} · ${at(x.decided_at)}`],
                  x.status === 'approved' && ['Sổ thu chi', `Chi trong ngày ${ddmm(x.spent_on)}`],
                  x.admin_note && ['Ghi chú', x.admin_note],
                ],
                actions: pending ? <>
                  <button className="rq-btn ok" onClick={() => claimAction('decide_claim', { id: x.id, status: 'approved' })}>{approveLabel}</button>
                  {x.left > 0 && <button className="rq-btn no" onClick={() => claimAction('decide_claim', { id: x.id, status: 'approved', left_salary: true }, `${who} chưa trả lại ${formatMoney(x.left)} tiền thừa: trừ vào lương?`)}>Chưa trả · trừ lương</button>}
                  {!cash && <button className="rq-btn alt" onClick={() => claimAction('decide_claim', { id: x.id, status: 'approved', cash: true }, `Duyệt và đưa ${formatMoney(owed)} tiền mặt cho ${who} (không cộng vào lương)?`)}>💵 Đưa tiền mặt</button>}
                  <button className="rq-btn no" onClick={() => askNote('Lý do từ chối (tuỳ chọn):', note => claimAction('decide_claim', { id: x.id, status: 'rejected', admin_note: note }))}>✗ Từ chối</button>
                </> : (
                  <button className="rq-btn ghost sm" onClick={() => claimAction('delete_claim', { id: x.id }, `Xoá khoản chi "${x.item}" ${formatMoney(x.amount)} của ${who}?${x.status === 'approved' ? `\n\nDòng này trong Sổ thu chi cũng bị xoá${cash ? '' : ', tiền cộng lương bị bỏ'}.` : ''}`)}>🗑 Xoá</button>
                ) });
            });

            // Ca ghi sau 3 lần sai mặt ở máy quầy: chưa tính lương, chờ chủ xác nhận đúng người hay không.
            (faces?.reviews || []).forEach(r => {
              const s = r.session, out = r.clocked === 'out';
              items.push({ key: `face-${r.attendance_id}-${r.clocked}`, kind: 'face', pending: isPendingRequest('face', r), at: ms(r.created_at || s.clock_in), who: nameOf(r.staff_id),
                rows: [
                  [out ? 'Ra ca' : 'Vào ca', `${hm(out ? s.clock_out || r.created_at : s.clock_in)} · ngày ${dmy(s.date)}`],
                  ['Lý do', 'Máy quầy so mặt không khớp 3 lần liền'],
                  ['Lương', <>Ca này <strong>chưa tính lương</strong> tới khi bạn duyệt</>],
                ],
                actions: <>
                  <button className="rq-btn ok" onClick={() => faceAction('decide_face', { attendance_id: r.attendance_id, clocked: r.clocked, status: 'approved' })}>✓ Đúng người</button>
                  <button className="rq-btn no" onClick={() => faceAction('decide_face', { attendance_id: r.attendance_id, clocked: r.clocked, status: 'rejected' },
                    out ? 'Không phải người này ra ca? Giờ ra ca bị bỏ: ca mở lại, máy tự đóng khi quên ra ca (hoặc bạn sửa giờ).' : 'Không phải người này vào ca? Ca này sẽ bị bỏ.')}>✗ Không phải</button>
                </> });
            });

            // Giờ ngoài ca chờ chủ cho tính hoặc không: chỉ còn ngày trước khi giờ ngoài ca tự tính (AUTO_EXTRA_FROM).
            (checkin?.extras || []).forEach(x => {
              items.push({ key: `extra-${x.attendance_id}`, kind: 'extra', pending: isPendingRequest('extra', x), at: ms(x.clock_out || x.clock_in), who: nameOf(x.staff_id),
                head: durationText(x.early_minutes + x.stay_minutes),
                rows: [
                  ['Ca', `ngày ${dmy(x.date)}: vào ${hm(x.clock_in)}${x.early_minutes ? ` (sớm ${durationText(x.early_minutes)})` : ''} → ra ${hm(x.clock_out)}${x.stay_minutes ? ` (ở lại ${durationText(x.stay_minutes)})` : ''}`],
                  ['Chưa tính', <strong>{durationText(x.early_minutes + x.stay_minutes)}</strong>],
                ],
                actions: <>
                  <button className="rq-btn ok" onClick={() => checkinAction('decide_extra', { attendance_id: x.attendance_id, status: 'approved' })}>✓ Cho tính</button>
                  <button className="rq-btn no" onClick={() => checkinAction('decide_extra', { attendance_id: x.attendance_id, status: 'rejected' })}>✗ Không tính</button>
                </> });
            });

            // Đơn xin sửa giờ chấm công (duyệt thì giờ được sửa và ghi vào nhật ký sửa).
            (checkin?.fixes || []).forEach(f => {
              const att = (checkin.fixSessions || []).find(x => x.id === f.attendance_id), pending = isPendingRequest('fix', f);
              const t = ts => (ts ? at(ts) : '—');
              items.push({ key: `fix-${f.id}`, kind: 'fix', pending, at: ms(f.created_at), who: nameOf(f.staff_id),
                status: pending ? null : f.status === 'approved' ? { text: 'Đã sửa', tone: 'ok' } : { text: 'Từ chối', tone: 'no' },
                rows: [
                  att && ['Đang ghi', `vào ${t(att.clock_in)} → ra ${att.clock_out ? t(att.clock_out) : 'chưa ra'}${(checkin.autoClosed || []).includes(att.id) ? ' (máy tự đóng vì quên ra ca)' : ''}`],
                  ['Xin sửa', `${f.clock_in ? `vào ${t(f.clock_in)} ` : ''}${f.clock_out ? `ra ${t(f.clock_out)}` : ''}`],
                  f.reason && ['Lý do', f.reason],
                  f.admin_note && ['Ghi chú', f.admin_note],
                ],
                actions: pending && <>
                  <button className="rq-btn ok" onClick={() => checkinAction('decide_fix', { id: f.id, status: 'approved' })}>✓ Duyệt</button>
                  <button className="rq-btn no" onClick={() => askNote('Lý do từ chối (tuỳ chọn):', note => checkinAction('decide_fix', { id: f.id, status: 'rejected', admin_note: note }))}>✗ Từ chối</button>
                </> });
            });

            // Ứng lương / báo nghỉ.
            requests.forEach(req => {
              const kind = requestKind(req), pending = isPendingRequest(kind, req), adv = kind === 'advance';
              // Duyệt ứng lương: xem người này đã làm ra bao nhiêu và đã ứng bao nhiêu trong tháng.
              let check = null;
              if (adv && pending && req.month === selMonth && req.year === selYear) {
                const c = calcSalary(req.staff_id);
                // Cách cũ (tháng trước 11/2026) trả đủ lương cơ bản nên chỉ đếm ngày đi làm, không tính "đã làm ra".
                if (c.rule !== 'days') check = { text: `Đã đi làm ${c.workDays} ngày · đã ứng ${formatMoney(c.advAmt)}` };
                else {
                  const earned = c.basePay + c.otAmt, over = c.advAmt + Number(req.amount || 0) > earned;
                  check = { text: `Đã làm ra ${formatMoney(earned)} · đã ứng ${formatMoney(c.advAmt)}${over ? ' · ⚠ duyệt đơn này thì ứng quá số đã làm' : ''}`, warn: over };
                }
              }
              items.push({ key: `req-${req.id}`, kind, pending, at: ms(req.created_at), who: req.staff?.full_name || nameOf(req.staff_id),
                head: adv ? formatMoney(req.amount) : `${fmtNum(req.days)} ngày`,
                status: pending ? null : req.status === 'approved' ? { text: 'Đã duyệt', tone: 'ok' } : { text: 'Từ chối', tone: 'no' },
                rows: [
                  !adv && ['Nghỉ', <><strong>{fmtNum(req.days)} ngày</strong>{leaveText(payrollMonth.leaveDays.find(l => l.request_id === req.id))}</>],
                  ['Tháng', `${req.month}/${req.year}`],
                  req.reason && ['Lý do', req.reason],
                  check && ['Tháng này', <span className={check.warn ? 'rq-warn' : ''}>{check.text}</span>],
                  req.admin_note && ['Ghi chú', req.admin_note],
                ],
                actions: pending && <>
                  <button className="rq-btn ok" onClick={() => handleDecision(req.id, 'approved')}>✓ Duyệt</button>
                  <button className="rq-btn no" onClick={() => askNote('Lý do từ chối (tuỳ chọn):', note => handleDecision(req.id, 'rejected', note))}>✗ Từ chối</button>
                </> });
            });

            // Chờ duyệt: đúng số trên nút tab và trên biểu tượng ví (cùng pendingRequestCounts / isPendingRequest).
            const pend = items.filter(x => x.pending), done = items.filter(x => !x.pending);
            const showDone = reqView === 'done', view = showDone ? done : pend;
            const kind = view.some(x => x.kind === reqKind) ? reqKind : 'all';
            const shown = view.filter(x => kind === 'all' || x.kind === kind).sort((a, b) => b.at - a.at);
            const counts = Object.keys(REQ_KINDS).map(k => [k, view.filter(x => x.kind === k).length]).filter(([, n]) => n);
            const initial = name => (String(name || '').trim().split(/\s+/).pop() || '?').charAt(0).toUpperCase();
            const top = x => (
              <div className="rq-top">
                <span className="rq-avatar">{initial(x.who)}</span>
                <div className="rq-who">
                  <div className="rq-name">{x.who}</div>
                  <div className="rq-sub"><span className="rq-kind">{REQ_KINDS[x.kind].icon} {REQ_KINDS[x.kind].label}</span>{x.at ? <span>{at(x.at)}</span> : null}</div>
                </div>
                {x.head && <div className="rq-amount">{x.head}</div>}
              </div>
            );
            const details = x => <dl className="rq-dl">{x.rows.filter(Boolean).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
            const card = x => (
              <div key={x.key} className={`rq-card k-${x.kind}`}>{top(x)}{details(x)}{x.actions && <div className="rq-actions">{x.actions}</div>}</div>
            );
            const row = x => {
              const open = reqOpen === x.key;
              return (
                <div key={x.key} className={`rq-row k-${x.kind}${open ? ' open' : ''}`}>
                  <button type="button" className="rq-row-main" aria-expanded={open} onClick={() => setReqOpen(o => (o === x.key ? null : x.key))}>
                    <span className="rq-avatar sm">{initial(x.who)}</span>
                    <span className="rq-row-mid">
                      <span className="rq-name">{x.who}</span>
                      <span className="rq-sub">{REQ_KINDS[x.kind].icon} {REQ_KINDS[x.kind].short} · {dayOf(x.at)}</span>
                    </span>
                    <span className="rq-row-end">
                      {x.head && <span className="rq-amount sm">{x.head}</span>}
                      <span className={`rq-st ${x.status?.tone || ''}`}>{x.status?.text}</span>
                    </span>
                    <span className="rq-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
                  </button>
                  {open && <div className="rq-row-detail">{details(x)}{x.actions && <div className="rq-actions">{x.actions}</div>}</div>}
                </div>
              );
            };
            return (
              <div className="rq">
                <div className="rq-seg" role="tablist">
                  <button type="button" role="tab" aria-selected={!showDone} className={!showDone ? 'on' : ''} onClick={() => { setReqView('pending'); setReqKind('all'); }}>
                    Chờ duyệt{pend.length ? <b>{pend.length}</b> : null}
                  </button>
                  <button type="button" role="tab" aria-selected={showDone} className={showDone ? 'on' : ''} onClick={() => { setReqView('done'); setReqKind('all'); setReqLimit(30); setReqOpen(null); }}>
                    Đã xử lý <span className="rq-seg-n">{done.length}</span>
                  </button>
                </div>
                {counts.length > 1 && (
                  <div className="rq-chips">
                    <button type="button" className={kind === 'all' ? 'on' : ''} onClick={() => setReqKind('all')}>Tất cả <span>{view.length}</span></button>
                    {counts.map(([k, n]) => (
                      <button type="button" key={k} className={kind === k ? 'on' : ''} onClick={() => setReqKind(k)}>{REQ_KINDS[k].icon} {REQ_KINDS[k].short} <span>{n}</span></button>
                    ))}
                  </div>
                )}
                {!shown.length && <div className="empty-state">{showDone ? 'Chưa có đơn nào đã xử lý.' : '✅ Không còn đơn nào chờ duyệt.'}</div>}
                {showDone
                  ? shown.length > 0 && <div className="rq-rows">{shown.slice(0, reqLimit).map(row)}</div>
                  : <div className="rq-cards">{shown.map(card)}</div>}
                {showDone && shown.length > reqLimit && (
                  <button type="button" className="rq-more" onClick={() => setReqLimit(n => n + 30)}>Xem thêm {Math.min(30, shown.length - reqLimit)} đơn</button>
                )}
              </div>
            );
          })()}

          {/* === VI PHẠM === */}
          {activeTab === 'violations' && (() => {
            const nameOf = id => staffList.find(s => s.id === id)?.full_name || 'Không rõ';
            const metaOf = id => payrollMonth.violationMeta.find(m => m.violation_id === id) || null;
            const activeRules = payrollMonth.fineRules.filter(r => r.active);
            const fineDate = vForm.date || fineDateDefault();
            const otherMonth = fineDate.slice(0, 7) !== `${selYear}-${fmt(selMonth)}`;
            // Mới nhất lên đầu; khoản cũ chưa có ngày nằm cuối.
            const list = violations.map(v => ({ v, m: metaOf(v.id) })).sort((a, b) => String(b.m?.fine_date || '').localeCompare(String(a.m?.fine_date || '')));
            const total = violations.reduce((a, v) => a + Number(v.amount || 0), 0);
            return (
              <div>
                <div className="filter-bar">
                  <select value={selMonth} onChange={e => setSelMonth(Number(e.target.value))}>
                    {months.map(m => <option key={m} value={m}>Tháng {m}</option>)}
                  </select>
                  <select value={selYear} onChange={e => setSelYear(Number(e.target.value))}>
                    {years.map(y => <option key={y} value={y}>{y}</option>)}
                  </select>
                </div>

                <FineHints hints={fineHints} nameOf={nameOf} rules={payrollMonth.fineRules} reviews={payrollMonth.fineReviews} onAction={payrollAction} />

                <div className="payroll-form">
                  <h3>➕ Ghi phạt</h3>
                  <div className="form-grid">
                    <div className="form-group">
                      <label>Nhân viên</label>
                      <select value={vForm.staff_id} onChange={e => setVForm(p => ({ ...p, staff_id: e.target.value }))}>
                        <option value="">-- Chọn NV --</option>
                        {staffList.map(s => <option key={s.id} value={s.id}>{s.full_name}</option>)}
                      </select>
                    </div>
                    <div className="form-group">
                      <label>Ngày</label>
                      <input type="date" value={fineDate} onChange={e => setVForm(p => ({ ...p, date: e.target.value }))} />
                    </div>
                    <div className="form-group">
                      <label>Lỗi</label>
                      <select value={vForm.rule_id} onChange={e => { const r = activeRules.find(x => x.id === e.target.value); setVForm(p => ({ ...p, rule_id: e.target.value, amount: r?.amount ? shownMoney(r.amount) : p.amount })); }}>
                        <option value="">Lỗi khác (tự ghi lý do)</option>
                        {activeRules.map(r => <option key={r.id} value={r.id}>{r.name}{r.amount ? ` — ${formatMoney(r.amount)}` : ''}</option>)}
                      </select>
                    </div>
                    <div className="form-group">
                      <label>Số tiền phạt (đ)</label>
                      <input type="text" inputMode="numeric" placeholder="50.000" value={vForm.amount} onChange={e => setVForm(p => ({ ...p, amount: typedMoney(e.target.value) }))} />
                    </div>
                    <div className="form-group">
                      <label>{vForm.rule_id ? 'Ghi chú thêm (không bắt buộc)' : 'Lý do'}</label>
                      <input type="text" placeholder={vForm.rule_id ? 'vd: bàn 12, 2 cái ly' : 'Đi trễ, trang phục...'} value={vForm.reason} onChange={e => setVForm(p => ({ ...p, reason: e.target.value }))} />
                    </div>
                  </div>
                  {otherMonth && <div style={{ fontSize: '0.78rem', color: '#b45309', marginBottom: 8 }}>Khoản này tính vào lương tháng {Number(fineDate.slice(5, 7))}/{fineDate.slice(0, 4)} (theo ngày phạt).</div>}
                  <button className="btn-primary" onClick={handleAddViolation}>Ghi phạt</button>
                </div>

                {list.length === 0 ? <div className="empty-state">Không có khoản phạt nào trong tháng {selMonth}/{selYear}</div> : (
                  <>
                    {list.some(x => x.m?.self_reported) && <div style={{ fontSize: '0.8rem', color: '#b45309', margin: '0 0 4px' }}>
                      🙋 {list.filter(x => x.m?.self_reported).length} khoản nhân viên tự ghi{list.some(x => !(Number(x.v.amount) > 0) && !waivedFine(x.v)) ? ` · ${list.filter(x => !(Number(x.v.amount) > 0) && !waivedFine(x.v)).length} khoản chưa định tiền` : ''}.
                    </div>}
                    <div style={{ fontSize: '0.82rem', color: '#475569', margin: '0 0 6px' }}>Tháng {selMonth}/{selYear}: {list.length} khoản phạt, tổng <strong style={{ color: '#dc2626' }}>{formatMoney(total)}</strong></div>
                    <table className="payroll-table">
                      <thead><tr><th>Ngày</th><th>Nhân viên</th><th>Lý do</th><th>Số tiền</th><th></th></tr></thead>
                      <tbody>
                        {list.map(({ v, m }) => (
                          <tr key={v.id}>
                            <td style={{ whiteSpace: 'nowrap' }}>{m?.fine_date ? ddmm(m.fine_date) : '—'}</td>
                            <td>{v.staff?.full_name || nameOf(v.staff_id)}</td>
                            <td>{m?.kind ? '🤖 ' : ''}{m?.self_reported ? '🙋 ' : ''}{v.reason}
                              {m?.note && <div style={{ fontSize: '0.76rem', color: '#475569' }}>{m.note}</div>}
                              {peerFineInfo(v.id)}
                              {m?.recorded_by && <div style={{ fontSize: '0.72rem', color: m?.self_reported ? '#b45309' : '#94a3b8' }}>
                                {m?.self_reported ? 'nhân viên tự ghi' : `ghi bởi ${m.recorded_by}`}{v.created_at ? ` lúc ${hhmm(v.created_at)} ${ddmm(new Date(Date.parse(v.created_at) + 7 * 3600000).toISOString().slice(0, 10))}` : ''}
                              </div>}
                            </td>
                            <td style={{ color: '#dc2626', fontWeight: 700, whiteSpace: 'nowrap' }}>
                              {Number(v.amount) > 0 ? formatMoney(v.amount) : (
                                // Lỗi khác nhân viên tự ghi: chủ định tiền (0đ = chưa trừ gì).
                                <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                                  <input style={{ ...moneyBox, width: 72 }} inputMode="numeric" placeholder="Tiền" aria-label="Định tiền phạt" value={typedMoney(draftOf(`vprice:${v.id}`, ''))}
                                    onChange={e => setDraft(`vprice:${v.id}`, e.target.value.replace(/\D/g, ''))} />
                                  <button style={smallBtn} onClick={() => (Number(draftOf(`vprice:${v.id}`, '')) > 0
                                    ? editAction('edit_violation', { id: v.id, amount: draftOf(`vprice:${v.id}`, '') }, null, `vprice:${v.id}`)
                                    : alert('Nhập số tiền phạt.'))}>Lưu</button>
                                </span>
                              )}
                            </td>
                            <td><button className="btn-danger" style={{ fontSize: '0.75rem', padding: '4px 10px' }} onClick={() => handleDeleteViolation(v.id, !!m?.kind)}>Xoá</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </>
                )}

                <div className="payroll-form" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: '0.84rem' }}>
                  <strong>📋 Danh sách lỗi có sẵn ({payrollMonth.fineRules.filter(r => r.active).length})</strong>
                  <span style={{ color: '#64748b' }}>tên lỗi và tiền phạt gợi ý</span>
                  <button style={smallBtn} onClick={() => openShopSettings('fines')}>Sửa ở Cài đặt</button>
                </div>
              </div>
            );
          })()}

          {/* === CHẤM CÔNG === */}
          {activeTab === 'attendance' && (() => {
            // Ngày làm hôm nay (dọn quán sau nửa đêm vẫn là ca hôm trước); xem tháng khác thì "hôm nay" là cả tháng đó.
            const today = currentWorkDay(rules, null, attNow);
            const thisMonth = today.slice(0, 7) === `${selYear}-${fmt(selMonth)}`;
            const dayFilter = attDayFilter === 'auto' ? (thisMonth ? today.slice(8, 10) : '') : attDayFilter;
            const filtered = attendance.filter(a => {
              const staff = staffList.find(s => s.id === a.staff_id);
              const nameOk = !attSearch || (staff?.full_name || '') === attSearch;
              const dayOk  = !dayFilter || workDayOf(a, rules).slice(8, 10) === dayFilter;
              return nameOk && dayOk;
            });
            return (
              <div>
                {/* Filter bar */}
                <div className="filter-bar">
                  <select value={attSearch} onChange={e => setAttSearch(e.target.value)}>
                    <option value="">👥 Tất cả nhân viên</option>
                    {staffList.map(s => <option key={s.id} value={s.full_name}>{s.full_name}</option>)}
                  </select>
                  <select value={attDayFilter} onChange={e => setAttDayFilter(e.target.value)}>
                    <option value="auto">Hôm nay</option>
                    <option value="">Cả tháng</option>
                    {Array.from({length: 31}, (_, i) => i + 1).map(d => <option key={d} value={String(d).padStart(2,'0')}>Ngày {d}</option>)}
                  </select>
                  <select value={selMonth} onChange={e => setSelMonth(Number(e.target.value))}>
                    {months.map(m => <option key={m} value={m}>Tháng {m}</option>)}
                  </select>
                  <select value={selYear} onChange={e => setSelYear(Number(e.target.value))}>
                    {years.map(y => <option key={y} value={y}>{y}</option>)}
                  </select>
                  {(attSearch || attDayFilter !== 'auto') && (
                    <button onClick={() => { setAttSearch(''); setAttDayFilter('auto'); }}
                      style={{ fontSize: '0.8rem', color: '#94a3b8', background: 'none', border: 'none', cursor: 'pointer', flexShrink: 0 }}>✕ Xoá</button>
                  )}
                </div>

                {filtered.length === 0
                  ? <div className="empty-state">{dayFilter
                      ? `Chưa có ai chấm công ngày ${Number(dayFilter)}/${selMonth}/${selYear}${attDayFilter === 'auto' ? ' (hôm nay)' : ''}.`
                      : `Không có dữ liệu chấm công tháng ${selMonth}/${selYear}`}</div>
                  : <>
                      {/* Mobile cards */}
                      <div className="mobile-cards">
                        {filtered.map(a => {
                          const staff = staffList.find(s => s.id === a.staff_id);
                          const isEditing = editingAtt?.id === a.id;
                          const timeIn  = a.clock_in  ? new Date(a.clock_in).toLocaleTimeString('vi-VN',  { hour: '2-digit', minute: '2-digit' }) : '—';
                          const timeOut = a.clock_out ? new Date(a.clock_out).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : null;
                          // Convert timestamps to local datetime-local input format
                          const toLocalDT = ts => ts ? new Date(new Date(ts) - new Date().getTimezoneOffset()*60000).toISOString().slice(0,16) : '';

                          return (
                            <div key={a.id} className="att-card" style={{ borderColor: isEditing ? '#3b82f6' : undefined }}>
                              <div className="att-card-header">
                                <span className="att-card-name">{staff?.full_name || '—'}</span>
                                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                                  <span className="att-card-date">{dateLabel(a)}</span>
                                  {!isEditing
                                    ? <button onClick={() => setEditingAtt({ ...a, clock_in: toLocalDT(a.clock_in), clock_out: toLocalDT(a.clock_out) })}
                                        style={{ fontSize: '0.75rem', padding: '2px 8px', background: '#f1f5f9', border: '1px solid #e2e8f0', borderRadius: 6, cursor: 'pointer', color: '#475569' }}>✏️ Sửa</button>
                                    : <button onClick={() => setEditingAtt(null)}
                                        style={{ fontSize: '0.75rem', padding: '2px 8px', background: '#fee2e2', border: '1px solid #fca5a5', borderRadius: 6, cursor: 'pointer', color: '#dc2626' }}>✕ Huỷ</button>
                                  }
                                </div>
                              </div>

                              {isEditing ? (
                                /* ── INLINE EDIT FORM ── */
                                <div style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                                  {[
                                    { label: 'Giờ vào', key: 'clock_in',  type: 'datetime-local' },
                                    { label: 'Giờ ra',  key: 'clock_out', type: 'datetime-local' },
                                  ].map(({ label, key, type }) => (
                                    <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                      <span style={{ width: 70, fontSize: '0.78rem', color: '#64748b', fontWeight: 600, flexShrink: 0 }}>{label}</span>
                                      <DateTime24 value={editingAtt[key] || ''} fallback={(editingAtt.clock_in || '').slice(0, 10)} onChange={v => setEditingAtt(p => ({ ...p, [key]: v }))} />
                                    </div>
                                  ))}
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    <span style={{ width: 70, fontSize: '0.78rem', color: '#64748b', fontWeight: 600, flexShrink: 0 }}>Ghi chú</span>
                                    <input type="text" value={editingAtt.note || ''} placeholder="Lý do sửa..."
                                      onChange={e => setEditingAtt(p => ({ ...p, note: e.target.value }))}
                                      style={{ flex: 1, padding: '5px 8px', border: '1.5px solid #cbd5e1', borderRadius: 7, fontSize: '0.82rem' }} />
                                  </div>
                                  <button onClick={handleSaveAttEdit}
                                    style={{ padding: '8px', background: '#0f172a', color: 'white', border: 'none', borderRadius: 8, fontWeight: 700, fontSize: '0.85rem', cursor: 'pointer' }}>
                                    💾 Lưu thay đổi
                                  </button>
                                </div>
                              ) : (
                                <>
                                  <div className="att-card-grid">
                                    <div className="att-card-item"><span className="att-card-item-label">Vào</span><span className="att-card-item-value">{timeIn}</span></div>
                                    <div className="att-card-item"><span className="att-card-item-label">Ra</span><span className="att-card-item-value" style={!timeOut ? { color: '#f59e0b' } : {}}>{timeOut || 'Chưa ra'}</span></div>
                                    <div className="att-card-item"><span className="att-card-item-label">Có mặt</span><span className="att-card-item-value">{a.clock_out ? hoursText(hoursOf(a).totalMs) : '—'}</span></div>
                                    <div className="att-card-item"><span className="att-card-item-label">Tính lương</span><span className="att-card-item-value" style={{ color: '#16a34a' }}>{a.clock_out ? hoursText(hoursOf(a).countedMs) : '—'}</span></div>
                                  </div>
                                  {[...rowFlags(a), extraText(a)].some(Boolean) && (
                                    <div style={{ padding: '0 14px 10px', fontSize: '0.76rem', color: '#c2410c' }}>⚠ {[...rowFlags(a), extraText(a)].filter(Boolean).join(' · ')}</div>
                                  )}
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {/* Desktop table */}
                      <div className="desktop-table">
                        <table className="payroll-table">
                          <thead><tr><th>Nhân viên</th><th>Ngày</th><th>Vào</th><th>Ra</th><th>Có mặt</th><th>Tính lương</th><th></th></tr></thead>
                          <tbody>
                            {filtered.map(a => {
                              const staff = staffList.find(s => s.id === a.staff_id);
                              const isEditing = editingAtt?.id === a.id;
                              const toLocalDT = ts => ts ? new Date(new Date(ts) - new Date().getTimezoneOffset()*60000).toISOString().slice(0,16) : '';
                              return isEditing ? (
                                <tr key={a.id} style={{ background: '#eff6ff' }}>
                                  <td colSpan="7">
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8, padding: '8px 4px' }}>
                                      {[{label:'Giờ vào',key:'clock_in',type:'datetime-local'},{label:'Giờ ra',key:'clock_out',type:'datetime-local'}].map(({label,key,type})=>(
                                        <label key={key} style={{display:'flex',flexDirection:'column',gap:2,fontSize:'0.78rem',fontWeight:600,color:'#475569'}}>
                                          {label}<DateTime24 value={editingAtt[key]||''} fallback={(editingAtt.clock_in||'').slice(0,10)} onChange={v=>setEditingAtt(p=>({...p,[key]:v}))} />
                                        </label>
                                      ))}
                                      <label style={{display:'flex',flexDirection:'column',gap:2,fontSize:'0.78rem',fontWeight:600,color:'#475569'}}>
                                        Ghi chú<input type="text" value={editingAtt.note||''} placeholder="Lý do sửa..." onChange={e=>setEditingAtt(p=>({...p,note:e.target.value}))} style={{padding:'5px 8px',border:'1.5px solid #cbd5e1',borderRadius:6,fontSize:'0.82rem'}}/>
                                      </label>
                                    </div>
                                    <div style={{display:'flex',gap:8,padding:'0 4px 8px'}}>
                                      <button onClick={handleSaveAttEdit} style={{padding:'6px 16px',background:'#0f172a',color:'white',border:'none',borderRadius:7,fontWeight:700,fontSize:'0.82rem',cursor:'pointer'}}>💾 Lưu</button>
                                      <button onClick={()=>setEditingAtt(null)} style={{padding:'6px 14px',background:'#f1f5f9',border:'1px solid #e2e8f0',borderRadius:7,fontWeight:600,fontSize:'0.82rem',cursor:'pointer'}}>Huỷ</button>
                                    </div>
                                  </td>
                                </tr>
                              ) : (
                                <tr key={a.id}>
                                  <td>{staff?.full_name || '—'}</td>
                                  <td>{dateLabel(a)}</td>
                                  <td>{a.clock_in ? new Date(a.clock_in).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : '—'}</td>
                                  <td>{a.clock_out ? new Date(a.clock_out).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : <span style={{ color: '#f59e0b' }}>Chưa ra</span>}</td>
                                  <td>{a.clock_out ? hoursText(hoursOf(a).totalMs) : '—'}</td>
                                  <td>
                                    <span style={{ color: '#16a34a', fontWeight: 600 }}>{a.clock_out ? hoursText(hoursOf(a).countedMs) : '—'}</span>
                                    {[...rowFlags(a), extraText(a)].some(Boolean) && <div style={{ fontSize: '0.72rem', color: '#c2410c' }}>⚠ {[...rowFlags(a), extraText(a)].filter(Boolean).join(' · ')}</div>}
                                  </td>
                                  <td><button onClick={() => setEditingAtt({ ...a, clock_in: toLocalDT(a.clock_in), clock_out: toLocalDT(a.clock_out) })}
                                    style={{ fontSize: '0.75rem', padding: '3px 10px', background: '#f1f5f9', border: '1px solid #e2e8f0', borderRadius: 6, cursor: 'pointer', color: '#475569' }}>✏️ Sửa</button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                }
              </div>
            );
          })()}

          {/* === CÀI CHẤM CÔNG: giờ làm, máy quầy, chạy thử / chặn thật === */}
          {/* === CÀI ĐẶT: cài chung cả quán + từng nhân viên, mỗi người một trang có đủ mọi thứ === */}
          {activeTab === 'accounts' && settingsView()}
        </>
      )}
    </div>
  );
}
