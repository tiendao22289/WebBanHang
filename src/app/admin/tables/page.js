'use client';
import { removeVietnameseTones } from '@/lib/utils';


import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { createQuickMatcher } from '@/lib/quickMatch';
import Image from 'next/image';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { buildQrUrl } from '@/lib/bankAccount';
import { prepareTableStatsPayment } from '@/lib/tableStatsQuota';
import { sendTableSummaryPrintJob, sendGiftItemPrintJob } from '@/lib/print';
import {
  getChannel, fetchChannelConfig, calcReviewDiscount,
  isReviewDiscountItem,
} from '@/lib/reviewReward';
import { getMenuCached, fetchMenuFromServer, watchMenuCache } from '@/lib/menuCache';
import { getTableGroupOrders, OPEN_BILL_STATUSES, representativeBill, shopDayStartISO } from '@/lib/tableGroupOrders';
import { promoGiftStatus } from '@/lib/promoGifts.mjs';
import { isPrintJobBad, isUnresolvedBadJob } from '@/lib/printJobStatus.mjs';
import { NO_DRAFT, updateDraftOf, addDraftLine, decreaseDraftLine, setDraftItemTotal, removeSentLines, newLineId } from '@/lib/draftCart.mjs';
import { useReloadHold } from '@/lib/useBuildRefresh';
import { isDishOff } from '@/lib/menuAvailability.mjs';
import { cartItemsToDraft, cartMinutesShort, cartMinutesText, createCartBell, customerCartsByTable, customerCartsFromServer } from '@/lib/customerCartAlert.mjs';
import { resolvePrintCategory, isKitchenItem, unsentKitchenItems, nextKitchenCheckIn, manualPrintJobs } from '@/lib/kitchenTicket.mjs';
import { createTableOrderRefresh, createTableOrderRecovery, createTableOrderReadGuard, expandTableRefreshScope, getCachedOrderTableIds, getTableOrderChangeScope, readOpenTableOrders, withCachedMenuOptions } from '@/lib/tableOrderRefresh.mjs';
import { isLuckyWheelItem } from '@/lib/luckyWheel';
import PaymentProof from '@/components/PaymentProof';
import ReviewsPanel from '../reviews/ReviewsPanel';
import { fetchWithTimeout } from '@/lib/compressImage';
import { cashChange, cashChoices } from '@/lib/cashChange.mjs';
import { QRCodeSVG } from 'qrcode.react';
import { useReactToPrint } from 'react-to-print';
import { flushSync } from 'react-dom';
import Swal from 'sweetalert2';
import {
  Bell,
  ChevronRight,
  ChevronLeft,
  Plus,
  Minus,
  QrCode,
  X,
  Check,
  Users,
  Hash,
  Download,
  Trash2,
  ShoppingBag,
  Clock,
  Printer,
  Receipt,
  Search,
  ChefHat,
} from 'lucide-react';
import './tables.css';
import '../../thongke/thongke.css';
import ThongKePage from '../../thongke/page';
import AdminPinGate from '../AdminPinGate';
import LongOpenTables from './LongOpenTables';
import DishQuickToggle from './DishQuickToggle';
import { canSeeReviews } from '@/lib/staffRoles.mjs';
import VoucherRedeemDialog, { useTableVouchers, VoucherBanner } from './VoucherRedeem';
import { CUSTOMER_REDEEM_NAME } from '@/lib/voucher.mjs';

// ─── Nhận diện nước ngọt / bia / khăn (không dựa vào category vì DB để trống) ───
const DRINK_KEYWORDS = ['bia', 'coca', 'pepsi', '7 up', '7up', 'xa xi', 'sa xi', 'sting', 'siting', '0 do', 'nuoc', 'tra', 'khan', 'sprite', 'fanta', 'mirinda', 'aquafina', 'lavie', 'la vie', 'red bull', 'redbull', 'revive'];

function isDrinkName(name) {
  const n = removeVietnameseTones(name || '');
  return DRINK_KEYWORDS.some(k => n.includes(k));
}
// Bàn có "dính" vòng xoay may mắn để hiện logo: hoặc dòng % giảm (item_name có
// "VÒNG XOAY"), HOẶC quà trúng (is_gift + note của finalizeGiftItem). Quà vòng
// xoay có item_name=null nên isLuckyWheelItem không bắt được → phải xét thêm note.
// (Quà "8 tặng 1" là is_gift nhưng note rỗng → không tính là vòng xoay.)
/** Header nhận diện nhân viên cho các route /api/admin/* — xem src/lib/adminApiAuth.js.
 *  Không có phiên đăng nhập thì route sẽ trả 401 (đúng ý: người ngoài không gọi được). */
function staffApiHeaders(extra = {}) {
  let id = null;
  try { id = JSON.parse(localStorage.getItem('staffUser') || 'null')?.id || null; } catch { }
  return id ? { ...extra, 'x-staff-id': id } : extra;
}

function isLuckyWheelOutcome(item) {
  if (isLuckyWheelItem(item)) return true;
  const note = (item?.note || '').toLowerCase();
  return !!item?.is_gift && note.includes('vòng quay');
}

// Dòng PHỤ THU thủ công (admin cộng thêm tiền vào bill). Dòng GIẢM (giá âm) đã
// được isReviewDiscountItem bắt sẵn. Nhận DIỆN theo nhãn "Phụ thu…" — KHÔNG chỉ
// dựa vào giá dương + menu_item_id null, vì có món cũ mất liên kết
// (menu_item_id null, item_name null, giá dương) sẽ bị nhận nhầm.
function isManualSurcharge(item) {
  return !!item && item.menu_item_id == null && !item.is_gift
    && (Number(item.unit_price) || 0) > 0
    && typeof item.item_name === 'string' && item.item_name.startsWith('Phụ thu');
}

// Tiếng chuông to vang vọng — Web Audio API, mô phỏng chuông kim loại bằng harmonic partials
let _bellAudioCtx = null;
function getBellAudioCtx() {
  if (typeof window === 'undefined') return null;
  if (_bellAudioCtx && _bellAudioCtx.state !== 'closed') return _bellAudioCtx;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  _bellAudioCtx = new AudioCtx();
  return _bellAudioCtx;
}

function playSingleBell(audioCtx, startTime, masterGain) {
  const baseFreq = 660; // Hz — tần số chính, đủ ấm để có cảm giác "lớn"
  // Bell partials (tỉ lệ hơi lệch hài hoà để có timbre chuông kim loại)
  const partials = [
    { freq: baseFreq,        gain: 0.85, duration: 3.2 },
    { freq: baseFreq * 2.0,  gain: 0.55, duration: 2.6 },
    { freq: baseFreq * 3.0,  gain: 0.32, duration: 2.0 },
    { freq: baseFreq * 4.2,  gain: 0.20, duration: 1.4 },
    { freq: baseFreq * 5.4,  gain: 0.12, duration: 1.0 },
  ];
  partials.forEach(p => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = p.freq;
    osc.connect(gain);
    gain.connect(masterGain);
    // Attack nhanh (5ms) + decay dài (vang vọng)
    gain.gain.setValueAtTime(0, startTime);
    gain.gain.linearRampToValueAtTime(p.gain, startTime + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + p.duration);
    osc.start(startTime);
    osc.stop(startTime + p.duration);
  });
}

function ringBell() {
  try {
    const audioCtx = getBellAudioCtx();
    if (!audioCtx) return;
    // Một số browser suspend AudioContext nếu chưa có user interaction — thử resume
    if (audioCtx.state === 'suspended') audioCtx.resume();

    // Master gain để chỉnh âm lượng tổng (1.0 = to)
    const master = audioCtx.createGain();
    master.gain.value = 1.0;
    master.connect(audioCtx.destination);

    const now = audioCtx.currentTime;
    playSingleBell(audioCtx, now, master);          // Tiếng 1
    playSingleBell(audioCtx, now + 0.85, master);   // Tiếng 2 (cách 850ms)
  } catch (e) {
    console.log('Audio not supported');
  }
}

// Trình duyệt chỉ cho phát tiếng sau khi có người chạm / bấm vào trang. true = kêu được ngay,
// false = đang bị chặn (chưa ai chạm từ lúc mở trang), null = máy không phát được tiếng.
function bellAudioReady() {
  try {
    const audioCtx = getBellAudioCtx();
    return audioCtx ? audioCtx.state === 'running' : null;
  } catch {
    return null;
  }
}

// Gọi trong lúc người dùng chạm: mở tiếng cho chuông (iPhone chỉ chịu mở ngay trong lúc chạm, máy cũ
// còn cần phát 1 mẫu im lặng). Trả về Promise xong khi tiếng đã mở; tiếng đã mở sẵn thì null.
function unlockBellAudio() {
  try {
    const audioCtx = getBellAudioCtx();
    if (!audioCtx || audioCtx.state === 'running') return null;
    const src = audioCtx.createBufferSource();
    src.buffer = audioCtx.createBuffer(1, 1, 22050);
    src.connect(audioCtx.destination);
    src.start(0);
    return audioCtx.resume();
  } catch {
    return null;
  }
}

/**
 * Bảng "Điều chỉnh bill" (Cộng/Trừ tiền, Giảm %). TÁCH RIÊNG khỏi TablesPage vì
 * trang bàn rất lớn (70 thẻ bàn + toàn bộ đơn): nếu ô nhập giữ state ở cha thì
 * MỖI phím gõ vẽ lại cả trang → giật, gõ không kịp. Ở đây state cục bộ nên gõ
 * chỉ vẽ lại đúng bảng nhỏ này. Chỉ gọi lên cha khi bấm "Áp dụng".
 *
 * discountBase = tiền món dương, không tính quà (cha tính sẵn, truyền xuống) để
 * xem trước mức giảm % ngay lập tức mà không phải đọc lại đơn.
 */
function BillAdjustDialog({ tableNumber, discountBase, busy, onApply, onClose, onVoucher, voucherOn }) {
  const [mode, setMode] = useState('sub'); // 'add' | 'sub' | 'pct'
  const [amount, setAmount] = useState('');
  const [percent, setPercent] = useState('');
  const [maxCap, setMaxCap] = useState('');
  const [minFloor, setMinFloor] = useState('');
  const [reason, setReason] = useState('');
  const fmt = (p) => new Intl.NumberFormat('vi-VN').format(Math.max(0, Math.round(Number(p) || 0))) + 'đ';

  const pctReduction = (() => {
    const pct = Number(percent) || 0;
    if (pct <= 0) return 0;
    let r = Math.floor(discountBase * pct / 100 / 1000) * 1000;
    const mx = Math.round(Number(maxCap) || 0);
    const mn = Math.round(Number(minFloor) || 0);
    if (mx > 0) r = Math.min(r, mx);
    if (mn > 0) r = Math.max(r, mn);
    return Math.max(0, Math.min(r, discountBase));
  })();

  const inputStyle = { width: '100%', padding: '10px 12px', borderRadius: 10, border: '1.5px solid #e5e7eb', fontSize: '0.95rem', margin: '5px 0 10px', boxSizing: 'border-box' };

  return (
    <div onClick={() => !busy && onClose()}
      style={{ position: 'fixed', inset: 0, zIndex: 100000, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(15,23,42,0.55)', backdropFilter: 'blur(2px)', padding: 16 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: 'white', borderRadius: 16, width: '100%', maxWidth: 380, padding: 18, boxShadow: '0 25px 50px -12px rgba(0,0,0,0.5)', maxHeight: '88vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <div style={{ fontWeight: 800, fontSize: '1.02rem', color: '#0f172a' }}>🏷️ Điều chỉnh bill — Bàn {tableNumber}</div>
          <button onClick={onClose} disabled={busy} style={{ background: 'none', border: 'none', fontSize: '1.2rem', cursor: 'pointer', color: '#94a3b8' }}>✕</button>
        </div>

        <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
          {[['add', '➕ Cộng tiền'], ['sub', '➖ Trừ tiền'], ['pct', '％ Giảm %']].map(([m, lbl]) => (
            <button key={m} onClick={() => setMode(m)}
              style={{ flex: 1, padding: '9px 4px', borderRadius: 10, fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer',
                border: `1.5px solid ${mode === m ? '#d97706' : '#e5e7eb'}`, background: mode === m ? '#fffbeb' : 'white', color: mode === m ? '#b45309' : '#475569' }}>
              {lbl}
            </button>
          ))}
        </div>
        {/* Voucher khách đưa (mã tặng qua Zalo / hẹn lần sau / vòng xoay) — bảng riêng. Ẩn khi chủ quán tắt voucher. */}
        {voucherOn && (
          <button onClick={onVoucher} disabled={busy}
            style={{ width: '100%', marginBottom: 14, padding: '9px', borderRadius: 10, fontSize: '0.84rem', fontWeight: 800, cursor: 'pointer',
              border: '1.5px dashed #f59e0b', background: '#fffbeb', color: '#b45309' }}>
            🎟️ Khách có voucher? Nhập mã
          </button>
        )}

        {mode === 'pct' ? (
          <>
            <label style={{ fontSize: '0.8rem', fontWeight: 700, color: '#374151' }}>% giảm</label>
            <input type="number" inputMode="decimal" value={percent} autoFocus
              onChange={e => setPercent(e.target.value)} placeholder="vd 10" style={inputStyle} />
            <div style={{ display: 'flex', gap: 8 }}>
              <div style={{ flex: 1 }}>
                <label style={{ fontSize: '0.76rem', fontWeight: 700, color: '#374151' }}>Giảm tối đa (đ)</label>
                <input type="number" inputMode="numeric" value={maxCap}
                  onChange={e => setMaxCap(e.target.value)} placeholder="không bắt buộc"
                  style={{ ...inputStyle, padding: '9px 10px', fontSize: '0.9rem', margin: '5px 0' }} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={{ fontSize: '0.76rem', fontWeight: 700, color: '#374151' }}>Giảm tối thiểu (đ)</label>
                <input type="number" inputMode="numeric" value={minFloor}
                  onChange={e => setMinFloor(e.target.value)} placeholder="không bắt buộc"
                  style={{ ...inputStyle, padding: '9px 10px', fontSize: '0.9rem', margin: '5px 0' }} />
              </div>
            </div>
            <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 10, padding: '9px 11px', margin: '8px 0 4px', fontSize: '0.82rem', color: '#166534' }}>
              Bill sẽ giảm: <b>{fmt(pctReduction)}</b>
              <span style={{ color: '#6b7280' }}> (tiền món: {fmt(discountBase)})</span>
            </div>
          </>
        ) : (
          <>
            <label style={{ fontSize: '0.8rem', fontWeight: 700, color: '#374151' }}>
              {mode === 'add' ? 'Số tiền cộng thêm (đ)' : 'Số tiền cần giảm (đ)'}
            </label>
            <input type="number" inputMode="numeric" value={amount} autoFocus
              onChange={e => setAmount(e.target.value)} placeholder="vd 20000" style={inputStyle} />
          </>
        )}

        <label style={{ fontSize: '0.8rem', fontWeight: 700, color: '#374151' }}>Lý do (hiện trên bill)</label>
        <input type="text" value={reason}
          onChange={e => setReason(e.target.value)} placeholder="vd Giảm khách quen / Phụ thu phòng VIP"
          style={{ ...inputStyle, margin: '5px 0 4px' }} />

        <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
          <button onClick={onClose} disabled={busy}
            style={{ padding: '11px 16px', background: '#f1f5f9', border: 'none', borderRadius: 10, fontWeight: 700, cursor: 'pointer', color: '#374151' }}>Huỷ</button>
          <button onClick={() => onApply({ mode, amount, percent, max: maxCap, min: minFloor, reason })} disabled={busy}
            style={{ flex: 1, padding: '11px', background: mode === 'add' ? '#d97706' : '#16a34a', border: 'none', borderRadius: 10, fontWeight: 800, cursor: 'pointer', color: 'white' }}>
            {busy ? 'Đang lưu…' : 'Áp dụng vào bill'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function TablesPage() {
  const [tables, setTables] = useState([]);
  const [orders, setOrders] = useState({});
  const tablesStateRef = useRef(tables);
  const ordersStateRef = useRef(orders);
  const orderReadGuardRef = useRef(null);
  if (!orderReadGuardRef.current) orderReadGuardRef.current = createTableOrderReadGuard();
  useEffect(() => { tablesStateRef.current = tables; }, [tables]);
  useEffect(() => { ordersStateRef.current = orders; }, [orders]);
  const [loading, setLoading] = useState(true);
  const [selectedTable, setSelectedTable] = useState(null);
  const [showQR, setShowQR] = useState(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newTableNumber, setNewTableNumber] = useState('');
  const [filterTab, setFilterTab] = useState('OCCUPIED'); // mặc định ưu tiên tab "Sử dụng"
  const [columnsPerRow, setColumnsPerRow] = useState(5);
  const [menuItems, setMenuItems] = useState([]);
  const [categories, setCategories] = useState([]);
  const [printers, setPrinters] = useState([]); // để hiển thị tên máy in khi báo lỗi in
  // ─── Khuyến mãi "mua N tặng 1" — cho admin chọn quà thay khách ───
  const [promoConfig, setPromoConfig] = useState({ enabled: false, threshold: 8 });
  const [giftItems, setGiftItems] = useState([]); // is_gift_item=true, còn hiện trên thực đơn
  const [giftPickerHostId, setGiftPickerHostId] = useState(null); // host_table_id đang mở modal chọn quà
  const [giftPickerSaving, setGiftPickerSaving] = useState(null); // id món đang ghi (disable nút khi đang lưu)
  const [giftOptionItem, setGiftOptionItem] = useState(null); // món tặng có LOẠI/KHẨU VỊ đang chọn tuỳ chọn
  const [giftSelectedOptions, setGiftSelectedOptions] = useState({});
  const [addingToOrder, setAddingToOrder] = useState(null); // order id being added to
  const [activeMenuCategory, setActiveMenuCategory] = useState('all');
  const [addItemSearch, setAddItemSearch] = useState('');
  const [addedItemAlert, setAddedItemAlert] = useState(null);
  // ─── Chọn nhanh (gõ nhiều món 1 lần) — dùng chung bộ nhận diện với web khách ─
  const [showQuickPick, setShowQuickPick] = useState(false);
  const [quickBatchText, setQuickBatchText] = useState('');
  const [quickParsed, setQuickParsed] = useState(null);
  // ─── Draft Cart: giỏ hàng tạm, chỉ push lên server khi bấm "Xác nhận" ───
  // Giữ riêng TỪNG bàn: chọn món ở bàn 5 chưa gửi rồi mở bàn 9 thì bàn 9 không bị tính món đó.
  const [draftsByTable, setDraftsByTable] = useState({}); // { [tableId]: [{ lineId, menuItemId, menuItem, qty, options, note, price }] }
  const draftKey = selectedTable?.id || null;
  const draftCart = (draftKey && draftsByTable[draftKey]) || NO_DRAFT;
  const setDraftCart = useCallback(update => {
    if (draftKey) setDraftsByTable(prev => updateDraftOf(prev, draftKey, update));
  }, [draftKey]);
  // Dòng đang gửi / gửi chưa rõ kết quả: bấm thêm món thì mở dòng mới (xem lib/draftCart.mjs).
  const lockedDraftLinesRef = useRef(new Set());
  const sendingDraftLinesRef = useRef(new Set());
  const [isConfirmingDraft, setIsConfirmingDraft] = useState(false);

  // States for Item Options
  const [optionModalItem, setOptionModalItem] = useState(null);
  const [selectedOptions, setSelectedOptions] = useState({});
  const [optionQuantity, setOptionQuantity] = useState(1);
  const [optionNote, setOptionNote] = useState('');
  const [editingPrice, setEditingPrice] = useState(false);
  const [customPrice, setCustomPrice] = useState(null);
  const [billPreviewTableId, setBillPreviewTableId] = useState(null);
  const showBillPreview = !!selectedTable && billPreviewTableId === selectedTable.id;
  const setShowBillPreview = (show) => setBillPreviewTableId(show ? selectedTable?.id || null : null);
  useEffect(() => { setBillPreviewTableId(null); }, [selectedTable?.id]);
  const [quickAddOpen, setQuickAddOpen] = useState(false); // panel chọn nhanh nước/bia/khăn
  const [adjustOpen, setAdjustOpen] = useState(false);      // bảng Cộng/Trừ tiền, Giảm % vào bill
  // Tab "Quà hôm nay": xem quà đã tặng hôm nay + món tặng nào đang bật/tắt.
  const [showGiftsToday, setShowGiftsToday] = useState(false);
  // Khung trượt "Đánh giá khách hàng" (nút nhỏ ★ ở mép phải, admin và quản lý) — thay cho mục Đánh giá trong menu.
  const [showReviews, setShowReviews] = useState(false);
  const [giftsTodayData, setGiftsTodayData] = useState(null);   // { given:[{name,qty}], items:[{id,name,on}] }
  const [giftsTodayLoading, setGiftsTodayLoading] = useState(false);
  const [giftPending, setGiftPending] = useState({});           // {id: bậtMới} — thay đổi CHƯA lưu
  const [giftSaving, setGiftSaving] = useState(false);
  const [giftOffOpen, setGiftOffOpen] = useState(false);        // mở/thu nhóm "chưa là món tặng"
  const [giftSearch, setGiftSearch] = useState('');             // tìm nhanh trong danh sách TẮT
  // Khung "Tắt / bật món" (nút đỏ ở mép phải, trên nút Quà): gạt nhiều món / loại rồi Lưu một lần.
  const [showDishToggle, setShowDishToggle] = useState(false);
  // Ô nhập của bảng điều chỉnh bill giờ nằm trong BillAdjustDialog (state cục bộ,
  // tránh re-render cả trang khi gõ). Cha chỉ giữ mở/đóng + đang lưu.
  const [adjustBusy, setAdjustBusy] = useState(false);
  // Voucher: mã của SĐT trên bill đang mở hiện sẵn ("Khách có voucher"), hoặc gõ mã khách đưa.
  const [voucherOpen, setVoucherOpen] = useState(false);
  const [voucherRefresh, setVoucherRefresh] = useState(0);
  const voucherBills = selectedTable ? getSelectedTableOrders().filter(o => o.customer_phone !== 'BAO_BEP'
    && ['pending', 'preparing', 'completed'].includes(o.status)) : [];
  const { on: voucherOn, list: tableVouchers } = useTableVouchers(voucherBills.map(o => o.customer_phone), voucherRefresh, !!selectedTable);
  const [tableNote, setTableNote] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(null); // { orderId, itemId, itemName }
  const [editItemPrice, setEditItemPrice] = useState(null); // { orderId, itemId, value } — LEGACY, replaced by showPriceModal
  const [editingOrderItem, setEditingOrderItem] = useState(null); // { orderId, itemId } for editing options
  const [showPriceModal, setShowPriceModal] = useState(null); // { orderId, itemId, originalPrice }
  const [priceFixModal, setPriceFixModal] = useState(null); // { items: [{ orderItemId, orderId, name, quantity, price }] } — nhập giá cho món 0đ
  const [priceFixSaving, setPriceFixSaving] = useState(false);
  // Takeaway
  const [showTakeawayOrders, setShowTakeawayOrders] = useState(false);
  // Nút "Xem đơn" (thẻ Mang về): chủ quán bấm → nhập mã PIN → Thống kê nhanh (/thongke) ngay trong trang.
  // Nhân viên khác bấm vẫn xem đơn mang về như cũ; chủ quán xem đơn mang về bằng nút trong khung.
  const [showStats, setShowStats] = useState(false);
  const openTakeawayList = () => { fetchTakeawayOrders(); setShowTakeawayOrders(true); };
  const onViewOrders = () => (currentStaff?.role === 'admin' ? setShowStats(true) : openTakeawayList());
  const [takeawayOrders, setTakeawayOrders] = useState([]);
  const [showShareSheet, setShowShareSheet] = useState(false);
  const [discountMode, setDiscountMode] = useState('VND'); // 'VND' | 'PCT'
  const [discountValue, setDiscountValue] = useState(0);
  const [customNewPrice, setCustomNewPrice] = useState(null); // null = use calculated
  const [desktopSearch, setDesktopSearch] = useState('');
  const [desktopView, setDesktopView] = useState('tables'); // 'tables' | 'menu'
  const [desktopMenuCat, setDesktopMenuCat] = useState('all');
  const [desktopInlinePriceItem, setDesktopInlinePriceItem] = useState(null); // item.id being edited
  const [desktopInlinePriceVal, setDesktopInlinePriceVal] = useState(''); // temp price string
  const [editingQty, setEditingQty] = useState({}); // { itemId: stringValue }
  const [confirmPayment, setConfirmPayment] = useState(null); // { table, totalAmount }
  const [paymentModal, setPaymentModal] = useState(null); // { table, total }
  const [bankAccounts, setBankAccounts] = useState([]);
  const [qrAccount, setQrAccount] = useState(null); // selected account for QR
  const [showTransfer, setShowTransfer] = useState(false); // QR sub-screen in payment modal
  const [cancelConfirm, setCancelConfirm] = useState(null); // tableId to cancel
  const [showTableHistory, setShowTableHistory] = useState(null); // table object
  const [tableHistoryData, setTableHistoryData] = useState([]);
  const [tableHistoryLoading, setTableHistoryLoading] = useState(false);
  const [currentStaff, setCurrentStaff] = useState(null); // nhân viên đang đăng nhập (từ localStorage)
  // Lối vào Sổ thu chi (đã ẩn khỏi menu): chủ quán bấm hình 🛵 / chữ "Mang về" ở ô Mang về.
  // Nhân viên bấm vào đó không có gì (máy chủ cũng chỉ cho chủ quán xem sổ).
  const financeDoor = (children, style = {}) => currentStaff?.role === 'admin'
    ? <Link href="/admin/finance" aria-label="Mang về" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, color: 'inherit', textDecoration: 'none', WebkitTapHighlightColor: 'transparent', ...style }}>{children}</Link>
    : <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, ...style }}>{children}</div>;
  const [historyTab, setHistoryTab] = useState('bills'); // 'bills' | 'opens' — tab trong modal lịch sử
  const [tableOpenLog, setTableOpenLog] = useState([]); // nhật ký mở bàn (6 tiếng)
  const [tableOpenLogLoading, setTableOpenLogLoading] = useState(false);
  const [historySynced, setHistorySynced] = useState(false); // đã bấm Đồng bộ tải lịch sử chưa
  const [historyPrintBill, setHistoryPrintBill] = useState(null);
  const historyPrintRef = useRef(null);
  const printHistoryBill = useReactToPrint({ contentRef: historyPrintRef, documentTitle: 'Hoa don' });
  const lastLoggedOpenRef = useRef(null); // chống ghi trùng khi re-render
  const [transactionCode, setTransactionCode] = useState(null);
  const [paymentCountdown, setPaymentCountdown] = useState(0);
  const [qrLoading, setQrLoading] = useState(false);

  const invoiceRef = useRef(null);
  const isFirstLoad = useRef(true);
  // Nhóm bàn đang chạy completeTable() — chặn bấm 2 lần / realtime đua với nút bấm
  const completingTablesRef = useRef(new Set());
  // Đóng bàn bắt buộc có ảnh: kiểm tra bill xong thì mở camera, chụp xong mới đóng (settleTable).
  // { table, paymentMethod, shouldHideStats, accountId, code, snapshot, given, onDone, saving }
  const [payProof, setPayProof] = useState(null);
  // Tiền mặt: số tiền khách đưa ở màn Thanh toán (để báo tiền thối).
  const [cashGiven, setCashGiven] = useState('');
  // Xuất hóa đơn điện tử theo yêu cầu khách (checkbox ở modal Thanh toán).
  const [wantInvoice, setWantInvoice] = useState(false);        // đã tick xuất hóa đơn
  const [invoiceBuyer, setInvoiceBuyer] = useState(null);       // người mua đã lưu { type, name, legal_name, tax_code, address, email, phone }
  const [buyerModal, setBuyerModal] = useState(null);           // form đang nhập (null = đóng)
  const [invoiceResult, setInvoiceResult] = useState(null);     // { loading, results, error, draft } sau khi xuất
  // Chuyển khoản + xuất HĐĐT: nhớ QR gốc (thẻ theo quota) để khôi phục khi bỏ tick; khi tick thì đổi QR sang thẻ chính.
  const qrOriginalRef = useRef(null);                           // { account, code } QR gốc trước khi ép thẻ chính
  const [qrInvoiceForced, setQrInvoiceForced] = useState(false); // QR đang là thẻ chính do có HĐĐT
  useEffect(() => { setCashGiven(''); setWantInvoice(false); setInvoiceBuyer(null); setBuyerModal(null); qrOriginalRef.current = null; setQrInvoiceForced(false); }, [confirmPayment?.table?.id]);
  const [payingHostId, setPayingHostId] = useState(null); // để làm mờ & khoá nút khi đang xử lý
  // Có bản mới thì tab tự tải lại (admin/layout.js) — nhưng không khi còn món nháp chưa gửi ở bất kỳ bàn nào,
  // hay đang gửi món / thanh toán / đóng bàn.
  useReloadHold(Object.values(draftsByTable).some(lines => Array.isArray(lines) && lines.length > 0), 'giỏ nháp');
  useReloadHold(Boolean(isConfirmingDraft || payingHostId || payProof || paymentModal || confirmPayment), 'thanh toán / gửi món');
  const [isMobile, setIsMobile] = useState(true);
  const [printToast, setPrintToast] = useState(''); // '' | 'sending' | 'ok' | 'err'
  // ── Ưu đãi đánh giá Google Maps ──
  const [reviewRequests, setReviewRequests] = useState([]); // các yêu cầu đang chờ duyệt hôm nay
  // Giỏ khách chọn trên điện thoại chưa gửi (lib/customerCartAlert.mjs): "🛒 10 món · 4 phút" trên bàn,
  // chọn đủ 5 phút mà chưa gửi thì cả ô bàn chớp vàng + kêu chuông.
  const [customerCarts, setCustomerCarts] = useState([]);
  const [cartClock, setCartClock] = useState(() => Date.now());
  const cartBellRef = useRef(null);
  if (!cartBellRef.current) cartBellRef.current = createCartBell();
  const [cartBellBlocked, setCartBellBlocked] = useState(false); // có bàn cần kêu mà trình duyệt chưa cho phát tiếng
  // Bấm 🛒 trên ô bàn → xem giỏ khách (chỉ xem), Gửi hộ hoặc Sửa rồi gửi.
  const [cartViewTableId, setCartViewTableId] = useState(null);
  const [cartViewBusy, setCartViewBusy] = useState(null); // cartId đang nhận / gửi
  const [cartAddOpen, setCartAddOpen] = useState(false);  // "+ Thêm món" trong khung giỏ khách
  const [cartAddSearch, setCartAddSearch] = useState('');
  // Sửa rồi gửi: món khách đã đưa vào giỏ nháp của bàn, CHƯA nhận giỏ của khách. Lúc bấm gửi mới nhận
  // (đúng bản giỏ đã xem) — đóng giỏ nháp không gửi thì giỏ trên điện thoại khách vẫn còn nguyên.
  // { [tableId]: { cartId, updatedAt, lineIds: Set } }
  const cartTakeByTableRef = useRef({});
  useReloadHold(Boolean(cartViewTableId || cartViewBusy), 'giỏ khách');
  const [luckySpins, setLuckySpins] = useState([]);       // lượt quay HÔM NAY chưa vào bill (badge trên thẻ bàn) — /api/admin/lucky-status
  const [luckyModal, setLuckyModal] = useState(null);       // { hostTableId, tableNumber } đang xem chi tiết lượt quay
  const [luckyGrantBusy, setLuckyGrantBusy] = useState(null); // spinId đang cấp quà tay
  const [reviewModal, setReviewModal] = useState(null);     // bản ghi đang xem
  const [reviewPreview, setReviewPreview] = useState(null); // { total, discount, percent }
  const [reviewBusy, setReviewBusy] = useState(false);

  const [kitchenAlertTables, setKitchenAlertTables] = useState({});
  const kitchenAlertTimersRef = useRef({});

  const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';

  const triggerKitchenAlert = useCallback((tableId) => {
    if (!tableId) return;
    setKitchenAlertTables(prev => ({ ...prev, [tableId]: true }));
    if (kitchenAlertTimersRef.current[tableId]) clearTimeout(kitchenAlertTimersRef.current[tableId]);
    kitchenAlertTimersRef.current[tableId] = setTimeout(() => {
      setKitchenAlertTables(prev => {
        const next = { ...prev };
        delete next[tableId];
        return next;
      });
      delete kitchenAlertTimersRef.current[tableId];
    }, 100000);
  }, []);

  useEffect(() => () => {
    Object.values(kitchenAlertTimersRef.current).forEach(clearTimeout);
  }, []);

  // Nhân viên đang đăng nhập — đọc từ localStorage (do admin/layout.js lưu khi login)
  useEffect(() => {
    try {
      const saved = localStorage.getItem('staffUser');
      if (saved) setCurrentStaff(JSON.parse(saved));
    } catch { }
  }, []);

  // Đóng dấu tên nhân viên vào thao tác (gộp vào payload update/insert)
  const createdStamp = () => currentStaff
    ? { created_by_id: currentStaff.id, created_by_name: currentStaff.full_name }
    : {};
  const cancelStamp = () => ({
    cancelled_at: new Date().toISOString(),
    ...(currentStaff ? { cancelled_by_id: currentStaff.id, cancelled_by_name: currentStaff.full_name } : {}),
  });

  // Nhãn tên hiển thị: nhân viên → "NV: ...", khách → "KHÁCH: ..."
  const orderWhoLabel = (order) => {
    if (order?.created_by_name) return `NV: ${order.created_by_name}`;
    if (order?.customer_phone === 'Quản lý' || order?.customer_name === 'Admin') return `NV: ${order.customer_name}`;
    return `KHÁCH: ${order?.customer_name || 'Khách'}`;
  };

  // Giờ khách gọi bill (giờ VN). Bill từ ngày khác thì kèm ngày/tháng.
  const orderTimeLabel = (order) => {
    if (!order?.created_at) return '';
    const at = new Date(order.created_at);
    const time = at.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });
    const day = d => d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });
    return day(at) === day(new Date()) ? time : `${time} ${day(at)}`;
  };
  const renderOrderTime = (order) => orderTimeLabel(order) && (
    <span title="Giờ gọi món" style={{ fontSize: '0.72rem', fontWeight: 700, color: '#475569', background: '#f1f5f9', borderRadius: 6, padding: '1px 6px', whiteSpace: 'nowrap' }}>
      🕐 {orderTimeLabel(order)}
    </span>
  );

  // Ghi nhật ký MỞ BÀN — mỗi lần nhân viên mở 1 bàn (để biết ai xem cuối cùng)
  useEffect(() => {
    if (!selectedTable) return;
    // chống ghi trùng khi component re-render mà vẫn cùng 1 lượt mở bàn
    if (lastLoggedOpenRef.current === selectedTable.id) return;
    lastLoggedOpenRef.current = selectedTable.id;
    supabase.from('table_open_log').insert({
      table_id: selectedTable.id,
      table_number: String(selectedTable.table_number ?? ''),
      staff_id: currentStaff?.id || null,
      staff_name: currentStaff?.full_name || null,
    }).then(({ error }) => { if (error) console.error('[table_open_log]', error.message); });
  }, [selectedTable, currentStaff]);
  // reset dấu vết khi đóng bàn để lần mở sau ghi lại
  useEffect(() => { if (!selectedTable) lastLoggedOpenRef.current = null; }, [selectedTable]);

  // Mở modal lịch sử — KHÔNG tự tải, chờ bấm "Đồng bộ" mới tải (tiết kiệm data)
  function openTableHistory(table) {
    setShowTableHistory(table);
    setHistoryTab('bills');
    setTableHistoryData([]);
    setTableOpenLog([]);
    setHistorySynced(false);
  }

  // Tải lịch sử (hoá đơn 8h + lượt mở bàn 6h) khi bấm Đồng bộ
  async function syncTableHistory() {
    const table = showTableHistory;
    if (!table) return;
    setTableHistoryLoading(true);
    setTableOpenLogLoading(true);
    const hId = table.merged_with || table.id;
    const since8 = new Date(Date.now() - 8 * 3600 * 1000).toISOString();
    const since6 = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
    try {
      const [billsRes, opensRes, archiveRes] = await Promise.all([
        supabase.from('orders')
          .select('*, order_items(*, menu_item:menu_items(name))')
          .eq('table_id', hId)
          .eq('status', 'cancelled')
          .gte('created_at', since8)
          .order('created_at', { ascending: false }),
        supabase.from('table_open_log')
          .select('*')
          .eq('table_id', table.id)
          .gte('opened_at', since6)
          .order('opened_at', { ascending: false }),
        supabase.from('table_bill_history')
          .select('order_id, expires_at, snapshot')
          .contains('table_ids', [table.id])
          .gt('expires_at', new Date().toISOString())
          .order('paid_at', { ascending: false }),
      ]);
      const archiveNotInstalled = ['PGRST205', '42P01'].includes(archiveRes.error?.code);
      if (billsRes.error || opensRes.error || (archiveRes.error && !archiveNotInstalled)) {
        throw billsRes.error || opensRes.error || archiveRes.error;
      }
      const archived = (archiveRes.data || []).map(row => ({ ...row.snapshot, historyExpiresAt: row.expires_at }));
      let legacyPaid = [];
      if (archiveNotInstalled) {
        const result = await supabase.from('orders').select('*, order_items(*, menu_item:menu_items(name))')
          .eq('table_id', hId).eq('status', 'paid').gte('created_at', since8)
          .order('created_at', { ascending: false });
        if (result.error) throw result.error;
        legacyPaid = result.data || [];
      }
      setTableHistoryData([...archived, ...legacyPaid, ...(billsRes.data || [])]
        .filter(order => order.customer_phone !== 'BAO_BEP').sort((a, b) =>
        new Date(b.paid_at || b.created_at) - new Date(a.paid_at || a.created_at)));
      setTableOpenLog(opensRes.data || []);
      setHistorySynced(true);
    } catch (err) {
      console.error('[syncTableHistory]', err);
      Swal.fire('Chưa tải được lịch sử', err.message || 'Vui lòng đồng bộ lại.', 'error');
    } finally {
      setTableHistoryLoading(false);
      setTableOpenLogLoading(false);
    }
  }

  useEffect(() => {
    if (!showTableHistory) return;
    const timer = setInterval(() => setTableHistoryData(prev => prev.filter(order =>
      !order.historyExpiresAt || new Date(order.historyExpiresAt).getTime() > Date.now())), 1000);
    return () => clearInterval(timer);
  }, [showTableHistory]);

  async function reprintHistory(order) {
    if (!order.historyExpiresAt) return sendTableSummaryPrintJob(supabase, [order.id]);
    const { data, error } = await supabase.from('table_bill_history').select('snapshot')
      .eq('order_id', order.id).gt('expires_at', new Date().toISOString()).maybeSingle();
    if (error || !data) return { success: false, error: error?.message || 'Lịch sử đã hết hạn 10 tiếng.' };
    flushSync(() => setHistoryPrintBill(data.snapshot));
    printHistoryBill();
    return { success: true };
  }

  // Detect mobile vs desktop
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth <= 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  // Body scroll lock effect
  useEffect(() => {
    const isModalOpen = selectedTable || showQR || showAddModal || optionModalItem;
    if (isModalOpen) {
      // Calculate scrollbar width to prevent jumping
      const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
      document.body.style.setProperty('--scrollbar-width', `${scrollbarWidth}px`);
      document.body.classList.add('modal-open');
    } else {
      document.body.classList.remove('modal-open');
    }
    return () => {
      document.body.classList.remove('modal-open');
    };
  }, [selectedTable, showQR, showAddModal, optionModalItem]);

  // Tính thẳng từ order_items — KHÔNG dùng cột total_amount cache sẵn trên
  // orders, vì cột đó ghi theo kiểu "đọc rồi ghi" không khoá ở nhiều nơi
  // (thêm/xoá món, áp ưu đãi...) nên có thể lệch thấp hơn số PrintAgent in ra
  // (PrintAgent tự đọc order_items tươi để in). Đây chính là chỗ khiến admin
  // hiện số ít hơn bill in ra tạm tính nếu không tính lại kiểu này.
  const sumOrderItems = (ordersList) =>
    (ordersList || []).reduce((sum, o) =>
      sum + (o.order_items || []).reduce((s, i) => s + (Number(i.unit_price) || 0) * (Number(i.quantity) || 0), 0), 0);

  // ─── Khuyến mãi "mua N tặng 1" — CÙNG công thức với trang khách (order/page.jsx)
  // để admin và khách luôn thấy khớp số lượt quà, không lệch nhau. ───
  function getPromoDivisor(menuItem, itemOptions) {
    if (!menuItem?.counts_for_promotion) return null;
    let divisor = null;
    if (itemOptions && Array.isArray(itemOptions) && menuItem.options) {
      for (const opt of itemOptions) {
        const menuOpt = menuItem.options.find(o => o.name === opt.name);
        if (menuOpt && menuOpt.choices && menuOpt.promoDivisors) {
          const choiceIdx = menuOpt.choices.indexOf(opt.choice);
          if (choiceIdx !== -1 && menuOpt.promoDivisors[choiceIdx]) {
            divisor = Number(menuOpt.promoDivisors[choiceIdx]);
            if (!isNaN(divisor) && divisor > 0) break;
          }
        }
      }
    }
    if (!divisor || isNaN(divisor) || divisor <= 0) {
      const promoOpt = (menuItem.options || []).find(o => o.__promo_divisor);
      divisor = promoOpt ? promoOpt.__promo_divisor : 1;
    }
    return divisor;
  }

  /**
   * Số lượt quà còn lại + đã có quà trong bill chưa, cho 1 nhóm bill (bills).
   * CHỈ dùng cho bàn thường — Mang về dồn nhiều khách khác nhau vào 1 "bàn ảo",
   * gộp chung sẽ tính sai điểm khuyến mãi giữa các khách không liên quan tới
   * nhau (trang khách phải lọc riêng theo SĐT vì lý do này — xem order/page.jsx).
   */
  function giftEligibilityFor(bills) {
    if (!promoConfig.enabled) return { availableGiftSlots: 0, hasGiftInBill: false, shortGifts: 0, missingItems: 0 };
    // Quà vòng xoay không phải quà "8 tặng 1" (lib bỏ qua theo ghi chú) — không trừ oan lượt quà khuyến mãi.
    // shortGifts / missingItems: khách bớt món sau khi đã chọn quà → quà vẫn giữ, ô bàn báo thiếu bao nhiêu món.
    return promoGiftStatus((bills || []).flatMap(o => o.order_items || []), promoConfig.threshold,
      oi => getPromoDivisor(menuItems.find(m => m.id === oi.menu_item_id), oi.item_options));
  }

  // ─── Gửi lệnh in tới PrintAgent — gộp orders của bàn → 1 phiếu → máy mặc định ───
  const handlePrintInvoice = async () => {
    if (!selectedTable) return;
    let snapshot;
    try { snapshot = await getFreshPaymentSnapshot(selectedTable); }
    catch { Swal.fire('Chưa thể in', 'Không đọc được đầy đủ nhóm bàn. Vui lòng kiểm tra mạng rồi thử lại.', 'error'); return; }
    if (snapshot.bills.length === 0) { alert('Không có đơn hàng để in!'); return; }
    const total = snapshot.total;
    const { isConfirmed } = await Swal.fire({
      title: '🖨️ In hoá đơn?',
      html: `In hoá đơn bàn <b>${selectedTable.table_number}</b>?<br/><span style="color:#c53b3b;font-weight:700;font-size:1.05rem">Tổng: ${new Intl.NumberFormat('vi-VN').format(total)}đ</span>`,
      icon: 'question',
      showCancelButton: true,
      confirmButtonColor: '#2563eb',
      cancelButtonColor: '#6b7280',
      confirmButtonText: '🖨️ In ngay',
      cancelButtonText: 'Huỷ',
      reverseButtons: true,
    });
    if (!isConfirmed) return;

    let latest;
    try { latest = await getFreshPaymentSnapshot(selectedTable); }
    catch { Swal.fire('Chưa thể in', 'Không đọc được đầy đủ nhóm bàn. Vui lòng kiểm tra mạng rồi thử lại.', 'error'); return; }
    if (latest.total !== total || latest.orderIdsStr !== snapshot.orderIdsStr) {
      Swal.fire('Bill đã thay đổi', 'Vui lòng xem lại món và tổng tiền rồi in lại.', 'warning');
      return;
    }

    setPrintToast('sending');
    const orderIds = latest.bills.map(o => o.id);
    const { success, error } = await sendTableSummaryPrintJob(supabase, orderIds);
    setPrintToast(success ? 'ok' : 'err');
    if (!success) alert(error || 'Lỗi khi gửi lệnh in!');
    setTimeout(() => setPrintToast(''), 3500);
  };

  // ─── In phiếu tạm tính — cùng logic (gộp + máy mặc định) ──────────────────
  const handlePrintTempBill = async () => {
    if (!selectedTable) return;
    let snapshot;
    try { snapshot = await getFreshPaymentSnapshot(selectedTable); }
    catch { Swal.fire('Chưa thể in', 'Không đọc được đầy đủ nhóm bàn. Vui lòng kiểm tra mạng rồi thử lại.', 'error'); return; }
    if (snapshot.bills.length === 0) { alert('Không có đơn hàng để in!'); return; }
    const total = snapshot.total;
    const { isConfirmed } = await Swal.fire({
      title: '🧾 In tạm tính?',
      html: `In phiếu tạm tính bàn <b>${selectedTable.table_number}</b>?<br/><span style="color:#c53b3b;font-weight:700;font-size:1.05rem">Tổng tạm: ${new Intl.NumberFormat('vi-VN').format(total)}đ</span>`,
      icon: 'question',
      showCancelButton: true,
      confirmButtonColor: '#2563eb',
      cancelButtonColor: '#6b7280',
      confirmButtonText: '🖨️ In ngay',
      cancelButtonText: 'Huỷ',
      reverseButtons: true,
    });
    if (!isConfirmed) return;

    let latest;
    try { latest = await getFreshPaymentSnapshot(selectedTable); }
    catch { Swal.fire('Chưa thể in', 'Không đọc được đầy đủ nhóm bàn. Vui lòng kiểm tra mạng rồi thử lại.', 'error'); return; }
    if (latest.total !== total || latest.orderIdsStr !== snapshot.orderIdsStr) {
      Swal.fire('Bill đã thay đổi', 'Vui lòng xem lại món và tổng tiền rồi in lại.', 'warning');
      return;
    }

    setPrintToast('sending');
    const orderIds = latest.bills.map(o => o.id);
    const { success, error } = await sendTableSummaryPrintJob(supabase, orderIds);
    setPrintToast(success ? 'ok' : 'err');
    if (!success) alert(error || 'Lỗi khi gửi lệnh in!');
    setTimeout(() => setPrintToast(''), 3500);
  };

  // Danh sách thêm món theo menu trong cache admin. Chỉ nhận bản mới hơn bản đang dùng: 2 lần đọc
  // chạy song song (poll + quay lại tab) không đè menu mới bằng menu cũ.
  const menuSavedAtRef = useRef(-1);
  const applyMenu = useCallback((menu) => {
    const savedAt = Number(menu?.savedAt) || 0;
    if (savedAt <= menuSavedAtRef.current) return;
    menuSavedAtRef.current = savedAt;
    // Lọc + sắp xếp menu client-side (giống filter cũ: is_available + order('name'))
    const menuData = (menu.items || [])
      .filter(i => i.is_available)
      .slice()
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'vi'));
    setMenuItems(menuData);
    const finalCats = [...(menu.categories || [])];
    if (menuData.some(i => !i.category_id)) finalCats.push({ id: null, name: 'Chưa phân loại' });
    setCategories(finalCats);
  }, []);

  const lastFullFetchRef = useRef(0);
  const fetchTables = useCallback(async (affectedTableIds = null) => {
    if (affectedTableIds === null) lastFullFetchRef.current = Date.now();
    // Menu + categories đọc từ cache admin (adminMenuCache:v1). Cache thiếu hoặc
    // cũ hơn 3 phút → getMenuCached() tự đọc lại server (máy nhân viên không mở
    // được admin/menu vẫn thấy giá mới, món tắt / món mới), không phải mỗi lần poll.
    // Start a full bill read alongside tables/menu; no table UUID round trip.
    const applyFullOrders = affectedTableIds === null ? orderReadGuardRef.current.begin() : null;
    const [{ data: tablesData, error: tablesError }, cachedMenu, fullOrders] = await Promise.all([
      supabase.from('tables').select('*').order('table_number'),
      getMenuCached().catch(err => {
        console.error('[fetchTables] menu cache error:', err.message);
        return { items: [], categories: [], savedAt: 0 };
      }),
      affectedTableIds === null ? readOpenTableOrders(supabase) : Promise.resolve(null),
    ]);

    // Trạng thái vòng xoay (chờ Quan tâm Zalo / lỗi chưa vào bill) — không chặn
    // render bàn; lucky_spins đã siết quyền đọc anon nên phải qua API service.
    fetchLuckyStatusRef.current?.();

    if (tablesError) {
      console.error('[fetchTables] tables error:', tablesError.message);
    } else if (tablesData) {
      setTables(tablesData);
      const allTableIds = affectedTableIds === null ? null
        : expandTableRefreshScope(affectedTableIds, tablesData, tablesStateRef.current);
      if (allTableIds === null || allTableIds.length > 0) {
        try {
          const applyOrders = applyFullOrders || orderReadGuardRef.current.begin(allTableIds);
          const { data: ordersData, error: ordErr } = fullOrders || await readOpenTableOrders(supabase, allTableIds);

          if (ordErr) {
            console.error('[fetchTables] orders error:', ordErr.message);
          } else {
            const hydrated = withCachedMenuOptions(ordersData, cachedMenu.items);
            setOrders(prev => applyOrders(prev, hydrated));
          }
        } catch (e) {
          console.error('[fetchTables] unexpected error:', e);
        }
      } else {
        setOrders({});
      }
    }
    applyMenu(cachedMenu);
    setLoading(false);
  }, [applyMenu]);

  // ─── Danh sách máy in (tên máy khi báo lỗi in + biết món nào là món bếp) ───
  useEffect(() => {
    supabase.from('printers').select('id, name, target, type, interface, is_active, is_default, is_bill_printer, sort_order, printer_categories(category_id)')
      .then(({ data }) => { if (data) setPrinters(data); });
  }, []);

  // Món mới chỉ hiện "chưa báo bếp" sau KITCHEN_GRACE_MS (đơn QR đang tạo phiếu) — vẽ lại đúng lúc đó.
  const [kitchenTick, setKitchenTick] = useState(0);
  useEffect(() => {
    const wait = nextKitchenCheckIn(Object.values(orders).flat().flatMap(o => o.order_items || []));
    if (wait == null) return;
    const timer = setTimeout(() => setKitchenTick(n => n + 1), wait);
    return () => clearTimeout(timer);
  }, [orders, kitchenTick]);

  // Gom lượt quay CHƯA vào bill theo bàn host để gắn icon lên thẻ bàn. Ưu tiên
  // trạng thái nặng nhất: error (cần xử lý) > waiting (đang chờ) > blocked.
  const luckyByHost = useMemo(() => {
    const rank = { error: 6, auto_pending: 5, need_phone: 4, choose_gift: 3, waiting: 2, blocked: 1, auto_approved: 0.5 };
    const map = {};
    (luckySpins || []).forEach(s => {
      const key = s.hostTableId || s.tableId;
      if (!key) return;
      if (!map[key]) map[key] = { spins: [], top: null };
      map[key].spins.push(s);
      if (!map[key].top || (rank[s.adminState] || 0) > (rank[map[key].top] || 0)) map[key].top = s.adminState;
    });
    return map;
  }, [luckySpins]);

  // Admin cấp quà tay cho 1 lượt quay bị kẹt → ghi thẳng quà/giảm giá vào bill.
  async function grantLuckyGift(spinId) {
    if (luckyGrantBusy) return;
    setLuckyGrantBusy(spinId);
    try {
      const res = await fetch('/api/admin/lucky-grant', {
        method: 'POST', headers: staffApiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ spinId }),
      });
      const data = await res.json();
      if (data.ok) {
        await fetchTables();
        setLuckySpins(prev => prev.filter(s => s.id !== spinId));
        Swal.fire({ icon: 'success', title: data.already ? 'Quà đã có trong bill rồi' : 'Đã cấp quà vào bill!', timer: 1600, showConfirmButton: false });
      } else {
        Swal.fire({ icon: 'warning', title: 'Chưa cấp được', text: data.message || 'Vui lòng thử lại.' });
      }
    } catch (err) {
      console.error('[grantLuckyGift]', err);
      Swal.fire({ icon: 'error', title: 'Lỗi mạng', text: 'Không gọi được máy chủ, thử lại giúp.' });
    } finally {
      setLuckyGrantBusy(null);
    }
  }

  // ─── Chỉ refresh orders (không fetch lại menu/tables/categories) ───
  const fetchOrdersOnly = useCallback(async (affectedTableIds = null) => {
    const currentTableIds = affectedTableIds === null
      ? null
      : expandTableRefreshScope(affectedTableIds, tablesStateRef.current);
    if (currentTableIds?.length === 0) return;
    try {
      const applyOrders = orderReadGuardRef.current.begin(currentTableIds);
      const [{ data: ordersData, error: ordersError }, cachedMenu] = await Promise.all([
        readOpenTableOrders(supabase, currentTableIds), getMenuCached(),
      ]);
      if (ordersError) throw ordersError;
      const hydrated = withCachedMenuOptions(ordersData, cachedMenu.items);
      setOrders(prev => applyOrders(prev, hydrated));
      applyMenu(cachedMenu); // cache vừa được làm mới (quá 3 phút) thì danh sách thêm món cũng mới
    } catch (e) {
      console.error('[fetchOrdersOnly] error:', e);
    }
  }, [applyMenu]);

  const fetchOrdersForBills = useCallback((orderIds) =>
    fetchOrdersOnly(getCachedOrderTableIds(ordersStateRef.current, orderIds)), [fetchOrdersOnly]);

  // ─── Trạng thái quà vòng xoay (badge thẻ bàn + danh sách kẹt ngày trước) ───
  // Gọi được độc lập (nhẹ, chỉ 1 API) nên poll riêng ~20s cho icon cập nhật nhanh,
  // không phải chờ fetchTables 90s. Lỗi (401 phiên cũ / mạng) chỉ log, không phá UI.
  const luckyStatusBusyRef = useRef(false);
  const luckyStatusLastRef = useRef(0);
  const luckyHasPendingRef = useRef(true); // chưa biết → coi như đang có lượt chờ
  const fetchLuckyStatus = useCallback(async () => {
    if (luckyStatusBusyRef.current) return;
    // fetchTables() + poll 20s + quay lại tab hay gọi dồn nhau — route này nặng
    // (mỗi lần ~5 query service role + reconcile quà, là nguồn request lớn nhất
    // giờ cao điểm). Còn lượt đang chờ xử lý → tối thiểu 10s/lần; không còn gì
    // dở dang → 60s/lần là đủ để badge lượt quay mới hiện lên.
    const minGap = luckyHasPendingRef.current ? 10000 : 60000;
    if (Date.now() - luckyStatusLastRef.current < minGap) return;
    luckyStatusLastRef.current = Date.now();
    luckyStatusBusyRef.current = true;
    try {
      const res = await fetch('/api/admin/lucky-status', { method: 'POST', headers: staffApiHeaders() });
      const d = await res.json();
      if (d.ok) {
        const spins = d.spins || [];
        luckyHasPendingRef.current = spins.some(s =>
          !['auto_approved', 'blocked'].includes(s.adminState)
          || s.deliveryError
          || (s.printStatus && s.printStatus !== 'done'));
        setLuckySpins(spins);
      } else if (res.status === 401) {
        console.warn('[lucky-status] 401 — phiên đăng nhập không hợp lệ, không tải được trạng thái quà.');
      }
    } catch (e) {
      console.warn('[lucky-status] không tải được:', e?.message || e);
    } finally {
      luckyStatusBusyRef.current = false;
    }
  }, []);

  // ─── Lỗi in: gom job lỗi/treo + biết máy nào, món nào, để in lại ────────────
  const printerNameOf = (id) => printers.find(p => p.id === id)?.name || 'Máy in';

  // Các món của 1 lệnh in (để báo "món nào chưa in").
  function itemsOfPrintJob(job, order) {
    const items = order?.order_items || [];
    if (Array.isArray(job.only_item_ids) && job.only_item_ids.length) {
      const set = new Set(job.only_item_ids);
      return items.filter(i => set.has(i.id));
    }
    if (Array.isArray(job.filter_category_ids) && job.filter_category_ids.length) {
      const set = new Set(job.filter_category_ids);
      // Khớp ĐÚNG cách PrintAgent định tuyến: category của món ưu tiên lấy theo
      // LOẠI đã chọn (item_options → choiceCategories), fallback về category gốc.
      return items.filter(i => set.has(resolveItemCategory(i)));
    }
    return items; // không lọc → cả đơn
  }

  // Category thực tế để định tuyến máy in của 1 món (giống printer.js).
  const menuOptionsOf = item => item.menu_item?.options || menuItems.find(m => m.id === item.menu_item_id)?.options || [];
  const resolveItemCategory = item => resolvePrintCategory(item, menuOptionsOf(item));

  // Món bếp của 1 bill chưa có phiếu bếp nào (đơn QR mất mạng trước khi tạo phiếu,
  // quà chưa in được, món nhân viên tự thêm — nhân viên thêm thì KHÔNG tự in, bấm In bếp khi cần).
  const unsentKitchenOf = order => unsentKitchenItems(order?.order_items, printers, menuOptionsOf);

  async function sendUnsentToKitchen(order, items) {
    const { data: jobs, error } = await supabase.rpc('queue_kitchen_tickets', {
      p_order_id: order.id, p_item_ids: items.map(i => i.id),
    });
    if (error) Swal.fire('Chưa in bếp được', error.message || 'Vui lòng thử lại.', 'error');
    else Swal.fire({ title: jobs > 0 ? 'Đã gửi bếp!' : 'Món đã được báo bếp rồi', icon: jobs > 0 ? 'success' : 'info', toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
    fetchOrdersForBills([order.id]);
  }

  // Nút "🖨 In món" ở đầu bill: nhân viên tự chọn món cần in (thêm món / nước / khăn không tự in).
  // Món bếp ra máy bếp, nước / bia / khăn ra máy quầy — mỗi máy 1 phiếu chỉ có đúng các dòng chọn.
  // Món bếp chưa báo bếp được chọn sẵn.
  async function openManualPrint(order) {
    const items = (order.order_items || []).filter(i => i.menu_item_id || (Number(i.unit_price) || 0) >= 0);
    if (!items.length) { Swal.fire('Bill chưa có món', '', 'info'); return; }
    const unsent = new Set(unsentKitchenOf(order).map(i => i.id));
    const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const rows = items.map(i => {
      const opts = (i.item_options || []).map(o => o.choice).filter(c => c && c.toLowerCase() !== 'bình thường').join(' · ');
      const tag = unsent.has(i.id) ? ' <span style="color:#c2410c;font-size:0.75em;font-weight:700">chưa báo bếp</span>' : '';
      return `<label style="display:flex;align-items:center;gap:10px;padding:8px 4px;border-bottom:1px solid #f1f5f9;text-align:left;cursor:pointer">
        <input type="checkbox" class="mp-item" value="${i.id}" ${unsent.has(i.id) ? 'checked' : ''} style="width:20px;height:20px;flex-shrink:0">
        <span style="flex:1;min-width:0"><b>${i.quantity}×</b> ${esc(i.menu_item?.name || i.item_name || 'Món')}${opts ? ` <span style="color:#d97706">(${esc(opts)})</span>` : ''}${i.is_gift ? ' 🎁' : ''}${tag}</span>
      </label>`;
    }).join('');
    const { value: ids, isConfirmed } = await Swal.fire({
      title: '🖨 In món',
      html: `<div style="font-size:0.85rem;color:#6b7280;margin-bottom:6px">Chọn món cần in. Món bếp ra máy bếp, nước / bia / khăn ra máy quầy.</div>
        <label style="display:flex;align-items:center;gap:10px;padding:8px 4px;border-bottom:2px solid #e2e8f0;text-align:left;cursor:pointer;font-weight:700;color:#16a34a">
          <input type="checkbox" id="mp-all" style="width:20px;height:20px;flex-shrink:0"> Chọn tất cả
        </label>
        <div style="max-height:50vh;overflow-y:auto;font-size:0.95rem">${rows}</div>`,
      showCancelButton: true, confirmButtonText: '🖨 In', cancelButtonText: 'Huỷ',
      confirmButtonColor: '#16a34a', reverseButtons: true,
      didOpen: (popup) => {
        const all = popup.querySelector('#mp-all');
        const boxes = [...popup.querySelectorAll('.mp-item')];
        const sync = () => {
          const n = boxes.filter(b => b.checked).length;
          all.checked = n === boxes.length;
          all.indeterminate = n > 0 && n < boxes.length;
        };
        all.addEventListener('change', () => { boxes.forEach(b => { b.checked = all.checked; }); sync(); });
        boxes.forEach(b => b.addEventListener('change', sync));
        sync();
      },
      preConfirm: () => {
        const picked = [...document.querySelectorAll('.mp-item:checked')].map(el => el.value);
        if (!picked.length) Swal.showValidationMessage('Chưa chọn món nào');
        return picked;
      },
    });
    if (!isConfirmed || !ids?.length) return;
    const pickedSet = new Set(ids);
    const jobs = manualPrintJobs(order.id, items.filter(i => pickedSet.has(i.id)), printers, menuOptionsOf);
    if (!jobs.length) { Swal.fire('Không có máy in', 'Món đã chọn không có máy in nào đang bật.', 'error'); return; }
    const { error } = await supabase.from('print_jobs').insert(jobs);
    if (error) Swal.fire('Chưa in được', error.message || 'Vui lòng thử lại.', 'error');
    else Swal.fire({ title: `Đã gửi ${jobs.length} phiếu in!`, icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
    fetchOrdersForBills([order.id]);
  }

  // Khối "N món chưa báo bếp" + nút In bếp (chỉ in đúng các món đó).
  function renderUnsentKitchenPanel(order) {
    const items = unsentKitchenOf(order);
    if (items.length === 0) return null;
    const names = items.map(i => `${i.quantity}× ${i.item_name || i.menu_item?.name || 'Món'}`).join(', ');
    return (
      <div style={{ background: '#fff7ed', border: '1px solid #fdba74', borderRadius: 8, padding: '6px 8px', margin: '6px 12px', display: 'flex', alignItems: 'center', gap: 8 }}>
        <span title={names} style={{ flex: 1, minWidth: 0, fontSize: '0.76rem', color: '#c2410c', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          🍳 <b>{items.length} món chưa báo bếp</b> · {names}
        </span>
        <button onClick={() => sendUnsentToKitchen(order, items)}
          style={{ background: '#ea580c', color: 'white', border: 'none', borderRadius: 6, padding: '4px 10px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
          In bếp
        </button>
      </div>
    );
  }

  // Tập id các món CHƯA IN ĐƯỢC của 1 đơn (thuộc lệnh in lỗi/treo) — để đánh
  // dấu ngay trên từng dòng món.
  function unprintedItemIds(order) {
    const set = new Set();
    (order?.print_jobs || []).forEach(pj => {
      if (!isUnresolvedBadJob(pj, order)) return;
      itemsOfPrintJob(pj, order).forEach(i => set.add(i.id));
    });
    return set;
  }

  // Danh sách lệnh in lỗi/treo của 1 nhóm bill (kèm order để tra món).
  function badPrintJobsFor(bills) {
    const out = [];
    (bills || []).forEach(o => {
      (o.print_jobs || []).forEach(pj => {
        if (isUnresolvedBadJob(pj, o)) out.push({ job: pj, order: o });
      });
    });
    return out;
  }

  // In lại đúng 1 lệnh lỗi: TẠO lệnh in MỚI copy đúng máy + đúng món (không đụng
  // luồng in đang chạy, không in trùng món khác), rồi đánh dấu lệnh cũ đã xử lý.
  async function reprintFailedJob(job, orderId) {
    // order_id: câu fetch admin lấy print_jobs LỒNG trong order nên mỗi job
    // không có sẵn cột order_id → phải truyền order.id từ chỗ render vào,
    // nếu không INSERT thiếu order_id (cột NOT NULL) → "In lại" báo lỗi.
    const targetOrderId = orderId || job.order_id;
    try {
      const { error } = await supabase.from('print_jobs').insert({
        order_id: targetOrderId,
        printer_id: job.printer_id,
        filter_category_ids: job.filter_category_ids ?? null,
        only_item_ids: job.only_item_ids ?? null,
        order_ids: job.order_ids ?? null,
        status: 'pending',
      });
      if (error) { Swal.fire('Lỗi', 'Không tạo được lệnh in lại: ' + error.message, 'error'); return; }
      // Lệnh cũ: đánh dấu đã xử lý để hết báo đỏ (lệnh mới quyết định trạng thái tiếp)
      await supabase.from('print_jobs')
        .update({ status: 'done', error_message: 'Đã tạo lệnh in lại' }).eq('id', job.id);
      fetchOrdersForBills([targetOrderId, ...(job.order_ids || [])]);
      Swal.fire({ title: 'Đã gửi in lại!', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
    } catch (e) {
      Swal.fire('Lỗi', 'Không gửi được lệnh in lại: ' + e.message, 'error');
    }
  }

  // Kẹt hàng đợi Windows thường tự thông và phiếu vẫn ra, nhưng dòng 'failed'
  // không tự đổi → thẻ bàn báo đỏ mãi. Nhân viên thấy phiếu đã ra thì bấm
  // "Đã in" để tắt báo trên mọi máy (Realtime print_jobs), không in trùng.
  async function markPrintJobPrinted(job, orderId) {
    const { isConfirmed } = await Swal.fire({
      title: 'Phiếu đã in ra?', text: `${printerNameOf(job.printer_id)}: tắt báo lỗi, không in lại.`,
      icon: 'question', showCancelButton: true, confirmButtonText: 'Đã in', cancelButtonText: 'Huỷ',
      confirmButtonColor: '#dc2626', reverseButtons: true,
    });
    if (!isConfirmed) return;
    const { error } = await supabase.from('print_jobs')
      .update({ status: 'done', error_message: 'Nhân viên xác nhận đã in' }).eq('id', job.id);
    if (error) { Swal.fire('Lỗi', 'Không cập nhật được: ' + error.message, 'error'); return; }
    fetchOrdersForBills([orderId || job.order_id, ...(job.order_ids || [])]);
  }

  // Lý do lỗi in — rút gọn cho dễ đọc (giấu đoạn lỗi kỹ thuật dài vào tooltip).
  function shortPrintError(job) {
    if (job.status === 'pending') return 'máy in chưa nhận';
    if (job.status === 'printing') return 'kẹt giữa chừng';
    const m = (job.error_message || '').toLowerCase();
    if (m.includes('offline') || m.includes('phản hồi') || m.includes('phan hoi') || m.includes('mất kết nối') || m.includes('mat ket noi')) return 'máy in mất kết nối';
    if (m.includes('kẹt') || m.includes('ket trong hang doi') || m.includes('giấy') || m.includes('giay')) return 'kẹt / hết giấy';
    return 'chưa in được';
  }

  // Khối báo "món chưa in được" + nút In lại cho 1 đơn (gọn: icon + tên máy + lý do).
  function renderPrintErrorPanel(order) {
    const bad = (order?.print_jobs || []).filter(isPrintJobBad);
    if (bad.length === 0) return null;
    return (
      <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '6px 8px', margin: '6px 12px', display: 'flex', flexDirection: 'column', gap: 4 }}>
        {bad.map((job) => {
          const items = itemsOfPrintJob(job, order);
          const names = items.map(i => `${i.quantity}× ${i.item_name || i.menu_item?.name || 'Món'}`).join(', ') || 'Toàn bộ món của đơn';
          return (
            <div key={job.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                title={`${names}${job.error_message ? '\nLý do: ' + job.error_message : ''}`}
                style={{ flex: 1, minWidth: 0, fontSize: '0.76rem', color: '#b91c1c', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                🖨️ <b>{printerNameOf(job.printer_id)}</b> · {shortPrintError(job)}
              </span>
              <button onClick={() => markPrintJobPrinted(job, order.id)} title="Phiếu đã ra máy in — tắt báo lỗi, không in lại"
                style={{ background: 'white', color: '#b91c1c', border: '1px solid #fecaca', borderRadius: 6, padding: '4px 8px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                Đã in
              </button>
              <button onClick={() => reprintFailedJob(job, order.id)}
                style={{ background: '#dc2626', color: 'white', border: 'none', borderRadius: 6, padding: '4px 10px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                In lại
              </button>
            </div>
          );
        })}
      </div>
    );
  }

  // Realtime accumulates affected tables instead of invalidating every bill.
  const fetchTablesRef = useRef(null);
  const fetchOrdersOnlyRef = useRef(null);
  const fetchLuckyStatusRef = useRef(null);
  const realtimeRefreshRef = useRef(null);

  useEffect(() => { fetchTablesRef.current = fetchTables; }, [fetchTables]);
  useEffect(() => { fetchOrdersOnlyRef.current = fetchOrdersOnly; }, [fetchOrdersOnly]);
  useEffect(() => { fetchLuckyStatusRef.current = fetchLuckyStatus; }, [fetchLuckyStatus]);

  const scheduleRefetch = useCallback((kind, payload) => {
    const scope = getTableOrderChangeScope(kind, payload, ordersStateRef.current);
    realtimeRefreshRef.current?.schedule(scope);
  }, []);

  // Vá 1 lệnh in (Realtime print_jobs) vào orders đang hiển thị — đủ cho badge
  // lỗi in / nút "In lại". Job của bill không còn trên màn hình thì bỏ qua (bill
  // mới đã có event orders/order_items lo refetch).
  const patchPrintJobInOrders = useCallback((payload) => {
    const PRINT_JOB_FIELDS = ['id', 'status', 'created_at', 'printer_id', 'error_message', 'filter_category_ids', 'only_item_ids', 'order_ids'];
    const isDelete = payload.eventType === 'DELETE';
    const row = isDelete ? payload.old : payload.new;
    if (!row?.id) return;
    const job = Object.fromEntries(PRINT_JOB_FIELDS.filter(k => k in row).map(k => [k, row[k]]));
    setOrders(prev => {
      let changed = false;
      const next = {};
      for (const [tableId, bills] of Object.entries(prev)) {
        next[tableId] = bills.map(order => {
          const jobs = order.print_jobs || [];
          const idx = jobs.findIndex(j => j.id === row.id);
          if (isDelete) {
            if (idx === -1) return order;
            changed = true;
            return { ...order, print_jobs: jobs.filter(j => j.id !== row.id) };
          }
          if (idx !== -1) {
            changed = true;
            return { ...order, print_jobs: jobs.map(j => j.id === row.id ? { ...j, ...job } : j) };
          }
          if (row.order_id === order.id) {
            changed = true;
            return { ...order, print_jobs: [...jobs, job] };
          }
          return order;
        });
      }
      return changed ? next : prev;
    });
  }, []);

  // Payment Countdown Timer
  useEffect(() => {
    if (showTransfer && transactionCode && paymentCountdown > 0) {
      const timer = setInterval(() => {
        setPaymentCountdown(prev => prev - 1);
      }, 1000);
      return () => clearInterval(timer);
    }
  }, [showTransfer, transactionCode, paymentCountdown]);

  useEffect(() => {
    const refresh = createTableOrderRefresh(async batch => {
      let full = batch.full;
      const affected = new Set(batch.tableIds);
      if (!full && batch.orderIds.size > 0) {
        // New item's parent bill may not be cached yet. Resolve all unknown
        // parents in one small read, rather than reading every open bill.
        const { data, error } = await supabase.from('orders')
          .select('id, table_id').in('id', [...batch.orderIds]);
        if (error || data?.length !== batch.orderIds.size || data.some(order => !order.table_id)) full = true;
        else data.forEach(order => affected.add(order.table_id));
      }
      if (full || batch.tables) await fetchTablesRef.current?.(full ? null : [...affected]);
      else await fetchOrdersOnlyRef.current?.([...affected]);
    });
    realtimeRefreshRef.current = refresh;
    fetchTables();
    fetchReviewRequests();
    fetchPromoAndGifts();

    // Điện thoại khoá màn hình / chuyển app thì mất kết nối realtime → lỡ sự kiện khách xin ưu đãi
    // đánh giá (⭐ trên thẻ bàn). Mỗi lần nối lại / mở lại màn hình / định kỳ: đọc lại cả yêu cầu đánh giá.
    const recovery = createTableOrderRecovery(() => Promise.all([fetchTablesRef.current?.(), fetchReviewRequests()]), {
      isVisible: () => document.visibilityState === 'visible',
      intervalMs: process.env.NEXT_PUBLIC_APP_ENV === 'dev' ? 10000 : 90000,
      disconnectedIntervalMs: 10000,
    });

    // Use a unique channel name each mount to avoid stale channel on HMR
    const channelName = `tables-realtime-${Date.now()}`;
    const channel = supabase
      .channel(channelName)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tables' }, (payload) => {
        scheduleRefetch('tables', payload);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
        if (payload.eventType === 'INSERT' && !isFirstLoad.current) {
          ringBell();
          if (payload.new?.customer_phone === 'BAO_BEP') {
            triggerKitchenAlert(payload.new.table_id);
          }
        }
        scheduleRefetch('orders', payload);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_items' }, (payload) => {
        scheduleRefetch('order_items', payload);
        // KHÔNG nạp lại trạng thái quà ở đây: mỗi lần thêm/sửa món (rất thường
        // xuyên lúc đông khách) mà gọi thêm 2 query lucky-status trên MỌI máy →
        // ngốn tải vô ích. Vòng poll 20s + lúc quay lại tab đã lo cập nhật icon
        // ⏳/⚠️ đủ nhanh rồi.
      })
      // Lệnh in đổi trạng thái → cập nhật badge lỗi TỨC THÌ + báo nhân viên biết.
      .on('postgres_changes', { event: '*', schema: 'public', table: 'print_jobs' }, (payload) => {
        const row = payload.new || {};
        if (!isFirstLoad.current) {
          if (row.status === 'failed') {
            // Lỗi "kẹt hàng đợi Windows" TỰ PHỤC HỒI (PrintAgent in lại khi
            // hàng đợi thông) → KHÔNG nảy popup đỏ cho khỏi làm phiền: phiếu
            // vẫn in ra sau vài giây, và sẽ có thông báo "đã in lại xong" ở
            // dưới. Chỉ báo popup ĐỎ với lỗi THẬT (không tự phục hồi được).
            const msg = (row.error_message || '').toLowerCase();
            const willAutoRecover = msg.includes('kẹt') || msg.includes('ket trong hang doi')
              || msg.includes('hàng đợi') || msg.includes('hang doi') || msg.includes('offline');
            if (!willAutoRecover) {
              ringBell();
              Swal.fire({ title: '⚠️ Máy in lỗi!', text: 'Có món chưa in được — kiểm tra bàn có dấu 🖨️ đỏ để in lại.', icon: 'error', toast: true, position: 'top-end', showConfirmButton: false, timer: 5000 });
            }
          } else if (row.status === 'done' && row.error_message === 'Đã tự động in khi có giấy') {
            // Máy in đã thông hàng đợi, PrintAgent TỰ IN LẠI xong → báo OK.
            Swal.fire({ title: '✅ Máy in OK', text: 'Phiếu bị kẹt đã tự in lại xong rồi ạ.', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 4000 });
          }
        }
        // Cập nhật badge lỗi trên thẻ bàn bằng cách vá thẳng lệnh in vào state,
        // KHÔNG tải lại toàn bộ bill: PrintAgent đổi trạng thái lệnh in ~100
        // lần/giờ lúc đông, mỗi lần × mọi máy admin × 1 query orders lồng nặng.
        patchPrintJobInOrders(payload);
      })
      // Khách xin ưu đãi đánh giá Google → kêu chuông + hiện badge trên thẻ bàn
      .on('postgres_changes', { event: '*', schema: 'public', table: 'review_rewards' }, (payload) => {
        if (payload.new?.status === 'awaiting_staff' && !isFirstLoad.current) ringBell();
        fetchReviewRequests();
      })
      .subscribe((status) => {
        console.log('[Realtime] channel status:', status);
        Promise.resolve(recovery.onStatus(status)).catch(error => console.warn('[Realtime] recovery failed:', error.message));
      });

    // ── Trạng thái quà: poll riêng 20s (nhẹ) cho icon ⏳/⚠️ cập nhật nhanh khi
    //    khách vừa quay — không phải chờ fetchTables 90s. lucky_spins không
    //    realtime được (đã siết quyền anon) nên đây là cách cập nhật gần tức thì. ──
    const luckyInterval = setInterval(() => {
      if (document.visibilityState === 'visible') fetchLuckyStatusRef.current?.();
    }, 20000);

    // Mobile browsers may suspend the socket while the screen is locked.
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      recovery.refresh().catch(error => console.warn('[Realtime] visibility refresh failed:', error.message));
    };
    document.addEventListener('visibilitychange', handleVisibility);

    // Mark first load complete after a short delay
    setTimeout(() => { isFirstLoad.current = false; }, 2000);

    // Keep occupied tables open until a staff payment/cancellation action.
    // A long meal must never be silently marked paid and removed from the POS.
    const takeawayCleanupInterval = setInterval(async () => {
      // ── Auto-cleanup đơn TAKEAWAY treo quá 6h ──
      // Tránh list "Xem đơn" bừa bộn vì admin quên bấm "Đã giao đi"
      const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      const takeawayTable = tables.find(t => t.table_type === 'takeaway');
      if (takeawayTable) {
        await supabase
          .from('orders')
          .update({ kitchen_completed: true, status: 'completed' })
          .eq('table_id', takeawayTable.id)
          .eq('kitchen_completed', false)
          .in('status', ['pending', 'preparing'])
          .lt('created_at', sixHoursAgo);
      }
    }, 60000); // Check every 60 seconds

    return () => {
      supabase.removeChannel(channel);
      clearInterval(takeawayCleanupInterval);
      recovery.dispose();
      clearInterval(luckyInterval);
      document.removeEventListener('visibilitychange', handleVisibility);
      refresh.dispose();
      if (realtimeRefreshRef.current === refresh) realtimeRefreshRef.current = null;
    };
  }, [fetchTables, scheduleRefetch]);

  // Quay lại tab / có mạng lại: menu cũ hơn 1 phút thì đọc lại (giá, món tắt, món mới từ trang Thực đơn).
  useEffect(() => watchMenuCache(applyMenu), [applyMenu]);

  async function addTable() {
    const num = parseInt(newTableNumber);
    if (!num || num <= 0) return;

    await supabase.from('tables').insert({ table_number: num });
    setNewTableNumber('');
    setShowAddModal(false);
    fetchTables();
  }

  async function deleteTable(id) {
    if (!confirm('Bạn có chắc muốn xoá bàn này?')) return;
    await supabase.from('tables').delete().eq('id', id);
    fetchTables([id]);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // completeTable — bước 1 khi đóng bill cho một nhóm bàn: đọc lại bill, chặn món chưa
  // giá / bill đổi số tiền. Chuyển khoản: mở camera (PaymentProof), ảnh màn hình CK (hoặc lý do
  // không chụp được) mới gửi lên máy chủ đóng bàn — settleTable. Tiền mặt: đóng bàn luôn,
  // không chụp (chủ quán bỏ bước chụp tiền 2026-10-27). extra: { given, onDone }.
  // ═══════════════════════════════════════════════════════════════════════════
  async function completeTable(tableObj, paymentMethod = 'cash', shouldHideStats = false, expectedAmount = null, accountId = null, extra = {}) {
    const table = typeof tableObj === 'object' ? tableObj : { id: tableObj, merged_with: null };
    const hostId = table.merged_with || table.id;

    // Nhóm bàn này đang xử lý dở → bỏ qua lượt gọi trùng.
    if (completingTablesRef.current.has(hostId)) return false;
    completingTablesRef.current.add(hostId);
    setPayingHostId(hostId);
    let settleNow = null;

    try {
      // Re-read the group and its items before marking anything paid. A stale
      // browser tab or failed table request must not drop a satellite bill.
      const snapshot = await getFreshPaymentSnapshot(table);
      if (!snapshot.bills.length || snapshot.total <= 0) {
        Swal.fire('Chưa thể thanh toán', 'Không đọc được bill đang mở. Vui lòng đồng bộ lại bàn.', 'error');
        return false;
      }
      if (expectedAmount != null && snapshot.total !== Number(expectedAmount)) {
        if (paymentMethod === 'cash') {
          setConfirmPayment({ table, totalAmount: snapshot.total, transactionCode: null });
        }
        Swal.fire('Bill đã thay đổi', `Tổng mới là ${formatPrice(snapshot.total)}. Vui lòng kiểm tra lại món và số tiền khách trả trước khi chốt.`, 'warning');
        return false;
      }
      // Chốt cuối cho TIỀN MẶT: tuyệt đối không cho qua khi còn món chưa thêm giá
      // (0đ, không phải món tặng). Chuyển khoản không chặn ở đây vì tiền có thể đã vào tài khoản.
      if (paymentMethod === 'cash') {
        if (snapshot.unpricedItems.length > 0) {
          promptFixUnpricedItems(snapshot.unpricedItems);
          return false;
        }
      }

      const proof = { table, paymentMethod, shouldHideStats, accountId, code: paymentMethod === 'transfer' ? transactionCode : null,
        snapshot, given: extra.given, onDone: extra.onDone,
        wantInvoice: extra.wantInvoice === true, invoiceBuyer: extra.invoiceBuyer || null };
      if (paymentMethod === 'cash') settleNow = proof;
      else setPayProof(proof);
    } catch (error) {
      console.error('[completeTable]', error);
      Swal.fire('Chưa thể thanh toán', error?.message || 'Không kiểm tra được đầy đủ bill. Vui lòng kiểm tra mạng rồi thử lại.', 'error');
      return false;
    } finally {
      completingTablesRef.current.delete(hostId);
      setPayingHostId(null);
    }
    // Tiền mặt: đóng bàn ngay, không cần ảnh.
    if (settleNow) await settleTable(settleNow, {});
    return true;
  }

  // Bước 2: đóng bàn trên máy chủ cùng ảnh (/api/admin/receipts table_pay) — máy chủ lưu ảnh,
  // gọi complete_table_payment_atomic (khoá nhóm bàn, kiểm tra lại bill + số tiền, lỗi thì
  // rollback hết) rồi gắn ảnh vào Sổ thu chi. Chuyển khoản không có ảnh thì phải có lý do;
  // tiền mặt gửi không ảnh.
  async function settleTable(proof, { blob, skipReason }) {
    const { table, paymentMethod, snapshot } = proof;
    const hostId = table.merged_with || table.id;
    if (completingTablesRef.current.has(hostId)) return;
    completingTablesRef.current.add(hostId);
    setPayingHostId(hostId);
    if (blob || skipReason) setPayProof({ ...proof, saving: true });
    try {
      const form = new FormData();
      form.set('action', 'table_pay');
      form.set('table_id', table.id);
      form.set('order_ids', snapshot.bills.map(o => o.id).join(','));
      form.set('amount', String(snapshot.total));
      form.set('method', paymentMethod);
      // Khách xuất HĐĐT → ép bill vào Thống kê (không ẩn/không purge), kể cả vượt hạn mức.
      if (proof.wantInvoice) form.set('force_stats', '1');
      if (paymentMethod === 'transfer') {
        form.set('account_id', proof.accountId || '');
        form.set('hide_stats', proof.shouldHideStats ? '1' : '0');
        if (proof.code) form.set('transaction_code', proof.code);
      }
      if (blob) form.set('image', blob, paymentMethod === 'cash' ? 'cash.jpg' : 'ck.jpg');
      else if (skipReason) form.set('skip_reason', skipReason);
      const response = await fetchWithTimeout('/api/admin/receipts', { method: 'POST', body: form, cache: 'no-store' });
      const result = await response.json().catch(() => ({}));
      if (response.status === 401) window.dispatchEvent(new Event('staff-session-expired'));
      if (response.status === 409) {
        if (paymentMethod === 'cash' && result.reason === 'amount_changed') {
          setConfirmPayment({ table, totalAmount: Number(result.total), transactionCode: null });
        }
        await fetchTables(snapshot.groupTableIds);
        if (result.reason === 'voucher_min_bill') Swal.fire('Voucher chưa đủ điều kiện', result.error, 'warning');
        else Swal.fire('Bill đã thay đổi', 'Có món hoặc trạng thái bill thay đổi lúc thanh toán. Vui lòng kiểm tra lại toàn bộ món và số tiền trước khi chốt.', 'warning');
        return;
      }
      if (!response.ok) throw new Error(result.error || 'Chưa đóng được bàn. Kiểm tra mạng rồi thử lại.');
      setShowBillPreview(false);
      setSelectedTable(null);
      fetchTables(snapshot.groupTableIds);
      proof.onDone?.();
      // Xuất hóa đơn điện tử theo yêu cầu khách (sau khi đã đóng bàn xong) — không chặn, mở modal hiện link.
      if (proof.wantInvoice) issueEinvoiceForOrders(snapshot.bills.map(o => o.id), proof.invoiceBuyer);
      if (blob && !result.photoSaved) Swal.fire('Đã đóng bàn', 'Bàn đã thanh toán xong nhưng chưa lưu được ảnh. Báo chủ quán thêm ảnh ở Sổ thu chi.', 'warning');
      else if (result.nextVoucher) {
        // Máy vừa tặng mã "hẹn lần sau" → nhân viên báo khách một câu.
        const v = result.nextVoucher;
        Swal.fire({ icon: 'success', title: '🎁 Đã tặng voucher lần sau',
          html: `Khách${v.name ? ` <b>${String(v.name).replace(/[<>&]/g, '')}</b>` : ''} được giảm <b>${v.valueText}</b> lần ghé tới.<br/>`
            + `Mã: <b style="letter-spacing:1px">${v.code}</b><br/><span style="color:#64748b;font-size:0.85em">Nhắc khách: lần sau đọc số điện thoại là dùng được.</span>`,
          confirmButtonText: 'OK' });
      }
    } catch (error) {
      console.error('[settleTable]', error);
      Swal.fire('Chưa thể thanh toán', error?.message || 'Không kiểm tra được đầy đủ bill. Vui lòng kiểm tra mạng rồi thử lại.', 'error');
    } finally {
      completingTablesRef.current.delete(hostId);
      setPayingHostId(null);
      setPayProof(null);
    }
  }

  // Lấy hoặc sinh mã Bill Code cố định cho đơn hàng
  // Món "chưa thêm giá" = unit_price <= 0 VÀ KHÔNG phải món tặng (is_gift=false).
  // Món tặng để giá 0 là hợp lệ nên bỏ qua. Trả về mảng chi tiết (kèm id để cập nhật).
  function collectUnpricedItems(bills) {
    const items = [];
    (bills || []).forEach(o => {
      // Bỏ qua order hệ thống "Gọi nhân viên" (BAO_BEP) — món của nó là placeholder 0đ, không phải món ăn
      if (o.customer_phone === 'BAO_BEP') return;
      (o.order_items || []).forEach(it => {
        // menu_item_id == null = món hệ thống (báo bếp...), không phải món tính tiền → bỏ qua
        if (!it.is_gift && it.menu_item_id != null && (Number(it.unit_price) || 0) <= 0) {
          items.push({
            orderItemId: it.id,
            orderId: o.id,
            name: it.menu_item?.name || it.item_name || 'Món chưa đặt tên',
            quantity: Number(it.quantity) || 1,
          });
        }
      });
    });
    return items;
  }

  // Nếu còn món chưa thêm giá → mở modal nhập giá cho từng món. Trả về true nếu CÓ (đã chặn).
  function promptFixUnpricedItems(items) {
    if (!items || items.length === 0) return false;
    setPriceFixModal({ items: items.map(it => ({ ...it, price: '' })) });
    return true;
  }

  // Gọi máy chủ xuất hóa đơn điện tử ngay cho các đơn vừa đóng bàn → mở modal hiện link PDF để nhân
  // viên tự copy gửi khách. Bàn đã đóng rồi: lỗi ở đây KHÔNG ảnh hưởng việc thanh toán.
  async function issueEinvoiceForOrders(orderIds, buyer) {
    const ids = (orderIds || []).filter(Boolean);
    if (ids.length === 0) return;
    setInvoiceResult({ loading: true, results: null, error: null, draft: false });
    try {
      const form = new FormData();
      form.set('action', 'einvoice_issue');
      form.set('order_ids', ids.join(','));
      form.set('buyer', JSON.stringify(buyer || {}));
      const response = await fetchWithTimeout('/api/admin/receipts', { method: 'POST', body: form, cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) window.dispatchEvent(new Event('staff-session-expired'));
      if (!response.ok) {
        setInvoiceResult({ loading: false, results: null, draft: false, error: data.error || 'Không xuất được hóa đơn.' });
        return;
      }
      setInvoiceResult({ loading: false, results: Array.isArray(data.results) ? data.results : [], draft: !!data.draft_mode, error: null });
    } catch (error) {
      console.error('[einvoice issue]', error);
      setInvoiceResult({ loading: false, results: null, draft: false, error: error?.message || 'Không gọi được máy chủ.' });
    }
  }

  // Khởi tạo form thông tin người mua (từ buyer đã lưu hoặc rỗng).
  function makeBuyerDraft(b) {
    return {
      type: b?.type === 'company' ? 'company' : 'personal',
      name: b?.name || '', legal_name: b?.legal_name || '', tax_code: b?.tax_code || '',
      address: b?.address || '', email: b?.email || '', phone: b?.phone || '',
    };
  }

  async function refreshOrderTotalFromItems(orderId) {
    const { data: rows, error: readError } = await supabase.from('order_items')
      .select('unit_price, quantity').eq('order_id', orderId);
    if (readError) throw readError;
    const total = (rows || []).reduce((sum, item) =>
      sum + Number(item.unit_price || 0) * Number(item.quantity || 0), 0);
    const { data: updated, error: writeError } = await supabase.from('orders')
      .update({ total_amount: total }).eq('id', orderId)
      .in('status', OPEN_BILL_STATUSES).select('id');
    if (writeError || !updated?.length) {
      throw writeError || new Error('Bill đã chốt hoặc huỷ trong lúc sửa món');
    }
    return total;
  }

  // Lưu giá đã nhập cho từng món 0đ, rồi cộng dồn lại total_amount của các bill liên quan.
  async function saveFixedPrices() {
    const rawItems = priceFixModal?.items || [];
    const parsed = rawItems.map(it => ({
      ...it,
      priceNum: Number(String(it.price).replace(/[^\d]/g, '')) || 0,
    }));
    if (parsed.some(p => p.priceNum <= 0)) {
      Swal.fire('Thiếu giá', 'Vui lòng nhập giá lớn hơn 0đ cho tất cả các món.', 'warning');
      return;
    }
    setPriceFixSaving(true);
    try {
      // 1. Cập nhật đơn giá từng món
      for (const p of parsed) {
        const { data: updated, error } = await supabase.from('order_items')
          .update({ unit_price: p.priceNum }).eq('id', p.orderItemId).select('id');
        if (error || !updated?.length) throw error || new Error('Món đã thay đổi hoặc không còn tồn tại');
      }
      // 2. Tính lại tổng tiền các bill bị ảnh hưởng (đọc lại từ DB để chắc chắn)
      const orderIds = [...new Set(parsed.map(p => p.orderId))];
      for (const oid of orderIds) {
        await refreshOrderTotalFromItems(oid);
      }
      setPriceFixModal(null);
      await fetchOrdersForBills(orderIds);
      Swal.fire({
        icon: 'success',
        title: '✅ Đã cập nhật giá',
        text: 'Đã cộng dồn tiền các món vào bill. Bạn có thể thanh toán.',
        timer: 2500, timerProgressBar: true, showConfirmButton: false,
        position: 'top-end', toast: true, background: '#16a34a', color: '#fff', iconColor: '#fff',
      });
    } catch (err) {
      console.error('[saveFixedPrices] error:', err);
      Swal.fire('Lỗi', 'Không lưu được giá. Vui lòng thử lại.', 'error');
    } finally {
      setPriceFixSaving(false);
    }
  }

  // Tự gộp mọi bill đang mở của nhóm bàn thành 1 bill TRƯỚC khi thanh toán, để một lần thu
  // = một bill (tiết kiệm lượt hóa đơn điện tử — mua theo số lượng). Gộp KHÔNG đổi tiền / quà /
  // giảm giá: các khoản này vốn đã tính theo cả nhóm bàn, gộp chỉ dồn dòng về một order.
  // Fallback an toàn: gộp lỗi vì bất kỳ lý do gì (vd phiếu in chưa xong → merge_bills_atomic chặn)
  // thì KHÔNG chặn thanh toán — vẫn trả bình thường nhiều bill như trước. Trả về true nếu đã gộp.
  async function tryMergeBillsForPayment(table, bills) {
    try {
      if (!bills || bills.length <= 1) return false;
      // bills đã được getFreshPaymentSnapshot sắp theo created_at tăng dần → bills[0] là bill gốc.
      const mainBill = bills[0];
      const allBillIds = bills.map(b => b.id);
      const otherIds = allBillIds.filter(id => id !== mainBill.id);
      const { error } = await supabase.rpc('merge_bills_atomic', {
        p_all_bill_ids: allBillIds,
        p_main_bill_id: mainBill.id,
        p_other_bill_ids: otherIds,
        p_new_total: 0,
        p_new_items: [],
      });
      if (error) {
        console.warn('[auto-merge khi thanh toán] bỏ qua gộp, thanh toán nhiều bill:', error.message);
        return false;
      }
      await fetchTables([table.id]);
      return true;
    } catch (e) {
      console.warn('[auto-merge khi thanh toán] lỗi, bỏ qua gộp:', e?.message);
      return false;
    }
  }

  // Điểm vào DUY NHẤT của thanh toán (cả 3 nút "Thanh toán" đều gọi hàm này): tự gộp bill trước,
  // rồi mở modal xác nhận (tiền mặt / chuyển khoản). Gộp trước khi sinh mã QR nên QR luôn khớp 1 bill.
  async function openPaymentConfirm(table) {
    if (!table) return;
    setTransactionCode(null);
    let snapshot = await getFreshPaymentSnapshot(table);
    if ((snapshot.bills?.length || 0) > 1) {
      const merged = await tryMergeBillsForPayment(table, snapshot.bills);
      if (merged) snapshot = await getFreshPaymentSnapshot(table);
    }
    if (promptFixUnpricedItems(snapshot.unpricedItems)) return;
    if (snapshot.total <= 0 || snapshot.bills.length === 0) {
      Swal.fire('Lỗi', 'Tổng tiền thanh toán đang là 0đ. Vui lòng tải lại bàn và kiểm tra món trước khi thanh toán.', 'error');
      return;
    }
    setConfirmPayment({ table, totalAmount: snapshot.total, transactionCode: null });
  }

  async function getFreshPaymentSnapshot(tableObj) {
    const table = typeof tableObj === 'object' ? tableObj : { id: tableObj, merged_with: null };

    // Resolve from live table rows, not the potentially stale selected card.
    // Never fall back to the host alone when this request fails.
    const { data: allTables, error: tablesError } = await supabase.from('tables').select('id, merged_with');
    if (tablesError || !allTables) throw tablesError || new Error('Không đọc được nhóm bàn');
    const currentTable = allTables.find(t => t.id === table.id);
    if (!currentTable) throw new Error('Không tìm thấy bàn cần thanh toán');
    const hostId = currentTable.merged_with || currentTable.id;
    const groupTableIds = [hostId, ...allTables.filter(t => t.merged_with === hostId && t.id !== hostId).map(t => t.id)];

    const { data, error } = await supabase
      .from('orders')
      .select('id, total_amount, customer_phone, order_items(id, quantity, unit_price, is_gift, menu_item_id, menu_item:menu_items(name))')
      .in('table_id', groupTableIds)
      .in('status', OPEN_BILL_STATUSES)
      .order('created_at', { ascending: true });

    if (error) throw error;

    const bills = data || [];
    return {
      hostId,
      groupTableIds,
      bills,
      unpricedItems: collectUnpricedItems(bills),
      orderIdsStr: bills.map(o => o.id).sort().join(','),
      // Tính THẲNG từ order_items vừa fetch — KHÔNG dùng cột total_amount cache
      // sẵn trên orders. Cột đó được ghi kiểu "đọc rồi ghi" không khoá ở nhiều
      // nơi (thêm/xoá món, áp ưu đãi...), nên có thể bị lệch THẤP hơn thực tế
      // nếu 2 thao tác đụng cùng lúc trên cùng order — số tiền yêu cầu chuyển
      // khoản QR/tiền mặt phải đúng 100% nên không được tin cột cache ở đây.
      // Chặn âm: nếu NV xoá hết món sau khi ưu đãi đã được duyệt, dòng giảm giá
      // còn lại sẽ làm tổng nhóm âm → QR mất số tiền, giao dịch ghi số âm.
      total: Math.max(0, bills.reduce((sum, o) =>
        sum + (o.order_items || []).reduce((s, i) => s + (Number(i.unit_price) || 0) * (Number(i.quantity) || 0), 0), 0)),
    };
  }

  async function cancelTableGroup(table) {
    try {
      const snapshot = await getFreshPaymentSnapshot(table);
      const { error: ordersError } = await supabase.from('orders')
        .update({ status: 'cancelled', payment_method: 'cancelled', ...cancelStamp() })
        .in('table_id', snapshot.groupTableIds)
        .in('status', OPEN_BILL_STATUSES);
      if (ordersError) throw ordersError;
      const remaining = await getFreshPaymentSnapshot(table);
      if (remaining.bills.length > 0) {
        Swal.fire('Bàn còn bill mới', 'Có món được gửi thêm lúc huỷ. Bàn vẫn mở để nhân viên kiểm tra.', 'warning');
        await fetchTables([...snapshot.groupTableIds, ...remaining.groupTableIds]);
        return false;
      }
      const { error: tablesError } = await supabase.from('tables')
        .update({ status: 'available', occupied_at: null, merged_with: null })
        .in('id', snapshot.groupTableIds);
      if (tablesError) throw tablesError;
      fetchTables(snapshot.groupTableIds);
      return true;
    } catch (error) {
      console.error('[cancelTableGroup]', error);
      Swal.fire('Chưa huỷ được bàn', 'Không đọc hoặc lưu được đầy đủ nhóm bàn. Vui lòng kiểm tra mạng và đồng bộ lại.', 'error');
      return false;
    }
  }

  async function cancelSingleBill(orderId) {
    const { data, error } = await supabase.from('orders')
      .update({ status: 'cancelled', payment_method: 'cancelled', ...cancelStamp() })
      .eq('id', orderId)
      .in('status', OPEN_BILL_STATUSES)
      .select('id, table_id');
    if (error || !data?.length) {
      Swal.fire('Chưa huỷ được bill', error?.message || 'Bill đã đổi trạng thái. Vui lòng đồng bộ lại.', 'error');
      return false;
    }
    // Keep the source table occupied. Releasing it here can hide another open
    // bill in the merged group, including one that reached the kitchen just now.
    await fetchTables(data[0].table_id ? [data[0].table_id] : null);
    return true;
  }

  // Bàn cũ hết bill sau khi chuyển → trả về trống. Đọc lại từ server, không
  // tin snapshot trên máy (có thể chưa thấy món khách vừa gửi), và kiểm lại
  // sau khi giải phóng: có bill mới chen vào thì mở lại bàn như cũ.
  async function releaseTableGroupIfEmpty(tableId, keepTableId) {
    try {
      const { data: table, error: tableError } = await supabase.from('tables')
        .select('id, merged_with, table_type').eq('id', tableId).maybeSingle();
      if (tableError || !table || table.table_type === 'takeaway') return;
      const hostId = table.merged_with || table.id;
      const { data: group, error: groupError } = await supabase.from('tables')
        .select('id, status, occupied_at, merged_with').or(`id.eq.${hostId},merged_with.eq.${hostId}`);
      if (groupError || !group?.length) return;
      const groupIds = group.map(t => t.id);
      if (groupIds.includes(keepTableId)) return;
      // Bill "Gọi nhân viên" (BAO_BEP, 0đ, ẩn khỏi thẻ bàn) không giữ bàn: chỉ còn nó thì bàn trống.
      const hasOpenBill = async () => {
        const { data, error } = await supabase.from('orders')
          .select('id, customer_phone').in('table_id', groupIds).in('status', OPEN_BILL_STATUSES);
        return !!error || (data || []).some(o => o.customer_phone !== 'BAO_BEP');
      };
      if (await hasOpenBill()) return;
      const { error: releaseError } = await supabase.from('tables')
        .update({ status: 'available', occupied_at: null, merged_with: null })
        .in('id', groupIds).eq('status', 'occupied');
      if (releaseError) return;
      if (!(await hasOpenBill())) return;
      await Promise.all(group.filter(t => t.status === 'occupied').map(t => supabase.from('tables')
        .update({ status: 'occupied', occupied_at: t.occupied_at, merged_with: t.merged_with }).eq('id', t.id)));
    } catch (e) {
      console.error('[releaseTableGroupIfEmpty]', e);
    }
  }

  async function moveBillsToTable(orderIds, targetTable) {
    const sourceTableIds = getCachedOrderTableIds(ordersStateRef.current, orderIds);
    if (targetTable.status === 'available') {
      // Bàn trống nhận khách chuyển sang: giữ mốc ngồi của khách ở bàn cũ, để
      // lượt quay vòng xoay của khách vẫn thuộc "phiên đang ngồi" ở bàn mới.
      const sourceSeatedAt = (tablesStateRef.current || [])
        .filter(t => sourceTableIds?.includes(t.id))
        .map(t => t.occupied_at).filter(Boolean).sort()[0];
      const { data: occupiedTarget, error: occupyError } = await supabase.from('tables')
        .update({ status: 'occupied', occupied_at: sourceSeatedAt || new Date().toISOString() })
        .eq('id', targetTable.id)
        .eq('status', 'available')
        .select('id');
      if (occupyError || !occupiedTarget?.length) {
        Swal.fire('Chưa chuyển được bill', 'Không giữ được bàn đích. Vui lòng kiểm tra mạng.', 'error');
        return false;
      }
    }
    const { data, error } = await supabase.from('orders')
      .update({ table_id: targetTable.id })
      .in('id', orderIds)
      .in('status', OPEN_BILL_STATUSES)
      .select('id');
    if (error || !data?.length) {
      Swal.fire('Chưa chuyển được bill', error?.message || 'Bill đã đổi trạng thái. Vui lòng đồng bộ lại.', 'error');
      return false;
    }
    // Lượt quay vòng xoay gắn theo bàn, không theo bill → dời sang bàn mới.
    let luckyMoved = true;
    try {
      for (const moved of data) {
        const res = await fetch('/api/admin/lucky-move-table', {
          method: 'POST', headers: staffApiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ orderId: moved.id, sourceTableIds: sourceTableIds || [], targetTableId: targetTable.id }),
        });
        const result = await res.json().catch(() => ({}));
        if (!result.ok) throw new Error(result.message || `HTTP ${res.status}`);
      }
    } catch (e) {
      console.error('[moveBillsToTable] lucky spins', e);
      luckyMoved = false;
    }
    luckyStatusLastRef.current = 0;
    for (const sourceId of sourceTableIds || []) await releaseTableGroupIfEmpty(sourceId, targetTable.id);
    await fetchTables(sourceTableIds ? [...sourceTableIds, targetTable.id] : null);
    if (!luckyMoved) {
      // false chỉ để nơi gọi không đè cảnh báo bằng toast "Thành công".
      Swal.fire('Đã chuyển bill', 'Nhưng chưa dời được lượt quay vòng xoay sang bàn mới. Kiểm tra mục Vòng xoay của bàn cũ.', 'warning');
      return false;
    }
    return true;
  }

  // Chuyển bàn: bàn có nhiều bill (nhiều người gọi riêng) thì cho tích chọn
  // bill nào đi cùng — mặc định chỉ bill đang bấm, có "Chọn tất cả".
  async function openMoveBillsDialog(order) {
    const otherTables = tables.filter(t => t.id !== selectedTable.id && t.table_type !== 'takeaway');
    if (otherTables.length === 0) { Swal.fire('Lỗi', 'Không có bàn khác để chuyển!', 'error'); return; }
    const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const bills = getSelectedTableOrders().filter(o => OPEN_BILL_STATUSES.includes(o.status));
    const tableOptions = otherTables.map(t =>
      `<option value="${esc(t.id)}">Bàn ${esc(t.table_number)} ${t.status === 'occupied' ? '(Có khách)' : '(Trống)'}</option>`).join('');
    const billRows = bills.length > 1 ? `
      <div style="text-align:left;margin-top:12px;font-size:0.9rem">
        <label style="display:flex;gap:8px;align-items:center;font-weight:700;padding:6px 0;border-bottom:1px solid #e5e7eb">
          <input type="checkbox" id="move-all"> Chọn tất cả (${bills.length} bill)
        </label>
        ${bills.map((b, i) => {
          const total = (b.order_items || []).reduce((sum, it) => sum + (Number(it.unit_price) || 0) * (Number(it.quantity) || 0), 0);
          return `<label style="display:flex;gap:8px;align-items:center;padding:6px 0">
            <input type="checkbox" class="move-bill" value="${esc(b.id)}" ${b.id === order.id ? 'checked' : ''}>
            <span>#${i + 1} ${esc(b.customer_name || 'Khách')} · <b>${total.toLocaleString('vi-VN')}đ</b></span>
          </label>`;
        }).join('')}
      </div>` : '';
    const { value: picked } = await Swal.fire({
      title: 'Chuyển bàn',
      html: `<select id="move-target" class="swal2-select" style="width:100%;margin:0">
          <option value="">Chọn bàn muốn chuyển đến...</option>${tableOptions}</select>${billRows}`,
      showCancelButton: true, confirmButtonText: 'Chuyển', cancelButtonText: 'Huỷ',
      confirmButtonColor: '#2563eb', cancelButtonColor: '#6b7280', reverseButtons: true,
      didOpen: (popup) => {
        const all = popup.querySelector('#move-all');
        const boxes = [...popup.querySelectorAll('.move-bill')];
        if (!all) return;
        const sync = () => { all.checked = boxes.every(b => b.checked); };
        sync();
        all.addEventListener('change', () => boxes.forEach(b => { b.checked = all.checked; }));
        boxes.forEach(b => b.addEventListener('change', sync));
      },
      preConfirm: () => {
        const popup = Swal.getPopup();
        const targetTableId = popup.querySelector('#move-target').value;
        const orderIds = bills.length > 1
          ? [...popup.querySelectorAll('.move-bill:checked')].map(b => b.value)
          : [order.id];
        if (!targetTableId) { Swal.showValidationMessage('Vui lòng chọn bàn!'); return false; }
        if (orderIds.length === 0) { Swal.showValidationMessage('Chọn ít nhất 1 bill để chuyển!'); return false; }
        return { targetTableId, orderIds };
      },
    });
    if (!picked) return;
    const targetTable = otherTables.find(t => t.id === picked.targetTableId);
    if (!targetTable || !(await moveBillsToTable(picked.orderIds, targetTable))) return;
    Swal.fire({ title: 'Thành công', text: picked.orderIds.length > 1 ? `Đã chuyển ${picked.orderIds.length} bill!` : 'Đã chuyển bill!',
      icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
  }

  async function getOrGenerateBillCode(hostId, total, finalAccId = null, freshBills = null) {
    const tableBills = freshBills || orders[hostId] || [];
    if (tableBills.length === 0) return null;
    
    // Sort to keep the string identical for the same set of orders
    const orderIdsStr = [...tableBills].map(o => o.id).sort().join(',');

    // Check if there is already a pending transaction for exactly these orders
    let existingQuery = supabase
      .from('payment_transactions')
      .select('transaction_code, total_amount')
      .eq('order_ids', orderIdsStr)
      .eq('status', 'pending');
    existingQuery = finalAccId ? existingQuery.eq('account_id', finalAccId) : existingQuery.is('account_id', null);
    const { data: existingTx, error: existingError } = await existingQuery
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existingError) throw existingError;

    if (existingTx && existingTx.transaction_code && Number(existingTx.total_amount) === Number(total)) {
      return existingTx.transaction_code;
    }

    // A QR already shown to a guest may be paid at its old amount. Preserve
    // that transaction for reconciliation and issue a new code for the new bill.

    // Nếu chưa có, sinh mã mới
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let code = '';
    for (let i = 0; i < 8; i++) code += chars[Math.floor(Math.random() * chars.length)];

    const { error: insertError } = await supabase.from('payment_transactions').insert({
      transaction_code: code,
      order_ids: orderIdsStr,
      account_id: finalAccId,
      total_amount: total,
      status: 'pending'
    });
    if (insertError) throw insertError;

    return code;
  }

  // Thẻ chính = thẻ hiển thị (is_visible) đầu tiên theo sort_order — tài khoản vào Thống kê.
  async function fetchPrimaryVisibleAccount() {
    const { data, error } = await supabase.from('bank_accounts').select('*')
      .eq('is_visible', true).eq('is_active', true)
      .order('sort_order', { ascending: true }).limit(1);
    if (error) throw error;
    return (data && data[0]) || null;
  }

  // Khi tick/bỏ tick Xuất HĐĐT lúc đang mở QR chuyển khoản: đổi QR sang thẻ chính (forced=true)
  // hoặc khôi phục QR gốc (forced=false). Nhớ QR gốc 1 lần trong qrOriginalRef.
  async function applyInvoiceQrAccount(forced) {
    if (!paymentModal || paymentModal.mode !== 'transfer' || !qrAccount) return;
    const table = paymentModal.table;
    const total = paymentModal.total;
    const hostId = table.merged_with || table.id;
    try {
      if (forced) {
        if (qrInvoiceForced) return;
        const primary = await fetchPrimaryVisibleAccount();
        if (!primary) { Swal.fire('Thiếu thẻ chính', 'Chưa có thẻ hiển thị (is_visible) để xuất hóa đơn. Báo chủ quán.', 'warning'); return; }
        if (!qrOriginalRef.current) qrOriginalRef.current = { account: qrAccount, code: transactionCode };
        const code = await getOrGenerateBillCode(hostId, total, primary.id);
        setQrAccount({ ...primary, overLimit: false, shouldHideStats: false });
        if (code) setTransactionCode(code);
        setQrInvoiceForced(true);
      } else {
        if (!qrInvoiceForced) return;
        const orig = qrOriginalRef.current;
        if (orig) { setQrAccount(orig.account); setTransactionCode(orig.code || null); }
        qrOriginalRef.current = null;
        setQrInvoiceForced(false);
      }
    } catch (e) {
      console.error('[applyInvoiceQrAccount]', e);
      Swal.fire('Chưa đổi được QR', 'Không lấy được thẻ chính để xuất hóa đơn. Kiểm tra mạng rồi thử lại.', 'error');
    }
  }

  // ── Smart bank account rotation (strict: no buffer) ──
  async function openPaymentModal(table, total) {
    setTransactionCode(null);
    setPaymentModal({ table, total, mode: 'transfer' });
    setQrAccount(null);
    setQrLoading(true);
    setShowTransfer(true);
    setPaymentCountdown(300);

    try {
      const snapshot = await getFreshPaymentSnapshot(table);
      if (snapshot.unpricedItems.length > 0) {
        setPaymentModal(null);
        setConfirmPayment(null);
        promptFixUnpricedItems(snapshot.unpricedItems);
        return;
      }
      if (snapshot.total <= 0 || snapshot.bills.length === 0) {
        setPaymentModal(null);
        setConfirmPayment(null);
        Swal.fire('Lỗi', 'Tổng tiền thanh toán đang là 0đ. Vui lòng tải lại bàn và kiểm tra món trước khi tạo QR.', 'error');
        return;
      }

      setPaymentModal({ table, total: snapshot.total, mode: 'transfer' });

      const { account, overLimit, shouldHideStats } = await prepareTableStatsPayment(snapshot);
      const finalAcc = account ? { ...account, overLimit, shouldHideStats } : null;
      const code = await getOrGenerateBillCode(snapshot.hostId, snapshot.total, finalAcc?.id || null, snapshot.bills);
      // Nhớ QR gốc (thẻ theo quota) để khôi phục khi bỏ tick HĐĐT.
      qrOriginalRef.current = finalAcc ? { account: finalAcc, code } : null;

      // Đã tick xuất HĐĐT + có người mua → ép QR sang thẻ chính ngay (vào Thống kê).
      if (wantInvoice && invoiceBuyer) {
        const primary = await fetchPrimaryVisibleAccount().catch(() => null);
        if (primary) {
          const pCode = await getOrGenerateBillCode(snapshot.hostId, snapshot.total, primary.id, snapshot.bills);
          setQrAccount({ ...primary, overLimit: false, shouldHideStats: false });
          if (pCode) setTransactionCode(pCode);
          setQrInvoiceForced(true);
        } else {
          setQrAccount(finalAcc);
          if (code) setTransactionCode(code);
          setQrInvoiceForced(false);
        }
      } else {
        setQrAccount(finalAcc);
        if (code) setTransactionCode(code);
        setQrInvoiceForced(false);
      }
    } catch (error) {
      console.error('[openPaymentModal]', error);
      setPaymentModal(null);
      setQrAccount(null);
      setShowTransfer(false);
      Swal.fire('Chưa thể tạo QR', 'Không đọc được đầy đủ bill. Vui lòng kiểm tra mạng rồi thử lại.', 'error');
    } finally {
      setQrLoading(false);
    }
  }

  async function recordBankPayment(accountId, amount) {
    const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    // Upsert daily total (add to existing)
    const { data: existing } = await supabase
      .from('bank_daily_totals')
      .select('id, total_amount')
      .eq('account_id', accountId)
      .eq('date', today)
      .maybeSingle();

    if (existing) {
      await supabase
        .from('bank_daily_totals')
        .update({ total_amount: existing.total_amount + amount })
        .eq('id', existing.id);
    } else {
      await supabase
        .from('bank_daily_totals')
        .insert({ account_id: accountId, date: today, total_amount: amount });
    }
  }

  function downloadQR(table) {
    const svg = document.getElementById(`qr-${table.id}`);
    if (!svg) return;

    const svgData = new XMLSerializer().serializeToString(svg);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const img = new Image();

    img.onload = () => {
      canvas.width = img.width;
      canvas.height = img.height;
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0);

      const link = document.createElement('a');
      link.download = `QR-Ban-${table.table_number}.png`;
      link.href = canvas.toDataURL('image/png');
      link.click();
    };

    img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgData)));
  }

  async function removeItemFromOrder(orderId, itemId, itemName) {
    setConfirmDelete({ orderId, itemId, itemName });
  }

  // Sync khuyến mãi trên TOÀN BỘ đơn của bàn (không chỉ 1 order)
  // ══════════════════════════════════════════════════════════
  //  ƯU ĐÃI ĐÁNH GIÁ GOOGLE MAPS — nhân viên duyệt
  // ══════════════════════════════════════════════════════════
  const fetchReviewRequests = useCallback(async () => {
    const { data, error } = await supabase
      .from('review_rewards')
      .select('*')
      .eq('status', 'awaiting_staff')
      .gte('created_at', shopDayStartISO()) // ngày bán hàng từ 05:00: yêu cầu lúc 23:50 vẫn còn sau 00:00
      .order('requested_at', { ascending: true });
    if (error) {
      // Chưa chạy migration thì im lặng bỏ qua, không làm hỏng màn hình bàn
      if (error.code !== '42P01') console.error('[fetchReviewRequests]', error.message);
      return;
    }
    setReviewRequests(data || []);
  }, []);

  // ── Giỏ khách chưa gửi: realtime kênh riêng (bảng chưa cài cũng không làm hỏng kênh chính),
  //    hỏi lại mỗi 30 giây cho chắc, đồng hồ 10 giây để số phút và lúc chớp vàng + chuông đúng giờ. ──
  const fetchCustomerCarts = useCallback(async () => {
    const { data, error } = await supabase.rpc('get_customer_carts');
    if (error) {
      if (!['PGRST202', '42883', '42P01'].includes(error.code)) console.warn('[customerCarts]', error.message);
      return;
    }
    const now = Date.now();
    setCustomerCarts(customerCartsFromServer(data, now));
    setCartClock(now);
  }, []);
  useEffect(() => {
    let timer = null;
    const refetch = () => { clearTimeout(timer); timer = setTimeout(fetchCustomerCarts, 400); };
    fetchCustomerCarts();
    const channel = supabase
      .channel(`customer-carts-${Date.now()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'customer_cart_drafts' }, refetch)
      .subscribe();
    const poll = setInterval(() => { if (document.visibilityState === 'visible') fetchCustomerCarts(); }, 30000);
    const onVisible = () => { if (document.visibilityState === 'visible') fetchCustomerCarts(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
      supabase.removeChannel(channel);
    };
  }, [fetchCustomerCarts]);
  useEffect(() => {
    if (customerCarts.length === 0) return undefined;
    const tick = setInterval(() => setCartClock(Date.now()), 10000);
    return () => clearInterval(tick);
  }, [customerCarts.length]);
  const cartsByTable = useMemo(() => customerCartsByTable(customerCarts, cartClock), [customerCarts, cartClock]);

  // Chuông khi bàn bắt đầu chớp vàng (dùng lại chuông đơn mới ringBell): kêu ngay, nhắc lại mỗi 2 phút,
  // tối đa 5 lần; nhân viên mở bàn đó xem thì thôi kêu (createCartBell). Trình duyệt chưa cho phát tiếng
  // (chưa ai chạm trang từ lúc mở) → ô bàn ghi "🔇 Chạm để bật chuông", chạm xong kêu liền.
  useEffect(() => {
    const forgotIds = Object.keys(cartsByTable).filter(id => cartsByTable[id].forgot);
    const ready = forgotIds.length ? bellAudioReady() : false;
    const { ring, blocked } = cartBellRef.current.check(forgotIds, Date.now(), { canRing: ready === true });
    setCartBellBlocked(blocked && ready === false);
    if (ring.length) ringBell();
  }, [cartsByTable]);
  useEffect(() => {
    const unlock = () => {
      const opened = unlockBellAudio();
      // Tiếng vừa mở → tính lại ngay (bàn đang chờ thì kêu, ẩn chữ "chạm để bật chuông").
      if (opened) opened.then(() => setCartClock(Date.now())).catch(() => {});
    };
    const events = ['touchend', 'click', 'keydown'];
    events.forEach(ev => document.addEventListener(ev, unlock, true));
    return () => events.forEach(ev => document.removeEventListener(ev, unlock, true));
  }, []);
  // Nhân viên mở bàn → bàn đó thôi kêu chuông (vẫn chớp tới khi khách gửi món / giỏ trống / bấm Tắt).
  const quietCartBell = (tableId) => cartBellRef.current?.quiet(tableId);
  // Bấm 🛒 trên ô bàn / chip thanh nav → xem giỏ khách (đã xem thì thôi kêu chuông bàn đó, vẫn chớp).
  const openCartView = (table) => { quietCartBell(table.id); fetchCustomerCarts(); setCartViewTableId(table.id); };

  // Nhân viên đã nhắc khách (hoặc đã gọi món giúp) → tắt báo của bàn; khách sửa giỏ thì báo lại.
  async function dismissCustomerCart(table) {
    setCustomerCarts(prev => prev.filter(c => c.tableId !== table.id));
    const { error } = await supabase.rpc('dismiss_customer_carts', { p_table_id: table.id });
    if (error) {
      fetchCustomerCarts();
      Swal.fire({ title: 'Chưa tắt được báo', text: error.message, icon: 'error', toast: true, position: 'top-end', showConfirmButton: false, timer: 3000 });
      return;
    }
    Swal.fire({ title: `Đã tắt báo B${table.table_number}`, text: 'Khách sửa giỏ thì sẽ báo lại.', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 2500 });
  }

  // Cấu hình KM "mua N tặng 1" + danh sách món tặng — tải 1 lần lúc vào trang,
  // để tính "bàn đã đủ điều kiện nhận quà chưa" ngay trên lưới bàn.
  const fetchPromoAndGifts = useCallback(async () => {
    const { data: settings } = await supabase.from('settings')
      .select('key, value').in('key', ['promotion_enabled', 'promotion_threshold']);
    if (settings) {
      const map = Object.fromEntries(settings.map(r => [r.key, r.value]));
      setPromoConfig({
        enabled: map.promotion_enabled === 'true',
        threshold: parseInt(map.promotion_threshold) || 8,
      });
    }
    const { data: gifts } = await supabase.from('menu_items')
      .select('id, name, price, image_url, options, hidden_until')
      .eq('is_gift_item', true).eq('is_available', true);
    const now = new Date();
    setGiftItems((gifts || []).filter(g => !g.hidden_until || new Date(g.hidden_until) < now));
  }, []);

  // Dữ liệu cho tab "Quà hôm nay": (1) món đã tặng hôm nay + số lượng,
  // (2) TẤT CẢ món tặng (is_gift_item) kèm trạng thái bật/tắt.
  const fetchGiftsToday = useCallback(async () => {
    setGiftsTodayLoading(true);
    try {
      const vnDayKey = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
      const startVN = new Date(`${vnDayKey}T00:00:00.000+07:00`).toISOString();
      const [givenRes, itemsRes] = await Promise.all([
        supabase.from('order_items')
          .select('quantity, item_name, menu_item:menu_items(name)')
          .eq('is_gift', true).gte('created_at', startVN),
        // TẤT CẢ món trong thực đơn — để admin bật/tắt món tặng ngay tại đây,
        // khỏi vào trang Thực đơn. Kèm is_gift_item (đang là quà chưa) + is_available
        // (món có đang bán không). Công tắc chỉ đổi is_gift_item, KHÔNG đụng is_available.
        supabase.from('menu_items')
          .select('id, name, is_gift_item, is_available').order('name'),
      ]);
      const givenMap = {};
      (givenRes.data || []).forEach(oi => {
        const name = oi.menu_item?.name || oi.item_name || 'Quà khác';
        givenMap[name] = (givenMap[name] || 0) + (Number(oi.quantity) || 1);
      });
      const given = Object.entries(givenMap).map(([name, qty]) => ({ name, qty })).sort((a, b) => b.qty - a.qty);
      // grp phân nhóm lúc TẢI (không đổi khi gạt, để món không nhảy chỗ giữa chừng;
      // gạt xong bấm Lưu thì tải lại → phân nhóm lại):
      //   'on'    = đang là quà + món đang bán  → nhóm trên
      //   'onOff' = đang là quà nhưng món tắt trên menu → nhóm giữa
      //   'off'   = chưa là quà → nhóm dưới (thu vào mũi tên)
      const items = (itemsRes.data || []).map(m => {
        const isGift = !!m.is_gift_item, dishOff = !m.is_available;
        return { id: m.id, name: m.name, on: isGift, dishOff, grp: !isGift ? 'off' : dishOff ? 'onOff' : 'on' };
      });
      setGiftsTodayData({ given, items });
    } catch (e) {
      console.error('[fetchGiftsToday]', e);
      setGiftsTodayData({ given: [], items: [] });
    } finally {
      setGiftsTodayLoading(false);
    }
  }, []);

  // Gạt bật/tắt tư cách MÓN TẶNG — CHỈ ĐỔI HIỂN THỊ, gộp vào giftPending, CHƯA
  // ghi DB. Phải bấm "Lưu" mới đẩy lên. (is_gift_item = "🎁 Là món tặng", KHÔNG
  // đụng is_available nên món ăn vẫn bán bình thường.)
  function stageGiftToggle(id, turnOn) {
    setGiftPending(p => ({ ...p, [id]: turnOn }));
    setGiftsTodayData(prev => prev
      ? { ...prev, items: prev.items.map(it => (it.id === id ? { ...it, on: turnOn } : it)) }
      : prev);
  }

  // Bấm LƯU: ghi 1 lần tất cả thay đổi is_gift_item, rồi cập nhật NGAY cho web
  // admin (refetch danh sách quà). Web khách nạp lại danh sách quà mỗi lần mở
  // vòng xoay nên cũng nhận ngay lần tương tác kế tiếp.
  async function saveGiftChanges() {
    const changes = Object.entries(giftPending);
    if (changes.length === 0 || giftSaving) return;
    setGiftSaving(true);
    try {
      const results = await Promise.all(changes.map(([id, on]) =>
        supabase.from('menu_items').update({ is_gift_item: on }).eq('id', id)));
      const failed = results.find(r => r.error);
      if (failed) { Swal.fire({ icon: 'error', title: 'Lưu chưa xong', text: failed.error.message }); return; }
      setGiftPending({});
      await fetchGiftsToday();
      fetchPromoAndGifts(); // cập nhật badge quà trên thẻ bàn cho admin ngay
      Swal.fire({ icon: 'success', title: 'Đã lưu!', toast: true, position: 'top-end', showConfirmButton: false, timer: 1500 });
    } catch (e) {
      Swal.fire({ icon: 'error', title: 'Lỗi', text: 'Không lưu được, thử lại giúp ạ.' });
    } finally {
      setGiftSaving(false);
    }
  }

  // Sau khi lưu ở khung Tắt / bật món: đọc lại thực đơn (cập nhật cache admin + danh sách thêm món)
  // và danh sách quà (món tắt thì không còn là quà chọn được).
  async function refreshMenuAfterToggle() {
    fetchPromoAndGifts();
    try {
      applyMenu(await fetchMenuFromServer());
    } catch (e) {
      console.error('[refreshMenuAfterToggle]', e);
    }
  }

  // Toàn bộ table id của nhóm gộp (host + satellites)
  function groupTableIds(hostId) {
    return [hostId, ...tables.filter(t => t.merged_with === hostId).map(t => t.id)];
  }

  // Bill CHƯA THU của nhóm bàn để tính ưu đãi đánh giá: bill mở luôn tính, dù gọi trước 00:00
  // (bàn ngồi qua nửa đêm). Bàn mang về (bill giao xong vẫn 'completed') chỉ tính bill từ 05:00 hôm nay.
  function reviewBillsQuery(hostId, columns) {
    let query = supabase.from('orders').select(columns)
      .in('table_id', groupTableIds(hostId))
      .in('status', ['pending', 'preparing', 'completed']);
    if (tables.find(t => t.id === hostId)?.table_type === 'takeaway') query = query.gte('created_at', shopDayStartISO());
    return query;
  }

  async function openReviewModal(reward) {
    setReviewModal(reward);
    setReviewPreview(null);
    const cfg = await fetchChannelConfig(supabase, reward.channel);
    const { data } = await reviewBillsQuery(reward.host_table_id, 'id, customer_phone, order_items(unit_price, quantity)');
    const total = sumOrderItems((data || []).filter(o => o.customer_phone !== 'BAO_BEP'));
    setReviewPreview({ total, discount: calcReviewDiscount(total, cfg), percent: cfg.percent, cfg });
  }

  async function approveReviewReward(reward) {
    setReviewBusy(true);
    try {
      const cfg = await fetchChannelConfig(supabase, reward.channel);

      const { data: groupOrders } = await reviewBillsQuery(reward.host_table_id,
        'id, customer_phone, created_at, order_items(unit_price, quantity)')
        .order('created_at', { ascending: true });

      const bills = (groupOrders || []).filter(o => o.customer_phone !== 'BAO_BEP');
      if (bills.length === 0) {
        Swal.fire({ icon: 'warning', title: 'Bàn chưa có bill', text: 'Không có hoá đơn nào để giảm giá.' });
        setReviewBusy(false);
        return;
      }

      const total = sumOrderItems(bills);
      const discount = calcReviewDiscount(total, cfg);
      if (discount <= 0) {
        Swal.fire({ icon: 'warning', title: 'Không tính được mức giảm', text: 'Kiểm tra lại % giảm trong Cài đặt hoặc tổng bill của bàn.' });
        setReviewBusy(false);
        return;
      }

      // Chốt trạng thái TRƯỚC khi chèn dòng giảm giá — unique index trong DB
      // sẽ chặn nếu bàn này đã được duyệt hôm nay (2 máy bấm cùng lúc).
      const { data: locked, error: lockErr } = await supabase
        .from('review_rewards')
        .update({
          status: 'approved',
          bill_total: total,
          discount_percent: cfg.percent,
          discount_amount: discount,
          approved_by: currentStaff?.full_name || null,
          decided_at: new Date().toISOString(),
        })
        .eq('id', reward.id)
        .eq('status', 'awaiting_staff')
        .select()
        .maybeSingle();

      if (lockErr || !locked) {
        Swal.fire({
          icon: 'info', title: 'Không duyệt được',
          text: lockErr?.code === '23505'
            ? `Bàn này đã được duyệt ưu đãi "${cfg.name}" hôm nay rồi.`
            : 'Yêu cầu đã được xử lý ở máy khác.',
        });
        await fetchReviewRequests();
        setReviewModal(null);
        setReviewBusy(false);
        return;
      }

      // Chèn dòng giảm giá (giá âm) vào bill cũ nhất của nhóm
      const targetOrderId = bills[0].id;
      const { data: item, error: itemErr } = await supabase
        .from('order_items')
        .insert({
          order_id: targetOrderId,
          menu_item_id: null,
          item_name: cfg.discountLabel,
          quantity: 1,
          unit_price: -discount,
          is_gift: false,
          ...(currentStaff ? { added_by_id: currentStaff.id, added_by_name: currentStaff.full_name } : {}),
        })
        .select()
        .maybeSingle();

      if (itemErr || !item) {
        // Trả lại trạng thái để không "duyệt rồi mà không trừ tiền"
        await supabase.from('review_rewards')
          .update({ status: 'awaiting_staff', decided_at: null, approved_by: null })
          .eq('id', reward.id);
        Swal.fire({ icon: 'error', title: 'Chưa trừ được tiền', text: itemErr?.message || 'Vui lòng thử lại.' });
        setReviewBusy(false);
        return;
      }

      // Tính lại tổng của bill vừa chèn — đọc từ DB cho chắc
      await refreshOrderTotalFromItems(targetOrderId);

      const { error: receiptError } = await supabase.from('review_rewards')
        .update({ applied_order_id: targetOrderId, applied_item_id: item.id })
        .eq('id', reward.id);
      if (receiptError) throw receiptError;

      setReviewModal(null);
      await fetchReviewRequests();
      fetchOrdersForBills([targetOrderId]);

      Swal.fire({
        icon: 'success', title: 'Đã duyệt',
        text: `Đã giảm ${discount.toLocaleString('vi-VN')}đ vào bill của bàn.`,
        timer: 2200, showConfirmButton: false, toast: true, position: 'top-end',
      });
    } catch (err) {
      console.error('[approveReviewReward]', err);
      Swal.fire({ icon: 'error', title: 'Lỗi', text: err.message || 'Không duyệt được yêu cầu.' });
    }
    setReviewBusy(false);
  }

  async function rejectReviewReward(reward) {
    const { value: reason, isConfirmed } = await Swal.fire({
      title: 'Từ chối yêu cầu?',
      input: 'text',
      inputPlaceholder: 'Lý do (khách sẽ thấy) — có thể bỏ trống',
      showCancelButton: true,
      confirmButtonText: 'Từ chối',
      cancelButtonText: 'Huỷ',
      confirmButtonColor: '#dc2626',
    });
    if (!isConfirmed) return;

    setReviewBusy(true);
    await supabase.from('review_rewards').update({
      status: 'rejected',
      reject_reason: (reason || '').trim() || 'Nhân viên chưa xác nhận được lượt đánh giá.',
      approved_by: currentStaff?.full_name || null,
      decided_at: new Date().toISOString(),
    }).eq('id', reward.id).eq('status', 'awaiting_staff');
    setReviewBusy(false);
    setReviewModal(null);
    await fetchReviewRequests();
  }

  async function syncTablePromotions(tableId) {
    try {
      const { data: settings } = await supabase.from('settings').select('key, value').in('key', ['promotion_enabled', 'promotion_threshold']);
      const promoConfig = { enabled: false, threshold: 8 };
      if (settings) {
        const map = Object.fromEntries(settings.map(r => [r.key, r.value]));
        promoConfig.enabled = map.promotion_enabled === 'true';
        promoConfig.threshold = parseInt(map.promotion_threshold) || 8;
      }
      if (!promoConfig.enabled) return;

      // Lấy tất cả orders CHƯA THU + items của bàn (kể cả gọi trước 00:00); bàn mang về thì chỉ từ 05:00 hôm nay.
      let promoQuery = supabase
        .from('orders')
        .select(`id, order_items( id, quantity, is_gift, item_options, menu_items( id, counts_for_promotion, options ) )`)
        .eq('table_id', tableId)
        .in('status', ['pending', 'preparing', 'completed']);
      if (tables.find(t => t.id === tableId)?.table_type === 'takeaway') promoQuery = promoQuery.gte('created_at', shopDayStartISO());
      const { data: tableOrders } = await promoQuery;

      if (!tableOrders) return;

      let qualifyingQty = 0;

      for (const ord of tableOrders) {
        for (const it of (ord.order_items || [])) {
          // Món quà (8 tặng 1 hay vòng xoay) không tính vào số món đủ quà.
          if (it.is_gift) continue;
          if (it.menu_items?.counts_for_promotion) {
            let divisor = null;
            // 1. Check choice-specific divisor
            if (it.item_options && Array.isArray(it.item_options) && it.menu_items.options) {
              for (const opt of it.item_options) {
                const menuOpt = it.menu_items.options.find(o => o.name === opt.name);
                if (menuOpt && menuOpt.choices && menuOpt.promoDivisors) {
                  const choiceIdx = menuOpt.choices.indexOf(opt.choice);
                  if (choiceIdx !== -1 && menuOpt.promoDivisors[choiceIdx]) {
                    divisor = Number(menuOpt.promoDivisors[choiceIdx]);
                    if (!isNaN(divisor) && divisor > 0) break;
                  }
                }
              }
            }
            // 2. Fallback to default divisor
            if (!divisor || isNaN(divisor) || divisor <= 0) {
              const promoOpt = (it.menu_items.options || []).find(o => o.__promo_divisor);
              divisor = promoOpt ? promoOpt.__promo_divisor : 1;
            }
            qualifyingQty += it.quantity / divisor;
          }
        }
      }

      const maxGifts = Math.floor(qualifyingQty / promoConfig.threshold);
      // Quà đã chọn mà giờ thiếu món (khách bớt món): KHÔNG tự xoá nữa — bếp có thể đã in / làm món quà
      // (chủ quán 2026-10-27). Ô bàn hiện "⚠🎁 thiếu N món" (giftEligibilityFor) để nhân viên báo khách gọi thêm.

      // Cập nhật promo_gift_unlocked trên bàn → Realtime thông báo cho khách
      await supabase.from('tables').update({ promo_gift_unlocked: maxGifts }).eq('id', tableId);

    } catch (err) {
      console.error('Error syncing table promotions:', err);
    }
  }

  /** Admin chọn quà thay khách — ghi thẳng 1 dòng is_gift=true vào bill cũ nhất của nhóm bàn. */
  async function addGiftToTable(hostId, giftItem, itemOptions = []) {
    setGiftPickerSaving(giftItem.id);
    try {
      const groupBills = [
        ...(orders[hostId] || []),
        ...tables.filter(t => t.merged_with === hostId).flatMap(t => orders[t.id] || []),
      ];
      const elig = giftEligibilityFor(groupBills);
      if (elig.availableGiftSlots <= 0) {
        Swal.fire('Hết lượt', 'Bàn này không còn lượt chọn quà miễn phí nào ạ.', 'warning');
        return;
      }
      // Ghi vào bill CŨ NHẤT của nhóm (không phải bill "Gọi nhân viên") — cùng quy ước với
      // Zalo, vòng xoay... khi cần chọn 1 bill đại diện cho cả nhóm bàn gộp.
      const targetOrderId = representativeBill(groupBills)?.id;
      if (!targetOrderId) return;

      const { data: gift, error } = await supabase.from('order_items').insert({
        order_id: targetOrderId,
        menu_item_id: giftItem.id,
        quantity: 1,
        unit_price: 0,
        item_options: itemOptions,
        note: null,
        is_gift: true,
        ...(currentStaff ? { added_by_id: currentStaff.id, added_by_name: currentStaff.full_name } : {}),
      }).select('id').single();
      if (error) {
        Swal.fire('Lỗi', 'Không ghi được món tặng: ' + error.message, 'error');
        return;
      }

      syncOrderPromotions(targetOrderId); // đồng bộ promo_gift_unlocked cho trang khách — không cần đợi
      // In phiếu riêng đúng món quà (trước đây quà nhân viên chọn không in, bếp không biết).
      const printed = await sendGiftItemPrintJob(supabase, targetOrderId, gift.id);
      if (!printed.success) {
        Swal.fire({ icon: 'warning', title: 'Đã thêm quà, CHƯA in được phiếu', text: `${printed.error || 'Lỗi máy in'} — báo bếp hoặc bấm In bếp ở bill.` });
      }
      await fetchOrdersForBills([targetOrderId]);
    } finally {
      setGiftPickerSaving(null);
    }
  }

  // Helper: lấy tableId từ orderId rồi gọi syncTablePromotions
  async function syncOrderPromotions(orderId) {
    try {
      const { data: orderRow } = await supabase.from('orders').select('table_id').eq('id', orderId).maybeSingle();
      if (orderRow?.table_id) await syncTablePromotions(orderRow.table_id);
    } catch (err) {
      console.error('syncOrderPromotions error:', err);
    }
  }

  async function performDeleteItem(orderId, itemId) {
    setConfirmDelete(null);

    // QUÀ VÒNG XOAY: xoá thẳng bằng anon sẽ bị trang khách (claim-ready) ghi lại
    // vì lượt quay vẫn 'applied'. Phải xoá qua server để khoá lượt quay trước.
    const orderNow = Object.values(orders).flat().find(o => o.id === orderId);
    const target = (orderNow?.order_items || []).find(i => i.id === itemId);
    if (target && isLuckyWheelOutcome(target)) {
      try {
        const res = await fetch('/api/admin/lucky-remove-gift', {
          method: 'POST', headers: staffApiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ orderId, itemId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!data.ok) {
          Swal.fire({ icon: 'error', title: 'Chưa xoá được quà', text: data.message || 'Vui lòng thử lại.' });
          return;
        }
      } catch (e) {
        console.error('[performDeleteItem] lucky gift', e);
        Swal.fire({ icon: 'error', title: 'Lỗi mạng', text: 'Không xoá được quà, thử lại giúp ạ.' });
        return;
      }
      await fetchOrdersForBills([orderId]);
      return;
    }

    try {
      const { data: removed, error } = await supabase.from('order_items')
        .delete().eq('id', itemId).eq('order_id', orderId).select('id');
      if (error || !removed?.length) throw error || new Error('Món đã thay đổi');
      await refreshOrderTotalFromItems(orderId);
      await syncOrderPromotions(orderId);
    } catch (error) {
      Swal.fire('Chưa xoá được món', error.message || 'Vui lòng thử lại.', 'error');
    } finally {
      await fetchOrdersForBills([orderId]);
    }
  }

  // Thêm phần cho món bếp ĐÃ báo bếp: phần thêm thành dòng mới (add_item_portion, không tự in)
  // để In bếp in đúng phần thêm. Lúc tính tiền thêm món khách đã ăn thì chọn "Chỉ thêm";
  // bếp phải làm thêm thì "Thêm & in bếp".
  async function addKitchenPortion(orderId, line, qty) {
    const { value, isConfirmed, isDenied } = await Swal.fire({
      title: 'Thêm phần món?',
      text: `${line.menu_item?.name || line.item_name || 'Món'}: bếp cần làm thêm thì bấm "Thêm & in bếp".`,
      input: 'number', inputValue: qty, inputAttributes: { min: 1, step: 1 },
      showCancelButton: true, showDenyButton: true,
      confirmButtonText: '➕ Chỉ thêm', denyButtonText: '🍳 Thêm & in bếp', cancelButtonText: 'Huỷ',
      confirmButtonColor: '#2563eb', denyButtonColor: '#ea580c', reverseButtons: true,
      inputValidator: v => (parseInt(v, 10) >= 1 ? undefined : 'Nhập số phần thêm'),
      returnInputValueOnDeny: true,
    });
    if (!isConfirmed && !isDenied) return;
    const portions = parseInt(value, 10);
    if (!(portions >= 1)) return;
    try {
      const { data, error } = await supabase.rpc('add_item_portion', {
        p_item_id: line.id, p_quantity: portions,
        p_staff_id: currentStaff?.id || null, p_staff_name: currentStaff?.full_name || null,
      });
      if (error) throw error;
      await syncOrderPromotions(orderId);
      // Máy chủ bản cũ (chưa chạy migration) vẫn tự in → print_jobs > 0, khỏi in lần nữa.
      if (isDenied && data?.new_line && !data.print_jobs) {
        const { data: jobs, error: printErr } = await supabase.rpc('queue_kitchen_tickets', { p_order_id: data.order_id || orderId, p_item_ids: [data.item_id] });
        if (printErr || !jobs) Swal.fire('Đã thêm món, CHƯA in được phiếu bếp', 'Bấm In bếp ở đầu bill.', 'warning');
      }
    } catch (error) {
      Swal.fire('Chưa thêm được món', error.message || 'Vui lòng thử lại.', 'error');
    } finally {
      await fetchOrdersForBills([orderId]);
    }
  }

  async function updateItemQuantity(orderId, itemId, currentQuantity, change) {
    const newQuantity = currentQuantity + change;
    if (newQuantity <= 0) return removeItemFromOrder(orderId, itemId);

    const line = change > 0 && Object.values(orders).flat().find(o => o.id === orderId)?.order_items?.find(i => i.id === itemId);
    if (line?.kitchen_sent_at && !line.is_gift && isKitchenItem(line, printers, menuOptionsOf(line))) {
      return addKitchenPortion(orderId, line, change);
    }

    // Optimistic: cập nhật local state ngay lập tức
    setOrders(prev => {
      const next = { ...prev };
      for (const tableId in next) {
        next[tableId] = next[tableId].map(order => {
          if (order.id !== orderId) return order;
          const updatedItems = (order.order_items || []).map(i =>
            i.id === itemId ? { ...i, quantity: newQuantity } : i
          );
          const newTotal = updatedItems.reduce((s, i) => s + i.unit_price * i.quantity, 0);
          return { ...order, order_items: updatedItems, total_amount: newTotal };
        });
      }
      return next;
    });

    try {
      const { data: updated, error } = await supabase.from('order_items')
        .update({ quantity: newQuantity }).eq('id', itemId).eq('order_id', orderId).select('id');
      if (error || !updated?.length) throw error || new Error('Món đã thay đổi');
      await refreshOrderTotalFromItems(orderId);
      await syncOrderPromotions(orderId);
    } catch (error) {
      Swal.fire('Chưa sửa được số lượng', error.message || 'Vui lòng thử lại.', 'error');
    } finally {
      await fetchOrdersForBills([orderId]);
    }
  }

  async function updateItemPrice(orderId, itemId, newPrice) {
    if (newPrice == null || newPrice < 0) return;
    try {
      const { data: updated, error } = await supabase.from('order_items')
        .update({ unit_price: newPrice }).eq('id', itemId).eq('order_id', orderId).select('id');
      if (error || !updated?.length) throw error || new Error('Món đã thay đổi');
      await refreshOrderTotalFromItems(orderId);
    } catch (error) {
      Swal.fire('Chưa sửa được giá', error.message || 'Vui lòng thử lại.', 'error');
      await fetchOrdersForBills([orderId]);
      return;
    }
    setEditItemPrice(null);
    setShowPriceModal(null);
    setDiscountValue(0);
    setDiscountMode('VND');
    setCustomNewPrice(null);
    await fetchOrdersForBills([orderId]);
  }

  // Tiền món tính giảm % (giống vòng xoay): chỉ dòng có giá DƯƠNG và không phải
  // quà. Bỏ dòng quà tặng + dòng giảm giá khác ra khỏi cơ sở tính %.
  function adjustDiscountBase() {
    return (getSelectedTableOrders() || []).reduce((s, o) =>
      s + (o.order_items || []).reduce((ss, i) =>
        ss + ((Number(i.unit_price) || 0) > 0 && !i.is_gift
          ? (Number(i.unit_price) || 0) * (Number(i.quantity) || 0) : 0), 0), 0);
  }

  // Cộng thêm tiền / Trừ tiền / Giảm % vào bill — ghi 1 dòng order_items (giá
  // dương = phụ thu, giá âm = giảm), rồi tính lại total từ DB (đọc lại cho chắc,
  // giống flow duyệt ưu đãi review). Nhãn khác "Vòng xoay may mắn: giảm N%" nên
  // không đụng dòng quà vòng xoay. Nhận payload từ BillAdjustDialog (state cục bộ).
  async function applyBillAdjustment(payload = {}) {
    if (adjustBusy) return;
    // Bill cũ nhất, bỏ bill "Gọi nhân viên": dòng ghi vào bill đó không vào Sổ thu chi.
    const target = representativeBill(getSelectedTableOrders());
    if (!target) { Swal.fire({ icon: 'warning', title: 'Bàn chưa có bill để điều chỉnh' }); return; }
    const reason = (payload.reason || '').trim();

    let unitPrice = 0, label = '';
    if (payload.mode === 'add') {
      const amt = Math.round(Number(payload.amount) || 0);
      if (amt <= 0) { Swal.fire({ icon: 'warning', title: 'Nhập số tiền cộng thêm' }); return; }
      unitPrice = amt; label = 'Phụ thu';
    } else if (payload.mode === 'sub') {
      const amt = Math.round(Number(payload.amount) || 0);
      if (amt <= 0) { Swal.fire({ icon: 'warning', title: 'Nhập số tiền cần giảm' }); return; }
      unitPrice = -amt; label = 'Giảm giá';
    } else {
      const pct = Number(payload.percent) || 0;
      if (pct <= 0) { Swal.fire({ icon: 'warning', title: 'Nhập % cần giảm' }); return; }
      // Tính lại mức giảm ở cha (không tin số từ client) — cùng công thức dialog.
      const base = adjustDiscountBase();
      let reduction = Math.floor(base * pct / 100 / 1000) * 1000;
      const mx = Math.round(Number(payload.max) || 0);
      const mn = Math.round(Number(payload.min) || 0);
      if (mx > 0) reduction = Math.min(reduction, mx);
      if (mn > 0) reduction = Math.max(reduction, mn);
      reduction = Math.max(0, Math.min(reduction, base));
      if (reduction <= 0) { Swal.fire({ icon: 'warning', title: 'Mức giảm đang bằng 0', text: 'Kiểm tra lại % và tiền món trong bill.' }); return; }
      unitPrice = -reduction; label = `Giảm ${pct}%`;
    }
    const itemName = reason ? `${label}: ${reason}` : label;
    const targetOrderId = target.id;
    setAdjustBusy(true);
    try {
      const { data: item, error } = await supabase.from('order_items').insert({
        order_id: targetOrderId, menu_item_id: null, item_name: itemName,
        quantity: 1, unit_price: unitPrice, is_gift: false, note: reason || null,
        ...(currentStaff ? { added_by_id: currentStaff.id, added_by_name: currentStaff.full_name } : {}),
      }).select().maybeSingle();
      if (error || !item) {
        Swal.fire({ icon: 'error', title: 'Chưa lưu được', text: error?.message || 'Vui lòng thử lại.' });
        setAdjustBusy(false); return;
      }
      await refreshOrderTotalFromItems(targetOrderId);
      await fetchOrdersForBills([targetOrderId]);
      setAdjustOpen(false); // dialog unmount → tự xoá ô nhập, không cần reset state ở cha
      Swal.fire({ icon: 'success', title: 'Đã cập nhật bill', toast: true, position: 'top-end', showConfirmButton: false, timer: 1500 });
    } catch (e) {
      console.error('[applyBillAdjustment]', e);
      Swal.fire({ icon: 'error', title: 'Lỗi', text: 'Không lưu được, thử lại giúp ạ.' });
    } finally {
      setAdjustBusy(false);
    }
  }

  async function updateOrderItemOptions(orderId, itemId, newOptions, note, newPrice = null, newQty = null) {
    const updatePayload = { item_options: newOptions, note: note || '' };
    // Món quà giữ 0đ khi "Đổi loại" — trước đây dòng quà bị gán giá loại mới mà vẫn mang dấu 🎁.
    const editing = Object.values(orders).flat().find(o => o.id === orderId)?.order_items?.find(i => i.id === itemId);
    if (newPrice != null && newPrice >= 0 && !editing?.is_gift) updatePayload.unit_price = newPrice;
    if (newQty != null && newQty > 0) updatePayload.quantity = newQty;
    try {
      const { data: updated, error } = await supabase.from('order_items')
        .update(updatePayload).eq('id', itemId).eq('order_id', orderId).select('id');
      if (error || !updated?.length) throw error || new Error('Món đã thay đổi');
      await refreshOrderTotalFromItems(orderId);
    } catch (error) {
      Swal.fire('Chưa sửa được món', error.message || 'Vui lòng thử lại.', 'error');
      await fetchOrdersForBills([orderId]);
      return;
    }

    setEditingOrderItem(null);
    setOptionModalItem(null);
    setSelectedOptions({});
    setOptionNote('');
    await fetchOrdersForBills([orderId]);
  }

  const decreaseItemFromMenu = async (menuItemId) => {
    const _currentOrders = selectedTable ? getSelectedTableOrders() : [];
    const activeOrder = _currentOrders.length > 0
      ? (_currentOrders.find(o => o.customer_name === 'Admin') || _currentOrders[0])
      : null;

    if (!activeOrder) return;

    const existingItems = activeOrder.order_items?.filter(oi => oi.menu_item_id === menuItemId) || [];
    if (existingItems.length === 0) return;

    // Pick the last added item variant directly to decrement
    const existing = existingItems[existingItems.length - 1];
    await updateItemQuantity(activeOrder.id, existing.id, existing.quantity, -1);
  };


  // ─── Draft Cart helpers (0 API calls, chỉ cập nhật local state) ───────────
  // Tính giá món theo lựa chọn hiện tại.
  // - Chỉ NHÓM option có định giá (ít nhất 1 choice > 0đ) mới ảnh hưởng giá (vd nhóm "Loại").
  //   Nhóm không định giá (vd "Khẩu vị") bị bỏ qua, không làm đổi giá.
  // - Trong nhóm định giá: choice CÓ giá → dùng giá đó; choice ĐỂ TRỐNG → 0đ.
  // - Trả về number (có thể 0) nếu có nhóm định giá; null nếu KHÔNG nhóm nào định giá (→ dùng giá gốc món).
  function getChoiceDerivedPrice(menuItem, selectedOpts) {
    let total = null;
    (menuItem?.options || []).forEach(opt => {
      if (!opt.name || !opt.choices || !Array.isArray(opt.prices)) return;
      const groupHasPrice = opt.prices.some(p => p != null && String(p).trim() !== '' && Number(p) > 0);
      if (!groupHasPrice) return;
      const sel = selectedOpts?.[opt.name];
      const cIdx = opt.choices.indexOf(sel);
      const raw = cIdx >= 0 ? opt.prices[cIdx] : null;
      const num = (raw != null && String(raw).trim() !== '') ? Number(raw) : 0;
      total = (total || 0) + (isNaN(num) ? 0 : num);
    });
    return total;
  }

  function getInitialOptionSelection(menuItem) {
    const initialOptions = {};
    (menuItem.options || []).forEach(opt => {
      if (opt.name && opt.choices && opt.choices.length > 0) {
        initialOptions[opt.name] = opt.choices[0];
      }
    });
    const initialPrice = getChoiceDerivedPrice(menuItem, initialOptions);
    return { initialOptions, initialPrice };
  }

  // ─── Chọn nhanh: gõ nhiều món 1 lần → nhận diện → thêm vào draft ──────────
  // Dùng CHUNG bộ nhận diện với web khách (@/lib/quickMatch): ghi tắt, sai
  // chính tả, không dấu, luộc→hấp, ngao→nghêu… Sửa từ khoá tại lib là cả 2 nơi hiểu.
  const quickMatcher = useMemo(() => createQuickMatcher(menuItems), [menuItems]);

  function qpBuildParsed(text, prev) {
    const lines = (text || '').split('\n').map(l => l.trim()).filter(Boolean);
    const used = new Set();
    return lines.map((line, i) => {
      const keep = (prev || []).find(r => r.raw === line && !used.has(r.id));
      if (keep) { used.add(keep.id); return keep; }
      const { qty, text: t } = quickMatcher.splitQtyFromLine(line);
      const match = quickMatcher.matchOneLine(t);
      return { id: `${i}-${line}-${Math.random().toString(36).slice(2, 7)}`, raw: line, qty, match, chosenChoice: match?.kind === 'specific' ? match.choice : '' };
    });
  }
  function qpCountReady(rows) {
    return (rows || []).filter(r => r.match && (r.match.kind === 'plain' || r.chosenChoice)).length;
  }
  function qpCurrentSuggestions() {
    const cur = ((quickBatchText || '').split('\n').pop() || '').trim();
    if (cur.length < 2) return { cur, list: [] };
    const { text } = quickMatcher.splitQtyFromLine(cur);
    const m = quickMatcher.matchOneLine(text);
    if (m && m.kind === 'specific') return { cur, list: [] };
    return { cur, list: quickMatcher.getQuickSuggestions(text).slice(0, 6) };
  }
  function qpPickSuggestion(s) {
    const lines = (quickBatchText || '').split('\n');
    const resolved = s.kind === 'specific' ? `${s.item.name} ${s.choice}` : s.item.name;
    lines[lines.length - 1] = resolved;
    const nt = lines.join('\n') + '\n';
    setQuickBatchText(nt);
    setQuickParsed(prev => qpBuildParsed(nt, prev));
  }
  function qpDeleteRow(row) {
    setQuickParsed(prev => (prev || []).filter(r => r.id !== row.id));
    setQuickBatchText(prev => (prev || '').split('\n').filter(l => l.trim() !== row.raw.trim()).join('\n'));
  }
  function qpPrice(item, choice) {
    const loaiOpt = (item.options || []).find(o => o.name && o.name.toLowerCase().includes('loại'));
    const sel = {}; if (loaiOpt && choice) sel[loaiOpt.name] = choice;
    const derived = getChoiceDerivedPrice(item, sel);
    return derived != null ? derived : (item.price || 0);
  }
  function qpAddResolved(item, choice, qty) {
    const loaiOpt = (item.options || []).find(o => o.name && o.name.toLowerCase().includes('loại'));
    const options = choice ? [{ name: loaiOpt?.name || 'LOẠI', choice }] : [];
    const price = qpPrice(item, choice);
    addToDraft({ ...item, price }, options, qty, '', price);
  }
  function qpAddAll() {
    let added = 0;
    (quickParsed || []).forEach(row => {
      if (!row.match) return;
      const needChoice = row.match.kind !== 'plain';
      const choice = needChoice ? row.chosenChoice : null;
      if (needChoice && !choice) return;
      qpAddResolved(row.match.item, choice, row.qty);
      added++;
    });
    if (added > 0) { setQuickBatchText(''); setQuickParsed(null); setShowQuickPick(false); }
  }

  function addToDraft(menuItem, options = [], qty = 1, note = '', price = null) {
    // Nếu món có options mà chưa chọn → mở modal trước
    if (menuItem.options && menuItem.options.length > 0 && options.length === 0) {
      const { initialOptions, initialPrice } = getInitialOptionSelection(menuItem);
      setOptionModalItem(menuItem);
      setSelectedOptions(initialOptions);
      setOptionQuantity(1);
      setOptionNote('');
      setEditingPrice(false);
      setCustomPrice(initialPrice);
      return;
    }
    const finalPrice = price != null ? price : menuItem.price;
    setDraftCart(prev => addDraftLine(prev,
      { menuItemId: menuItem.id, menuItem, qty, options, note: note || '', price: finalPrice },
      lockedDraftLinesRef.current));
  }

  function decreaseFromDraft(menuItemId) {
    setDraftCart(prev => decreaseDraftLine(prev, menuItemId, sendingDraftLinesRef.current));
  }

  // −/+ trên 1 dòng nháp (danh sách giỏ nháp ở PC). Dòng đã thử gửi (khoá) thì + mở dòng mới như addDraftLine.
  function changeDraftLine(lineId, delta) {
    changeDraftLineFor(draftKey, lineId, delta);
  }

  // Ô gõ số lượng hiện TỔNG mọi kiểu chế biến của món → chỉ thêm / bớt phần chênh lệch.
  function setDraftQuantity(menuItemId, newQty) {
    setDraftCart(prev => setDraftItemTotal(prev, menuItemId, Math.max(0, newQty),
      lockedDraftLinesRef.current, sendingDraftLinesRef.current));
  }

  // ─── Xác nhận draft: gửi tất cả items lên server 1 lần ─────────────────────
  async function confirmDraft() {
    if (draftCart.length === 0 || !selectedTable || isConfirmingDraft) return false;
    return sendDraftLines(selectedTable, draftCart);
  }
  // Nút Gửi / Xác nhận gọi món: gửi xong mà trong đó có giỏ khách đã chọn quà → mở bảng chọn quà.
  async function confirmDraftShowGifts() {
    const table = selectedTable;
    const sent = await confirmDraft();
    if (sent?.takenGifts?.length && table) showCustomerGifts(table, sent.takenGifts);
    return sent;
  }

  // ─── Giỏ khách chưa gửi: nhân viên Gửi hộ / Sửa rồi gửi ───────────────────
  /** Máy chủ nhận giỏ của 1 máy khách (đúng bản đã xem) → điện thoại khách tự bớt các món đó. */
  async function takeCustomerCart(link) {
    let res;
    try {
      res = await fetchWithTimeout('/api/admin/customer-cart', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ action: 'take', table_id: link.tableId, cart_id: link.cartId, updated_at: link.updatedAt }),
      }, 15000);
    } catch {
      throw new Error('Mạng chập chờn, chưa nhận được giỏ khách — bấm gửi lại.');
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) window.dispatchEvent(new Event('staff-session-expired'));
    if (!res.ok) throw new Error(data.message || 'Máy chủ chưa nhận được giỏ khách — bấm gửi lại.');
    return data;
  }

  /**
   * Giỏ khách → dòng nháp của bàn (giá theo thực đơn đang bán), ghi nhớ giỏ nào: lúc bấm gửi mới nhận
   * giỏ của khách (sendDraftLines). → { draftLines, gifts, skipped }
   */
  function customerCartToDraft(table, cart) {
    const draftLines = [], gifts = [], skipped = [];
    const lineOfItem = {}; // vị trí món trong giỏ khách → lineId trong nháp (bấm −/+ ngay trên giỏ khách)
    (cart.items || []).forEach((it, i) => {
      const one = cartItemsToDraft([it], menuItems);
      gifts.push(...one.gifts);
      skipped.push(...one.skipped);
      const l = one.lines[0];
      if (!l) return;
      const lineId = newLineId();
      lineOfItem[i] = lineId;
      draftLines.push({ lineId, menuItemId: l.menuItem.id, menuItem: l.menuItem, qty: l.qty, options: l.options, note: l.note, price: l.price });
    });
    const link = { tableId: cart.tableId, cartId: cart.cartId, updatedAt: cart.updatedAt, lineIds: new Set(draftLines.map(d => d.lineId)), lineOfItem, gifts, skipped, taken: false };
    if (draftLines.length) {
      setDraftsByTable(prev => updateDraftOf(prev, table.id, cur => [...cur, ...draftLines]));
      const others = (cartTakeByTableRef.current[table.id] || []).filter(l => l.cartId !== cart.cartId);
      cartTakeByTableRef.current[table.id] = [...others, link];
    }
    return { draftLines, gifts, skipped, link };
  }

  // ── Sửa giỏ khách ngay trong khung giỏ khách (chủ quán 2026-11-14: "cho nó sửa tại đây luôn") ──
  // Bấm −/+ hay "+ Thêm món" lần đầu → giỏ của khách vào giỏ nháp của bàn (chưa nhận giỏ: điện thoại
  // khách vẫn còn nguyên tới lúc bấm Gửi hộ). Từ đó khung hiện giỏ nháp để sửa tiếp.
  // Giỏ khách đã vào nháp (còn món của nó trong nháp) — bỏ hết món đó / Huỷ nháp thì coi như chưa vào.
  function activeCartLinks(tableId) {
    const ids = new Set((draftsByTable[tableId] || []).map(d => d.lineId));
    return (cartTakeByTableRef.current[tableId] || []).filter(l => [...l.lineIds].some(id => ids.has(id)));
  }
  /** Đưa các giỏ khách chưa vào nháp vào nháp của bàn → { [cartId]: link }. */
  function ensureCartsInDraft(table, carts) {
    const active = activeCartLinks(table.id);
    const out = {};
    for (const cart of carts) {
      if (!cart?.cartId) continue;
      out[cart.cartId] = active.find(l => l.cartId === cart.cartId) || customerCartToDraft(table, cart).link;
    }
    return out;
  }
  // −/+ 1 dòng nháp của 1 bàn bất kỳ. Dòng đã thử gửi (khoá) thì + mở dòng mới như addDraftLine.
  function changeDraftLineFor(tableId, lineId, delta) {
    if (!tableId) return;
    setDraftsByTable(prev => updateDraftOf(prev, tableId, cur => {
      const line = cur.find(d => d.lineId === lineId);
      if (!line || sendingDraftLinesRef.current.has(lineId)) return cur;
      if (delta > 0) {
        return addDraftLine(cur, { menuItemId: line.menuItemId, menuItem: line.menuItem, qty: delta, options: line.options, note: line.note, price: line.price },
          lockedDraftLinesRef.current);
      }
      return cur.map(d => (d.lineId === lineId ? { ...d, qty: d.qty + delta } : d)).filter(d => d.qty > 0);
    }));
  }
  // −/+ trên 1 món của giỏ khách chưa sửa: đưa giỏ vào nháp rồi đổi đúng dòng đó.
  function editCartItem(table, cart, itemIndex, delta) {
    const link = ensureCartsInDraft(table, [cart])[cart.cartId];
    const lineId = link?.lineOfItem?.[itemIndex];
    if (lineId) changeDraftLineFor(table.id, lineId, delta);
  }
  // "+ Thêm món" trong khung giỏ khách: món có lựa chọn mở bảng chọn (của bàn này), không thì thêm 1 phần.
  function addMenuItemToCartDraft(table, item) {
    ensureCartsInDraft(table, customerCarts.filter(c => c.tableId === table.id));
    if ((item.options || []).some(o => Array.isArray(o?.choices) && o.choices.length > 0)) {
      if (selectedTable?.id !== table.id) setSelectedTable(table);
      addToDraft(item); // mở bảng chọn LOẠI / KHẨU VỊ — xác nhận xong vào giỏ nháp của bàn đang chọn
      return;
    }
    setDraftsByTable(prev => updateDraftOf(prev, table.id, cur => addDraftLine(cur,
      { menuItemId: item.id, menuItem: item, qty: 1, options: [], note: '', price: item.price },
      lockedDraftLinesRef.current)));
  }
  // "Bỏ sửa": bỏ giỏ nháp của bàn, khung quay về giỏ khách như trên điện thoại.
  function resetCartEdit(table) {
    setDraftsByTable(prev => updateDraftOf(prev, table.id, []));
    delete cartTakeByTableRef.current[table.id];
    setCartAddOpen(false);
  }
  // "Gửi hộ" khi đã sửa: gửi cả giỏ nháp của bàn (nhận giỏ khách trước — sendDraftLines).
  async function sendCartDraft(table) {
    const lines = draftsByTable[table.id] || [];
    if (!lines.length || cartViewBusy) return;
    setCartViewBusy('draft');
    try {
      const sent = await sendDraftLines(table, lines);
      if (!sent) return;
      setCartViewTableId(null);
      setCartAddOpen(false);
      const qty = lines.reduce((s, d) => s + d.qty, 0);
      if (sent.print_error) {
        Swal.fire({ icon: 'warning', title: 'Đã gửi hộ lên bill, CHƯA in được phiếu bếp', text: 'Bấm "In bếp" ở bill của bàn hoặc báo bếp.' })
          .then(() => showCustomerGifts(table, sent.takenGifts));
      } else if (sent.takenGifts?.length) {
        showCustomerGifts(table, sent.takenGifts);
      } else {
        Swal.fire({ title: sent.print_jobs > 0 ? `✅ Đã gửi hộ ${qty} món, đã in bếp!` : `✅ Đã gửi hộ ${qty} món!`, icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 1800 });
      }
    } finally {
      setCartViewBusy(null);
    }
  }

  /** Quà khách đã chọn trong giỏ (8 tặng 1): nhân viên thêm bằng bảng chọn quà của bàn. */
  function showCustomerGifts(table, gifts) {
    if (!gifts?.length) return;
    const list = gifts.map(g => `${g.menuItem.name}${g.options.length ? ` (${g.options.map(o => o.choice).join(' · ')})` : ''}`).join(', ');
    Swal.fire({
      icon: 'info', title: 'Khách có chọn quà',
      html: `Quà khách chọn: <b>${list.replace(/</g, '&lt;')}</b>.<br>Bấm <b>Chọn quà</b> để thêm vào bill.`,
      showCancelButton: true, confirmButtonText: '🎁 Chọn quà', cancelButtonText: 'Để sau',
    }).then(r => { if (r.isConfirmed) { setSelectedTable(table); setGiftPickerHostId(table.merged_with || table.id); } });
  }

  async function sendCustomerCartNow(table, cart) {
    if (!cart?.cartId || cartViewBusy) return;
    setCartViewBusy(cart.cartId);
    try {
      // Giỏ này đã vào nháp rồi (đang sửa) → gửi đúng các dòng đó, không đưa vào lần nữa.
      const active = activeCartLinks(table.id).find(l => l.cartId === cart.cartId);
      const { draftLines, gifts, skipped, link } = active
        ? { draftLines: (draftsByTable[table.id] || []).filter(d => active.lineIds.has(d.lineId)), gifts: active.gifts || [], skipped: active.skipped || [], link: active }
        : customerCartToDraft(table, cart);
      if (!draftLines.length) {
        if (!gifts.length) {
          Swal.fire('Không gửi được', `Món trong giỏ khách đang tắt / hết: ${skipped.join(', ')}`, 'warning');
          return;
        }
        // Giỏ chỉ có quà: nhận giỏ rồi mở bảng chọn quà của bàn.
        const taken = await takeCustomerCart(link);
        if (!taken.ok) { fetchCustomerCarts(); Swal.fire('Khách vừa sửa / đã gửi giỏ', 'Mở lại 🛒 trên bàn để xem giỏ mới.', 'info'); return; }
        setCustomerCarts(prev => prev.filter(c => c.cartId !== cart.cartId));
        setCartViewTableId(null);
        showCustomerGifts(table, gifts);
        return;
      }
      const sent = await sendDraftLines(table, draftLines);
      // Chưa ghi được bill: món nằm ở giỏ nháp của bàn → khung giỏ khách hiện giỏ nháp đó, bấm Gửi hộ lại
      // (không cộng trùng, máy chủ vẫn nhận giỏ đó). Khách vừa sửa / đã gửi → khung hiện giỏ mới của khách.
      if (!sent) return;
      setCartViewTableId(null);
      const skippedText = skipped.length ? ` Không gửi (đang tắt / hết): ${skipped.join(', ')}.` : '';
      if (sent.print_error) {
        Swal.fire({ icon: 'warning', title: 'Đã gửi hộ lên bill, CHƯA in được phiếu bếp', text: `Bấm "In bếp" ở bill của bàn hoặc báo bếp.${skippedText}` })
          .then(() => showCustomerGifts(table, gifts));
      } else if (skipped.length || gifts.length) {
        Swal.fire({ icon: 'success', title: `Đã gửi hộ ${draftLines.reduce((s, d) => s + d.qty, 0)} món`, text: skippedText.trim() || undefined })
          .then(() => showCustomerGifts(table, gifts));
      } else {
        Swal.fire({ title: sent.print_jobs > 0 ? '✅ Đã gửi hộ, đã in bếp!' : '✅ Đã gửi hộ lên bill!', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 1800 });
      }
    } catch (err) {
      Swal.fire({ icon: 'error', title: 'Chưa gửi hộ được', text: err.message });
    } finally {
      setCartViewBusy(null);
    }
  }

  /** Sửa rồi gửi: đưa món của khách vào giỏ nháp của bàn rồi mở bàn — gửi lúc nào nhận giỏ lúc đó. */
  /**
   * Gửi các dòng nháp của 1 bàn lên bill. Trong đó có món của giỏ khách (Gửi hộ / Sửa rồi gửi) → nhận giỏ
   * của khách TRƯỚC (đúng bản đã xem) rồi mới ghi bill: khách vừa sửa / đã tự gửi thì bỏ các món đó khỏi
   * nháp (khỏi gửi trùng), món còn lại vẫn gửi. Nhận rồi mà ghi bill lỗi → gửi lại máy chủ vẫn nhận (taken).
   */
  async function sendDraftLines(table, draftLines) {
    if (isConfirmingDraft) return false;
    const key = table.id;
    let lines = draftLines;
    let lineIds = lines.map(d => d.lineId);
    // Bàn có thể vừa bị gộp / tách trên máy khác — lấy nhóm bàn mới nhất.
    const liveTable = (tablesStateRef.current || []).find(t => t.id === key) || table;
    lineIds.forEach(id => { lockedDraftLinesRef.current.add(id); sendingDraftLinesRef.current.add(id); });
    setIsConfirmingDraft(true);
    const takenLinks = [];
    try {
      const links = cartTakeByTableRef.current[key] || [];
      const dropped = [];
      for (const link of links) {
        if (!lineIds.some(id => link.lineIds.has(id))) continue; // đã bỏ hết món của giỏ này khỏi nháp → không nhận giỏ
        const taken = await takeCustomerCart(link);
        if (taken.ok) { link.taken = true; takenLinks.push(link); continue; }
        dropped.push(taken.reason);
        cartTakeByTableRef.current[key] = (cartTakeByTableRef.current[key] || []).filter(l => l !== link);
        setDraftsByTable(prev => updateDraftOf(prev, key, cur => removeSentLines(cur, [...link.lineIds])));
        lines = lines.filter(d => !link.lineIds.has(d.lineId));
      }
      if (dropped.length) {
        fetchCustomerCarts();
        Swal.fire({
          icon: 'info', title: dropped.includes('changed') ? 'Khách vừa sửa giỏ' : 'Khách đã tự gửi / xoá giỏ',
          html: `Món của giỏ khách đã bỏ khỏi giỏ nháp để khỏi gửi trùng${lines.length ? ', món còn lại vẫn gửi' : ''}.<br>Bấm 🛒 trên bàn để xem giỏ mới của khách.`,
        });
        if (!lines.length) return false;
      }
      if (takenLinks.length) setCustomerCarts(prev => prev.filter(c => !takenLinks.some(l => l.cartId === c.cartId)));
      lineIds = lines.map(d => d.lineId);

      // Gộp toàn bộ luồng (tìm/tạo order Admin → ghi món → tính lại tổng) thành
      // 1 lệnh RPC duy nhất — trước đây 5 round-trip tuần tự, mạng quán chập
      // chờn làm độ trễ từng round-trip cộng dồn lại (xem confirm_draft_order_lines.sql).
      // line_id: gửi lại dòng đã vào bill thì máy chủ bỏ qua, không cộng 2 lần.
      // print: chỉ món của giỏ khách (Gửi hộ) tự in bếp. Nhân viên tự thêm món / nước / khăn
      // (kể cả lúc tính tiền) thì không in — bấm In bếp / 🖨 In món khi cần.
      const cartLineIds = new Set(takenLinks.flatMap(l => [...l.lineIds]));
      const { data, error } = await supabase.rpc('confirm_draft_order', {
        p_table_id: liveTable.merged_with || liveTable.id,
        p_items: lines.map(draft => ({
          line_id: draft.lineId,
          menu_item_id: draft.menuItemId,
          quantity: draft.qty,
          unit_price: draft.price,
          item_options: draft.options || [],
          note: draft.note || '',
          ...(cartLineIds.has(draft.lineId) ? { print: true } : {}),
        })),
        p_staff_id: currentStaff?.id || null,
        p_staff_name: currentStaff?.full_name || null,
      });
      if (error) throw error;

      // Sync khuyến mãi (không await — chạy ngầm)
      if (data?.order_id) syncOrderPromotions(data.order_id);

      // Chỉ bỏ các dòng vừa gửi — món bấm thêm trong lúc chờ vẫn nằm lại trong nháp.
      setDraftsByTable(prev => updateDraftOf(prev, key, cur => removeSentLines(cur, lineIds)));
      lineIds.forEach(id => lockedDraftLinesRef.current.delete(id));
      // Giỏ khách đã nhận + đã vào bill → xong, quên giỏ đó.
      if (takenLinks.length) cartTakeByTableRef.current[key] = (cartTakeByTableRef.current[key] || []).filter(l => !takenLinks.includes(l));
      setAddingToOrder(null);
      setAddItemSearch('');
      // Máy chủ tự in bếp món giỏ khách vừa gửi (print_jobs / print_error) — người gọi báo lại cho nhân viên.
      // takenGifts: quà khách đã chọn trong giỏ vừa nhận — người gọi mở bảng chọn quà (showCustomerGifts).
      return { ...(data && typeof data === 'object' ? data : {}), takenGifts: takenLinks.flatMap(l => l.gifts || []) };
    } catch (err) {
      console.error('[confirmDraft] error:', err);
      Swal.fire({
        icon: 'error', title: 'Chưa chắc đã gửi được món',
        html: `${err?.message?.includes('giỏ khách') ? `${err.message}<br>` : ''}Mạng chập chờn hoặc máy chủ báo lỗi — món vẫn nằm trong giỏ.<br>Xem bill của bàn rồi bấm <b>gửi lại</b>: món nào đã vào bill sẽ <b>không bị cộng thêm</b>.`,
      });
      return false;
    } finally {
      draftLines.forEach(d => {
        sendingDraftLinesRef.current.delete(d.lineId);
        if (!lineIds.includes(d.lineId)) lockedDraftLinesRef.current.delete(d.lineId); // món giỏ khách bị bỏ ra
      });
      setIsConfirmingDraft(false);
      fetchOrdersOnly([key]);
    }
  }

  function handleConfirmOptions() {
    if (!optionModalItem) return;
    const optionsData = Object.keys(selectedOptions).map(key => ({
      name: key,
      choice: selectedOptions[key]
    }));
    const finalPrice = customPrice; // lưu trước khi clear
    const itemWithPrice = finalPrice != null ? { ...optionModalItem, price: finalPrice } : optionModalItem;
    setEditingPrice(false);
    setCustomPrice(null);

    if (editingOrderItem) {
      // EDIT món có sẵn trong bill → vẫn push thẳng lên server
      updateOrderItemOptions(editingOrderItem.orderId, editingOrderItem.itemId, optionsData, optionNote, finalPrice, optionQuantity);
    } else {
      // Món MỚI → thêm vào draft (không push server)
      const price = finalPrice ?? optionModalItem.price;
      addToDraft(itemWithPrice, optionsData, optionQuantity, optionNote, price);
      setOptionModalItem(null);
      setSelectedOptions({});
      setOptionQuantity(1);
      setOptionNote('');
    }
  }

  async function handleMergeTable() {
    if (!selectedTable) return;
    const hostId = selectedTable.merged_with || selectedTable.id;

    const otherTables = tables.filter(t =>
      t.id !== selectedTable.id && t.table_type !== 'takeaway'
    );

    if (otherTables.length === 0) {
      Swal.fire('Thông báo', 'Không có bàn nào khác để gộp!', 'info');
      return;
    }

    const checkboxHtml = `
      <div style="text-align:left;margin-top:4px;">
        <p style="font-size:0.82rem;color:#6b7280;margin:0 0 10px">
          Tích chọn các bàn muốn gộp chung với <b style="color:#9333ea">Bàn ${selectedTable.table_number}</b>:
        </p>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;max-height:260px;overflow-y:auto;padding:2px;">
          ${otherTables.map(t => {
      const occupied = t.status === 'occupied';
      const merged = !!t.merged_with;
      const border = merged ? '#a78bfa' : occupied ? '#93c5fd' : '#e5e7eb';
      const bg = merged ? '#f5f3ff' : occupied ? '#eff6ff' : '#fff';
      const color = merged ? '#7c3aed' : occupied ? '#1d4ed8' : '#374151';
      const sub = merged ? '🔗 Đang gộp' : occupied ? 'Có khách' : 'Trống';
      return `
              <label for="mcb-${t.id}" style="
                display:flex;flex-direction:column;align-items:center;justify-content:center;
                gap:4px;padding:10px 6px;border-radius:10px;cursor:pointer;
                border:2px solid ${border};background:${bg};
                transition:all 0.15s;position:relative;
              ">
                <input type="checkbox" id="mcb-${t.id}" value="${t.id}"
                  style="position:absolute;top:6px;right:6px;width:16px;height:16px;accent-color:#9333ea;cursor:pointer;"/>
                <span style="font-size:1.1rem;">🪑</span>
                <span style="font-weight:700;font-size:0.92rem;color:${color}">B${t.table_number}</span>
                <span style="font-size:0.62rem;color:#9ca3af;">${sub}</span>
              </label>
            `;
    }).join('')}
        </div>
      </div>`;

    const { value: selectedIds } = await Swal.fire({
      title: '🔗 Gộp bàn',
      html: checkboxHtml,
      showCancelButton: true,
      confirmButtonColor: '#9333ea',
      cancelButtonColor: '#6b7280',
      confirmButtonText: 'Gộp chung',
      cancelButtonText: 'Huỷ',
      reverseButtons: true,
      width: 420,
      preConfirm: () => {
        const checked = [...document.querySelectorAll('[id^="mcb-"]:checked')].map(cb => cb.value);
        if (checked.length === 0) {
          Swal.showValidationMessage('Vui lòng chọn ít nhất 1 bàn!');
          return false;
        }
        return checked;
      }
    });

    if (!selectedIds || selectedIds.length === 0) return;

    for (const sid of selectedIds) {
      const targetTable = tables.find(t => t.id === sid);
      if (!targetTable) continue;
      // Nếu bàn này đang là host của nhóm khác, kéo cả satellite của nó về hostId luôn
      const targetHostId = targetTable.merged_with || targetTable.id;
      if (targetHostId !== hostId && targetHostId !== sid) {
        // Chỉ cập nhật merged_with của các satellite con, KHÔNG di chuyển orders
        await supabase.from('tables')
          .update({ merged_with: hostId })
          .eq('merged_with', targetHostId);
      }
      // Chỉ cập nhật merged_with, KHÔNG đụng đến table_id của orders
      await supabase.from('tables')
        .update({ status: 'occupied', merged_with: hostId, occupied_at: new Date().toISOString() })
        .eq('id', sid);
    }

    await supabase.from('tables')
      .update({ status: 'occupied', occupied_at: new Date().toISOString() })
      .eq('id', hostId);

    fetchTables([hostId, ...selectedIds]);
    setSelectedTable(null);

    const names = selectedIds.map(sid => {
      const t = tables.find(t => t.id === sid);
      return `B${t?.table_number}`;
    }).join(', ');
    Swal.fire({
      title: '🔗 Đã gộp bàn!',
      text: `Bàn ${selectedTable.table_number} đã gộp chung với: ${names}`,
      icon: 'success', toast: true, position: 'top-end',
      showConfirmButton: false, timer: 3000
    });
  }

  async function handleUnmergeTable() {
    if (!selectedTable || !selectedTable.merged_with) return;
    const { data: openOrders, error: ordersError } = await supabase.from('orders')
      .select('id, customer_phone')
      .eq('table_id', selectedTable.id)
      .in('status', OPEN_BILL_STATUSES);
    if (ordersError) {
      Swal.fire('Chưa tách được bàn', 'Không kiểm tra được bill của bàn này. Vui lòng kiểm tra mạng.', 'error');
      return;
    }
    // Bill "Gọi nhân viên" (BAO_BEP) không phải bill của khách: chỉ còn nó thì bàn tách ra là bàn trống.
    const hasOpenBill = (openOrders || []).some(o => o.customer_phone !== 'BAO_BEP');
    const { data: unmerged, error: tableError } = await supabase.from('tables')
      .update({ status: hasOpenBill ? 'occupied' : 'available', merged_with: null, occupied_at: hasOpenBill ? (selectedTable.occupied_at || new Date().toISOString()) : null })
      .eq('id', selectedTable.id)
      .eq('merged_with', selectedTable.merged_with)
      .select('id');
    if (tableError || !unmerged?.length) {
      Swal.fire('Chưa tách được bàn', 'Không lưu được trạng thái bàn. Vui lòng thử lại.', 'error');
      return;
    }
    fetchTables([selectedTable.id, selectedTable.merged_with]);
    setSelectedTable(null);
    Swal.fire({
      title: 'Đã tách bàn!',
      text: `Bàn ${selectedTable.table_number} đã tách ra độc lập.`,
      icon: 'success', toast: true, position: 'top-end',
      showConfirmButton: false, timer: 2000
    });
  }

  async function mergeBills() {
    if (!selectedTable) return;
    const tableBills = getSelectedTableOrders();
    if (tableBills.length <= 1) {
      Swal.fire('Lỗi', 'Không có đủ bill để gộp!', 'error');
      return;
    }

    const { isConfirmed } = await Swal.fire({
      title: 'Gộp bill?',
      html: `Bạn có chắc muốn gộp <b>${tableBills.length} bill</b> của bàn <b>${selectedTable.table_number}</b> thành 1 bill duy nhất?`,
      icon: 'question',
      showCancelButton: true,
      confirmButtonColor: '#7c3aed',
      cancelButtonColor: '#6b7280',
      confirmButtonText: 'Gộp ngay',
      cancelButtonText: 'Huỷ',
      reverseButtons: true
    });

    if (!isConfirmed) return;

    // Lấy bill tạo đầu tiên làm bill gốc
    const sortedBills = [...tableBills].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const mainBill = sortedBills[0];
    const allBillIds = sortedBills.map(b => b.id);
    const otherIds = allBillIds.filter(id => id !== mainBill.id);

    // The RPC moves live database rows with their original IDs. Browser item
    // snapshots must never be used to reconstruct a bill during a merge.
    const { error: rpcErr } = await supabase.rpc('merge_bills_atomic', {
      p_all_bill_ids: allBillIds,
      p_main_bill_id: mainBill.id,
      p_other_bill_ids: otherIds,
      p_new_total: 0,
      p_new_items: []
    });

    if (rpcErr) {
      Swal.fire('Lỗi', 'Gộp bill thất bại, dữ liệu được bảo toàn! ' + rpcErr.message, 'error');
      return;
    }

    fetchTables([selectedTable.id]);
    Swal.fire({
      title: 'Thành công',
      text: 'Đã gộp đơn và dồn các món! (Các bill phụ đã chuyển sang Huỷ)',
      icon: 'success',
      toast: true,
      position: 'top-end',
      showConfirmButton: false,
      timer: 2000
    });
  }

  function formatPrice(price) {
    return new Intl.NumberFormat('vi-VN').format(price) + 'đ';
  }

  function getItemDisplayPrice(item) {
    if (item.price > 0) return formatPrice(item.price);
    let minP = null;
    if (item.options && Array.isArray(item.options)) {
      for (const opt of item.options) {
        if (opt.name && opt.choices && opt.choices.length > 0 && opt.prices) {
          const validPrices = opt.prices.map(p => p != null && String(p).trim() !== '' ? Number(p) : NaN).filter(p => !isNaN(p) && p >= 0);
          if (validPrices.length > 0) {
            const currentMin = Math.min(...validPrices);
            if (minP === null || currentMin < minP) minP = currentMin;
          }
        }
      }
    }
    return minP !== null ? `Từ ${formatPrice(minP)}` : formatPrice(0);
  }

  function formatTime(dateStr) {
    return new Date(dateStr).toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  // Lấy TẤT CẢ đơn hàng của nhóm bàn gộp (host + satellites)
  // Đọc orders theo từng table id, không dựa vào table_id bên trong order
  function getSelectedTableOrders() {
    return getTableGroupOrders(selectedTable, tables, orders);
  }

  const availableCount = tables.filter(t => t.status === 'available' && t.table_type !== 'takeaway').length;
  // Bàn trống mà khách đã chọn món trên điện thoại (chưa gửi lần nào) cũng tính là đang dùng, để lọc
  // "Sử dụng" vẫn thấy 🛒 / "Khách quên gửi món".
  const isTableInUse = t => t.status === 'occupied' || !!cartsByTable[t.id];
  const occupiedCount = tables.filter(t => isTableInUse(t) && t.table_type !== 'takeaway').length;

  const fetchTakeawayOrders = async () => {
    const takeawayTable = tables.find(t => t.table_type === 'takeaway');
    if (!takeawayTable) return;

    // 1. Lấy TẤT CẢ đơn takeaway hôm nay (ngày bán hàng từ 05:00, cùng mốc với trang khách) kèm SĐT để build seq map theo khách
    const { data: allToday } = await supabase
      .from('orders')
      .select('id, created_at, customer_phone')
      .eq('table_id', takeawayTable.id)
      .gte('created_at', shopDayStartISO())
      .order('created_at', { ascending: true });

    // Group theo SĐT (giữ thứ tự xuất hiện đầu tiên), khách mỗi SĐT chia sẻ 1 base code,
    // đơn đầu plain (TW-013), đơn sau thêm suffix (TW-013-2, TW-013-3...)
    const customerOrderMap = new Map();
    const customerFirstSeen = [];
    for (const order of (allToday || [])) {
      const phone = (order.customer_phone || '').trim() || `__anon_${order.id}`;
      if (!customerOrderMap.has(phone)) {
        customerOrderMap.set(phone, []);
        customerFirstSeen.push(phone);
      }
      customerOrderMap.get(phone).push(order);
    }
    const codeMap = new Map();
    customerFirstSeen.forEach((phone, custIdx) => {
      const baseCode = `TW-${String(custIdx + 1).padStart(3, '0')}`;
      const orders = customerOrderMap.get(phone);
      orders.forEach((order, orderIdx) => {
        codeMap.set(order.id, orderIdx === 0 ? baseCode : `${baseCode} Bill ${orderIdx + 1}`);
      });
    });

    // 2. Lấy đơn đang chờ giao để hiển thị
    const { data } = await supabase
      .from('orders')
      .select('*, order_items(*, menu_item:menu_items(name, price))')
      .eq('table_id', takeawayTable.id)
      .eq('kitchen_completed', false)
      .in('status', ['pending', 'preparing'])
      .order('created_at', { ascending: false });

    setTakeawayOrders((data || []).map(o => ({
      ...o,
      orderIds: [o.id],
      displayCode: codeMap.get(o.id) || '',
    })));
  };

  const completeKitchenOrder = async (orderIds) => {
    const ids = Array.isArray(orderIds) ? orderIds : [orderIds];
    await supabase.from('orders').update({ kitchen_completed: true, status: 'completed' }).in('id', ids);
    setTakeawayOrders(prev => prev.filter(o => !o.orderIds?.some(id => ids.includes(id))));
  };

  const cancelTakeawayOrder = async (orderIds, displayCode) => {
    const ids = Array.isArray(orderIds) ? orderIds : [orderIds];
    const confirmed = window.confirm(
      `Huỷ đơn ${displayCode || ''}?\n\nĐơn này sẽ chuyển sang trạng thái "Đã huỷ" và biến mất khỏi danh sách.`
    );
    if (!confirmed) return;
    await supabase
      .from('orders')
      .update({ kitchen_completed: true, status: 'cancelled', payment_method: 'cancelled', ...cancelStamp() })
      .in('id', ids);
    setTakeawayOrders(prev => prev.filter(o => !o.orderIds?.some(id => ids.includes(id))));
  };

  if (loading) {
    return (
      <div className="page-content">
        <div className="empty-state">
          <p>Đang tải...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="page-content" style={{ background: '#f3f4f6', minHeight: '100vh' }}>
      {/* Thông báo đơn hàng mới — dùng tiếng chuông Web Audio (xem ringBell()) thay vì toast */}

      {/* Helper: shared filtered tables + card data */}
      {(() => {
        const takeawayTable = tables.find(t => t.table_type === 'takeaway');
        const filteredTables = tables.filter(t => {
          if (t.table_type === 'takeaway') return false; // always shown as pinned card
          if (filterTab === 'OCCUPIED') return isTableInUse(t);
          if (filterTab === 'EMPTY') return t.status !== 'occupied';
          return true;
        });

        // ── Bảng màu nhóm bàn gộp ──
        const GROUP_PALETTES = [
          { bg: '#fff7ed', border: '#fb923c', text: '#c2410c', sub: '#ea580c', badge: '#ea580c' },
          { bg: '#f0fdf4', border: '#4ade80', text: '#15803d', sub: '#16a34a', badge: '#16a34a' },
          { bg: '#fef3c7', border: '#fbbf24', text: '#b45309', sub: '#d97706', badge: '#d97706' },
          { bg: '#fce7f3', border: '#f472b6', text: '#be185d', sub: '#db2777', badge: '#db2777' },
          { bg: '#ecfdf5', border: '#34d399', text: '#065f46', sub: '#059669', badge: '#059669' },
          { bg: '#fff1f2', border: '#fb7185', text: '#be123c', sub: '#e11d48', badge: '#e11d48' },
          { bg: '#f0f9ff', border: '#38bdf8', text: '#0369a1', sub: '#0284c7', badge: '#0284c7' },
        ];
        const mergedHostIds = [...new Set(filteredTables.filter(t => t.merged_with).map(t => t.merged_with))];
        const groupColorMap = {};
        mergedHostIds.forEach((hid, idx) => { groupColorMap[hid] = GROUP_PALETTES[idx % GROUP_PALETTES.length]; });

        const tableCard = (table, compact = false) => {
          const isOccupied = table.status === 'occupied';
          const isMergedSatellite = !!table.merged_with;
          const isHost = !isMergedSatellite && !!groupColorMap[table.id];
          const hostIdCard = table.merged_with || table.id;
          // Cộng dồn orders của cả nhóm gộp (host + satellites) để hiển thị tổng tiền chính xác
          const tableBills = getTableGroupOrders(table, tables, orders);
          const isKitchenAlerting = !!kitchenAlertTables[table.id] || !!kitchenAlertTables[hostIdCard];
          // Giỏ khách chọn trên điện thoại chưa gửi (đúng bàn khách quét mã)
          const custCart = cartsByTable[table.id] || null;
          // Yêu cầu ưu đãi — hiện ĐỦ mọi kênh đang chờ, chỉ trên thẻ bàn host của nhóm
          const tableReviewReqs = isMergedSatellite
            ? []
            : reviewRequests.filter(r => r.host_table_id === hostIdCard);
          const groupColor = groupColorMap[hostIdCard] || null;
          const totalAmount = sumOrderItems(tableBills);
          const guestCount = tableBills.length;
          const hasPrintError = tableBills.some(o => o.print_jobs && o.print_jobs.some(pj => isUnresolvedBadJob(pj, o)));
          const unsentKitchenCount = tableBills.reduce((s, o) => s + unsentKitchenOf(o).length, 0);
          // Bill của bàn đã dùng vòng xoay may mắn chưa — báo cho nhân viên biết,
          // vì mỗi bill chỉ được nhận 1 lần quà (xem /api/lucky/spin).
          const hasLuckyWheel = tableBills.some(o => (o.order_items || []).some(isLuckyWheelOutcome));
          // Lượt quay CHƯA vào bill của bàn này (chờ Quan tâm Zalo / lỗi hệ thống)
          const luckyCard = luckyByHost[hostIdCard];
          // KM mua N tặng 1 — Mang về gộp nhiều khách khác nhau nên bỏ qua ở đây
          const giftElig = table.table_type !== 'takeaway' ? giftEligibilityFor(tableBills) : { availableGiftSlots: 0, hasGiftInBill: false, shortGifts: 0, missingItems: 0 };
          let timeElapsed = '';
          if (isOccupied && table.occupied_at) {
            const diffMs = Date.now() - new Date(table.occupied_at).getTime();
            const h = Math.floor(diffMs / 3600000);
            const m = Math.floor((diffMs % 3600000) / 60000);
            timeElapsed = h > 0 ? `${h}g ${m}p` : `${m}p`;
          }
          const hostTableCard = isMergedSatellite ? tables.find(t => t.id === table.merged_with) : null;

          const openHistory = (e) => {
            e.stopPropagation();
            openTableHistory(table);
          };

          return (
            <div
              key={table.id}
              className={`table-flow-card${isKitchenAlerting ? ' kitchen-alert-blink' : custCart?.forgot ? ' cart-forgot-blink' : ''}`}
              onClick={() => { quietCartBell(table.id); setSelectedTable(table); if (!isOccupied) setAddingToOrder('admin'); }}
              style={{
                background: isKitchenAlerting ? 'linear-gradient(145deg, #ef4444, #b91c1c)' : groupColor ? groupColor.bg : isOccupied ? '#dbeafe' : 'white',
                border: `2px solid ${isKitchenAlerting ? '#991b1b' : groupColor ? groupColor.border : isOccupied ? '#93c5fd' : '#e5e7eb'}`,
                borderRadius: compact ? 12 : 16,
                padding: compact ? '12px var(--table-card-inset, 12px) 10px' : '14px var(--table-card-inset, 14px) 12px',
                cursor: 'pointer',
                minHeight: compact ? 80 : 90,
                minWidth: 0, // KHÔNG cho thẻ nới rộng quá ô lưới (mặc định grid item = min-content
                             // → nhiều biểu tượng sẽ kéo thẻ rộng ra, đẩy bàn khác ra ngoài màn hình)
                display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
                boxShadow: isKitchenAlerting ? '0 0 0 4px rgba(239,68,68,0.25), 0 8px 24px rgba(185,28,28,0.45)' : groupColor ? `0 2px 10px ${groupColor.border}40` : isOccupied ? '0 2px 8px rgba(37,99,235,0.10)' : '0 1px 4px rgba(0,0,0,0.06)',
                position: 'relative', transition: 'transform 0.1s, box-shadow 0.1s',
              }}
            >
              {isMergedSatellite && groupColor && (
                <div style={{ position: 'absolute', top: -10, left: '50%', transform: 'translateX(-50%)', background: groupColor.badge, color: 'white', borderRadius: 100, padding: '2px 8px', fontSize: '0.6rem', fontWeight: 700, whiteSpace: 'nowrap', zIndex: 10 }}>
                  🔗 B{hostTableCard?.table_number}
                </div>
              )}
              {isHost && groupColor && (
                <div style={{ position: 'absolute', top: -10, left: '50%', transform: 'translateX(-50%)', background: groupColor.badge, color: 'white', borderRadius: 100, padding: '2px 8px', fontSize: '0.6rem', fontWeight: 700, whiteSpace: 'nowrap', zIndex: 10 }}>
                  👑 Host
                </div>
              )}
              {/* History button - top right */}
              <div onClick={openHistory} style={{ position: 'absolute', top: 1, right: 4, opacity: 0.55 }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={groupColor ? groupColor.border : isOccupied ? '#3b82f6' : '#9ca3af'} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
              </div>
              <div className="table-card-heading">
                <div style={{ fontSize: compact ? '1rem' : '1.1rem', fontWeight: 800, color: groupColor ? groupColor.text : isOccupied ? '#1d4ed8' : '#1f2937', flexShrink: 0 }}>
                  B{table.table_number}
                </div>
                {/* Icons share the heading's wrapping flow rather than reserving a separate column. */}
                <div className="table-card-icons">
                {hasPrintError && (
                  <div title="Có món chưa in được — mở bàn để In lại" style={{ background: '#fef2f2', color: '#dc2626', borderRadius: '50%', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid #fecaca' }}>
                    <Printer size={12} strokeWidth={2} />
                  </div>
                )}
                {hasLuckyWheel && (
                  <div title="Bill đã dùng vòng xoay may mắn" style={{ background: '#fdf4ff', color: '#a21caf', borderRadius: '50%', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid #f5d0fe', fontSize: '0.7rem' }}>
                    🎰
                  </div>
                )}
                {luckyCard?.top && luckyCard.top !== 'auto_approved' && (() => {
                  const LUCKY_BADGE = {
                    error:      { icon: '⚠️', bg: '#fef2f2', color: '#dc2626', bd: '#fecaca', blink: true,  title: 'Lỗi: khách đã Quan tâm Zalo nhưng quà CHƯA vào bill — bấm để xử lý' },
                    need_phone: { icon: '⏳', bg: '#eff6ff', color: '#1d4ed8', bd: '#bfdbfe', blink: true, title: 'Đang tự duyệt quà sau khi khách mở Zalo' },
                    auto_pending: { icon: '⚠️', bg: '#fff7ed', color: '#c2410c', bd: '#fed7aa', blink: true, title: 'Đã tự duyệt, đang hoàn tất quà vào bill — bấm xem' },
                    choose_gift: { icon: '🎁', bg: '#eff6ff', color: '#1d4ed8', bd: '#bfdbfe', blink: false, title: 'Đã tự duyệt — chờ khách chọn món/nước quà' },
                    auto_approved: { icon: '✅', bg: '#f0fdf4', color: '#15803d', bd: '#bbf7d0', blink: false, title: 'Đã tự duyệt — quà đã vào bill. Bấm xem quà và tình trạng in' },
                    waiting:    { icon: '⏳', bg: '#fffbeb', color: '#b45309', bd: '#fde68a', blink: false, title: 'Khách đang chờ Quan tâm Zalo để nhận quà — bấm xem' },
                    blocked:    { icon: '⛔', bg: '#f3f4f6', color: '#6b7280', bd: '#e5e7eb', blink: false, title: 'Lượt quay bị chặn — bấm xem' },
                  };
                  const b = LUCKY_BADGE[luckyCard.top] || LUCKY_BADGE.waiting;
                  return (
                    <div
                      className={b.blink ? 'review-req-blink' : undefined}
                      title={b.title}
                      onClick={(e) => { e.stopPropagation(); setLuckyModal({ hostTableId: hostIdCard, tableNumber: table.table_number }); }}
                      style={{
                        background: b.bg, color: b.color, border: `1px solid ${b.bd}`,
                        borderRadius: '50%', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center',
                        fontSize: '0.7rem', cursor: 'pointer',
                      }}
                    >
                      {b.icon}
                    </div>
                  );
                })()}
                {(draftsByTable[table.id] || []).reduce((s, d) => s + d.qty, 0) > 0 && (
                  <div
                    title="Món đã chọn cho bàn này nhưng CHƯA bấm Gửi đi"
                    style={{ background: '#dbeafe', color: '#1d4ed8', borderRadius: 100, padding: '3px 7px', display: 'flex', alignItems: 'center', gap: 3, border: '1px solid #93c5fd', fontSize: '0.65rem', fontWeight: 800, whiteSpace: 'nowrap' }}
                  >
                    🛒 {(draftsByTable[table.id] || []).reduce((s, d) => s + d.qty, 0)} chưa gửi
                  </div>
                )}
                {custCart && !custCart.forgot && (
                  <button
                    type="button"
                    className="cart-pill"
                    title={`Khách đã chọn ${custCart.count} món trên điện thoại ${cartMinutesText(custCart.ageMs)}, CHƯA bấm Gửi — bấm để xem giỏ, Gửi hộ`}
                    onClick={(e) => { e.stopPropagation(); openCartView(table); }}
                  >
                    🛒 {custCart.count}&nbsp;món · {cartMinutesText(custCart.ageMs)}
                  </button>
                )}
                {unsentKitchenCount > 0 && (
                  <div
                    className="review-req-blink"
                    title="Có món bếp chưa có phiếu bếp — mở bàn, bấm In bếp"
                    style={{ background: '#fff7ed', color: '#c2410c', borderRadius: 100, padding: '3px 7px', display: 'flex', alignItems: 'center', gap: 3, border: '1px solid #fdba74', fontSize: '0.65rem', fontWeight: 800, whiteSpace: 'nowrap' }}
                  >
                    🍳 {unsentKitchenCount} chưa báo bếp
                  </div>
                )}
                {giftElig.shortGifts > 0 && (
                  <div
                    className="review-req-blink"
                    title={`Khách đã bớt món — quà tặng đang thiếu ${giftElig.missingItems} món mới đủ ${promoConfig.threshold} món. Báo khách gọi thêm.`}
                    style={{ background: '#fff7ed', color: '#c2410c', borderRadius: 100, padding: '3px 7px', display: 'flex', alignItems: 'center', gap: 3, border: '1px solid #fdba74', fontSize: '0.65rem', fontWeight: 800, whiteSpace: 'nowrap' }}
                  >
                    ⚠🎁 thiếu {giftElig.missingItems}
                  </div>
                )}
                {giftElig.availableGiftSlots > 0 && (
                  <div
                    title="Đủ điều kiện nhận quà — bấm để chọn quà cho khách"
                    onClick={(e) => { e.stopPropagation(); setSelectedTable(table); setGiftPickerHostId(hostIdCard); }}
                    style={{ background: '#fef3c7', color: '#b45309', borderRadius: 100, padding: '3px 7px', display: 'flex', alignItems: 'center', gap: 3, border: '1px solid #fde68a', fontSize: '0.65rem', fontWeight: 800, cursor: 'pointer' }}
                  >
                    🎁 {giftElig.availableGiftSlots}
                  </div>
                )}
                </div>
                {(giftElig.hasGiftInBill || luckyCard?.top === 'auto_approved') && (
                <div className="table-card-reward-status">
                {giftElig.hasGiftInBill && (
                  <div title="Bill đã có món tặng — nhớ mang ra cho khách" style={{ background: '#f0fdf4', color: '#15803d', borderRadius: '50%', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid #bbf7d0', fontSize: '0.7rem' }}>
                    🎁
                  </div>
                )}
                {luckyCard?.top === 'auto_approved' && (
                  <button
                    type="button"
                    className="table-auto-approved"
                    title="Đã tự duyệt — quà đã vào bill. Bấm xem quà và tình trạng in"
                    onClick={(e) => { e.stopPropagation(); setLuckyModal({ hostTableId: hostIdCard, tableNumber: table.table_number }); }}
                  >
                    <Check size={12} aria-hidden="true" />
                    <span>Tự duyệt</span>
                  </button>
                )}
                </div>
                )}
              </div>
              {custCart?.forgot && (
                <div
                  role="button"
                  tabIndex={0}
                  className="cart-forgot-bar"
                  title={`Khách chọn ${custCart.forgotCount} món ${cartMinutesText(custCart.ageMs)} mà chưa bấm Gửi — bấm để xem giỏ, Gửi hộ. Bấm Tắt để tắt báo (khách sửa giỏ sẽ báo lại)`}
                  onClick={(e) => { e.stopPropagation(); openCartView(table); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); openCartView(table); } }}
                >
                  <span>🛒 Quên gửi {custCart.forgotCount}&nbsp;món · {cartMinutesText(custCart.ageMs)}</span>
                  <button type="button" className="cart-forgot-off" onClick={(e) => { e.stopPropagation(); quietCartBell(table.id); dismissCustomerCart(table); }}>Tắt</button>
                </div>
              )}
              {custCart?.forgot && cartBellBlocked && (
                <div className="cart-forgot-mute" title="Trình duyệt chưa cho phát tiếng — chạm vào màn hình một lần để bật chuông">🔇 Chạm để bật chuông</div>
              )}
              {tableReviewReqs.length > 0 && (
                <div style={{ display: 'flex', gap: 3, marginTop: 4, flexWrap: 'wrap' }}>
                  {tableReviewReqs.map(req => {
                    const c = getChannel(req.channel);
                    return (
                      <div
                        key={req.id}
                        className="review-req-blink"
                        onClick={e => { e.stopPropagation(); openReviewModal(req); }}
                        title={`${req.customer_name || 'Khách'} xin ưu đãi ${c.name}`}
                        style={{
                          background: c.color, color: 'white', borderRadius: 6,
                          minWidth: 22, height: 20, padding: '0 5px',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          fontSize: '0.68rem', fontWeight: 800, cursor: 'pointer',
                          boxShadow: '0 1px 4px rgba(15,23,42,0.3)',
                        }}
                      >
                        {c.icon}
                      </div>
                    );
                  })}
                </div>
              )}
              {isOccupied ? (
                <div style={{ marginTop: 6 }}>
                  <div style={{ fontSize: '0.7rem', color: groupColor ? groupColor.sub : '#3b82f6', fontWeight: 500, marginBottom: 2 }}>
                    {timeElapsed} • {guestCount} khách
                  </div>
                  <div style={{ fontSize: compact ? '0.82rem' : '0.88rem', fontWeight: 700, color: groupColor ? groupColor.text : '#1d4ed8' }}>
                    {totalAmount.toLocaleString('vi-VN')}đ
                  </div>
                </div>
              ) : <div />}
              <div style={{ position: 'absolute', bottom: 6, right: 6 }}
                onClick={e => { e.stopPropagation(); setShowQR(table); }}>
                <QrCode size={12} style={{ color: groupColor ? groupColor.border : isOccupied ? '#93c5fd' : '#d1d5db' }} />
              </div>
            </div>
          );
        };


        if (isMobile) {
          // ── Mobile: KiotViet fullscreen 2-col ──
          return (
            <>
              {/* Underline Tabs */}
              <div style={{ background: 'white', borderBottom: '1px solid #e5e7eb', position: 'sticky', top: 0, zIndex: 10 }}>
                <div style={{ display: 'flex' }}>
                  {[{ key: 'ALL', label: `Tất cả (${tables.filter(t => t.table_type !== 'takeaway').length})` }, { key: 'OCCUPIED', label: `Sử dụng (${occupiedCount})` }, { key: 'EMPTY', label: `Còn trống (${availableCount})` }].map(tab => (
                    <button key={tab.key} onClick={() => setFilterTab(tab.key)} style={{
                      flex: 1, padding: '14px 8px', border: 'none', background: 'none',
                      fontSize: '0.95rem', fontWeight: 600, cursor: 'pointer',
                      color: filterTab === tab.key ? '#2563eb' : '#6b7280',
                      borderBottom: filterTab === tab.key ? '2.5px solid #2563eb' : '2.5px solid transparent',
                    }}>{tab.label}</button>
                  ))}
                </div>
              </div>
              {/* Bàn mở quá lâu (quên đóng / quên thanh toán) */}
              <LongOpenTables tables={tables} onOpen={t => setSelectedTable(t)} />
              {/* Takeaway pinned card */}
              {takeawayTable && (
                <div style={{ margin: '8px 8px 0', background: '#eff6ff', border: '2px solid #bfdbfe', borderRadius: 16, padding: '14px', gridColumn: '1 / -1' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                    {financeDoor(<>
                    <span style={{ fontSize: '1.8rem' }}>🛵</span>
                    <div>
                      <div style={{ fontWeight: 800, fontSize: '1.1rem', color: '#1d4ed8' }}>
                        {takeawayTable.table_name || 'Mang về'}
                      </div>
                      <div style={{ fontSize: '0.75rem', color: '#3b82f6' }}>
                        {takeawayOrders.length > 0 ? `${takeawayOrders.length} đơn đang chờ giao` : 'Chưa có đơn nào'}
                      </div>
                    </div>
                    </>)}
                    <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                      <button
                        onClick={onViewOrders}
                        style={{ padding: '8px 14px', background: '#2563eb', color: 'white', border: 'none', borderRadius: 8, fontWeight: 600, fontSize: '0.82rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}
                      >
                        <ShoppingBag size={14} /> Xem đơn
                      </button>
                      <button
                        onClick={() => setShowQR(takeawayTable)}
                        style={{ padding: '8px 12px', background: 'white', color: '#2563eb', border: '1.5px solid #bfdbfe', borderRadius: 8, fontWeight: 600, fontSize: '0.82rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}
                      >
                        <QrCode size={14} /> QR
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {/* 3-col grid edge-to-edge */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, padding: '8px 8px 24px' }}>
                {filteredTables.map(t => tableCard(t, false))}
                <div onClick={() => setShowAddModal(true)} style={{
                  border: '1.5px dashed #d1d5db', borderRadius: 16, minHeight: 110,
                  display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                  cursor: 'pointer', color: '#9ca3af', gap: 6, background: 'white',
                }}>
                  <Plus size={24} strokeWidth={1.5} />
                  <span style={{ fontSize: '0.82rem', fontWeight: 500 }}>Thêm bàn</span>
                </div>
              </div>
            </>
          );
        }

        // ── Desktop: KiotViet 2-pane POS layout ──
        const desktopOrderDetail = () => {
          if (!selectedTable) return (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#9ca3af', flexDirection: 'column', gap: 10 }}>
              <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity="0.3"><rect x="3" y="7" width="18" height="10" rx="2" /><path d="M6 7V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" /><line x1="12" y1="12" x2="12" y2="12" /></svg>
              <p style={{ fontSize: '0.9rem' }}>Chọn bàn để xem đơn hàng</p>
            </div>
          );
          const tableBills = getSelectedTableOrders();
          // ── Collect ALL items from ALL orders (same as mobile) ──
          const allOrderItems = tableBills.flatMap(order =>
            (order.order_items || []).map(item => ({ ...item, _orderId: order.id }))
          );
          // Tính thẳng từ order_items đã gom ở trên — không dùng cột total_amount cache
          const totalAmount = allOrderItems.reduce((s, i) => s + (Number(i.unit_price) || 0) * (Number(i.quantity) || 0), 0);
          return (
            <>
              {/* Order header */}
              <div style={{ padding: '8px 12px', borderBottom: '1px solid #e5e7eb', display: 'flex', alignItems: 'center', gap: 8, background: 'white', flexShrink: 0 }}>
                <div style={{ background: '#2563eb', color: 'white', borderRadius: 6, padding: '4px 14px', fontSize: '0.9rem', fontWeight: 700 }}>B{selectedTable.table_number}</div>
                <button style={{ background: 'none', border: '1px solid #e5e7eb', borderRadius: 6, padding: '4px 8px', cursor: 'pointer', color: '#6b7280' }}>+</button>
                <div style={{ flex: 1, background: '#f9fafb', borderRadius: 6, padding: '6px 12px', fontSize: '0.82rem', color: '#9ca3af', border: '1px solid #f3f4f6', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Search size={13} /><span>Tìm khách hàng</span>
                </div>
                <span style={{ background: '#f0fdf4', color: '#16a34a', borderRadius: 100, padding: '4px 10px', fontSize: '0.72rem', fontWeight: 600, border: '1px solid #bbf7d0' }}>giá khuyến mãi</span>
                <button onClick={() => setAddingToOrder('admin')} style={{ background: '#2563eb', color: 'white', border: 'none', borderRadius: 6, padding: '6px 14px', cursor: 'pointer', fontSize: '0.85rem', fontWeight: 600 }}>+ Thêm món</button>
              </div>
              {(() => {
                const g = selectedTable && selectedTable.table_type !== 'takeaway' ? giftEligibilityFor(getSelectedTableOrders()) : null;
                return g?.shortGifts > 0 && (
                  <div role="status" style={{ margin: '6px 12px', padding: '8px 12px', borderRadius: 10, background: '#fff7ed', border: '1px solid #fdba74', color: '#9a3412', fontSize: '0.85rem', fontWeight: 600, lineHeight: 1.4 }}>
                    ⚠🎁 Khách đã bớt món: quà tặng đang thiếu <b>{g.missingItems} món</b> mới đủ {promoConfig.threshold} món. Báo khách gọi thêm (quà vẫn giữ trong bill).
                  </div>
                );
              })()}
              {/* Items grouped by bill */}
              <div style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
                {tableBills.length === 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#9ca3af', fontSize: '0.9rem' }}>Chưa có món nào</div>
                ) : tableBills.map((order, billIdx) => {
                  const billItems = (order.order_items || []).map(item => ({ ...item, _orderId: order.id }));
                  const unprintedIds = unprintedItemIds(order); // món chưa in được → đánh dấu
                  const unsentKitchenIds = new Set(unsentKitchenOf(order).map(i => i.id));
                  return (
                    <div key={order.id}>
                      {/* Bill Header Row */}
                      {(
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', background: '#f8fafc', borderBottom: '1px solid #e5e7eb', borderTop: billIdx > 0 ? '2px solid #e5e7eb' : 'none' }}>
                          <span style={{ background: '#2563eb', color: 'white', borderRadius: 10, padding: '1px 8px', fontSize: '0.7rem', fontWeight: 700 }}>#{billIdx + 1}</span>
                          <span style={{ fontWeight: 700, fontSize: '0.85rem', color: '#111827' }}>👤 {orderWhoLabel(order)}</span>
                          {renderOrderTime(order)}
                          <span style={{
                            fontSize: '0.68rem', fontWeight: 700, padding: '2px 7px', borderRadius: 20,
                            background: order.status === 'pending' ? '#fef3c7' : '#dbeafe',
                            color: order.status === 'pending' ? '#d97706' : '#2563eb',
                          }}>
                            {order.status === 'pending' ? 'Chờ' : 'Đang làm'}
                          </span>
                          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                            {/* In món: tự chọn món cần in (bếp / quầy) */}
                            <button
                              onClick={() => openManualPrint(order)}
                              style={{ background: '#f0fdf4', border: '1.5px solid #86efac', borderRadius: 6, color: '#16a34a', cursor: 'pointer', padding: '3px 10px', fontSize: '0.76rem', fontWeight: 700 }}
                            >🖨 In món</button>
                            {/* In bill */}
                            <button
                              onClick={async () => {
                                const items = (order.order_items || []);
                                const total = items.reduce((s, i) => s + i.unit_price * i.quantity, 0);
                                const { isConfirmed } = await Swal.fire({
                                  title: '🖨 In hoá đơn?',
                                  html: `In hoá đơn bàn <strong>${selectedTable?.table_number}</strong>?<br/><span style="color:#dc2626;font-weight:700;font-size:1.1em">Tổng: ${total.toLocaleString('vi-VN')}đ</span>`,
                                  showCancelButton: true,
                                  confirmButtonText: '🖨 In ngay',
                                  cancelButtonText: 'Huỷ',
                                  confirmButtonColor: '#2563eb',
                                  reverseButtons: true,
                                });
                                if (!isConfirmed) return;
                                const { success, error: printErr } = await sendTableSummaryPrintJob(supabase, [order.id]);
                                if (success) {
                                  Swal.fire({ title: 'Đã gửi lệnh in!', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
                                } else {
                                  Swal.fire('Lỗi in', printErr || 'Không kết nối được máy in', 'error');
                                }
                              }}
                              style={{ background: '#fff7ed', border: '1.5px solid #fed7aa', borderRadius: 6, color: '#ea580c', cursor: 'pointer', padding: '3px 10px', fontSize: '0.76rem', fontWeight: 700 }}
                            >🖨 In</button>
                            {/* Huỷ bill */}
                            <button
                              onClick={async () => {
                                const confirm = await Swal.fire({
                                  title: 'Huỷ bill?',
                                  text: `Xác nhận huỷ bill của "${order.customer_name}"?`,
                                  icon: 'warning', showCancelButton: true,
                                  confirmButtonText: 'Huỷ bill', cancelButtonText: 'Giữ lại',
                                  confirmButtonColor: '#ef4444', reverseButtons: true,
                                });
                                if (!confirm.isConfirmed) return;
                                if (!(await cancelSingleBill(order.id))) return;
                                Swal.fire({ title: 'Đã huỷ', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
                              }}
                              style={{ background: '#fff1f2', border: '1.5px solid #fecdd3', borderRadius: 6, color: '#dc2626', cursor: 'pointer', padding: '3px 10px', fontSize: '0.76rem', fontWeight: 700 }}
                            >✕ Huỷ</button>
                            {/* Chuyển bàn */}
                            <button
                              onClick={() => openMoveBillsDialog(order)}
                              style={{ background: '#e0e7ff', border: '1.5px solid #a5b4fc', borderRadius: 6, color: '#4f46e5', cursor: 'pointer', padding: '3px 10px', fontSize: '0.76rem', fontWeight: 700 }}
                            >➜ Chuyển bàn</button>
                          </div>
                        </div>
                      )}
                      {/* Báo món chưa in được + nút In lại (nếu có) */}
                      {renderPrintErrorPanel(order)}
                      {renderUnsentKitchenPanel(order)}
                      {/* Items in this bill */}
                      {billItems.map((item, idx) => {
                        const optionText = item.item_options?.map(o => o.choice).join(', ') || '';
                        const isEditingThisPrice = desktopInlinePriceItem === item.id;
                        const subtotal = item.unit_price * item.quantity;
                        return (
                          <div key={item.id} style={{ display: 'flex', alignItems: 'flex-start', padding: '9px 12px', borderBottom: '1px solid #f3f4f6', gap: 8, background: isEditingThisPrice ? '#fefce8' : 'white', transition: 'background 0.15s' }}>
                            {/* Index */}
                            <span style={{ color: '#9ca3af', fontSize: '0.78rem', minWidth: 16, paddingTop: 3, flexShrink: 0 }}>{idx + 1}.</span>

                            {/* Name + option + note */}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ fontWeight: 600, fontSize: '0.88rem', color: '#111827', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                {item.menu_item?.name || item.item_name || item.name}
                                {unprintedIds.has(item.id) && <span title="Món này chưa in được" style={{ fontSize: '0.62rem', background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca', borderRadius: 4, padding: '1px 6px', fontWeight: 800 }}>🖨️ chưa in</span>}
                                {unsentKitchenIds.has(item.id) && <span title="Món bếp chưa có phiếu bếp — bấm In bếp ở đầu bill" style={{ fontSize: '0.62rem', background: '#fff7ed', color: '#c2410c', border: '1px solid #fdba74', borderRadius: 4, padding: '1px 6px', fontWeight: 800 }}>🍳 chưa báo bếp</span>}
                                {item.added_by_name && <span style={{ fontSize: '0.62rem', background: '#eff6ff', color: '#2563eb', borderRadius: 4, padding: '1px 6px', fontWeight: 700 }}>👤 NV: {item.added_by_name}</span>}
                              </div>
                              {optionText ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 1 }}>
                                  <span style={{ fontSize: '0.75rem', color: '#6b7280' }}>{optionText}</span>
                                  {item.menu_item && (
                                    <div
                                      onClick={() => { setOptionModalItem(item.menu_item); setSelectedOptions({}); setOptionQuantity(item.quantity); setOptionNote(''); setEditingPrice(false); setCustomPrice(null); }}
                                      style={{ width: 11, height: 11, background: '#ef4444', borderRadius: 2, cursor: 'pointer', flexShrink: 0 }}
                                      title="Sửa khẩu vị"
                                    />
                                  )}
                                </div>
                              ) : item.menu_item ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4 }}>
                                  <span style={{ fontSize: '0.72rem', color: '#d1d5db', fontStyle: 'italic' }}>chưa chọn khẩu vị</span>
                                </div>
                              ) : null}

                              {/* THE 3 ACTION BUTTONS UNDER THE ITEM NAME */}
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                                {item.menu_item && (
                                  <button
                                    onClick={() => {
                                      const current = {};
                                      (item.item_options || []).forEach(o => { current[o.name] = o.choice; });
                                      setSelectedOptions(current);
                                      setOptionQuantity(item.quantity);
                                      setOptionNote(item.note || '');
                                      setEditingOrderItem({ orderId: item._orderId, itemId: item.id });
                                      const fullItem = menuItems.find(m => m.id === item.menu_item_id) || item.menu_item;
                                      setOptionModalItem(fullItem);
                                      setEditingPrice(false);
                                      setCustomPrice(null);
                                    }}
                                    style={{ display: 'flex', alignItems: 'center', gap: 4, background: '#eff6ff', color: '#2563eb', border: '1px solid #bfdbfe', borderRadius: 4, padding: '2px 8px', cursor: 'pointer', fontSize: '0.75rem', fontWeight: 600 }}
                                  >
                                    🖊 Đổi loại
                                  </button>
                                )}
                              </div>

                            </div>

                            {/* Qty controls */}
                            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, paddingTop: 1 }}>
                              <button onClick={() => updateItemQuantity(item._orderId, item.id, item.quantity, -1)} style={{ width: 22, height: 22, border: '1px solid #d1d5db', borderRadius: 4, background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.85rem' }}>−</button>
                              <input
                                type="number"
                                min={1}
                                value={editingQty[item.id] !== undefined ? editingQty[item.id] : item.quantity}
                                onChange={e => {
                                  const val = e.target.value;
                                  setEditingQty(prev => ({ ...prev, [item.id]: val }));
                                }}
                                onBlur={async () => {
                                  const val = editingQty[item.id];
                                  if (val !== undefined) {
                                    const parsed = parseInt(val, 10);
                                    if (!isNaN(parsed) && parsed > 0 && parsed !== item.quantity) {
                                      const change = parsed - item.quantity;
                                      await updateItemQuantity(item._orderId, item.id, item.quantity, change);
                                    }
                                    setEditingQty(prev => { const next = { ...prev }; delete next[item.id]; return next; });
                                  }
                                }}
                                onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); }}
                                style={{ width: 32, fontSize: '0.85rem', fontWeight: 600, textAlign: 'center', border: '1px solid transparent', background: 'transparent', outline: 'none', color: '#2563eb', padding: 0 }}
                              />
                              <button onClick={() => updateItemQuantity(item._orderId, item.id, item.quantity, 1)} style={{ width: 22, height: 22, border: '1px solid #d1d5db', borderRadius: 4, background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.85rem' }}>+</button>
                            </div>

                            {/* Unit price — inline editable */}
                            <div style={{ flexShrink: 0, paddingTop: 1 }}>
                              {isEditingThisPrice ? (
                                <input
                                  type="text" inputMode="numeric" pattern="[0-9]*" autoFocus
                                  value={desktopInlinePriceVal}
                                  onChange={e => setDesktopInlinePriceVal(e.target.value.replace(/\D/g, ''))}
                                  onBlur={async () => {
                                    const newP = parseInt(desktopInlinePriceVal, 10);
                                    if (!isNaN(newP) && newP >= 0) await updateItemPrice(item._orderId, item.id, newP);
                                    setDesktopInlinePriceItem(null);
                                  }}
                                  onKeyDown={async e => {
                                    if (e.key === 'Enter') {
                                      const newP = parseInt(desktopInlinePriceVal, 10);
                                      if (!isNaN(newP) && newP >= 0) await updateItemPrice(item._orderId, item.id, newP);
                                      setDesktopInlinePriceItem(null);
                                    } else if (e.key === 'Escape') setDesktopInlinePriceItem(null);
                                  }}
                                  style={{ width: 72, textAlign: 'right', border: '1.5px solid #ef4444', borderRadius: 4, padding: '2px 4px', fontSize: '0.82rem', outline: 'none', fontWeight: 600, background: 'white' }}
                                />
                              ) : (
                                <span
                                  onClick={() => { setDesktopInlinePriceItem(item.id); setDesktopInlinePriceVal(String(item.unit_price)); }}
                                  style={{ display: 'block', minWidth: 65, textAlign: 'right', fontSize: '0.82rem', color: '#374151', cursor: 'pointer', padding: '2px 4px', borderRadius: 4, border: '1.5px solid transparent' }}
                                  title="Click để sửa giá"
                                >{item.unit_price.toLocaleString('vi-VN')}</span>
                              )}
                            </div>

                            {/* Subtotal */}
                            <span style={{ minWidth: 68, textAlign: 'right', fontSize: '0.85rem', fontWeight: 700, color: '#111827', flexShrink: 0, paddingTop: 3 }}>{subtotal.toLocaleString('vi-VN')}</span>

                            {/* Action icons */}
                            <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0, paddingTop: 1 }}>
                              <button
                                title="Xóa món"
                                onClick={() => updateItemQuantity(item._orderId, item.id, item.quantity, -item.quantity)}
                                style={{ width: 24, height: 24, border: '1px solid #fca5a5', borderRadius: 4, background: '#fff5f5', cursor: 'pointer', fontSize: '0.8rem', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#ef4444' }}
                              ><Trash2 size={13} /></button>
                            </div>

                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
              {/* Footer total */}
              <div style={{ padding: '8px 14px', background: '#f9fafb', borderTop: '1px solid #e5e7eb', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexShrink: 0 }}>
                <span style={{ fontSize: '0.85rem', color: '#374151' }}>Tổng tiền đ:</span>
                <span style={{ fontSize: '1rem', fontWeight: 800, color: '#1d4ed8' }}>{totalAmount.toLocaleString('vi-VN')}</span>
              </div>

              {/* Nút Gộp Bill Desktop */}

              {
                tableBills.length > 1 && (
                  <div style={{ padding: '8px 12px', borderTop: '1px solid #e5e7eb', background: '#f8fafc', flexShrink: 0 }}>
                    <button
                      onClick={mergeBills}
                      style={{ flex: 1, width: '100%', padding: '10px', border: '1.5px dashed #8b5cf6', borderRadius: 8, background: '#f5f3ff', color: '#7c3aed', fontWeight: 700, cursor: 'pointer', fontSize: '0.9rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                      🔗 Gộp tất cả {tableBills.length} bill lại thành 1
                    </button>
                  </div>
                )
              }
              {/* Action buttons */}
              <div style={{ display: 'flex', gap: 8, padding: '10px 12px', borderTop: '1px solid #e5e7eb', background: 'white', flexShrink: 0 }}>
                <button
                  onClick={() => { if (selectedTable) openTableHistory(selectedTable); }}
                  style={{ flex: 1, padding: '10px', border: '1.5px solid #2563eb', borderRadius: 8, background: '#eff6ff', color: '#1d4ed8', fontWeight: 600, cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  🕐 Lịch sử
                </button>
                <button onClick={handlePrintInvoice} style={{ flex: 1, padding: '10px', border: '1.5px solid #e5e7eb', borderRadius: 8, background: 'white', color: '#374151', fontWeight: 600, cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  📄 In tạm tính
                </button>
                <button
                  onClick={handleMergeTable}
                  title="Chuyển tất cả bill sang bàn khác"
                  style={{ flex: 1, padding: '10px', border: '1.5px solid #d8b4fe', borderRadius: 8, background: '#fdf4ff', color: '#9333ea', fontWeight: 700, cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  <Users size={16} strokeWidth={2} /> Gộp bàn
                </button>
                {/* Huỷ đơn — same as mobile, triggers cancelConfirm modal */}
                <button
                  onClick={() => { if (selectedTable) setCancelConfirm(selectedTable); }}
                  style={{ flex: 1, padding: '10px', border: '1.5px solid #fca5a5', borderRadius: 8, background: '#fff7f7', color: '#dc2626', fontWeight: 700, cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  🗑️ Huỷ đơn
                </button>
                <button
                  onClick={() => openPaymentConfirm(selectedTable)}
                  style={{ flex: 2, padding: '10px', border: 'none', borderRadius: 8, background: '#2563eb', color: 'white', fontWeight: 700, cursor: 'pointer', fontSize: '0.9rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  💵 Thanh toán
                </button>
              </div>
            </>
          );
        };

        return (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', overflow: 'hidden', margin: '-2rem', marginTop: '-2rem' }}>
            {/* Blue top nav bar */}
            <div style={{ background: '#0b2149', display: 'flex', alignItems: 'flex-end', gap: 15, padding: '8px 12px 0 12px', flexShrink: 0 }}>

              {/* Folder Tabs */}
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4 }}>
                {[{ label: 'Phòng bàn', view: 'tables', icon: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg> }, { label: 'Thực đơn', view: 'menu', icon: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path></svg> }].map((tab) => {
                  const isActive = desktopView === tab.view;
                  // For seamless blending, use white. However, table background is f1f5f9. We use a dynamic colour or just white.
                  const activeBg = tab.view === 'menu' ? 'white' : '#f1f5f9';

                  return (
                    <button key={tab.label}
                      onClick={() => setDesktopView(tab.view)}
                      style={{
                        background: isActive ? activeBg : '#0284c7',
                        color: isActive ? '#0f172a' : 'white',
                        border: 'none',
                        padding: isActive ? '10px 20px 12px 20px' : '9px 20px 10px 20px',
                        borderRadius: '16px 16px 0 0',
                        cursor: 'pointer',
                        fontSize: '0.92rem',
                        fontWeight: isActive ? 600 : 500,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        boxShadow: isActive ? '0 -2px 10px rgba(0,0,0,0.05)' : 'none',
                        position: 'relative',
                        zIndex: isActive ? 10 : 1,
                        transition: 'all 0.2s',
                      }}
                    >
                      {tab.icon}
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Chuông ưu đãi đánh giá — luôn hiện trên thanh nav, kể cả khi đang ở tab Thực đơn */}
              {reviewRequests.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingBottom: 10, flexShrink: 0 }}>
                  {reviewRequests.map(req => (
                    <button
                      key={req.id}
                      className="review-req-blink"
                      onClick={() => openReviewModal(req)}
                      title={`${req.customer_name || 'Khách'} xin ưu đãi đánh giá Google`}
                      style={{
                        background: getChannel(req.channel).color, color: 'white', border: 'none',
                        borderRadius: 100, padding: '6px 14px', cursor: 'pointer',
                        fontSize: '0.8rem', fontWeight: 800, whiteSpace: 'nowrap',
                      }}
                    >
                      {getChannel(req.channel).icon} B{tables.find(t => t.id === req.host_table_id)?.table_number ?? '?'} · {getChannel(req.channel).short}
                    </button>
                  ))}
                </div>
              )}

              {/* Bàn khách quên gửi món: ở tab Thực đơn lưới bàn bị che (bấm bàn là PC tự sang Thực đơn) →
                  hiện đúng bàn đó trên thanh nav, bấm = về Phòng bàn thấy ô đang chớp. Chỉ bàn đang báo. */}
              {desktopView === 'menu' && tables.some(t => cartsByTable[t.id]?.forgot) && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingBottom: 10, flexShrink: 0 }}>
                  {tables.filter(t => cartsByTable[t.id]?.forgot).map(t => (
                    <button
                      key={t.id}
                      type="button"
                      className="cart-nav-chip cart-forgot-blink"
                      onClick={() => openCartView(t)}
                      title={`B${t.table_number}: khách chọn ${cartsByTable[t.id].forgotCount} món ${cartMinutesText(cartsByTable[t.id].ageMs)} mà chưa bấm Gửi — bấm để xem giỏ, Gửi hộ`}
                    >
                      🛒 B{t.table_number} quên gửi · {cartMinutesShort(cartsByTable[t.id].ageMs)}
                    </button>
                  ))}
                </div>
              )}

              {/* Search Bar & Actions */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingBottom: 10, flex: 1 }}>
                <div style={{ position: 'relative', width: '100%', maxWidth: 350 }}>
                  <div style={{ background: '#0284c7', borderRadius: 20, padding: '0', display: 'flex', alignItems: 'center', gap: 8, color: 'white', border: desktopSearch ? '1.5px solid rgba(255,255,255,0.6)' : '1.5px solid transparent' }}>
                    <Search size={15} style={{ opacity: 0.8, marginLeft: 14, flexShrink: 0 }} />
                    <input
                      type="text"
                      value={desktopSearch}
                      onChange={e => setDesktopSearch(e.target.value)}
                      placeholder="Tìm món (F3)"
                      data-reload-safe=""
                      style={{
                        flex: 1, background: 'transparent', border: 'none', outline: 'none',
                        color: 'white', fontSize: '0.88rem', padding: '8px 12px 8px 0',
                      }}
                    />
                    {desktopSearch && (
                      <button onClick={() => setDesktopSearch('')} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.7)', cursor: 'pointer', padding: '0 10px', fontSize: '1.2rem' }}>×</button>
                    )}
                  </div>
                </div>

                {/* Plus Button */}
                <button onClick={() => setShowAddModal(true)} style={{ background: '#0284c7', color: 'white', border: 'none', borderRadius: '50%', width: 34, height: 34, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: '1.4rem', fontWeight: 500, flexShrink: 0, transition: 'all 0.1s' }} onMouseOver={e => e.target.style.background = '#0369a1'} onMouseOut={e => e.target.style.background = '#0284c7'}>+</button>
              </div>

            </div>

            {/* 2-pane content */}
            <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
              {/* LEFT: Table browser or Menu view */}
              <div style={{ flex: '6 1 0', minWidth: 0, display: 'flex', flexDirection: 'column', background: '#f1f5f9', borderRight: '1px solid #e2e8f0', overflow: 'hidden', transition: 'flex 0.25s ease' }}>
                {desktopView === 'menu' ? (
                  /* ── Menu Grid View ── */
                  <>
                    {/* Category tabs */}
                    <div style={{ paddingLeft: '8px', display: 'flex', gap: 0, borderBottom: '1px solid #e5e7eb', overflowX: 'auto', flexShrink: 0, background: 'white' }}>
                      {[{ id: 'all', name: 'Tất cả' }, ...categories].map(cat => (
                        <button key={cat.id} onClick={() => setDesktopMenuCat(cat.id)}
                          style={{
                            padding: '8px 14px', border: 'none', background: 'none', cursor: 'pointer', whiteSpace: 'nowrap', fontSize: '0.82rem', fontWeight: desktopMenuCat === cat.id ? 700 : 400,
                            color: desktopMenuCat === cat.id ? '#2563eb' : '#374151',
                            borderBottom: desktopMenuCat === cat.id ? '2.5px solid #2563eb' : '2.5px solid transparent'
                          }}
                        >{cat.name}</button>
                      ))}
                    </div>
                    {/* Menu grid - responsive auto-fill */}
                    <div style={{ flex: 1, overflowY: 'auto', padding: '10px', background: '#f8fafc' }}>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: 8 }}>
                        {menuItems
                          .filter(m => {
                            const searchStr = desktopSearch.trim();
                            if (searchStr) {
                              const matchName = removeVietnameseTones(m.name).includes(removeVietnameseTones(searchStr));
                              const catName = m.category?.name || categories.find(c => c.id === m.category_id)?.name || '';
                              const matchCat = removeVietnameseTones(catName).includes(removeVietnameseTones(searchStr));
                              if (!matchName && !matchCat) return false;
                            }
                            if (desktopMenuCat === 'all') return true;
                            let itemCats = m.category_id ? [m.category_id] : [];
                            if (m.options) {
                              m.options.forEach(opt => {
                                if (opt.choiceCategories) {
                                  opt.choiceCategories.forEach(c => {
                                    if (c && !itemCats.includes(c)) itemCats.push(c);
                                  });
                                }
                              });
                            }
                            return itemCats.includes(desktopMenuCat);
                          })
                          .map(item => (
                            <div key={item.id}
                              onClick={() => {
                                if (!selectedTable) {
                                  Swal.fire('Chú ý', 'Vui lòng chọn một Phòng/Bàn hoặc Hoá đơn trước khi gọi món!', 'warning');
                                  return;
                                }
                                // Bỏ qua OptionModal nếu món không có tuỳ chọn (thêm tức thì cho mượt)
                                if (!item.options || item.options.length === 0) {
                                  addToDraft(item);
                                  return;
                                }

                                // Trì hoãn nhẹ để giải phóng luồng UI, chống lag khi render Modal
                                setTimeout(() => {
                                  const { initialOptions, initialPrice } = getInitialOptionSelection(item);
                                  setOptionModalItem(item);
                                  setSelectedOptions(initialOptions);
                                  setOptionQuantity(1);
                                  setOptionNote('');
                                  setEditingPrice(false);
                                  setCustomPrice(initialPrice);
                                }, 10);
                              }}
                              style={{ background: 'white', borderRadius: 10, overflow: 'hidden', cursor: 'pointer', border: '1px solid #e5e7eb', transition: 'box-shadow 0.15s' }}
                              onMouseEnter={e => e.currentTarget.style.boxShadow = '0 4px 12px rgba(37,99,235,0.12)'}
                              onMouseLeave={e => e.currentTarget.style.boxShadow = 'none'}
                            >
                              {/* Image or placeholder */}
                              <div style={{ position: 'relative' }}>
                                {item.image_url ? (
                                  <img src={item.image_url} alt={item.name} style={{ width: '100%', aspectRatio: '1/1', objectFit: 'cover', display: 'block' }} />
                                ) : (
                                  <div style={{ width: '100%', aspectRatio: '1/1', background: '#dbeafe', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                    <ChefHat size={28} style={{ color: '#93c5fd' }} />
                                  </div>
                                )}
                                {/* Price badge top */}
                                <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, background: 'rgba(37,99,235,0.85)', color: 'white', textAlign: 'center', fontSize: '0.7rem', fontWeight: 700, padding: '2px 0' }}>
                                  {item.price?.toLocaleString('vi-VN')}
                                </div>
                              </div>
                              {/* Name + option */}
                              <div style={{ padding: '5px 6px 6px' }}>
                                <div style={{ fontSize: '0.73rem', fontWeight: 600, color: '#111827', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</div>
                                {item.options?.length > 0 && (
                                  <div style={{ fontSize: '0.65rem', color: '#f97316', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.options[0]?.name || ''}</div>
                                )}
                              </div>
                            </div>
                          ))}
                      </div>
                    </div>
                    {/* ── Món trong giỏ nháp (desktop): xem / bớt / thêm từng món — cần cho "Sửa rồi gửi" giỏ khách ── */}
                    {draftCart.length > 0 && (
                      <div className="draft-lines-pc">
                        {draftCart.map(d => (
                          <div key={d.lineId} className="draft-line-pc">
                            <div className="draft-line-pc-name">
                              <b>{d.menuItem?.name || 'Món'}</b>
                              {(d.options || []).length > 0 && <span>{d.options.map(o => o.choice).join(' · ')}</span>}
                              {d.note && <span>📝 {d.note}</span>}
                            </div>
                            <div className="draft-line-pc-qty">
                              <button type="button" disabled={isConfirmingDraft} onClick={() => changeDraftLine(d.lineId, -1)} aria-label="Bớt 1">−</button>
                              <b>{d.qty}</b>
                              <button type="button" disabled={isConfirmingDraft} onClick={() => changeDraftLine(d.lineId, 1)} aria-label="Thêm 1">+</button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    {/* ── Draft confirm bar (desktop) ── */}
                    {draftCart.length > 0 && (
                      <div style={{
                        padding: '10px 12px', borderTop: '2px solid #e0e7ff',
                        background: 'white', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0
                      }}>
                        <div style={{ flex: 1, fontSize: '0.82rem', color: '#374151', fontWeight: 600 }}>
                          🛒 {draftCart.reduce((s, d) => s + d.qty, 0)} món chưa gửi
                        </div>
                        <button
                          onClick={() => setDraftCart([])}
                          style={{ padding: '6px 14px', borderRadius: 20, border: '1px solid #e5e7eb', background: 'white', color: '#6b7280', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}
                        >Huỷ</button>
                        <button
                          onClick={confirmDraftShowGifts}
                          disabled={isConfirmingDraft}
                          style={{
                            padding: '6px 18px', borderRadius: 20, border: 'none',
                            background: isConfirmingDraft ? '#93c5fd' : '#2563eb',
                            color: 'white', fontSize: '0.82rem', fontWeight: 700,
                            cursor: isConfirmingDraft ? 'not-allowed' : 'pointer',
                            boxShadow: '0 2px 8px rgba(37,99,235,0.3)'
                          }}
                        >
                          {isConfirmingDraft ? '⏳ Đang gửi...' : '✅ Xác nhận gọi món'}
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  /* ── Table Browser ── */
                  <>
                    {/* Filter bar */}
                    <div style={{ padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 12, borderBottom: '1px solid #e5e7eb', flexWrap: 'wrap', flexShrink: 0 }}>
                      {[{ key: 'ALL', label: `Tất cả (${tables.length})` }, { key: 'OCCUPIED', label: `Sử dụng (${occupiedCount})` }, { key: 'EMPTY', label: `Còn trống (${availableCount})` }].map(f => (
                        <div key={f.key} style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }} onClick={() => setFilterTab(f.key)}>
                          <div style={{ width: 15, height: 15, borderRadius: '50%', border: '2px solid ' + (filterTab === f.key ? '#2563eb' : '#d1d5db'), display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            {filterTab === f.key && <div style={{ width: 7, height: 7, borderRadius: '50%', background: '#2563eb' }} />}
                          </div>
                          <span style={{ fontSize: '0.8rem', color: filterTab === f.key ? '#2563eb' : '#374151', fontWeight: filterTab === f.key ? 600 : 400 }}>{f.label}</span>
                        </div>
                      ))}
                    </div>
                    <LongOpenTables tables={tables} onOpen={t => setSelectedTable(t)} />
                    {/* Table grid */}
                    <div style={{ flex: 1, overflowY: 'auto', padding: '14px 16px', background: '#f1f5f9' }}>
                      {/* Takeaway pinned card — desktop */}
                      {takeawayTable && (
                        <div style={{ background: '#eff6ff', border: '2px solid #bfdbfe', borderRadius: 12, padding: '10px 14px', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 10 }}>
                          {financeDoor(<>
                          <span style={{ fontSize: '1.5rem' }}>🛵</span>
                          <div style={{ flex: 1 }}>
                            <div style={{ fontWeight: 800, fontSize: '0.9rem', color: '#1d4ed8' }}>{takeawayTable.table_name || 'Mang về'}</div>
                            <div style={{ fontSize: '0.72rem', color: '#3b82f6' }}>
                              {takeawayOrders.length > 0 ? `${takeawayOrders.length} đơn đang chờ` : 'Chưa có đơn'}
                            </div>
                          </div>
                          </>, { flex: 1 })}
                          <button
                            onClick={onViewOrders}
                            style={{ padding: '6px 12px', background: '#2563eb', color: 'white', border: 'none', borderRadius: 8, fontWeight: 600, fontSize: '0.78rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5 }}
                          >
                            <ShoppingBag size={13} /> Xem đơn
                          </button>
                          <button
                            onClick={() => setShowQR(takeawayTable)}
                            style={{ padding: '6px 10px', background: 'white', color: '#2563eb', border: '1.5px solid #bfdbfe', borderRadius: 8, fontWeight: 600, fontSize: '0.78rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5 }}
                          >
                            <QrCode size={13} /> QR
                          </button>
                        </div>
                      )}
                      {reviewRequests.length > 0 && (
                        <div className="review-req-banner" style={{
                          display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8,
                          background: '#eff6ff', border: '1.5px solid #93c5fd', borderRadius: 12,
                          padding: '10px 12px', marginBottom: 12,
                        }}>
                          <span style={{ fontWeight: 800, fontSize: '0.85rem', color: '#1d4ed8' }}>
                            🎁 {reviewRequests.length} khách xin ưu đãi mạng xã hội
                          </span>
                          {reviewRequests.map(req => (
                            <button
                              key={req.id}
                              onClick={() => openReviewModal(req)}
                              style={{
                                padding: '5px 12px', background: getChannel(req.channel).color, color: 'white', border: 'none',
                                borderRadius: 100, fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {getChannel(req.channel).icon} B{tables.find(t => t.id === req.host_table_id)?.table_number ?? '?'}
                              {req.customer_name ? ` · ${req.customer_name}` : ''} · {getChannel(req.channel).short} → Duyệt
                            </button>
                          ))}
                        </div>
                      )}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(8, 1fr)', gap: 14 }}>
                        {filteredTables.map(table => {
                          const isChild = !!table.merged_with;
                          const isHost = tables.some(t => t.merged_with === table.id);
                          const isMergedGroup = isChild || isHost;
                          const isOccupied = table.status === 'occupied' || isMergedGroup;
                          const isSelected = selectedTable?.id === table.id;
                          const alertHostId = table.merged_with || table.id;
                          const isKitchenAlerting = !!kitchenAlertTables[table.id] || !!kitchenAlertTables[alertHostId];
                          const custCart = cartsByTable[table.id] || null;
                          // Yêu cầu ưu đãi — hiện đủ mọi kênh, chỉ gắn lên thẻ bàn host của nhóm
                          const tableReviewReqs = isChild
                            ? []
                            : reviewRequests.filter(r => r.host_table_id === alertHostId);
                          const tableBills = getTableGroupOrders(table, tables, orders);
                          const tableTotal = sumOrderItems(tableBills);
                          const hasPrintError = tableBills.some(o => o.print_jobs && o.print_jobs.some(pj => isUnresolvedBadJob(pj, o)));
                          const unsentKitchenCount = tableBills.reduce((s, o) => s + unsentKitchenOf(o).length, 0);
                          const hasLuckyWheel = tableBills.some(o => (o.order_items || []).some(isLuckyWheelOutcome));
                          const giftElig = table.table_type !== 'takeaway' ? giftEligibilityFor(tableBills) : { availableGiftSlots: 0, hasGiftInBill: false, shortGifts: 0, missingItems: 0 };

                          // Style derivation: Merged group is Purple, Normal Occupied is Blue, Empty is White
                          const bgColors = {
                            selected: '#1d4ed8', // Dark blue when selected
                            merged: '#f5f3ff', // Light purple for merged
                            occupied: '#eff6ff', // Light blue for normal occupied
                            empty: 'white'
                          };

                          const borderColors = {
                            selected: '#1d4ed8',
                            merged: '#c4b5fd', // Purple border
                            occupied: '#bfdbfe', // Blue border
                            empty: '#e5e7eb'
                          };

                          const iconColors = {
                            selected: 'rgba(255,255,255,0.5)',
                            merged: '#a855f7', // Purple icon
                            occupied: '#60a5fa', // Blue icon
                            empty: '#cbd5e1'
                          };

                          const textColors = {
                            selected: 'white',
                            merged: '#6b21a8', // Deep purple text
                            occupied: '#1e3a8a', // Deep blue text
                            empty: '#374151'
                          };

                          const pillTagColors = {
                            selected: { bg: 'white', text: '#1d4ed8' },
                            merged: { bg: '#ede9fe', text: '#7e22ce' },
                            occupied: { bg: '#e0f2fe', text: '#2563eb' }
                          };

                          const bg = isSelected ? bgColors.selected : isMergedGroup ? bgColors.merged : isOccupied ? bgColors.occupied : bgColors.empty;
                          const border = isSelected ? borderColors.selected : isMergedGroup ? borderColors.merged : isOccupied ? borderColors.occupied : borderColors.empty;
                          const iconCol = isSelected ? iconColors.selected : isMergedGroup ? iconColors.merged : isOccupied ? iconColors.occupied : iconColors.empty;
                          const textCol = isSelected ? textColors.selected : isMergedGroup ? textColors.merged : isOccupied ? textColors.occupied : textColors.empty;
                          const pillStyle = isSelected ? pillTagColors.selected : isMergedGroup ? pillTagColors.merged : pillTagColors.occupied;

                          const shadowHover = isMergedGroup ? '0 8px 16px rgba(147,51,234,0.15)' : isOccupied ? '0 8px 16px rgba(37,99,235,0.15)' : '0 8px 16px rgba(0,0,0,0.08)';

                          return (
                            <div key={table.id}
                              className={isKitchenAlerting ? 'kitchen-alert-blink' : custCart?.forgot ? 'cart-forgot-blink' : ''}
                              onClick={() => { quietCartBell(table.id); setSelectedTable(table); setDesktopView('menu'); }}
                              onMouseEnter={e => { if (!isSelected) { e.currentTarget.style.transform = 'translateY(-3px)'; e.currentTarget.style.boxShadow = shadowHover; } }}
                              onMouseLeave={e => { e.currentTarget.style.transform = 'none'; e.currentTarget.style.boxShadow = isSelected ? '0 8px 24px rgba(29,78,216,0.3)' : '0 1px 4px rgba(0,0,0,0.07)'; }}
                              style={{
                                position: 'relative', borderRadius: 14, cursor: 'pointer',
                                overflow: 'hidden',
                                background: isKitchenAlerting ? 'linear-gradient(145deg, #ef4444, #b91c1c)'
                                  : isSelected ? 'white'
                                  : isMergedGroup ? 'linear-gradient(145deg, #9333ea, #7e22ce)'
                                    : isOccupied ? 'linear-gradient(145deg, #16a34a, #15803d)'
                                      : 'white',
                                border: `1.5px solid ${isKitchenAlerting ? '#991b1b' : border}`,
                                boxShadow: isKitchenAlerting ? '0 0 0 4px rgba(239,68,68,0.25), 0 8px 24px rgba(185,28,28,0.45)' : isSelected ? '0 8px 24px rgba(29,78,216,0.3)' : '0 1px 4px rgba(0,0,0,0.07)',
                                transition: 'all 0.18s cubic-bezier(0.4, 0, 0.2, 1)',
                              }}
                            >
                              {/* Accent bar at top */}
                              <div style={{
                                height: 4,
                                background: isSelected ? 'linear-gradient(90deg, #1e3a8a, #1d4ed8)'
                                  : isMergedGroup ? 'linear-gradient(90deg, #f3e8ff, #e9d5ff)'
                                    : isOccupied ? 'linear-gradient(90deg, #dcfce7, #bbf7d0)'
                                      : '#e5e7eb',
                              }} />

                              {/* Card body */}
                              <div style={{ padding: '10px 8px 12px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 7 }}>

                                {/* Merged / print error badges */}
                                {isHost && (
                                  <div style={{
                                    position: 'absolute', top: 10, left: 8,
                                    fontSize: '0.55rem', background: isSelected ? '#f97316' : 'rgba(255,255,255,0.2)',
                                    color: 'white',
                                    borderRadius: 4, padding: '1px 5px', fontWeight: 800, letterSpacing: '0.04em'
                                  }}>GỘP</div>
                                )}
                                {hasPrintError && (
                                  <div style={{ position: 'absolute', top: -1, right: -1, background: '#ef4444', color: 'white', borderRadius: '0 14px 0 8px', padding: '2px 5px', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10 }}>
                                    <Printer size={9} strokeWidth={2.5} />
                                  </div>
                                )}
                                {hasLuckyWheel && (
                                  <div title="Bill đã dùng vòng xoay may mắn" style={{ position: 'absolute', top: -1, left: -1, background: '#a21caf', color: 'white', borderRadius: '14px 0 8px 0', padding: '2px 5px', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, fontSize: '0.6rem' }}>
                                    🎰
                                  </div>
                                )}
                                {(draftsByTable[table.id] || []).reduce((s, d) => s + d.qty, 0) > 0 && (
                                  <div title="Món đã chọn cho bàn này nhưng CHƯA bấm Gửi đi" style={{ position: 'absolute', top: -1, left: '50%', transform: 'translateX(-50%)', background: '#2563eb', color: 'white', borderRadius: '0 0 8px 8px', padding: '1px 6px', zIndex: 10, fontSize: '0.6rem', fontWeight: 800, whiteSpace: 'nowrap' }}>
                                    🛒{(draftsByTable[table.id] || []).reduce((s, d) => s + d.qty, 0)}
                                  </div>
                                )}
                                {unsentKitchenCount > 0 && (
                                  // Bọc ngoài để căn giữa: hiệu ứng nhấp nháy dùng transform, không giữ được translateX.
                                  <div style={{ position: 'absolute', bottom: -1, left: 0, right: 0, display: 'flex', justifyContent: 'center', zIndex: 10, pointerEvents: 'none' }}>
                                    <div className="review-req-blink" title="Có món bếp chưa có phiếu bếp — mở bàn, bấm In bếp" style={{ background: '#ea580c', color: 'white', borderRadius: '8px 8px 0 0', padding: '1px 6px', fontSize: '0.6rem', fontWeight: 800, whiteSpace: 'nowrap', pointerEvents: 'auto' }}>
                                      🍳{unsentKitchenCount}
                                    </div>
                                  </div>
                                )}
                                {giftElig.shortGifts > 0 && (
                                  <div
                                    className="review-req-blink"
                                    title={`Khách đã bớt món — quà tặng đang thiếu ${giftElig.missingItems} món mới đủ ${promoConfig.threshold} món. Báo khách gọi thêm.`}
                                    style={{ position: 'absolute', bottom: -1, right: -1, background: '#f97316', color: 'white', borderRadius: '8px 0 14px 0', padding: '2px 5px', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, fontSize: '0.6rem', fontWeight: 800 }}
                                  >
                                    ⚠🎁-{giftElig.missingItems}
                                  </div>
                                )}
                                {giftElig.availableGiftSlots > 0 && (
                                  <div
                                    title="Đủ điều kiện nhận quà — bấm để chọn quà cho khách"
                                    onClick={(e) => { e.stopPropagation(); setSelectedTable(table); setGiftPickerHostId(table.merged_with || table.id); }}
                                    style={{ position: 'absolute', bottom: -1, right: -1, background: '#fbbf24', color: '#78350f', borderRadius: '8px 0 14px 0', padding: '2px 5px', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, fontSize: '0.6rem', fontWeight: 800, cursor: 'pointer' }}
                                  >
                                    🎁{giftElig.availableGiftSlots}
                                  </div>
                                )}
                                {giftElig.hasGiftInBill && (
                                  <div title="Bill đã có món tặng" style={{ position: 'absolute', bottom: -1, left: -1, background: '#16a34a', color: 'white', borderRadius: '0 8px 0 14px', padding: '2px 5px', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, fontSize: '0.6rem' }}>
                                    🎁
                                  </div>
                                )}

                                {/* Number badge */}
                                <div style={{
                                  width: 46, height: 46, borderRadius: '50%',
                                  background: isSelected ? '#1e3a8a'
                                    : (isOccupied || isMergedGroup) ? 'rgba(255,255,255,0.18)'
                                      : '#f1f5f9',
                                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                                  fontSize: '1.1rem', fontWeight: 900,
                                  color: isSelected ? 'white' : (isOccupied || isMergedGroup) ? 'white' : '#64748b',
                                  boxShadow: isSelected ? '0 3px 10px rgba(30,58,138,0.3)' : 'none',
                                  border: (isOccupied || isMergedGroup) ? '2px solid rgba(255,255,255,0.25)' : 'none',
                                  flexShrink: 0,
                                }}>
                                  {table.table_number}
                                </div>

                                {/* Table name */}
                                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: isSelected ? '#1d4ed8' : (isOccupied || isMergedGroup) ? 'rgba(255,255,255,0.95)' : '#374151', letterSpacing: '0.01em' }}>
                                  {table.table_name || `B${table.table_number}`}
                                </span>

                                {/* Revenue or empty */}
                                {tableTotal > 0 ? (
                                  <div style={{
                                    fontSize: '0.72rem', fontWeight: 800,
                                    color: isSelected ? '#1d4ed8' : isMergedGroup ? '#e9d5ff' : '#dcfce7',
                                    background: isSelected ? '#eff6ff' : 'rgba(255,255,255,0.15)',
                                    borderRadius: 20, padding: '2px 10px', whiteSpace: 'nowrap',
                                  }}>
                                    {tableTotal >= 1000000 ? (tableTotal / 1000000).toFixed(1) + 'M' : tableTotal >= 1000 ? (tableTotal / 1000).toFixed(0) + 'k' : tableTotal.toLocaleString('vi-VN')}đ
                                  </div>
                                ) : (
                                  <div style={{ fontSize: '0.68rem', color: isSelected ? '#93c5fd' : (isOccupied || isMergedGroup) ? 'rgba(255,255,255,0.4)' : '#cbd5e1', fontWeight: 500 }}>— trống —</div>
                                )}
                                {/* Ô bàn PC chỉ rộng ~66px: dải rộng hết ô, mỗi ý một dòng (số món to,
                                    số phút ngắn "7p") để đọc được như ô bàn điện thoại. */}
                                {custCart && !custCart.forgot && (
                                  <button
                                    type="button"
                                    className="cart-pc-band"
                                    title={`Khách đã chọn ${custCart.count} món trên điện thoại ${cartMinutesText(custCart.ageMs)}, CHƯA bấm Gửi — bấm để xem giỏ, Gửi hộ`}
                                    onClick={(e) => { e.stopPropagation(); openCartView(table); }}
                                  >
                                    <b>🛒 {custCart.count}&nbsp;món</b>
                                    <span>{cartMinutesShort(custCart.ageMs)}</span>
                                  </button>
                                )}
                                {custCart?.forgot && (
                                  <div
                                    role="button"
                                    tabIndex={0}
                                    className="cart-pc-band forgot"
                                    title={`Khách chọn ${custCart.forgotCount} món ${cartMinutesText(custCart.ageMs)} mà chưa bấm Gửi — bấm để xem giỏ, Gửi hộ. Bấm Tắt để tắt báo (khách sửa giỏ sẽ báo lại)`}
                                    onClick={(e) => { e.stopPropagation(); openCartView(table); }}
                                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); openCartView(table); } }}
                                  >
                                    <b>QUÊN GỬI</b>
                                    <b>🛒 {custCart.forgotCount}&nbsp;món</b>
                                    <span className="cart-pc-row">
                                      {cartMinutesShort(custCart.ageMs)}
                                      <button type="button" className="cart-forgot-off" onClick={(e) => { e.stopPropagation(); quietCartBell(table.id); dismissCustomerCart(table); }}>Tắt</button>
                                    </span>
                                  </div>
                                )}
                                {custCart?.forgot && cartBellBlocked && (
                                  <div
                                    className="cart-pc-band mute"
                                    title="Trình duyệt chưa cho phát tiếng — bấm vào trang một lần để bật chuông"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    🔇 Bấm để bật chuông
                                  </div>
                                )}
                              </div>

                              {tableReviewReqs.length > 0 && (
                                <div
                                  className="review-req-blink"
                                  style={{ position: 'absolute', bottom: 0, left: 0, right: 0, zIndex: 8, display: 'flex' }}
                                >
                                  {tableReviewReqs.map(req => {
                                    const c = getChannel(req.channel);
                                    return (
                                      <div
                                        key={req.id}
                                        onClick={(e) => { e.stopPropagation(); openReviewModal(req); }}
                                        title={`${req.customer_name || 'Khách'} xin ưu đãi ${c.name}`}
                                        style={{
                                          flex: 1, background: c.color, color: 'white', textAlign: 'center',
                                          padding: '3px 0', fontSize: '0.62rem', fontWeight: 800,
                                          cursor: 'pointer', letterSpacing: '0.02em',
                                          borderLeft: '1px solid rgba(255,255,255,0.35)',
                                        }}
                                      >
                                        {c.icon}{tableReviewReqs.length === 1 ? ' Duyệt ưu đãi' : ''}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                              {/* History button */}
                              <div
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openTableHistory(table);
                                }}
                                style={{ position: 'absolute', top: 8, right: 7, opacity: 0.45, cursor: 'pointer', zIndex: 5, padding: 3 }}
                                title="Lịch sử bàn 8H"
                              >
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke={isSelected ? '#1d4ed8' : (isOccupied || isMergedGroup) ? 'white' : '#9ca3af'} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <circle cx="12" cy="12" r="10" />
                                  <polyline points="12 6 12 12 16 14" />
                                </svg>
                              </div>
                            </div>
                          );
                        })}
                        {/* Add table button */}
                        <div onClick={() => setShowAddModal(true)} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', borderRadius: 14, border: '1.5px dashed #cbd5e1', minHeight: 100, cursor: 'pointer', color: '#94a3b8', gap: 6, background: 'white', transition: 'all 0.15s' }}
                          onMouseEnter={e => { e.currentTarget.style.borderColor = '#2563eb'; e.currentTarget.style.color = '#2563eb'; e.currentTarget.style.background = '#eff6ff'; }}
                          onMouseLeave={e => { e.currentTarget.style.borderColor = '#cbd5e1'; e.currentTarget.style.color = '#94a3b8'; e.currentTarget.style.background = 'white'; }}
                        >
                          <Plus size={20} strokeWidth={1.5} />
                          <span style={{ fontSize: '0.7rem', fontWeight: 600 }}>Thêm bàn</span>
                        </div>
                      </div>
                    </div>
                    {/* Bottom bar */}
                    <div style={{ padding: '10px 16px', background: 'white', borderTop: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', gap: 16, flexShrink: 0 }}>
                      {/* Legend */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <div style={{ width: 10, height: 10, borderRadius: '50%', background: '#22c55e', boxShadow: '0 0 0 2px rgba(34,197,94,0.2)' }} />
                          <span style={{ fontSize: '0.75rem', color: '#6b7280' }}>Có khách</span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <div style={{ width: 10, height: 10, borderRadius: '50%', background: '#d1d5db' }} />
                          <span style={{ fontSize: '0.75rem', color: '#6b7280' }}>Trống</span>
                        </div>
                      </div>
                      <div style={{ flex: 1 }} />
                      <button onClick={() => setShowAddModal(true)} style={{ background: 'linear-gradient(135deg, #2563eb, #1d4ed8)', color: 'white', border: 'none', borderRadius: 8, padding: '7px 14px', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5, boxShadow: '0 2px 8px rgba(37,99,235,0.3)' }}>
                        <Plus size={14} /> Thêm bàn
                      </button>
                    </div>
                  </>
                )}
              </div>

              {/* RIGHT: Order detail */}
              <div style={{ flex: '4 1 0', minWidth: 320, maxWidth: '45%', display: 'flex', flexDirection: 'column', background: 'white', overflow: 'hidden' }}>
                {desktopOrderDetail()}
              </div>
            </div>
          </div>
        );
      })()}
      {/* ══ PAYMENT MODAL ══ */}
      {
        paymentModal && paymentModal.mode !== 'transfer' && (() => {
          const { table, total } = paymentModal;
          const fmt = (n) => new Intl.NumberFormat('vi-VN').format(n) + 'đ';

          const closeModal = () => { setPaymentModal(null); setQrAccount(null); setShowTransfer(false); setTransactionCode(null); setPaymentCountdown(0); setQrLoading(false); };

          const doCashPayment = async () => {
            if (payingHostId) return;
            await completeTable(table, 'cash', false, total, null, { onDone: closeModal });
          };

          const doTransferPayment = async () => {
            if (payingHostId) return;
            await completeTable(table, 'transfer', qrAccount ? qrAccount.shouldHideStats : false, total, qrAccount?.id || null, { onDone: closeModal });
          };

          const doCancelOrder = async () => {
            if (!window.confirm('Bạn có chắc muốn huỷ tất cả đơn của bàn này?')) return;
            if (!(await cancelTableGroup(table))) return;
            closeModal();
            setSelectedTable(null);
          };

          // Vietcombank VietQR string: bank_id|account_number|amount|description
          const buildVietQR = (acc) => {
            if (!acc) return '';
            const bankMap = {
              'vietcombank': '970436', 'vcb': '970436',
              'mb bank': '970422', 'mbbank': '970422',
              'techcombank': '970407', 'tcb': '970407',
              'agribank': '970405',
              'vietinbank': '970415', 'ctg': '970415',
              'bidv': '970418',
              'acb': '970416',
              'vpbank': '970432',
              'tpbank': '970423',
              'sacombank': '970403',
            };
            const bankKey = acc.bank_name.toLowerCase().replace(/\s+/g, '');
            const bin = bankMap[bankKey] || bankMap[acc.bank_name.toLowerCase()] || '970436';
            const desc = encodeURIComponent(transactionCode || `T1 B${table.table_number}`);
            return `https://img.vietqr.io/image/${bin}-${acc.account_number}-compact2.png?amount=${total}&addInfo=${desc}&accountName=${encodeURIComponent(acc.account_name)}`;
          };

          const handleTransferClick = async () => {
            // Chỉ sinh mã nếu chưa có (thường đã tự auto-fetch ở useEffect)
            if (!transactionCode) {
              const snapshot = await getFreshPaymentSnapshot(table);
              if (promptFixUnpricedItems(snapshot.unpricedItems)) return;
              if (snapshot.total <= 0 || snapshot.bills.length === 0) {
                Swal.fire('Lỗi', 'Tổng tiền thanh toán đang là 0đ. Vui lòng tải lại bàn và kiểm tra món trước khi tạo QR.', 'error');
                return;
              }
              const code = await getOrGenerateBillCode(snapshot.hostId, snapshot.total, qrAccount?.id || null, snapshot.bills);
              if (code) setTransactionCode(code);
            }
            setShowTransfer(true);
            setPaymentCountdown(300);
          };


          return (
            <div style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
              onClick={closeModal}>
              <div style={{ background: 'white', borderRadius: '20px 20px 0 0', width: '100%', maxWidth: 480, padding: '20px 16px 28px', boxShadow: '0 -8px 40px rgba(0,0,0,0.18)' }}
                onClick={e => e.stopPropagation()}>

                {/* Header */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
                  <div>
                    <div style={{ fontWeight: 800, fontSize: '1.1rem', color: '#0f172a' }}>💳 Thanh toán</div>
                    <div style={{ fontSize: '0.82rem', color: '#64748b' }}>Bàn {table.table_number}{transactionCode && ` • Mã Bill: #${transactionCode}`}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: '0.75rem', color: '#64748b' }}>Tổng cộng</div>
                    <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#c53b3b' }}>{fmt(total)}</div>
                  </div>
                </div>

                {!showTransfer ? (
                  /* ── Step 1: Choose payment method ── */
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {/* Tiền mặt */}
                    <button onClick={doCashPayment} disabled={!!payingHostId}
                      style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '13px 16px', background: '#f0fdf4', border: '1.5px solid #bbf7d0', borderRadius: 14, cursor: payingHostId ? 'not-allowed' : 'pointer', opacity: payingHostId ? 0.5 : 1, textAlign: 'left', width: '100%' }}>
                      <span style={{ fontSize: '1.5rem' }}>💵</span>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '0.95rem', color: '#15803d' }}>Tiền mặt</div>
                        <div style={{ fontSize: '0.75rem', color: '#16a34a' }}>Nhận tiền mặt — đóng bàn ngay</div>
                      </div>
                      <div style={{ marginLeft: 'auto', background: '#16a34a', color: 'white', borderRadius: 8, padding: '4px 12px', fontSize: '0.8rem', fontWeight: 700 }}>Xác nhận</div>
                    </button>

                    {/* Chuyển khoản */}
                    <button onClick={handleTransferClick}
                      style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '13px 16px', background: '#eff6ff', border: '1.5px solid #bfdbfe', borderRadius: 14, cursor: 'pointer', textAlign: 'left', width: '100%' }}>
                      <span style={{ fontSize: '1.5rem' }}>📲</span>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '0.95rem', color: '#1d4ed8' }}>Chuyển khoản</div>
                        <div style={{ fontSize: '0.75rem', color: '#3b82f6' }}>Hiện mã QR cho khách quét</div>
                      </div>
                      <div style={{ marginLeft: 'auto', color: '#3b82f6', fontSize: '1.1rem' }}>›</div>
                    </button>

                  </div>
                ) : (
                  /* ── Step 2: QR Transfer ── */
                  <div>
                    <button onClick={() => setShowTransfer(false)} style={{ background: 'none', border: 'none', color: '#3b82f6', cursor: 'pointer', fontSize: '0.85rem', fontWeight: 600, marginBottom: 10, padding: 0 }}>‹ Quay lại</button>

                    {qrAccount ? (
                      <>
                        {/* VietQR image */}
                        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
                          <img
                            src={buildVietQR(qrAccount)}
                            alt="QR chuyển khoản"
                            style={{ width: 220, height: 220, borderRadius: 12, border: '2px solid #bfdbfe', objectFit: 'contain', background: 'white' }}
                            onError={e => { e.target.style.display = 'none'; e.target.nextSibling.style.display = 'flex'; }}
                          />
                          <div style={{ width: 220, height: 220, display: 'none', alignItems: 'center', justifyContent: 'center', border: '2px solid #bfdbfe', borderRadius: 12, flexDirection: 'column', gap: 6 }}>
                            <QRCodeSVG value={`${qrAccount.bank_name}|${qrAccount.account_number}|${total}`} size={180} level="H" includeMargin />
                          </div>
                        </div>

                        {/* Account info */}
                        <div style={{ background: '#f8fafc', borderRadius: 12, padding: '10px 14px', marginBottom: 10, fontSize: '0.85rem' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                            <span style={{ color: '#64748b' }}>Ngân hàng</span>
                            <span style={{ fontWeight: 700, color: '#0f172a' }}>{qrAccount.bank_name}</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                            <span style={{ color: '#64748b' }}>Số tài khoản</span>
                            <span style={{ fontWeight: 700, color: '#0f172a', letterSpacing: 1 }}>{qrAccount.account_number}</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                            <span style={{ color: '#64748b' }}>Tên tài khoản</span>
                            <span style={{ fontWeight: 700, color: '#0f172a' }}>{qrAccount.account_name}</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ color: '#64748b' }}>Số tiền</span>
                            <span style={{ fontWeight: 800, color: '#c53b3b', fontSize: '1rem' }}>{fmt(total)}</span>
                          </div>
                        </div>

                        {/* Daily limit badge */}
                        {(() => {
                          const pct = Math.round((qrAccount.received_today / qrAccount.daily_limit) * 100);
                          const remaining = qrAccount.daily_limit - qrAccount.received_today;
                          return (
                            <div style={{ fontSize: '0.73rem', color: '#64748b', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
                              <div style={{ flex: 1, height: 4, background: '#e2e8f0', borderRadius: 2, overflow: 'hidden' }}>
                                <div style={{ width: `${Math.min(pct, 100)}%`, height: '100%', background: pct > 90 ? '#f59e0b' : '#3b82f6', transition: 'width 0.3s' }} />
                              </div>
                              <span>Hạn mức: {fmt(Math.max(0, remaining))} còn lại</span>
                            </div>
                          );
                        })()}

                        {/* Switch account (if multiple) */}
                        {bankAccounts.length > 1 && (
                          <div style={{ marginBottom: 10 }}>
                            <div style={{ fontSize: '0.73rem', color: '#64748b', marginBottom: 4 }}>Đổi tài khoản nhận:</div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              {bankAccounts.map(acc => (
                                <button key={acc.id} onClick={() => setQrAccount(acc)}
                                  style={{ padding: '4px 10px', borderRadius: 8, border: `1.5px solid ${acc.id === qrAccount.id ? '#2563eb' : '#e2e8f0'}`, background: acc.id === qrAccount.id ? '#eff6ff' : 'white', cursor: 'pointer', fontSize: '0.75rem', fontWeight: acc.id === qrAccount.id ? 700 : 500, color: acc.id === qrAccount.id ? '#1d4ed8' : '#374151' }}>
                                  {acc.bank_name} · {acc.account_number.slice(-4)}
                                  {acc.received_today >= acc.daily_limit && <span style={{ marginLeft: 4, color: '#f59e0b' }}>⚠️</span>}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ textAlign: 'center', color: '#64748b', padding: 32 }}>Chưa cấu hình tài khoản ngân hàng</div>
                    )}

                    <button onClick={doTransferPayment} disabled={!!payingHostId}
                      style={{ width: '100%', padding: '13px', background: payingHostId ? '#93c5fd' : '#2563eb', color: 'white', border: 'none', borderRadius: 12, fontWeight: 800, fontSize: '1rem', cursor: payingHostId ? 'not-allowed' : 'pointer' }}>
                      {payingHostId ? '⏳ Đang xử lý...' : '✅ Xác nhận thủ công đã nhận tiền'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })()
      }

      {/* QR Code Modal - uses table UUID in URL */}
      {
        showQR && (
          <div className="modal-overlay" onClick={() => setShowQR(null)}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <h3>QR Code - {showQR.table_type === 'takeaway' ? (showQR.table_name || 'Mang về') : `Bàn ${showQR.table_number}`}</h3>
                <button className="btn btn-ghost btn-icon" onClick={() => setShowQR(null)}>
                  <X size={20} />
                </button>
              </div>
              <div className="modal-body" style={{ textAlign: 'center' }}>
                <div className="qr-container">
                  <QRCodeSVG
                    id={`qr-${showQR.id}`}
                    value={`${baseUrl}/order?table=${showQR.id}`}
                    size={250}
                    level="H"
                    includeMargin
                    style={{ borderRadius: '12px' }}
                  />
                </div>
                <p className="text-muted text-sm mt-4">
                  {showQR.table_type === 'takeaway' ? 'Quét mã QR để đặt món Mang về' : `Quét mã QR này để đặt món tại Bàn ${showQR.table_number}`}
                </p>
                <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 16 }}>
                  <button
                    className="btn btn-primary"
                    onClick={() => downloadQR(showQR)}
                  >
                    <Download size={16} /> Tải QR
                  </button>
                  <button
                    className="btn btn-outline"
                    onClick={() => setShowShareSheet(true)}
                  >
                    🔗 Chia sẻ
                  </button>
                </div>
              </div>
            </div>
          </div>
        )
      }

      {/* ── Custom Share Sheet ── */}
      {
        showShareSheet && showQR && (() => {
          const url = `${baseUrl}/order?table=${showQR.id}`;
          const text = encodeURIComponent(`Quét mã để đặt món: ${url}`);
          const encodedUrl = encodeURIComponent(url);
          const shareOptions = [
            { label: 'Zalo', emoji: '💬', href: `https://zalo.me/chat?appid=4445&url=${encodedUrl}`, bg: '#0068FF' },
            { label: 'WhatsApp', emoji: '📱', href: `https://wa.me/?text=${text}`, bg: '#25D366' },
            { label: 'Facebook', emoji: '📘', href: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`, bg: '#1877F2' },
            { label: 'Messenger', emoji: '💙', href: `fb-messenger://share/?link=${encodedUrl}`, bg: '#0084FF' },
            { label: 'SMS', emoji: '✉️', href: `sms:?body=${text}`, bg: '#34C759' },
          ];
          return (
            <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 9000, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
              onClick={() => setShowShareSheet(false)}>
              <div style={{ background: 'white', borderRadius: '20px 20px 0 0', width: '100%', maxWidth: 480, padding: '20px 20px 32px' }}
                onClick={e => e.stopPropagation()}>
                <div style={{ textAlign: 'center', marginBottom: 4 }}>
                  <div style={{ width: 36, height: 4, background: '#e5e7eb', borderRadius: 99, margin: '0 auto 16px' }} />
                  <div style={{ fontWeight: 700, fontSize: '1rem', color: '#111827', marginBottom: 4 }}>Chia sẻ mã QR</div>
                  <div style={{ fontSize: '0.8rem', color: '#6b7280', background: '#f3f4f6', borderRadius: 8, padding: '6px 12px', display: 'inline-block', wordBreak: 'break-all' }}>{url}</div>
                </div>
                {/* App icons row */}
                <div style={{ display: 'flex', justifyContent: 'center', gap: 20, margin: '20px 0 16px' }}>
                  {shareOptions.map(opt => (
                    <a key={opt.label} href={opt.href} target="_blank" rel="noopener noreferrer"
                      style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, textDecoration: 'none' }}
                      onClick={() => setShowShareSheet(false)}>
                      <div style={{ width: 52, height: 52, borderRadius: 16, background: opt.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.5rem', boxShadow: '0 2px 8px rgba(0,0,0,0.15)' }}>
                        {opt.emoji}
                      </div>
                      <span style={{ fontSize: '0.72rem', color: '#374151', fontWeight: 500 }}>{opt.label}</span>
                    </a>
                  ))}
                </div>
                {/* Copy link */}
                <button
                  onClick={async () => {
                    try { await navigator.clipboard.writeText(url); } catch { window.prompt('Sao chép:', url); }
                    setShowShareSheet(false);
                    alert('Đã sao chép link!');
                  }}
                  style={{ width: '100%', padding: '13px', border: '1.5px solid #e5e7eb', borderRadius: 12, background: 'white', fontWeight: 600, fontSize: '0.95rem', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}
                >
                  📋 Sao chép link
                </button>
              </div>
            </div>
          );
        })()
      }

      {/* Table Detail Modal - mobile only; desktop shows inline in right panel */}
      {
        isMobile && selectedTable && !addingToOrder && (
          <div className="modal-overlay" onClick={() => { setSelectedTable(null); setQuickAddOpen(false); }}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '700px', display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>
              <div className="modal-header" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2, paddingBottom: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                  <h3 style={{ fontSize: '1.4rem', fontWeight: 800 }}>Bàn {selectedTable.table_number}</h3>
                  <button className="btn btn-ghost btn-icon" onClick={() => { setSelectedTable(null); setQuickAddOpen(false); }}>
                    <X size={20} />
                  </button>
                </div>
                {(() => {
                  const g = selectedTable && selectedTable.table_type !== 'takeaway' ? giftEligibilityFor(getSelectedTableOrders()) : null;
                  return g?.shortGifts > 0 && (
                    <div role="status" style={{ margin: '4px 0 0', padding: '8px 12px', borderRadius: 10, background: '#fff7ed', border: '1px solid #fdba74', color: '#9a3412', fontSize: '0.85rem', fontWeight: 600, lineHeight: 1.4 }}>
                      ⚠🎁 Khách đã bớt món: quà tặng đang thiếu <b>{g.missingItems} món</b> mới đủ {promoConfig.threshold} món. Báo khách gọi thêm (quà vẫn giữ trong bill).
                    </div>
                  );
                })()}

              </div>
              <div className="modal-body" style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden' }}>

                {/* Printable Invoice (hidden on screen, shown on print) */}
                <div style={{ display: 'none' }}>
                  <div ref={invoiceRef}>
                    <div className="invoice">
                      <div className="invoice-header">
                        <h3>🍽️ NHÀ HÀNG</h3>
                        <p>HOÁ ĐƠN - BÀN {selectedTable.table_number}</p>
                      </div>
                      <div className="invoice-info">
                        <div><strong>Thời gian:</strong> {new Date().toLocaleString('vi-VN')}</div>
                        <div><strong>Số bill:</strong> {getSelectedTableOrders().length}</div>
                      </div>
                      {getSelectedTableOrders().map((order, idx) => (
                        <div key={order.id} style={{ marginBottom: '16px' }}>
                          <p style={{ fontWeight: 'bold', borderBottom: '1px solid #ccc', paddingBottom: '4px' }}>
                            Bill #{idx + 1} — {order.customer_name} ({order.customer_phone})
                          </p>
                          <table className="invoice-table">
                            <thead>
                              <tr><th>Món</th><th>SL</th><th>Đơn giá</th><th>Thành tiền</th></tr>
                            </thead>
                            <tbody>
                              {order.order_items?.map((item) => (
                                <tr key={item.id}>
                                  <td>
                                    {item.menu_item?.name || item.item_name || 'Món đã xoá'}
                                    {item.item_options?.length > 0 && (() => {
                                      const loai = item.item_options.find(o => o.name?.toLowerCase() === 'loại' && o.choice?.toLowerCase() !== 'bình thường');
                                      const others = item.item_options.filter(o => o.name?.toLowerCase() !== 'loại' && o.choice?.toLowerCase() !== 'bình thường');
                                      if (!loai && others.length === 0) return null;
                                      return (
                                        <div style={{ fontSize: '0.75rem', color: '#555', marginTop: '2px' }}>
                                          {loai && <div>{loai.choice}</div>}
                                          {others.length > 0 && <div style={{ fontStyle: 'italic' }}>{others.map(o => o.choice).join(', ')}</div>}
                                        </div>
                                      );
                                    })()}
                                    {item.note && <div style={{ fontSize: '0.75rem', fontStyle: 'italic' }}>* {item.note}</div>}
                                  </td>
                                  <td>{item.quantity}</td>
                                  <td>{formatPrice(item.unit_price)}</td>
                                  <td>{formatPrice(item.unit_price * item.quantity)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          <div style={{ textAlign: 'right', fontWeight: 'bold', marginTop: '8px' }}>
                            {/* Cộng thẳng từng dòng order_items — khớp với bảng món in ngay phía trên,
                                không dùng total_amount cache (có thể lệch, xem sumOrderItems) */}
                            Tổng bill #{idx + 1}: {formatPrice(sumOrderItems([order]))}
                          </div>
                        </div>
                      ))}
                      <div style={{ textAlign: 'right', fontSize: '1.1rem', fontWeight: 'bold', borderTop: '2px solid #333', paddingTop: '8px' }}>
                        TỔNG CỘNG: {formatPrice(sumOrderItems(getSelectedTableOrders()))}
                      </div>
                      <div className="invoice-footer">
                        <p>Cảm ơn quý khách! 🙏</p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* On-screen bills display */}
                {(() => {
                  const _screenOrders = getSelectedTableOrders();
                  return _screenOrders?.length > 0 ? (
                    _screenOrders.map((order, idx) => (
                    <div key={order.id} className="order-detail-card">
                      {/* Customer name header per bill */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 0 6px', borderBottom: '1px solid #f3f4f6', marginBottom: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {_screenOrders.length > 1 && (
                            <span style={{ fontSize: '0.7rem', background: '#2563eb', color: 'white', borderRadius: 10, padding: '1px 7px', fontWeight: 700 }}>
                              #{idx + 1}
                            </span>
                          )}
                          <span style={{ fontWeight: 700, fontSize: '0.88rem', color: '#111827' }}>
                            👤 {orderWhoLabel(order)}
                          </span>
                          {order.customer_phone && order.customer_phone !== 'Quản lý' && (
                            <span style={{ fontSize: '0.75rem', color: '#6b7280' }}>· {order.customer_phone}</span>
                          )}
                          {renderOrderTime(order)}
                          {/* Status badge */}
                          <span style={{
                            fontSize: '0.68rem', fontWeight: 700, padding: '2px 7px', borderRadius: 20,
                            background: order.status === 'pending' ? '#fef3c7' : order.status === 'preparing' ? '#dbeafe' : order.status === 'completed' ? '#dcfce7' : '#f3f4f6',
                            color: order.status === 'pending' ? '#d97706' : order.status === 'preparing' ? '#2563eb' : order.status === 'completed' ? '#16a34a' : '#6b7280',
                          }}>
                            {order.status === 'pending' ? 'Chờ' : order.status === 'preparing' ? 'Đang làm' : order.status === 'completed' ? 'Xong' : order.status}
                          </span>
                        </div>
                        {/* Cancel this single bill */}
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end', marginTop: 2, width: '100%' }}>
                          {/* In món: tự chọn món cần in (bếp / quầy) */}
                          <button
                            onClick={() => openManualPrint(order)}
                            style={{ background: '#f0fdf4', border: '1.5px solid #86efac', borderRadius: 6, color: '#16a34a', cursor: 'pointer', padding: '3px 8px', fontSize: '0.7rem', fontWeight: 700 }}
                          >🖨 In món</button>
                          {/* In bill */}
                          <button
                            onClick={async () => {
                              const items = (order.order_items || []);
                              const total = items.reduce((s, i) => s + i.unit_price * i.quantity, 0);
                              const { isConfirmed } = await Swal.fire({
                                title: '🖨 In hoá đơn?',
                                html: `In hoá đơn bàn <strong>${selectedTable?.table_number}</strong>?<br/><span style="color:#dc2626;font-weight:700;font-size:1.1em">Tổng: ${total.toLocaleString('vi-VN')}đ</span>`,
                                showCancelButton: true,
                                confirmButtonText: '🖨 In ngay',
                                cancelButtonText: 'Huỷ',
                                confirmButtonColor: '#2563eb',
                                reverseButtons: true,
                              });
                              if (!isConfirmed) return;
                              const { success, error: printErr } = await sendTableSummaryPrintJob(supabase, [order.id]);
                              if (success) {
                                Swal.fire({ title: 'Đã gửi lệnh in!', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
                              } else {
                                Swal.fire('Lỗi in', printErr || 'Không kết nối được máy in', 'error');
                              }
                            }}
                            style={{ background: '#fff7ed', border: '1.5px solid #fed7aa', borderRadius: 6, color: '#ea580c', cursor: 'pointer', padding: '3px 8px', fontSize: '0.7rem', fontWeight: 700 }}
                          >🖨 In</button>
                          <button
                            onClick={() => openMoveBillsDialog(order)}
                            title="Chuyển bill sang bàn khác (tích chọn được nhiều bill)"
                            style={{ background: '#e0e7ff', border: '1.5px solid #a5b4fc', borderRadius: 8, color: '#4f46e5', cursor: 'pointer', padding: '4px 12px', fontSize: '0.8rem', fontWeight: 700, whiteSpace: 'nowrap' }}
                          >
                            Chuyển bàn
                          </button>

                          <button
                            onClick={async () => {
                              const result = await Swal.fire({
                                title: 'Huỷ bill?',
                                html: `Huỷ bill của <b>${order.customer_name}</b>?`,
                                icon: 'warning',
                                showCancelButton: true,
                                confirmButtonColor: '#dc2626',
                                cancelButtonColor: '#6b7280',
                                confirmButtonText: 'Huỷ bill',
                                cancelButtonText: 'Không',
                                reverseButtons: true,
                              });
                              if (!result.isConfirmed) return;
                              await cancelSingleBill(order.id);
                            }}
                            title="Huỷ bill này"
                            style={{ background: '#fff1f2', border: '1.5px solid #fca5a5', borderRadius: 8, color: '#dc2626', cursor: 'pointer', padding: '4px 12px', fontSize: '0.8rem', fontWeight: 700, whiteSpace: 'nowrap' }}
                          >
                            Huỷ bill
                          </button>
                        </div>
                      </div>
                      {/* Báo món chưa in được + nút In lại (nếu có) */}
                      {renderPrintErrorPanel(order)}
                      {renderUnsentKitchenPanel(order)}
                      <div className="order-items-list">
                        {order.order_items?.map((item) => isReviewDiscountItem(item) ? (
                          // Dòng ưu đãi đánh giá Google — không phải món ăn, không cho sửa giá/số lượng
                          <div key={item.id} style={{
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                            gap: 10, padding: '10px 12px', margin: '8px 0',
                            background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 10,
                          }}>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#1d4ed8' }}>
                                ⭐ {item.item_name || 'Giảm giá ưu đãi'}
                              </div>
                              {item.added_by_name && (
                                <div style={{ fontSize: '0.72rem', color: '#3b82f6', marginTop: 2 }}>
                                  {item.added_by_name === CUSTOMER_REDEEM_NAME ? '🙋 Khách tự nhập mã' : `Duyệt bởi NV: ${item.added_by_name}`}
                                </div>
                              )}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                              <span style={{ fontSize: '0.95rem', fontWeight: 800, color: '#047857' }}>
                                {(item.unit_price * item.quantity).toLocaleString('vi-VN')}đ
                              </span>
                              <button
                                title="Gỡ ưu đãi"
                                onClick={() => removeItemFromOrder(order.id, item.id, item.item_name || 'Giảm giá ưu đãi')}
                                style={{ background: 'none', border: 'none', color: '#93c5fd', cursor: 'pointer', padding: '0 2px', fontSize: '1.1rem', lineHeight: 1 }}
                              >
                                ···
                              </button>
                            </div>
                          </div>
                        ) : isManualSurcharge(item) ? (
                          // Dòng PHỤ THU thủ công — không phải món, không cho sửa giá/số lượng
                          <div key={item.id} style={{
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                            gap: 10, padding: '10px 12px', margin: '8px 0',
                            background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 10,
                          }}>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#b45309' }}>
                                ➕ {item.item_name || 'Phụ thu'}
                              </div>
                              {item.added_by_name && (
                                <div style={{ fontSize: '0.72rem', color: '#d97706', marginTop: 2 }}>
                                  Thêm bởi NV: {item.added_by_name}
                                </div>
                              )}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                              <span style={{ fontSize: '0.95rem', fontWeight: 800, color: '#b45309' }}>
                                +{(item.unit_price * item.quantity).toLocaleString('vi-VN')}đ
                              </span>
                              <button
                                title="Gỡ phụ thu"
                                onClick={() => removeItemFromOrder(order.id, item.id, item.item_name || 'Phụ thu')}
                                style={{ background: 'none', border: 'none', color: '#fbbf24', cursor: 'pointer', padding: '0 2px', fontSize: '1.1rem', lineHeight: 1 }}
                              >
                                ···
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div key={item.id} style={{
                            display: 'flex', gap: 12, padding: '10px 0',
                            borderBottom: '1px solid #f3f4f6', alignItems: 'flex-start'
                          }}>
                            {/* Food Image */}
                            <div style={{
                              width: 52, height: 52, borderRadius: 10,
                              flexShrink: 0, overflow: 'hidden',
                              background: '#f3f4f6',
                              border: '1px solid #e5e7eb',
                            }}>
                              {item.menu_item?.image_url ? (
                                <img
                                  src={item.menu_item.image_url}
                                  alt={item.menu_item.name}
                                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                                />
                              ) : (
                                <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.4rem' }}>🍽️</div>
                              )}
                            </div>

                            {/* Content */}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              {/* Row 1: Name + delete button */}
                              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 4 }}>
                                <span style={{ fontSize: '0.97rem', fontWeight: 600, color: '#111827', lineHeight: 1.3, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  {item.menu_item?.name || item.item_name || 'Món đã xoá'}
                                  {unprintedItemIds(order).has(item.id) && <span title="Món này chưa in được" style={{ fontSize: '0.62rem', background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca', borderRadius: 4, padding: '1px 6px', fontWeight: 800, lineHeight: 1.3 }}>🖨️ chưa in</span>}
                                  {unsentKitchenOf(order).some(i => i.id === item.id) && <span title="Món bếp chưa có phiếu bếp — bấm In bếp ở đầu bill" style={{ fontSize: '0.62rem', background: '#fff7ed', color: '#c2410c', border: '1px solid #fdba74', borderRadius: 4, padding: '1px 6px', fontWeight: 800, lineHeight: 1.3 }}>🍳 chưa báo bếp</span>}
                                  {item.is_gift && <span style={{ fontSize: '0.65rem', background: '#dcfce7', color: '#15803d', borderRadius: 4, padding: '1px 5px', fontWeight: 700, lineHeight: 1 }}>🎁 Món Tặng</span>}
                                  {item.added_by_name && <span style={{ fontSize: '0.62rem', background: '#eff6ff', color: '#2563eb', borderRadius: 4, padding: '1px 6px', fontWeight: 700, lineHeight: 1.3 }}>👤 NV: {item.added_by_name}</span>}
                                </span>
                                <button
                                  title="Xóa món"
                                  onClick={() => removeItemFromOrder(order.id, item.id, item.menu_item?.name || 'Món này')}
                                  style={{
                                    flexShrink: 0, background: 'none', border: 'none',
                                    color: '#9ca3af', cursor: 'pointer', padding: '0 2px',
                                    fontSize: '1.1rem', lineHeight: 1,
                                  }}
                                >
                                  ···
                                </button>
                              </div>

                              {(() => {
                                const fullItem = menuItems.find(m => m.id === item.menu_item_id);
                                const hasOptions = fullItem?.options?.length > 0;

                                const loaiOption = (item.item_options || []).find(o => o.name?.toLowerCase() === 'loại' && o.choice?.toLowerCase() !== 'bình thường');
                                const otherOptions = (item.item_options || []).filter(o => o.name?.toLowerCase() !== 'loại' && o.choice?.toLowerCase() !== 'bình thường');
                                const hasValidOptions = loaiOption || otherOptions.length > 0;

                                if (!hasOptions && !hasValidOptions) return null;

                                const openEdit = () => {
                                  if (!hasOptions) return;
                                  const current = {};
                                  (item.item_options || []).forEach(o => { current[o.name] = o.choice; });
                                  setSelectedOptions(current);
                                  setOptionQuantity(item.quantity);
                                  setOptionNote(item.note || '');
                                  setEditingOrderItem({ orderId: order.id, itemId: item.id });
                                  setOptionModalItem(fullItem);
                                  setEditingPrice(false);
                                  setCustomPrice(null);
                                };
                                return (
                                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 4 }}>
                                    {hasValidOptions && (
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                                        {loaiOption && (
                                          <span style={{ fontSize: '0.85rem', color: '#6b7280', fontWeight: 500 }}>
                                            {loaiOption.choice}
                                          </span>
                                        )}
                                        {otherOptions.length > 0 && (
                                          <span style={{ fontSize: '0.82rem', color: '#9ca3af', fontStyle: 'italic' }}>
                                            {otherOptions.map(o => o.choice).join(', ')}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                    {hasOptions && (
                                      <button
                                        onClick={openEdit}
                                        title={item.item_options?.length > 0 ? "Đổi khẩu vị" : "Chọn loại"}
                                        style={{
                                          background: '#eff6ff', border: '1px solid #bfdbfe',
                                          borderRadius: 5, padding: '1px 6px',
                                          cursor: 'pointer', color: '#2563eb',
                                          fontSize: '0.72rem', fontWeight: 600,
                                          display: 'flex', alignItems: 'center', gap: 3,
                                          whiteSpace: 'nowrap', flexShrink: 0,
                                          marginTop: hasValidOptions ? 0 : 2
                                        }}
                                      >
                                        ✏️ {item.item_options?.length > 0 ? 'Đổi' : 'Chọn loại'}
                                      </button>
                                    )}
                                  </div>
                                );
                              })()}
                              {item.note && (
                                <div style={{ fontSize: '0.82rem', color: '#9ca3af', fontStyle: 'italic', marginTop: 2 }}>
                                  {item.note}
                                </div>
                              )}

                              {/* Row 3: Price left + qty controls right */}
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
                                {/* Editable price */}
                                {/* Normal price display + edit button */}
                                <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                                  <span style={{ fontSize: '0.92rem', fontWeight: 700, color: '#111827', display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap' }}>
                                    <span style={{ color: '#6b7280', fontWeight: 500, fontSize: '0.82rem' }}>
                                      {formatPrice(item.unit_price).replace('đ', '')}
                                    </span>
                                    <span style={{ color: '#9ca3af', fontSize: '0.78rem' }}>×{item.quantity}</span>
                                    <span style={{ color: '#9ca3af', fontSize: '0.78rem' }}>=</span>
                                    <span style={{ color: '#c53b3b', fontWeight: 800 }}>
                                      {formatPrice(item.unit_price * item.quantity).replace('đ', '')}
                                    </span>
                                  </span>
                                  <button
                                    onClick={() => {
                                      setDiscountValue(0);
                                      setDiscountMode('VND');
                                      setCustomNewPrice(null);
                                      setShowPriceModal({ orderId: order.id, itemId: item.id, originalPrice: item.unit_price });
                                    }}
                                    title="Sửa giá"
                                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#d1d5db', padding: 2, display: 'flex', alignItems: 'center' }}
                                  >
                                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                                    </svg>
                                  </button>
                                </div>
                                {/* Qty controls */}
                                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                                  <button
                                    onClick={() => updateItemQuantity(order.id, item.id, item.quantity, -1)}
                                    style={{
                                      width: 28, height: 28, borderRadius: 50,
                                      border: '1.5px solid #d1d5db', background: 'white',
                                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                                      cursor: 'pointer', color: '#374151'
                                    }}
                                  >
                                    <Minus size={13} strokeWidth={2} />
                                  </button>
                                  <input
                                    type="number"
                                    min={1}
                                    value={editingQty[item.id] !== undefined ? editingQty[item.id] : item.quantity}
                                    onChange={e => {
                                      const val = e.target.value;
                                      setEditingQty(prev => ({ ...prev, [item.id]: val }));
                                    }}
                                    onBlur={async () => {
                                      const val = editingQty[item.id];
                                      if (val !== undefined) {
                                        const parsed = parseInt(val, 10);
                                        if (!isNaN(parsed) && parsed > 0 && parsed !== item.quantity) {
                                          const change = parsed - item.quantity;
                                          await updateItemQuantity(order.id, item.id, item.quantity, change);
                                        }
                                        setEditingQty(prev => { const next = { ...prev }; delete next[item.id]; return next; });
                                      }
                                    }}
                                    onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); }}
                                    style={{ width: 36, fontSize: '1rem', fontWeight: 600, color: '#2563eb', textAlign: 'center', border: '1px solid transparent', background: 'transparent', outline: 'none', padding: 0 }}
                                  />
                                  <button
                                    onClick={() => updateItemQuantity(order.id, item.id, item.quantity, 1)}
                                    style={{
                                      width: 28, height: 28, borderRadius: 50,
                                      border: '1.5px solid #d1d5db', background: 'white',
                                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                                      cursor: 'pointer', color: '#374151'
                                    }}
                                  >
                                    <Plus size={13} strokeWidth={2} />
                                  </button>
                                </div>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="empty-state" style={{ padding: 'var(--space-8)' }}>
                    <ChefHat size={48} className="text-muted" />
                    <p className="mt-4">Bàn này chưa có đơn hàng nào.</p>
                    <button className="btn btn-primary mt-4" onClick={() => setAddingToOrder('admin')}>
                      <Plus size={16} /> Bắt đầu gọi món
                    </button>
                  </div>
                 );
                })()}
              </div>

              {/* Floating FAB — absolutely positioned on modal, not in scroll area */}
              {getSelectedTableOrders()?.length > 0 && (
                <button
                  onClick={() => setAddingToOrder('admin')}
                  style={{
                    position: 'absolute',
                    right: 16,
                    bottom: 115,
                    width: 50, height: 50,
                    borderRadius: '50%',
                    background: '#2563eb',
                    border: 'none',
                    color: 'white',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    boxShadow: '0 4px 20px rgba(37,99,235,0.45)',
                    zIndex: 20,
                    touchAction: 'manipulation',
                  }}
                >
                  <Plus size={22} strokeWidth={2.5} />
                </button>
              )}

              {/* ─── Tab mũi tên "Chọn nhanh nước / bia / khăn" ở mép phải ─── */}
              <button
                onClick={() => setQuickAddOpen(v => !v)}
                title="Chọn nhanh nước / bia / khăn"
                style={{
                  position: 'absolute', right: 0, top: '34%', transform: 'translateY(-50%)',
                  zIndex: 40, width: 30, minHeight: 96,
                  border: 'none', borderRadius: '12px 0 0 12px',
                  background: 'linear-gradient(135deg,#2563eb,#1d4ed8)', color: 'white',
                  cursor: 'pointer', display: 'flex', flexDirection: 'column',
                  alignItems: 'center', justifyContent: 'center', gap: 4, padding: '8px 0',
                  boxShadow: '-3px 3px 12px rgba(37,99,235,0.4)',
                }}
              >
                <span style={{ fontSize: '1.05rem', lineHeight: 1, fontWeight: 800 }}>{quickAddOpen ? '›' : '‹'}</span>
                <span style={{ fontSize: '1rem', lineHeight: 1 }}>🥤</span>
                <span style={{ writingMode: 'vertical-rl', fontSize: '0.6rem', fontWeight: 700, letterSpacing: 1 }}>NƯỚC</span>
              </button>

              {/* ─── Nút "Điều chỉnh bill": cộng/trừ tiền, giảm % ─── */}
              <button
                onClick={() => setAdjustOpen(true)}
                title="Cộng / Trừ tiền, Giảm % cho bill"
                style={{
                  position: 'absolute', right: 0, top: '62%', transform: 'translateY(-50%)',
                  zIndex: 40, width: 30, minHeight: 96,
                  border: 'none', borderRadius: '12px 0 0 12px',
                  background: 'linear-gradient(135deg,#f59e0b,#d97706)', color: 'white',
                  cursor: 'pointer', display: 'flex', flexDirection: 'column',
                  alignItems: 'center', justifyContent: 'center', gap: 4, padding: '8px 0',
                  boxShadow: '-3px 3px 12px rgba(217,119,6,0.4)',
                }}
              >
                <span style={{ fontSize: '1.05rem', lineHeight: 1, fontWeight: 800 }}>‹</span>
                <span style={{ fontSize: '1rem', lineHeight: 1 }}>🏷️</span>
                <span style={{ writingMode: 'vertical-rl', fontSize: '0.6rem', fontWeight: 700, letterSpacing: 1 }}>GIẢM/CỘNG</span>
              </button>

              {/* Backdrop mờ khi mở drawer */}
              {quickAddOpen && (
                <div onClick={() => setQuickAddOpen(false)}
                  style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.25)', zIndex: 35 }} />
              )}

              {/* Drawer danh sách nước / bia / khăn */}
              <div style={{
                position: 'absolute', top: 0, bottom: 0, right: 0, zIndex: 38,
                width: 'min(80%, 300px)', background: 'white',
                boxShadow: '-8px 0 30px rgba(0,0,0,0.18)',
                transform: quickAddOpen ? 'translateX(0)' : 'translateX(105%)',
                transition: 'transform 0.25s ease',
                display: 'flex', flexDirection: 'column',
                borderRadius: '16px 0 0 16px', overflow: 'hidden',
              }}>
                {(() => {
                  const pendingQty = draftCart.reduce((s, d) => s + d.qty, 0);
                  return (
                    <div style={{ padding: 'calc(10px + env(safe-area-inset-top)) 12px 10px', background: '#eff6ff', borderBottom: '1px solid #dbeafe', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      <span style={{ fontWeight: 800, color: '#1d4ed8', fontSize: '0.95rem', flexShrink: 0 }}>🥤 Chọn nhanh</span>
                      {/* Nút Gửi đi — chỉ gửi 1 lần khi bấm, tránh lag */}
                      <button
                        disabled={pendingQty === 0 || isConfirmingDraft}
                        onClick={async () => {
                          if (pendingQty === 0 || isConfirmingDraft) return;
                          const table = selectedTable;
                          const sent = await confirmDraft();
                          if (!sent) return;
                          if (sent.print_error) {
                            Swal.fire({ icon: 'warning', title: 'Đã gửi lên bill, CHƯA in được phiếu bếp', text: 'Bấm "In bếp" ở bill của bàn hoặc báo bếp.' })
                              .then(() => showCustomerGifts(table, sent.takenGifts));
                          } else if (sent.takenGifts?.length) {
                            showCustomerGifts(table, sent.takenGifts);
                          } else {
                            Swal.fire({ title: sent.print_jobs > 0 ? '✅ Đã gửi lên bill, đã in bếp!' : '✅ Đã gửi lên bill!', icon: 'success', toast: true, position: 'top-end', showConfirmButton: false, timer: 1500 });
                          }
                        }}
                        style={{
                          marginLeft: 'auto', flexShrink: 0,
                          padding: '6px 12px', borderRadius: 100, border: 'none',
                          background: pendingQty === 0 ? '#cbd5e1' : 'linear-gradient(135deg,#2563eb,#1d4ed8)',
                          color: 'white', fontSize: '0.82rem', fontWeight: 800,
                          cursor: pendingQty === 0 ? 'not-allowed' : 'pointer',
                          display: 'flex', alignItems: 'center', gap: 5,
                          boxShadow: pendingQty === 0 ? 'none' : '0 3px 10px rgba(37,99,235,0.35)',
                        }}
                      >
                        {isConfirmingDraft ? 'Đang gửi…' : `📤 Gửi đi${pendingQty > 0 ? ` (${pendingQty})` : ''}`}
                      </button>
                      <button onClick={() => setQuickAddOpen(false)} style={{ background: 'none', border: 'none', color: '#6b7280', cursor: 'pointer', fontSize: '1.1rem', lineHeight: 1, flexShrink: 0 }}>✕</button>
                    </div>
                  );
                })()}
                <div style={{ flex: 1, overflowY: 'auto', padding: '8px 8px calc(8px + env(safe-area-inset-bottom))' }}>
                  {/* Chỉ dựng danh sách (và tải ảnh) khi drawer mở → không tốn data lúc chỉ mở bàn */}
                  {quickAddOpen && (() => {
                    const drinks = menuItems.filter(m => isDrinkName(m.name));
                    if (drinks.length === 0) return <div style={{ padding: 16, color: '#9ca3af', fontSize: '0.85rem', textAlign: 'center' }}>Chưa có món nước / bia / khăn.</div>;
                    const adminItems = getSelectedTableOrders().flatMap(o => o.order_items || []);
                    const inBillOf = (id) => adminItems.filter(it => it.menu_item_id === id).reduce((s, it) => s + it.quantity, 0);
                    const pendingOf = (id) => draftCart.filter(d => d.menuItemId === id).reduce((s, d) => s + d.qty, 0);
                    return drinks.map(item => {
                      const inBill = inBillOf(item.id);
                      const pending = pendingOf(item.id);
                      return (
                        <div key={item.id}
                          style={{
                            width: '100%', display: 'flex', alignItems: 'center', gap: 10,
                            padding: '8px 10px', marginBottom: 6,
                            background: pending > 0 ? '#eff6ff' : 'white',
                            border: `1px solid ${pending > 0 ? '#bfdbfe' : '#e5e7eb'}`, borderRadius: 10,
                          }}
                        >
                          <div style={{ width: 40, height: 40, borderRadius: 8, flexShrink: 0, overflow: 'hidden', background: '#f3f4f6', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            {item.image_url
                              ? <img src={item.image_url} alt={item.name} loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                              : <span style={{ fontSize: '1.2rem' }}>🥤</span>}
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: '0.9rem', fontWeight: 600, color: '#111827', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: 'flex', alignItems: 'center', gap: 6 }}>
                              {item.name}
                              {inBill > 0 && <span style={{ fontSize: '0.68rem', fontWeight: 700, color: '#6b7280', background: '#f3f4f6', borderRadius: 20, padding: '1px 6px' }}>bill ×{inBill}</span>}
                            </div>
                            <div style={{ fontSize: '0.78rem', color: '#6b7280' }}>{formatPrice(item.price)}</div>
                          </div>
                          {/* Stepper cộng dồn cục bộ — chưa gửi server */}
                          {pending > 0 ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                              <button onClick={() => decreaseFromDraft(item.id)} style={{ width: 26, height: 26, borderRadius: '50%', border: '1.5px solid #d1d5db', background: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#374151' }}>
                                <Minus size={13} strokeWidth={2.5} />
                              </button>
                              <span style={{ minWidth: 18, textAlign: 'center', fontSize: '0.95rem', fontWeight: 800, color: '#2563eb' }}>{pending}</span>
                              <button onClick={() => addToDraft(item)} style={{ width: 26, height: 26, borderRadius: '50%', border: 'none', background: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'white' }}>
                                <Plus size={13} strokeWidth={2.5} />
                              </button>
                            </div>
                          ) : (
                            <button onClick={() => addToDraft(item)} style={{ width: 30, height: 30, borderRadius: '50%', border: '1.5px solid #93c5fd', background: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#2563eb', flexShrink: 0 }}>
                              <Plus size={17} strokeWidth={2.5} />
                            </button>
                          )}
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>

              {/* ─── Bảng Điều chỉnh bill (Cộng/Trừ tiền, Giảm %) — component riêng ─── */}
              {adjustOpen && (
                <BillAdjustDialog
                  tableNumber={selectedTable?.table_number}
                  discountBase={adjustDiscountBase()}
                  busy={adjustBusy}
                  onApply={applyBillAdjustment}
                  onClose={() => setAdjustOpen(false)}
                  onVoucher={() => { setAdjustOpen(false); setVoucherOpen(true); }}
                  voucherOn={voucherOn}
                />
              )}
              {voucherOpen && (
                <VoucherRedeemDialog
                  tableNumber={selectedTable?.table_number}
                  orderIds={voucherBills.map(o => o.id)}
                  discountBase={adjustDiscountBase()}
                  billTotal={sumOrderItems(voucherBills)}
                  vouchers={tableVouchers}
                  onClose={() => setVoucherOpen(false)}
                  onApplied={async r => {
                    setVoucherOpen(false);
                    setVoucherRefresh(n => n + 1);
                    await fetchOrdersForBills([r.order_id]);
                    Swal.fire({ icon: 'success', title: `Đã trừ voucher ${Number(r.discount).toLocaleString('vi-VN')}đ`, toast: true, position: 'top-end', showConfirmButton: false, timer: 2000 });
                  }}
                />
              )}

              <div className="modal-footer" style={{ padding: '8px 12px', gap: 6, flexDirection: 'column', alignItems: 'stretch' }}>
                {/* Bill đã có dòng voucher thì thôi nhắc (mỗi bill 1 voucher). */}
                {!voucherBills.some(o => (o.order_items || []).some(i => i.menu_item_id == null
                  && (Number(i.unit_price) || 0) < 0 && String(i.item_name || '').startsWith('Voucher BK-'))) && (
                  <VoucherBanner vouchers={tableVouchers} onOpen={() => setVoucherOpen(true)} />
                )}
                {/* Total summary row */}
                {getSelectedTableOrders()?.length > 0 && (() => {
                  const total = sumOrderItems(getSelectedTableOrders());
                  return (
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', marginBottom: 6, paddingBottom: 6, borderBottom: '1px solid #f3f4f6' }}>
                      <span style={{ fontSize: '0.88rem', color: '#6b7280', fontWeight: 500 }}>Tổng cộng:</span>
                      <span style={{ fontSize: '1.05rem', fontWeight: 800, color: '#c53b3b' }}>{formatPrice(total)}</span>
                    </div>
                  );
                })()}

                {/* Nút Gộp Bill Mobile — REMOVED standalone row, moved into action row below */}

                {/* Action buttons row — all in one row */}
                {getSelectedTableOrders()?.length > 0 && (() => {
                  const tableBills = getSelectedTableOrders();
                  const smallBtnStyle = {
                    width: 54, minWidth: 54,
                    padding: '5px 2px',
                    borderRadius: 12,
                    background: 'white',
                    cursor: 'pointer',
                    display: 'flex', flexDirection: 'column',
                    alignItems: 'center', justifyContent: 'center',
                    gap: 2,
                    fontSize: '0.65rem', fontWeight: 600,
                  };
                  return (
                    <div style={{ display: 'flex', gap: 5, width: '100%', alignItems: 'stretch' }}>

                      {/* Tạm tính */}
                      <button onClick={() => { const _u = collectUnpricedItems(getSelectedTableOrders()); if (_u.length > 0) { promptFixUnpricedItems(_u); return; } setShowBillPreview(true); }} style={{ ...smallBtnStyle, border: '1.5px solid #2563eb', color: '#2563eb' }}>
                        <Receipt size={16} strokeWidth={1.8} />
                        Tạm tính
                      </button>

                      {/* Gộp bàn */}
                      <button onClick={handleMergeTable} style={{ ...smallBtnStyle, border: '1.5px solid #d8b4fe', color: '#9333ea' }}>
                        <Users size={16} strokeWidth={1.8} />
                        Gộp bàn
                      </button>

                      {/* Gộp bill — chỉ hiện khi có > 1 bill */}
                      {tableBills.length > 1 && (
                        <button onClick={mergeBills} style={{ ...smallBtnStyle, border: '1.5px dashed #8b5cf6', color: '#7c3aed', background: '#faf5ff' }}>
                          🔗
                          <span style={{ fontSize: '0.6rem', lineHeight: 1.1, textAlign: 'center' }}>Gộp bill</span>
                        </button>
                      )}

                      {/* Huỷ đơn */}
                      <button onClick={() => setCancelConfirm(selectedTable)} style={{ ...smallBtnStyle, border: '1.5px solid #fca5a5', color: '#dc2626' }}>
                        <Trash2 size={16} strokeWidth={1.8} />
                        Huỷ đơn
                      </button>

                      {/* In hoá đơn — compact */}
                      <button onClick={handlePrintInvoice} style={{ ...smallBtnStyle, border: '1.5px solid #2563eb', color: '#2563eb' }}>
                        <Printer size={16} strokeWidth={1.8} />
                        In HĐ
                      </button>

                      {/* Thanh toán — solid blue pill, widest */}
                      <button
                        onClick={() => openPaymentConfirm(selectedTable)}
                        style={{
                          flex: 2,
                          padding: '8px 10px',
                          border: 'none',
                          borderRadius: 100,
                          background: '#2563eb',
                          color: 'white',
                          cursor: 'pointer',
                          fontSize: '0.9rem', fontWeight: 700,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        Thanh toán
                      </button>
                    </div>
                  );
                })()}
              </div>
            </div>
          </div>
        )
      }

      {/* ── Sửa giá bán bottom-sheet modal ── */}
      {
        showPriceModal && (() => {
          const orig = showPriceModal.originalPrice;
          const newPrice = discountMode === 'VND'
            ? Math.max(0, orig - (discountValue || 0))
            : Math.max(0, orig - Math.round(orig * (discountValue || 0) / 100));
          return (
            <div
              style={{
                position: 'fixed', inset: 0, zIndex: 1200,
                background: 'rgba(0,0,0,0.45)',
                display: 'flex', alignItems: 'flex-end',
              }}
              onClick={() => setShowPriceModal(null)}
            >
              <div
                style={{
                  width: '100%', background: 'white',
                  borderRadius: '20px 20px 0 0',
                  padding: '0 0 32px 0',
                  boxShadow: '0 -4px 30px rgba(0,0,0,0.15)',
                  animation: 'slideUp 0.25s ease-out',
                }}
                onClick={e => e.stopPropagation()}
              >
                {/* Header */}
                <div style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '18px 20px 14px',
                  borderBottom: '1px solid #f3f4f6',
                }}>
                  <span style={{ fontSize: '1.05rem', fontWeight: 700, color: '#111827' }}>Sửa giá bán</span>
                  <button
                    onClick={() => setShowPriceModal(null)}
                    style={{ background: 'none', border: 'none', fontSize: '1.3rem', color: '#6b7280', cursor: 'pointer', lineHeight: 1 }}
                  >×</button>
                </div>

                <div style={{ padding: '20px 20px 0' }}>
                  {/* Giá bán */}
                  <div style={{ marginBottom: 16 }}>
                    <div style={{ fontSize: '0.85rem', color: '#6b7280', marginBottom: 6, fontWeight: 500 }}>Giá bán</div>
                    <div style={{
                      background: '#f9fafb', borderRadius: 12, padding: '14px 16px',
                      textAlign: 'right', fontSize: '1.05rem', fontWeight: 700, color: '#111827',
                      border: '1px solid #f3f4f6',
                    }}>
                      {orig.toLocaleString('vi-VN')}
                    </div>
                  </div>

                  {/* Giảm giá */}
                  <div style={{ marginBottom: 16 }}>
                    <div style={{ fontSize: '0.85rem', color: '#6b7280', marginBottom: 6, fontWeight: 500 }}>Giảm giá</div>
                    <div style={{
                      display: 'flex', alignItems: 'center', gap: 0,
                      border: '1px solid #e5e7eb', borderRadius: 12, overflow: 'hidden',
                      background: 'white',
                    }}>
                      {/* Toggle VNĐ / % */}
                      <div style={{ display: 'flex', borderRight: '1px solid #e5e7eb', flexShrink: 0 }}>
                        {['VND', '% '].map(m => (
                          <button
                            key={m}
                            onClick={() => { setDiscountMode(m.trim()); setDiscountValue(0); }}
                            style={{
                              padding: '12px 14px', border: 'none', cursor: 'pointer',
                              fontSize: '0.85rem', fontWeight: 700,
                              background: discountMode === m.trim() ? '#eff6ff' : 'white',
                              color: discountMode === m.trim() ? '#2563eb' : '#9ca3af',
                            }}
                          >{m.trim() === 'VND' ? 'VNĐ' : '%'}</button>
                        ))}
                      </div>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        placeholder="0"
                        value={discountValue || ''}
                        onChange={e => {
                          const v = Number(e.target.value.replace(/\D/g, '')) || 0;
                          setDiscountValue(v);
                          // recalculate and clear customNewPrice so Giá mới reflects calculation
                          setCustomNewPrice(null);
                        }}
                        style={{
                          flex: 1, border: 'none', outline: 'none',
                          padding: '12px 16px', fontSize: '16px',
                          fontWeight: 600, textAlign: 'right', background: 'white',
                        }}
                      />
                    </div>
                  </div>

                  {/* Giá mới — editable */}
                  <div style={{ marginBottom: 24 }}>
                    <div style={{ fontSize: '0.85rem', color: '#6b7280', marginBottom: 6, fontWeight: 500 }}>Giá mới</div>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      value={customNewPrice != null ? customNewPrice : newPrice}
                      onChange={e => setCustomNewPrice(Number(e.target.value.replace(/\D/g, '')) || 0)}
                      style={{
                        width: '100%', boxSizing: 'border-box',
                        background: '#f9fafb', borderRadius: 12, padding: '14px 16px',
                        textAlign: 'right', fontSize: '16px', fontWeight: 700,
                        color: (customNewPrice != null ? customNewPrice : newPrice) < orig ? '#2563eb' : '#111827',
                        border: '1.5px solid #2563eb', outline: 'none',
                      }}
                    />
                  </div>

                  {/* Lưu button */}
                  <button
                    onClick={() => updateItemPrice(showPriceModal.orderId, showPriceModal.itemId, customNewPrice != null ? customNewPrice : newPrice)}
                    style={{
                      width: '100%', padding: '15px', borderRadius: 100,
                      background: '#2563eb', border: 'none', color: 'white',
                      fontSize: '1rem', fontWeight: 700, cursor: 'pointer',
                      boxShadow: '0 4px 16px rgba(37,99,235,0.35)',
                    }}
                  >
                    Lưu
                  </button>
                </div>
              </div>
            </div>
          );
        })()
      }

      {/* ── Modal nhập giá cho món chưa có giá (0đ, không phải món tặng) ── */}
      {
        priceFixModal && (() => {
          const items = priceFixModal.items || [];
          const addedTotal = items.reduce(
            (s, it) => s + (Number(String(it.price).replace(/[^\d]/g, '')) || 0) * (it.quantity || 1), 0
          );
          const allFilled = items.every(it => (Number(String(it.price).replace(/[^\d]/g, '')) || 0) > 0);
          const setPrice = (idx, raw) => {
            const digits = String(raw).replace(/[^\d]/g, '');
            setPriceFixModal(prev => ({
              ...prev,
              items: prev.items.map((it, i) => i === idx ? { ...it, price: digits } : it),
            }));
          };
          return (
            <div
              style={{ position: 'fixed', inset: 0, zIndex: 3000, background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
              onClick={() => { if (!priceFixSaving) setPriceFixModal(null); }}
            >
              <div
                style={{ background: 'white', borderRadius: 20, width: '100%', maxWidth: 440, maxHeight: '88vh', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 60px rgba(0,0,0,0.3)', overflow: 'hidden' }}
                onClick={e => e.stopPropagation()}
              >
                {/* Header */}
                <div style={{ padding: '20px 22px 14px', borderBottom: '1px solid #f1f5f9' }}>
                  <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 8 }}>
                    ⚠️ Thêm giá cho món chưa có giá
                  </div>
                  <div style={{ fontSize: '0.85rem', color: '#6b7280', marginTop: 4 }}>
                    Bill còn <b style={{ color: '#dc2626' }}>{items.length}</b> món đang để giá 0đ. Nhập giá rồi lưu để cộng vào bill.
                  </div>
                </div>

                {/* Danh sách món */}
                <div style={{ padding: '12px 22px', overflowY: 'auto', flex: 1 }}>
                  {items.map((it, idx) => {
                    const priceNum = Number(String(it.price).replace(/[^\d]/g, '')) || 0;
                    const lineTotal = priceNum * (it.quantity || 1);
                    return (
                      <div key={it.orderItemId} style={{ padding: '12px 0', borderBottom: idx < items.length - 1 ? '1px dashed #e5e7eb' : 'none' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                          <div style={{ fontSize: '0.95rem', fontWeight: 700, color: '#111827' }}>{it.name}</div>
                          <div style={{ fontSize: '0.8rem', color: '#6b7280', fontWeight: 600, whiteSpace: 'nowrap', marginLeft: 8 }}>SL: {it.quantity}</div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div style={{ display: 'flex', alignItems: 'center', flex: 1, border: '1.5px solid #2563eb', borderRadius: 12, overflow: 'hidden', background: 'white' }}>
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              autoFocus={idx === 0}
                              placeholder="Nhập đơn giá"
                              value={priceNum ? priceNum.toLocaleString('vi-VN') : ''}
                              onChange={e => setPrice(idx, e.target.value)}
                              style={{ flex: 1, border: 'none', outline: 'none', padding: '12px 14px', fontSize: '16px', fontWeight: 700, textAlign: 'right', background: 'white', color: '#111827' }}
                            />
                            <span style={{ padding: '0 14px', color: '#9ca3af', fontWeight: 700 }}>đ</span>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.8rem', color: lineTotal > 0 ? '#16a34a' : '#9ca3af', fontWeight: 600, textAlign: 'right', marginTop: 6 }}>
                          Thành tiền: {lineTotal.toLocaleString('vi-VN')}đ
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Tổng cộng dồn + nút */}
                <div style={{ padding: '14px 22px 20px', borderTop: '1px solid #f1f5f9', background: '#f8fafc' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                    <span style={{ fontSize: '0.9rem', color: '#6b7280', fontWeight: 600 }}>Cộng vào bill:</span>
                    <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#2563eb' }}>{addedTotal.toLocaleString('vi-VN')}đ</span>
                  </div>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button
                      onClick={() => setPriceFixModal(null)}
                      disabled={priceFixSaving}
                      style={{ flex: 1, padding: '14px', borderRadius: 100, background: 'white', border: '1.5px solid #e5e7eb', color: '#6b7280', fontSize: '0.95rem', fontWeight: 700, cursor: priceFixSaving ? 'not-allowed' : 'pointer' }}
                    >
                      Huỷ
                    </button>
                    <button
                      onClick={saveFixedPrices}
                      disabled={priceFixSaving || !allFilled}
                      style={{ flex: 2, padding: '14px', borderRadius: 100, background: (priceFixSaving || !allFilled) ? '#93c5fd' : '#2563eb', border: 'none', color: 'white', fontSize: '0.95rem', fontWeight: 800, cursor: (priceFixSaving || !allFilled) ? 'not-allowed' : 'pointer', boxShadow: '0 4px 16px rgba(37,99,235,0.35)' }}
                    >
                      {priceFixSaving ? 'Đang lưu…' : 'Lưu & cộng vào bill'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          );
        })()
      }

      {/* Giỏ khách chưa gửi (bấm 🛒 trên ô bàn): xem món khách chọn, sửa ngay tại đây (−/+, + Thêm món), Gửi hộ */}
      {cartViewTableId && (() => {
        const table = tables.find(t => t.id === cartViewTableId);
        if (!table) return null;
        const carts = customerCarts.filter(c => c.tableId === table.id);
        const draft = draftsByTable[table.id] || [];
        const links = activeCartLinks(table.id);
        const linkedIds = new Set(links.flatMap(l => [...l.lineIds]));
        const editing = draft.length > 0; // đã sửa: khung hiện giỏ nháp của bàn (món khách + món thêm)
        // Đã nhận giỏ khách (điện thoại khách đã bớt món) mà chưa vào bill → không cho "Bỏ sửa" (mất món).
        const takenNotSent = links.some(l => l.taken);
        const rawCarts = carts.filter(c => !links.some(l => l.cartId === c.cartId));
        const close = () => { setCartViewTableId(null); setCartAddOpen(false); setCartAddSearch(''); };
        const money = n => `${Math.round(Number(n) || 0).toLocaleString('vi-VN')}đ`;
        const busy = !!cartViewBusy;
        const draftQty = draft.reduce((s, d) => s + d.qty, 0);
        const draftTotal = draft.reduce((s, d) => s + (Number(d.price) || 0) * d.qty, 0);
        const editGifts = links.flatMap(l => l.gifts || []);
        const editSkipped = links.flatMap(l => l.skipped || []);
        const needle = removeVietnameseTones(cartAddSearch.trim().toLowerCase());
        const addList = cartAddOpen
          ? menuItems.filter(m => !isDishOff(m) && (!needle || removeVietnameseTones(String(m.name || '').toLowerCase()).includes(needle))).slice(0, 40)
          : [];
        const hasChoices = m => (m.options || []).some(o => Array.isArray(o?.choices) && o.choices.length > 0);
        const stepper = (qty, onMinus, onPlus) => (
          <span className="cart-view-step">
            <button type="button" disabled={busy} onClick={onMinus} aria-label="Bớt 1">−</button>
            <b>{qty}</b>
            <button type="button" disabled={busy} onClick={onPlus} aria-label="Thêm 1">+</button>
          </span>
        );
        return (
          <div className="cart-view-backdrop" onClick={close}>
            <div className="cart-view-sheet" role="dialog" aria-label={`Giỏ khách bàn ${table.table_number}`} onClick={e => e.stopPropagation()}>
              <div className="cart-view-head">
                <div>
                  <div className="cart-view-title">🛒 Giỏ khách B{table.table_number}</div>
                  <div className="cart-view-sub">
                    {takenNotSent ? 'Đã nhận giỏ của khách nhưng CHƯA vào bill — bấm Gửi hộ lại'
                      : editing ? 'Đang sửa để gửi hộ — điện thoại khách giữ nguyên tới lúc bấm Gửi hộ'
                        : 'Khách đã chọn trên điện thoại, CHƯA bấm Gửi · bấm − / + để sửa'}
                  </div>
                </div>
                <button type="button" className="cart-view-x" onClick={close} aria-label="Đóng">×</button>
              </div>
              <div className="cart-view-body">
                {!editing && carts.length === 0 && <div className="cart-view-empty">Khách đã gửi hoặc đã xoá giỏ.</div>}
                {editing && (
                  <div className="cart-view-cart editing">
                    <div className="cart-view-cart-head">
                      <span>Giỏ gửi hộ · {draftQty} món</span>
                      {!takenNotSent && <button type="button" className="cart-view-reset" disabled={busy} onClick={() => resetCartEdit(table)}>↺ Bỏ sửa</button>}
                    </div>
                    <ul className="cart-view-lines">
                      {draft.map(d => (
                        <li key={d.lineId}>
                          {stepper(d.qty, () => changeDraftLineFor(table.id, d.lineId, -1), () => changeDraftLineFor(table.id, d.lineId, 1))}
                          <span className="cart-view-name">
                            <b>{d.menuItem?.name || 'Món'}</b>
                            {(d.options || []).length > 0 && <span className="cart-view-choice">{d.options.map(o => o.choice).join(' · ')}</span>}
                            {d.note && <span className="cart-view-note">📝 {d.note}</span>}
                            {!linkedIds.has(d.lineId) && <span className="cart-view-added">+ nhân viên thêm</span>}
                          </span>
                          <span className="cart-view-price">{money((Number(d.price) || 0) * d.qty)}</span>
                        </li>
                      ))}
                    </ul>
                    {editGifts.length > 0 && (
                      <div className="cart-view-info">🎁 Quà khách chọn: {editGifts.map(g => `${g.menuItem.name}${g.options.length ? ` (${g.options.map(o => o.choice).join(' · ')})` : ''}`).join(', ')} — gửi xong chọn quà</div>
                    )}
                    {editSkipped.length > 0 && <div className="cart-view-info off">Không gửi (đang tắt / hết): {editSkipped.join(', ')}</div>}
                    <div className="cart-view-total"><span>Tạm tính</span><b>{money(draftTotal)}</b></div>
                  </div>
                )}
                {rawCarts.map((cart, i) => {
                  const rows = cart.items.map((it, k) => {
                    const one = cartItemsToDraft([it], menuItems);
                    const menuItem = menuItems.find(m => m.id === it.id);
                    const line = one.lines[0];
                    return {
                      key: k, gift: !!it.g, qty: Number(it.q) || 1, editable: !!line,
                      name: menuItem?.name || 'Món không còn trên thực đơn',
                      choices: (Array.isArray(it.p) && it.p.length ? it.p.map(x => x.c).join(' · ') : it.o) || '',
                      note: it.t || '',
                      off: one.skipped.length > 0,
                      total: line ? line.price * line.qty : 0,
                    };
                  });
                  const total = rows.reduce((s, r) => s + r.total, 0);
                  const canSend = !!cart.cartId && rows.some(r => !r.off);
                  return (
                    <div key={cart.cartId || i} className="cart-view-cart">
                      <div className="cart-view-cart-head">
                        <span>{carts.length > 1 ? `Điện thoại ${i + 1}` : 'Giỏ của khách'} · {cart.count} món</span>
                        <span>chọn {cartMinutesText(Math.max(0, cartClock - cart.startedAt))}</span>
                      </div>
                      <ul className="cart-view-lines">
                        {rows.map(r => (
                          <li key={r.key} className={r.off ? 'off' : undefined}>
                            {r.editable && cart.cartId
                              ? stepper(r.qty, () => editCartItem(table, cart, r.key, -1), () => editCartItem(table, cart, r.key, 1))
                              : <span className="cart-view-qty">{r.gift ? '🎁' : `${r.qty}×`}</span>}
                            <span className="cart-view-name">
                              <b>{r.name}</b>
                              {r.choices && <span className="cart-view-choice">{r.choices}</span>}
                              {r.note && <span className="cart-view-note">📝 {r.note}</span>}
                              {r.gift && <span className="cart-view-choice">Quà 8 tặng 1</span>}
                              {r.off && <span className="cart-view-offtag">Đang tắt / hết — không gửi</span>}
                            </span>
                            <span className="cart-view-price">{r.gift ? '0đ' : r.off ? '' : money(r.total)}</span>
                          </li>
                        ))}
                      </ul>
                      <div className="cart-view-total"><span>Tạm tính</span><b>{money(total)}</b></div>
                      <div className="cart-view-actions">
                        <button type="button" className="cart-view-send" disabled={!canSend || busy}
                          onClick={() => sendCustomerCartNow(table, cart)}>{cartViewBusy === cart.cartId ? '⏳ Đang gửi…' : `🚀 Gửi hộ ${cart.count} món`}</button>
                      </div>
                    </div>
                  );
                })}
                {(editing || rawCarts.length > 0) && (
                  <div className="cart-view-add">
                    {!cartAddOpen ? (
                      <button type="button" className="cart-view-add-btn" disabled={busy} onClick={() => setCartAddOpen(true)}>＋ Thêm món</button>
                    ) : (
                      <>
                        <div className="cart-view-add-head">
                          <input autoFocus value={cartAddSearch} onChange={e => setCartAddSearch(e.target.value)} placeholder="Tìm món để thêm…" />
                          <button type="button" onClick={() => { setCartAddOpen(false); setCartAddSearch(''); }}>Xong</button>
                        </div>
                        <ul className="cart-view-add-list">
                          {addList.map(m => (
                            <li key={m.id}>
                              <button type="button" disabled={busy} onClick={() => addMenuItemToCartDraft(table, m)}>
                                <span className="cart-view-add-name">{m.name}</span>
                                <span className="cart-view-add-price">{hasChoices(m) ? 'chọn loại ›' : money(m.price)}</span>
                                <span className="cart-view-add-plus">+</span>
                              </button>
                            </li>
                          ))}
                          {addList.length === 0 && <li className="cart-view-add-none">Không thấy món nào.</li>}
                        </ul>
                      </>
                    )}
                  </div>
                )}
              </div>
              {editing && (
                <button type="button" className="cart-view-send cart-view-send-all" disabled={busy || draftQty === 0} onClick={() => sendCartDraft(table)}>
                  {cartViewBusy === 'draft' ? '⏳ Đang gửi…' : `🚀 Gửi hộ ${draftQty} món · ${money(draftTotal)}`}
                </button>
              )}
              {carts.length > 0 && (
                <button type="button" className="cart-view-dismiss" onClick={() => { close(); quietCartBell(table.id); dismissCustomerCart(table); }}>
                  Tắt báo (đã nhắc khách tự gửi)
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* Admin Menu Modal */}

      {
        addingToOrder && (() => {
          const closeModal = () => {
            setDraftCart([]);
            setAddingToOrder(null);
            setAddItemSearch('');
            if (selectedTable && getSelectedTableOrders().length === 0) {
              setSelectedTable(null);
            }
          };

          // Draft cart tổng hợp
          const draftTotal = draftCart.reduce((s, d) => s + d.qty, 0);

          const getItemCategories = (item) => {
            let itemCats = item.category_id ? [item.category_id] : [];
            if (item.options) {
              item.options.forEach(opt => {
                if (opt.choiceCategories) {
                  opt.choiceCategories.forEach(c => {
                    if (c && !itemCats.includes(c)) itemCats.push(c);
                  });
                }
              });
            }
            return itemCats.length > 0 ? itemCats : [null];
          };

          const filteredItems = menuItems.filter(item => {
            const itemCats = getItemCategories(item);
            const matchesCat = activeMenuCategory === 'all' || itemCats.includes(activeMenuCategory);
            const matchesSearch = removeVietnameseTones(item.name).includes(removeVietnameseTones(addItemSearch));
            return matchesCat && matchesSearch;
          });

          // Group filtered items by category (map them correctly to categories)
          const grouped = categories
            .map(cat => ({
              ...cat,
              items: filteredItems.filter(item => getItemCategories(item).includes(cat.id))
            }))
            .filter(cat => cat.items.length > 0 && (activeMenuCategory === 'all' || cat.id === activeMenuCategory));

          return (
            <div
              style={{
                position: 'fixed', inset: 0, zIndex: 1050,
                background: 'white',
                display: 'flex', flexDirection: 'column',
                overflow: 'hidden'
              }}
            >
              {/* Top bar & Search combined */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', paddingTop: 'calc(env(safe-area-inset-top, 0px) + 12px)', borderBottom: '1px solid #f3f4f6' }}>
                <span style={{ fontWeight: 900, fontSize: '1.25rem', color: '#2563eb', whiteSpace: 'nowrap' }}>Bàn {selectedTable?.table_number}</span>

                <div style={{ position: 'relative', flex: 1 }}>
                  <Search size={16} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: '#9ca3af' }} />
                  <input
                    placeholder="Tìm món ăn..."
                    value={addItemSearch}
                    onChange={e => setAddItemSearch(e.target.value)}
                    style={{
                      width: '100%', padding: '8px 28px 8px 34px',
                      borderRadius: 20, border: '1px solid #e5e7eb',
                      background: '#f9fafb', fontSize: '0.88rem', outline: 'none'
                    }}
                  />
                  {addItemSearch && (
                    <button
                      onClick={() => setAddItemSearch('')}
                      style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af', padding: 2, display: 'flex' }}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>

                <button
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6b7280', padding: 4, flexShrink: 0, display: 'flex' }}
                  onClick={closeModal}
                >
                  <X size={24} />
                </button>
              </div>

              {/* Nút ⚡ Chọn nhanh — nổi bên hông phải, chỉ hiện logo cho gọn & dễ thấy */}
              {!showQuickPick && (
                <button
                  type="button"
                  aria-label="Chọn nhanh"
                  title="Chọn nhanh — gõ nhiều món 1 lần"
                  onClick={() => { setShowQuickPick(true); setQuickParsed(qpBuildParsed(quickBatchText, quickParsed)); }}
                  style={{ position: 'fixed', right: 0, top: '38%', zIndex: 1150, width: 22, height: 84, borderRadius: '10px 0 0 10px', border: 'none', background: 'linear-gradient(135deg,#3b82f6,#2563eb)', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: '1rem', padding: 0, boxShadow: '-2px 3px 10px rgba(37,99,235,.4)' }}
                >
                  ⚡
                </button>
              )}

              {/* Category pills */}
              <div style={{ display: 'flex', gap: 6, padding: '6px 12px', overflowX: 'auto', flexShrink: 0, borderBottom: '1px solid #f3f4f6' }}>
                {[{ id: 'all', name: 'Tất cả' }, ...categories].map(cat => (
                  <button
                    key={cat.id}
                    onClick={() => setActiveMenuCategory(cat.id)}
                    style={{
                      flexShrink: 0,
                      padding: '5px 14px',
                      borderRadius: 24,
                      border: '1.5px solid',
                      borderColor: activeMenuCategory === cat.id ? '#2563eb' : '#e5e7eb',
                      background: activeMenuCategory === cat.id ? '#2563eb' : 'white',
                      color: activeMenuCategory === cat.id ? 'white' : '#374151',
                      fontWeight: activeMenuCategory === cat.id ? 700 : 500,
                      fontSize: '0.8rem',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {cat.name}
                  </button>
                ))}
              </div>

              {/* Item list */}
              <div style={{ flex: 1, overflowY: 'auto', background: '#fafafa', paddingBottom: draftTotal > 0 ? 90 : 16 }}>
                {filteredItems.length === 0 && (
                  <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Không tìm thấy món ăn nào</div>
                )}

                {activeMenuCategory === 'all' ? (
                  /* ── Tất cả: flat list, không header nhóm ── */
                  filteredItems.map(item => {
                    const qty = draftCart.filter(d => d.menuItemId === item.id).reduce((s, d) => s + d.qty, 0);
                    return (
                      <div
                        key={item.id}
                        onClick={() => addToDraft(item)}
                        style={{
                          display: 'flex', alignItems: 'center',
                          padding: '7px 12px',
                          background: 'white',
                          borderBottom: '1px solid #f3f4f6',
                          cursor: 'pointer'
                        }}
                      >
                        <div style={{
                          width: 44, height: 44, borderRadius: 8,
                          overflow: 'hidden', flexShrink: 0,
                          background: '#eff6ff',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          position: 'relative'
                        }}>
                          {item.image_url
                            ? <img src={item.image_url} alt={item.name} loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                            : <ChefHat size={20} style={{ color: '#93c5fd' }} />}
                        </div>
                        <div style={{ flex: 1, marginLeft: 10, paddingRight: 6 }}>
                          <div style={{ fontSize: '0.88rem', fontWeight: 600, color: '#111827', marginBottom: 1, lineHeight: 1.25 }}>{item.name}</div>
                          <div style={{ fontSize: '0.78rem', fontWeight: 600, color: '#6b7280' }}>{getItemDisplayPrice(item)}</div>
                        </div>
                        {qty > 0 ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }} onClick={e => e.stopPropagation()}>
                            <button onClick={() => decreaseFromDraft(item.id)} style={{ width: 26, height: 26, borderRadius: '50%', border: '1.5px solid #d1d5db', background: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#374151' }}>
                              <Minus size={13} strokeWidth={2.5} />
                            </button>
                            <input
                              type="number"
                              min={1}
                              value={editingQty[`draft_${item.id}`] !== undefined ? editingQty[`draft_${item.id}`] : qty}
                              onChange={e => {
                                e.stopPropagation();
                                setEditingQty(prev => ({ ...prev, [`draft_${item.id}`]: e.target.value }));
                              }}
                              onClick={e => e.stopPropagation()}
                              onBlur={e => {
                                e.stopPropagation();
                                const val = editingQty[`draft_${item.id}`];
                                if (val !== undefined) {
                                  const parsed = parseInt(val, 10);
                                  if (!isNaN(parsed) && parsed > 0 && parsed !== qty) {
                                    setDraftQuantity(item.id, parsed);
                                  }
                                  setEditingQty(prev => { const next = { ...prev }; delete next[`draft_${item.id}`]; return next; });
                                }
                              }}
                              onKeyDown={e => {
                                e.stopPropagation();
                                if (e.key === 'Enter') e.target.blur();
                              }}
                              style={{ width: 32, textAlign: 'center', fontWeight: 700, fontSize: '0.9rem', color: '#2563eb', border: '1px solid transparent', background: 'transparent', outline: 'none', padding: 0 }}
                            />
                            <button onClick={() => addToDraft(item)} style={{ width: 26, height: 26, borderRadius: '50%', border: '1.5px solid #2563eb', background: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'white' }}>
                              <Plus size={13} strokeWidth={2.5} />
                            </button>
                          </div>
                        ) : (
                          <button onClick={e => { e.stopPropagation(); addToDraft(item); }} style={{ width: 28, height: 28, borderRadius: '50%', background: 'white', border: '1.5px solid #d1d5db', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0, color: '#374151' }}>
                            <Plus size={15} strokeWidth={2} />
                          </button>
                        )}
                      </div>
                    );
                  })
                ) : (
                  /* ── Category cụ thể: hiển thị theo nhóm có header ── */
                  grouped.map(cat => (
                    <div key={cat.id}>
                      <div style={{ padding: '8px 16px 2px', fontSize: '0.72rem', fontWeight: 800, color: '#374151', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                        {cat.name} ({cat.items.length})
                      </div>
                      {cat.items.map(item => {
                        const qty = draftCart.filter(d => d.menuItemId === item.id).reduce((s, d) => s + d.qty, 0);
                        return (
                          <div
                            key={item.id}
                            onClick={() => addToDraft(item)}
                            style={{
                              display: 'flex', alignItems: 'center',
                              padding: '7px 12px',
                              background: 'white',
                              borderBottom: '1px solid #f3f4f6',
                              cursor: 'pointer'
                            }}
                          >
                            <div style={{
                              width: 44, height: 44, borderRadius: 8,
                              overflow: 'hidden', flexShrink: 0,
                              background: '#eff6ff',
                              display: 'flex', alignItems: 'center', justifyContent: 'center',
                              position: 'relative'
                            }}>
                              {item.image_url
                                ? <img src={item.image_url} alt={item.name} loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                                : <ChefHat size={20} style={{ color: '#93c5fd' }} />}
                            </div>
                            <div style={{ flex: 1, marginLeft: 10, paddingRight: 6 }}>
                              <div style={{ fontSize: '0.88rem', fontWeight: 600, color: '#111827', marginBottom: 1, lineHeight: 1.25 }}>{item.name}</div>
                              <div style={{ fontSize: '0.78rem', fontWeight: 600, color: '#6b7280' }}>{getItemDisplayPrice(item)}</div>
                            </div>
                            {qty > 0 ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }} onClick={e => e.stopPropagation()}>
                                <button onClick={() => decreaseFromDraft(item.id)} style={{ width: 26, height: 26, borderRadius: '50%', border: '1.5px solid #d1d5db', background: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: '#374151' }}>
                                  <Minus size={13} strokeWidth={2.5} />
                                </button>
                                <input
                                  type="number"
                                  min={1}
                                  value={editingQty[`draft_${item.id}`] !== undefined ? editingQty[`draft_${item.id}`] : qty}
                                  onChange={e => {
                                    e.stopPropagation();
                                    setEditingQty(prev => ({ ...prev, [`draft_${item.id}`]: e.target.value }));
                                  }}
                                  onClick={e => e.stopPropagation()}
                                  onBlur={e => {
                                    e.stopPropagation();
                                    const val = editingQty[`draft_${item.id}`];
                                    if (val !== undefined) {
                                      const parsed = parseInt(val, 10);
                                      if (!isNaN(parsed) && parsed > 0 && parsed !== qty) {
                                        setDraftQuantity(item.id, parsed);
                                      }
                                      setEditingQty(prev => { const next = { ...prev }; delete next[`draft_${item.id}`]; return next; });
                                    }
                                  }}
                                  onKeyDown={e => {
                                    e.stopPropagation();
                                    if (e.key === 'Enter') e.target.blur();
                                  }}
                                  style={{ width: 32, textAlign: 'center', fontWeight: 700, fontSize: '0.9rem', color: '#2563eb', border: '1px solid transparent', background: 'transparent', outline: 'none', padding: 0 }}
                                />
                                <button onClick={() => addToDraft(item)} style={{ width: 26, height: 26, borderRadius: '50%', border: '1.5px solid #2563eb', background: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'white' }}>
                                  <Plus size={13} strokeWidth={2.5} />
                                </button>
                              </div>
                            ) : (
                              <button onClick={e => { e.stopPropagation(); addToDraft(item); }} style={{ width: 28, height: 28, borderRadius: '50%', background: 'white', border: '1.5px solid #d1d5db', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0, color: '#374151' }}>
                                <Plus size={15} strokeWidth={2} />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>

              {/* Floating confirm bar — hiện khi có món trong draft */}
              {draftTotal > 0 && (
                <div
                  style={{
                    position: 'absolute', bottom: 0, left: 0, right: 0,
                    padding: '10px 16px 14px',
                    background: 'white',
                    borderTop: '2px solid #e0e7ff'
                  }}
                >
                  <div style={{ display: 'flex', gap: 10 }}>
                    {/* Huỷ draft */}
                    <button
                      onClick={closeModal}
                      style={{
                        flex: 1, padding: '10px 0', borderRadius: 100,
                        border: '1.5px solid #e5e7eb', background: 'white',
                        fontSize: '0.9rem', fontWeight: 600, color: '#6b7280',
                        cursor: 'pointer'
                      }}
                    >
                      Huỷ
                    </button>
                    {/* Xác nhận gửi món */}
                    <button
                      onClick={confirmDraftShowGifts}
                      disabled={isConfirmingDraft}
                      style={{
                        flex: 2, padding: '10px 16px', borderRadius: 100,
                        border: 'none',
                        background: isConfirmingDraft ? '#93c5fd' : 'linear-gradient(135deg, #2563eb, #1d4ed8)',
                        color: 'white', cursor: isConfirmingDraft ? 'not-allowed' : 'pointer',
                        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        boxShadow: '0 4px 14px rgba(37,99,235,0.4)',
                        transition: 'all 0.2s'
                      }}
                    >
                      <span style={{ fontWeight: 700, fontSize: '0.9rem' }}>
                        {isConfirmingDraft ? '⏳ Đang gửi...' : '✅ Xác nhận gọi món'}
                      </span>
                      {!isConfirmingDraft && (
                        <span style={{
                          background: 'white', color: '#2563eb',
                          borderRadius: 20, padding: '2px 10px',
                          fontSize: '0.82rem', fontWeight: 800
                        }}>{draftTotal}</span>
                      )}
                    </button>
                  </div>
                </div>
              )}

              {/* ─── Modal CHỌN NHANH (gõ nhiều món → nhận diện → thêm vào bàn) ─── */}
              {showQuickPick && (
                <div onClick={() => setShowQuickPick(false)} style={{ position: 'fixed', inset: 0, zIndex: 1200, background: 'rgba(15,23,42,.5)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: 16, paddingTop: 'calc(env(safe-area-inset-top,0px) + 16px)' }}>
                  <div onClick={e => e.stopPropagation()} style={{ background: 'white', borderRadius: 16, width: '100%', maxWidth: 460, maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', borderBottom: '1px solid #f3f4f6' }}>
                      <span style={{ fontWeight: 800, fontSize: '1rem', color: '#2563eb' }}>⚡ Chọn nhanh — Bàn {selectedTable?.table_number}</span>
                      <button onClick={() => setShowQuickPick(false)} style={{ border: 'none', background: '#f3f4f6', borderRadius: '50%', width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}><X size={16} color="#4b5563" /></button>
                    </div>
                    <div style={{ padding: 16, overflowY: 'auto' }}>
                      <textarea
                        autoFocus
                        value={quickBatchText}
                        onChange={e => { const v = e.target.value; setQuickBatchText(v); setQuickParsed(prev => qpBuildParsed(v, prev)); }}
                        rows={5}
                        placeholder={"sò lông hấp sả\nghẹ rang muối 2\nốc hương xào bơ tỏi\nmì tay"}
                        style={{ width: '100%', padding: '10px 12px', border: '1.5px solid #93c5fd', borderRadius: 12, fontSize: '0.9rem', outline: 'none', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
                      />
                      {(() => {
                        const { cur, list } = qpCurrentSuggestions();
                        if (!cur || list.length === 0) return null;
                        return (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                            {list.map((s, si) => (
                              <button key={si} type="button" onClick={() => qpPickSuggestion(s)} style={{ padding: '7px 11px', borderRadius: 999, border: '1.5px solid #93c5fd', background: '#eff6ff', color: '#1d4ed8', fontSize: '0.82rem', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                                {s.kind === 'specific' ? `${s.item.name} · ${s.choice}` : s.item.name}
                              </button>
                            ))}
                          </div>
                        );
                      })()}
                      {quickParsed && quickParsed.length > 0 && (
                        <div style={{ marginTop: 12 }}>
                          {[...quickParsed].reverse().map((row) => {
                            const m = row.match;
                            const loaiOpt = m ? (m.item.options || []).find(o => o.name && o.name.toLowerCase().includes('loại')) : null;
                            const ok = m && (m.kind === 'plain' || row.chosenChoice);
                            const linePrice = (m && ok) ? qpPrice(m.item, row.chosenChoice) * row.qty : 0;
                            return (
                              <div key={row.id} style={{ border: `1px solid ${ok ? '#bbf7d0' : '#fed7aa'}`, background: ok ? '#f0fdf4' : '#fff7ed', borderRadius: 10, padding: '8px 10px', marginBottom: 6 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                  <div style={{ flex: 1, minWidth: 0 }}>
                                    {m ? (
                                      <div style={{ fontWeight: 700, fontSize: '0.86rem', color: '#111827' }}>
                                        {m.item.name}{row.chosenChoice ? <span style={{ color: '#ea580c' }}> · {row.chosenChoice}</span> : (m.kind === 'plain' ? '' : <span style={{ color: '#c2410c' }}> · (chọn loại)</span>)}
                                      </div>
                                    ) : (
                                      <div style={{ fontWeight: 700, fontSize: '0.86rem', color: '#c2410c' }}>❓ Không nhận ra</div>
                                    )}
                                    <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>Bạn gõ: {row.raw}</div>
                                    {ok && linePrice > 0 && (<div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#16a34a', marginTop: 2 }}>{linePrice.toLocaleString('vi-VN')}đ</div>)}
                                  </div>
                                  {m && (
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                                      <button onClick={() => setQuickParsed(p => p.map(r => r.id === row.id ? { ...r, qty: Math.max(1, r.qty - 1) } : r))} style={{ width: 24, height: 24, borderRadius: 6, border: '1px solid #d1d5db', background: 'white', cursor: 'pointer' }}>−</button>
                                      <span style={{ minWidth: 18, textAlign: 'center', fontWeight: 800, fontSize: '0.85rem' }}>{row.qty}</span>
                                      <button onClick={() => setQuickParsed(p => p.map(r => r.id === row.id ? { ...r, qty: Math.min(50, r.qty + 1) } : r))} style={{ width: 24, height: 24, borderRadius: 6, border: '1px solid #d1d5db', background: 'white', cursor: 'pointer' }}>+</button>
                                    </div>
                                  )}
                                  <button onClick={() => qpDeleteRow(row)} aria-label="Xoá dòng" style={{ width: 26, height: 26, borderRadius: 6, border: 'none', background: '#fee2e2', color: '#dc2626', cursor: 'pointer', flexShrink: 0, fontWeight: 800 }}>✕</button>
                                </div>
                                {m && loaiOpt && Array.isArray(loaiOpt.choices) && (
                                  <select value={row.chosenChoice} onChange={e => setQuickParsed(p => p.map(r => r.id === row.id ? { ...r, chosenChoice: e.target.value } : r))} style={{ marginTop: 6, width: '100%', padding: '6px 8px', borderRadius: 8, border: '1px solid #e5e7eb', fontSize: '0.82rem', background: 'white' }}>
                                    <option value="">— Chọn loại —</option>
                                    {loaiOpt.choices.map((c, ci) => <option key={ci} value={c}>{c}</option>)}
                                  </select>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {(() => {
                        const ready = qpCountReady(quickParsed);
                        return (
                          <button onClick={() => { if (ready > 0) qpAddAll(); else setShowQuickPick(false); }} style={{ width: '100%', marginTop: 14, padding: '14px', background: ready > 0 ? 'linear-gradient(135deg,#2563eb,#1d4ed8)' : '#e5e7eb', color: ready > 0 ? 'white' : '#6b7280', border: 'none', borderRadius: 12, fontWeight: 900, fontSize: '0.98rem', cursor: 'pointer' }}>
                            {ready > 0 ? `✓ Thêm ${ready} món vào bàn` : 'Đóng'}
                          </button>
                        );
                      })()}
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })()
      }

      {/* Item Options Modal */}
      {
        optionModalItem && (
          <div className="modal-overlay" style={{ zIndex: 1100 }} onClick={() => setOptionModalItem(null)}>
            <div className="options-modal-content" onClick={(e) => e.stopPropagation()}>
              <div className="options-modal-header" style={{ padding: '12px 16px 4px', borderBottom: 'none', display: 'flex', justifyContent: 'flex-end', minHeight: 'auto' }}>
                <button style={{ border: 'none', background: '#f3f4f6', borderRadius: '50%', width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }} onClick={() => setOptionModalItem(null)}>
                  <X size={16} color="#4b5563" />
                </button>
              </div>

              <div className="options-modal-body">
                <div className="options-item-info" style={{ borderBottom: 'none', paddingBottom: 0 }}>
                  {optionModalItem.image_url ? (
                    <img src={optionModalItem.image_url} alt={optionModalItem.name} />
                  ) : (
                    <div className="flex justify-center items-center rounded-xl bg-gray-100 text-gray-400" style={{ width: '80px', height: '80px' }}>
                      <ChefHat size={32} />
                    </div>
                  )}
                  <div className="options-item-info-text">
                    <div className="name">{optionModalItem.name}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {editingPrice ? (
                        <>
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            autoFocus
                            value={customPrice ?? optionModalItem.price}
                            onChange={e => setCustomPrice(Number(e.target.value.replace(/\D/g, '')))}
                            style={{
                              width: 100, padding: '5px 10px', borderRadius: 8,
                              border: '1.5px solid #2563eb', fontSize: '16px',
                              fontWeight: 600, outline: 'none'
                            }}
                          />
                          <button
                            onClick={() => setEditingPrice(false)}
                            style={{ background: '#2563eb', border: 'none', borderRadius: 6, color: 'white', padding: '3px 8px', cursor: 'pointer', fontSize: '0.85rem', fontWeight: 600 }}
                          >✓</button>
                        </>
                      ) : (
                        <>
                          <span className="price">{formatPrice(customPrice ?? optionModalItem.price)}</span>
                          <button
                            onClick={() => { setCustomPrice(customPrice ?? optionModalItem.price); setEditingPrice(true); }}
                            title="Sửa giá"
                            style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#9ca3af', padding: 2, display: 'flex', alignItems: 'center' }}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                            </svg>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* Hàng 3: Số lượng & Ghi chú */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12, paddingTop: 12, paddingBottom: 12, borderTop: '1px solid #e5e7eb', borderBottom: '1px solid #e5e7eb', paddingLeft: 16, paddingRight: 16 }}>
                  {/* Số lượng */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontSize: '0.85rem', fontWeight: 600, color: '#4b5563', marginRight: 2 }}>Số lượng:</span>
                    <button onClick={() => setOptionQuantity(Math.max(1, (Number(optionQuantity) || 1) - 1))} style={{ width: 28, height: 28, borderRadius: '50%', border: '1px solid #d1d5db', background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><Minus size={14} /></button>
                    <input
                      type="number"
                      min={1}
                      value={optionQuantity}
                      onChange={e => {
                        const val = e.target.value;
                        if (val === '') {
                          setOptionQuantity('');
                        } else {
                          const v = parseInt(val, 10);
                          if (!isNaN(v) && v >= 1) setOptionQuantity(v);
                        }
                      }}
                      onBlur={() => {
                        if (optionQuantity === '' || optionQuantity < 1) setOptionQuantity(1);
                      }}
                      style={{ width: 56, textAlign: 'center', fontWeight: 700, fontSize: '1rem', border: '1px solid #d1d5db', borderRadius: 6, padding: '2px 4px', outline: 'none' }}
                    />
                    <button onClick={() => setOptionQuantity((Number(optionQuantity) || 0) + 1)} style={{ width: 28, height: 28, borderRadius: '50%', border: 'none', background: '#2563eb', color: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><Plus size={14} /></button>
                  </div>
                  {/* Ghi chú */}
                  <input
                    type="text"
                    placeholder="Ghi chú cho bếp..."
                    value={optionNote}
                    onChange={(e) => setOptionNote(e.target.value)}
                    style={{ flex: 1, borderRadius: 8, padding: '6px 12px', border: '1px solid #d1d5db', outline: 'none', fontSize: '0.9rem', minWidth: 0 }}
                  />
                </div>

                {optionModalItem.options && optionModalItem.options.filter(opt => opt.name && opt.choices).map((opt, idx) => (
                  <div key={idx} style={{ marginBottom: 12, marginTop: idx === 0 ? 12 : 4, paddingBottom: 12, borderBottom: '1px solid #e5e7eb', paddingLeft: 16, paddingRight: 16 }}>
                    <div className="options-group-title">{opt.name}</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 0, marginTop: 6 }}>
                      {opt.choices.map((choice, cIdx) => {
                        const choiceP = opt.prices?.[cIdx];
                        const hasPrice = choiceP !== null && choiceP !== '' && Number(choiceP) > 0;
                        const isSelected = selectedOptions[opt.name] === choice;
                        return (
                          <label
                            key={cIdx}
                            onClick={() => {
                              const newSel = { ...selectedOptions, [opt.name]: choice };
                              setSelectedOptions(newSel);
                              // Giá theo lựa chọn: choice có giá → giá đó; choice để trống → 0đ.
                              // Luôn tính lại từ toàn bộ lựa chọn → tự reset đúng khi đổi choice.
                              // (null = không nhóm nào định giá → giữ giá gốc món qua fallback ?? bên dưới)
                              setCustomPrice(getChoiceDerivedPrice(optionModalItem, newSel));
                            }}
                            style={{
                              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                              padding: '7px 4px', cursor: 'pointer',
                              borderBottom: cIdx < opt.choices.length - 1 ? '1px solid #f3f4f6' : 'none',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                              <div style={{
                                width: 18, height: 18, borderRadius: '50%', flexShrink: 0,
                                border: isSelected ? '5px solid #2563eb' : '1.5px solid #d1d5db',
                                background: 'white', transition: 'all 0.15s',
                              }} />
                              <span style={{
                                fontSize: '0.88rem', fontWeight: isSelected ? 700 : 500,
                                color: isSelected ? '#1d4ed8' : '#374151',
                              }}>{choice}</span>
                            </div>
                            {hasPrice ? (
                              <span style={{ fontSize: '0.78rem', color: '#6b7280', fontWeight: 500 }}>
                                +{formatPrice(Number(choiceP))}
                              </span>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}


              </div>

              <div className="options-bottom-bar">
                <button className="btn-add-to-order" onClick={handleConfirmOptions}>
                  Thêm vào đơn • {formatPrice((customPrice ?? optionModalItem.price) * optionQuantity)}
                </button>
              </div>
            </div>
          </div>
        )
      }

      {/* ── Thống kê nhanh (nút Xem đơn của chủ quán, qua mã PIN) ── */}
      {
        showStats && (
          <div className="tk-embed" style={{ position: 'fixed', inset: 0, zIndex: 3000, display: 'flex', flexDirection: 'column', background: '#f8fafc' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 'calc(8px + env(safe-area-inset-top)) 12px 8px', background: '#fff', borderBottom: '1px solid #e5e7eb', flexShrink: 0 }}>
              <button onClick={() => setShowStats(false)} style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '7px 12px', border: '1.5px solid #e5e7eb', borderRadius: 10, background: '#fff', fontWeight: 700, fontSize: '0.85rem', color: '#111827', cursor: 'pointer' }}>
                <ChevronLeft size={16} /> Bàn
              </button>
              <button onClick={() => { setShowStats(false); openTakeawayList(); }} style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, padding: '7px 12px', border: '1.5px solid #bfdbfe', borderRadius: 10, background: '#eff6ff', color: '#1d4ed8', fontWeight: 700, fontSize: '0.82rem', cursor: 'pointer' }}>
                🛵 Đơn mang về{takeawayOrders.length ? ` (${takeawayOrders.length})` : ''}
              </button>
            </div>
            <div className="tk-embed-scroll" style={{ flex: 1, overflowY: 'auto', WebkitOverflowScrolling: 'touch', position: 'relative' }}>
              <AdminPinGate section="stats">
                <ThongKePage embedded onClose={() => setShowStats(false)} />
              </AdminPinGate>
            </div>
          </div>
        )
      }
      {/* ── Takeaway Orders Modal ── */}
      {
        showTakeawayOrders && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 3500, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
            onClick={() => setShowTakeawayOrders(false)}>
            <div style={{ background: 'white', borderRadius: '20px 20px 0 0', width: '100%', maxWidth: 640, maxHeight: '85vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
              onClick={e => e.stopPropagation()}>
              {/* Header */}
              <div style={{ padding: '16px 20px 12px', borderBottom: '1px solid #e5e7eb', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: '1.4rem' }}>🛵</span>
                  <div>
                    <div style={{ fontWeight: 800, fontSize: '1rem', color: '#1d4ed8' }}>Đơn Mang Về</div>
                    <div style={{ fontSize: '0.75rem', color: '#6b7280' }}>{takeawayOrders.length} đơn đang chờ</div>
                  </div>
                </div>
                <button onClick={() => setShowTakeawayOrders(false)}
                  style={{ width: 32, height: 32, borderRadius: '50%', border: '1px solid #e5e7eb', background: 'white', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#6b7280', fontSize: '1rem' }}>
                  ✕
                </button>
              </div>
              {/* Orders list */}
              <div style={{ overflowY: 'auto', flex: 1, padding: '12px 16px 24px' }}>
                {takeawayOrders.length === 0 ? (
                  <div style={{ textAlign: 'center', padding: '40px 0', color: '#9ca3af' }}>
                    <div style={{ fontSize: '2rem', marginBottom: 8 }}>✅</div>
                    <div>Không có đơn nào đang chờ</div>
                  </div>
                ) : takeawayOrders.map(order => (
                  <div key={order.orderIds?.join(',') || order.customer_phone} style={{ background: '#f8fafc', border: '1px solid #e0e7ff', borderRadius: 14, padding: '14px', marginBottom: 12 }}>
                    {/* Mã đơn TW-XXX */}
                    {order.displayCode && (
                      <div style={{
                        display: 'inline-block',
                        background: 'linear-gradient(135deg, #1d4ed8, #2563eb)',
                        color: 'white',
                        padding: '4px 12px',
                        borderRadius: 8,
                        fontWeight: 800,
                        fontSize: '0.95rem',
                        letterSpacing: '0.05em',
                        marginBottom: 10,
                        boxShadow: '0 2px 6px rgba(37,99,235,0.3)'
                      }}>
                        {order.displayCode}
                      </div>
                    )}
                    {/* Customer info */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
                      <div>
                        <div style={{ fontWeight: 700, color: '#111827', fontSize: '0.95rem' }}>{order.customer_name}</div>
                        <div style={{ fontSize: '0.8rem', color: '#6b7280' }}>📞 {order.customer_phone}</div>
                        {order.delivery_address && (
                          <div style={{ fontSize: '0.82rem', color: '#1d4ed8', marginTop: 4, background: '#eff6ff', borderRadius: 6, padding: '4px 8px', display: 'inline-block' }}>
                            📍 {order.delivery_address}
                          </div>
                        )}
                      </div>
                      <div style={{ fontSize: '0.75rem', color: '#9ca3af' }}>
                        {formatTime(order.created_at)}
                        {order.orderIds?.length > 1 && <span style={{ marginLeft: 6, background: '#e0e7ff', color: '#3730a3', borderRadius: 4, padding: '1px 5px', fontSize: '0.7rem', fontWeight: 600 }}>{order.orderIds.length} lượt đặt</span>}
                      </div>
                    </div>
                    {/* Items */}
                    <div style={{ borderTop: '1px solid #e5e7eb', paddingTop: 8, marginBottom: 10 }}>
                      {(order.order_items || []).map((item, idx) => (
                        <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', color: '#374151', paddingBottom: 4 }}>
                          <span>{item.menu_item?.name || item.item_name || 'Món đã xoá'} × {item.quantity}</span>
                          <span style={{ fontWeight: 600 }}>{(item.unit_price * item.quantity).toLocaleString('vi-VN')}đ</span>
                        </div>
                      ))}
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, paddingTop: 6, borderTop: '1px dashed #d1d5db', color: '#111827' }}>
                        <span>Tổng cộng</span>
                        <span style={{ color: '#1d4ed8' }}>{sumOrderItems([order]).toLocaleString('vi-VN')}đ</span>
                      </div>
                    </div>
                    {/* Ghi chú khách gửi cho bếp */}
                    {order.customer_note && (
                      <div style={{
                        background: '#fef3c7',
                        border: '1px solid #fcd34d',
                        borderRadius: 8,
                        padding: '8px 10px',
                        marginBottom: 10,
                        display: 'flex',
                        gap: 6,
                        alignItems: 'flex-start'
                      }}>
                        <span style={{ fontSize: '0.9rem', flexShrink: 0 }}>📝</span>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: '0.7rem', color: '#92400e', fontWeight: 700, marginBottom: 2 }}>GHI CHÚ KHÁCH</div>
                          <div style={{ fontSize: '0.85rem', color: '#78350f', lineHeight: 1.4 }}>{order.customer_note}</div>
                        </div>
                      </div>
                    )}
                    {/* Action buttons: Đã giao / Huỷ */}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        onClick={() => completeKitchenOrder(order.orderIds || [order.id])}
                        style={{ flex: 1, padding: '10px', background: '#16a34a', color: 'white', border: 'none', borderRadius: 10, fontWeight: 700, fontSize: '0.9rem', cursor: 'pointer' }}
                      >
                        ✓ Đã giao đi
                      </button>
                      <button
                        onClick={() => cancelTakeawayOrder(order.orderIds || [order.id], order.displayCode)}
                        style={{ padding: '10px 14px', background: 'white', color: '#dc2626', border: '1.5px solid #fca5a5', borderRadius: 10, fontWeight: 700, fontSize: '0.85rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                        title="Huỷ đơn này"
                      >
                        ✕ Huỷ
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )
      }

      {/* Add Table Modal */}
      {
        showAddModal && (
          <div className="modal-overlay" onClick={() => setShowAddModal(false)}>
            <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '400px' }}>
              <div className="modal-header">
                <h3>Thêm bàn mới</h3>
                <button className="btn btn-ghost btn-icon" onClick={() => setShowAddModal(false)}>
                  <X size={20} />
                </button>
              </div>
              <div className="modal-body">
                <div className="form-group">
                  <label className="form-label">Số bàn</label>
                  <input
                    type="number"
                    className="input"
                    value={newTableNumber}
                    onChange={(e) => setNewTableNumber(e.target.value)}
                    placeholder="Nhập số bàn..."
                    min="1"
                    autoFocus
                  />
                </div>
              </div>
              <div className="modal-footer">
                <button className="btn btn-outline" onClick={() => setShowAddModal(false)}>Huỷ</button>
                <button className="btn btn-primary" onClick={addTable}>
                  <Plus size={16} /> Thêm
                </button>
              </div>
            </div>
          </div>
        )
      }
      {/* Chọn quà thay khách — KM "mua N tặng 1" */}
      {
        giftPickerHostId && (() => {
          const groupBills = [
            ...(orders[giftPickerHostId] || []),
            ...tables.filter(t => t.merged_with === giftPickerHostId).flatMap(t => orders[t.id] || []),
          ];
          const elig = giftEligibilityFor(groupBills);
          const hostTable = tables.find(t => t.id === giftPickerHostId);
          const optionGroups = (giftOptionItem?.options || []).filter(o => o.name && o.choices?.length);
          const closeAll = () => { setGiftPickerHostId(null); setGiftOptionItem(null); setGiftSelectedOptions({}); };
          const backToList = () => { setGiftOptionItem(null); setGiftSelectedOptions({}); };
          return (
            <div
              style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
              onClick={closeAll}
            >
              <div
                onClick={e => e.stopPropagation()}
                style={{ background: 'white', borderRadius: '20px 20px 0 0', width: '100%', maxWidth: 480, maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}
              >
                <div style={{ padding: '16px 18px 12px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: 10 }}>
                  {giftOptionItem ? (
                    <button onClick={backToList} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#374151', padding: 0, display: 'flex' }}>
                      <ChevronRight size={20} style={{ transform: 'rotate(180deg)' }} />
                    </button>
                  ) : (
                    <div style={{ fontSize: '1.5rem' }}>🎁</div>
                  )}
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 800, fontSize: '1rem' }}>
                      {giftOptionItem ? `Chọn loại — ${giftOptionItem.name}` : `Chọn quà cho bàn ${hostTable?.table_number ?? ''}`}
                    </div>
                    <div style={{ fontSize: '0.82rem', color: elig.availableGiftSlots > 0 ? '#b45309' : '#6b7280', fontWeight: 700 }}>
                      Còn {elig.availableGiftSlots} lượt chọn miễn phí
                    </div>
                  </div>
                  <button onClick={closeAll} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#6b7280' }}>
                    <X size={20} />
                  </button>
                </div>
                <div style={{ flex: 1, overflowY: 'auto', padding: '10px 14px' }}>
                  {giftOptionItem ? (
                    optionGroups.map((opt, idx) => (
                      <div key={idx} style={{ marginBottom: 14 }}>
                        <div style={{ fontWeight: 700, fontSize: '0.82rem', color: '#374151', marginBottom: 4 }}>{opt.name}</div>
                        <div style={{ display: 'flex', flexDirection: 'column' }}>
                          {opt.choices.map((choice, cIdx) => {
                            const isSelected = giftSelectedOptions[opt.name] === choice;
                            return (
                              <label
                                key={cIdx}
                                onClick={() => setGiftSelectedOptions(prev => ({ ...prev, [opt.name]: choice }))}
                                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 4px', cursor: 'pointer', borderBottom: cIdx < opt.choices.length - 1 ? '1px solid #f3f4f6' : 'none' }}
                              >
                                <div style={{ width: 16, height: 16, borderRadius: '50%', flexShrink: 0, border: isSelected ? '5px solid #16a34a' : '1.5px solid #d1d5db', background: 'white' }} />
                                <span style={{ fontSize: '0.86rem', fontWeight: isSelected ? 700 : 500, color: isSelected ? '#15803d' : '#374151' }}>{choice}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    ))
                  ) : (
                    <>
                      {giftItems.length === 0 && (
                        <div style={{ padding: 16, color: '#9ca3af', fontSize: '0.85rem', textAlign: 'center' }}>Chưa có món tặng nào được cấu hình.</div>
                      )}
                      {giftItems.map(g => {
                        const addedQty = groupBills.reduce((s, o) => s + (o.order_items || []).filter(oi => oi.is_gift && oi.menu_item_id === g.id).reduce((s2, oi) => s2 + (oi.quantity || 1), 0), 0);
                        const hasOptions = (g.options || []).some(o => o.name && o.choices?.length);
                        return (
                          <div key={g.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 6px', borderBottom: '1px solid #f8fafc' }}>
                            <div style={{ width: 44, height: 44, borderRadius: 8, flexShrink: 0, overflow: 'hidden', background: '#f3f4f6', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                              {g.image_url
                                ? <img src={g.image_url} alt={g.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                                : <span style={{ fontSize: '1.2rem' }}>🍽️</span>}
                            </div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ fontWeight: 600, fontSize: '0.9rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{g.name}</div>
                              <div style={{ fontSize: '0.78rem', color: '#16a34a', fontWeight: 700 }}>Miễn phí 🎁{addedQty > 0 ? ` — đã tặng ${addedQty}` : ''}</div>
                            </div>
                            <button
                              onClick={() => {
                                if (hasOptions) {
                                  const { initialOptions } = getInitialOptionSelection(g);
                                  setGiftOptionItem(g);
                                  setGiftSelectedOptions(initialOptions);
                                } else {
                                  addGiftToTable(giftPickerHostId, g);
                                }
                              }}
                              disabled={elig.availableGiftSlots <= 0 || giftPickerSaving === g.id}
                              style={{
                                flexShrink: 0, padding: '7px 14px', borderRadius: 100, border: 'none',
                                background: elig.availableGiftSlots > 0 ? '#16a34a' : '#e5e7eb',
                                color: elig.availableGiftSlots > 0 ? 'white' : '#9ca3af',
                                fontWeight: 700, fontSize: '0.8rem',
                                cursor: elig.availableGiftSlots > 0 && giftPickerSaving !== g.id ? 'pointer' : 'not-allowed',
                              }}
                            >
                              {giftPickerSaving === g.id ? 'Đang lưu...' : '+ Tặng'}
                            </button>
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>
                <div style={{ padding: 12, borderTop: '1px solid #f1f5f9' }}>
                  {giftOptionItem ? (
                    <button
                      className="btn-add-to-order"
                      disabled={giftPickerSaving === giftOptionItem.id}
                      onClick={async () => {
                        const optionsData = Object.keys(giftSelectedOptions).map(name => ({ name, choice: giftSelectedOptions[name] }));
                        await addGiftToTable(giftPickerHostId, giftOptionItem, optionsData);
                        backToList();
                      }}
                      style={{ width: '100%' }}
                    >
                      {giftPickerSaving === giftOptionItem.id ? 'Đang lưu...' : `Xác nhận tặng ${giftOptionItem.name}`}
                    </button>
                  ) : (
                    <button className="btn btn-outline" style={{ width: '100%' }} onClick={closeAll}>Đóng</button>
                  )}
                </div>
              </div>
            </div>
          );
        })()
      }
      {/* Full-screen Bill Preview Modal */}
      {
        showBillPreview && selectedTable && (() => {
          const tableBills = getSelectedTableOrders();
          const rawItems = tableBills.flatMap(b => b.order_items || []);
          // Tính thẳng từ order_items (không dùng total_amount cache) — đây là
          // phiếu Tạm tính khách sẽ đối chiếu để trả tiền, phải khớp bill in ra.
          const grandTotal = rawItems.reduce((s, i) => s + (Number(i.unit_price) || 0) * (Number(i.quantity) || 0), 0);

          // Dòng ưu đãi (giá âm, không gắn menu_item) hiện thành mục riêng,
          // không lẫn vào danh sách món và không tính vào số lượng món
          const discountItems = rawItems.filter(isReviewDiscountItem);
          const discountTotal = discountItems.reduce((s, i) => s + i.unit_price * (i.quantity || 1), 0);

          // Gộp các món giống nhau (cùng tên + options + giá + gift)
          const mergedMap = new Map();
          for (const item of rawItems) {
            if (isReviewDiscountItem(item)) continue;
            const name = item.menu_item?.name || item.item_name || '?';
            const optionsKey = (item.item_options || [])
              .map(o => `${o.name}:${o.choice}`)
              .sort()
              .join('|');
            const key = `${name}__${optionsKey}__${item.unit_price}__${item.is_gift ? 'gift' : ''}`;
            if (mergedMap.has(key)) {
              const existing = mergedMap.get(key);
              existing.quantity += item.quantity || 1;
            } else {
              mergedMap.set(key, { ...item, quantity: item.quantity || 1 });
            }
          }
          // Sắp xếp theo alphabet
          const sortedAll = [...mergedMap.values()].sort((a, b) =>
            (a.menu_item?.name || '').localeCompare(b.menu_item?.name || '', 'vi')
          );
          // Phân vùng: nước ngọt / bia / khăn lên trên, món ăn ở dưới cho dễ nhìn
          const isDrink = (it) => isDrinkName(it.menu_item?.name);
          const drinkItems = sortedAll.filter(isDrink);
          const foodItems = sortedAll.filter(it => !isDrink(it));
          const allItems = [...drinkItems, ...foodItems];
          const totalQty = allItems.reduce((s, i) => s + i.quantity, 0);

          // Tách số lượng theo loại:
          // - Món chính: 🎯 Tính vào khuyến mại (counts_for_promotion)
          // - Món phụ: không tính khuyến mại (nước ngọt, bia, khăn...)
          // - Món tặng: is_gift
          const promoById = new Map(menuItems.map(m => [m.id, !!m.counts_for_promotion]));
          let mainQty = 0, subQty = 0, giftQty = 0;
          for (const it of allItems) {
            const q = it.quantity || 0;
            if (it.is_gift) giftQty += q;
            else if (promoById.get(it.menu_item_id)) mainQty += q;
            else subQty += q;
          }

          return (
            <div
              style={{
                position: 'fixed', inset: 0, zIndex: 2000,
                background: '#f8fafc',
                display: 'flex', flexDirection: 'column',
                fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
              }}
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 'calc(12px + env(safe-area-inset-top)) 16px 12px', background: 'white', borderBottom: '1px solid #e5e7eb', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
                <button
                  onClick={() => setShowBillPreview(false)}
                  style={{
                    width: 32, height: 32, borderRadius: '50%',
                    border: '1.5px solid #e5e7eb', background: 'white',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    cursor: 'pointer', color: '#6b7280', fontSize: '0.9rem', flexShrink: 0
                  }}
                >✕</button>
                <span style={{ fontSize: '1rem', fontWeight: 700, color: '#111827', flex: 1 }}>Phiếu tạm tính</span>
                <span style={{
                  fontSize: '0.82rem', fontWeight: 700, color: '#2563eb',
                  background: '#eff6ff', borderRadius: 20, padding: '3px 12px',
                }}>
                  Bàn {selectedTable.table_number}
                </span>
              </div>

              {/* Items list — phân vùng nước/bia/khăn và món ăn */}
              <div style={{ flex: 1, overflowY: 'auto', padding: '4px 12px 8px' }}>
                {(() => {
                  const renderRow = (item, idx) => {
                    const optionText = item.item_options?.map(o => o.choice).join(' · ') || item.note || '';
                    const subtotal = item.unit_price * item.quantity;
                    return (
                      <div key={idx} style={{
                        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        padding: '9px 12px', marginBottom: 5,
                        background: 'white', borderRadius: 10,
                        boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
                        gap: 8,
                      }}>
                        {/* Left: name + option */}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: '1.05rem', fontWeight: 600, color: '#111827', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {item.menu_item?.name || item.item_name || 'Món đã xoá'}
                          </div>
                          {optionText && (
                            <div style={{ fontSize: '0.85rem', color: '#f59e0b', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {optionText}
                            </div>
                          )}
                        </div>
                        {/* Right: qty × price = subtotal */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span style={{ fontSize: '0.9rem', color: '#9ca3af' }}>
                            {item.unit_price.toLocaleString('vi-VN')} × {item.quantity}
                          </span>
                          <span style={{ fontSize: '1.05rem', fontWeight: 700, color: '#111827', minWidth: 60, textAlign: 'right' }}>
                            {subtotal.toLocaleString('vi-VN')}
                          </span>
                        </div>
                      </div>
                    );
                  };
                  const sectionHeader = (label, color, bg) => (
                    <div style={{
                      display: 'flex', alignItems: 'center', gap: 6,
                      margin: '6px 2px 6px', padding: '5px 12px',
                      background: bg, borderRadius: 8,
                      fontSize: '0.78rem', fontWeight: 800, color,
                      textTransform: 'uppercase', letterSpacing: 0.3,
                    }}>{label}</div>
                  );
                  return (
                    <>
                      {drinkItems.length > 0 && sectionHeader('🥤 Nước · Bia · Khăn', '#0369a1', '#e0f2fe')}
                      {drinkItems.map((item, i) => renderRow(item, `d${i}`))}
                      {foodItems.length > 0 && sectionHeader('🍽️ Món ăn', '#b45309', '#fef3c7')}
                      {foodItems.map((item, i) => renderRow(item, `f${i}`))}
                      {discountItems.length > 0 && sectionHeader('⭐ Ưu đãi · Giảm giá', '#1d4ed8', '#eff6ff')}
                      {discountItems.map((item, i) => (
                        <div key={`kt${i}`} style={{
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                          padding: '9px 12px', marginBottom: 5, gap: 8,
                          background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 10,
                        }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: '1rem', fontWeight: 700, color: '#1d4ed8', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              ⭐ {item.item_name || 'Giảm giá ưu đãi'}
                            </div>
                            {item.added_by_name && (
                              <div style={{ fontSize: '0.78rem', color: '#3b82f6', marginTop: 2 }}>
                                {item.added_by_name === CUSTOMER_REDEEM_NAME ? '🙋 Khách tự nhập mã' : `Duyệt bởi NV: ${item.added_by_name}`}
                              </div>
                            )}
                          </div>
                          <span style={{ fontSize: '1.05rem', fontWeight: 800, color: '#047857', flexShrink: 0 }}>
                            {(item.unit_price * item.quantity).toLocaleString('vi-VN')}đ
                          </span>
                        </div>
                      ))}
                    </>
                  );
                })()}
              </div>

              {/* Summary section — gọn */}
              <div style={{ background: 'white', borderTop: '1px solid #e5e7eb', padding: '6px 16px 4px' }}>
                {/* Phân loại gọn 1 hàng: chính · phụ · tổng */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 0', fontSize: '0.8rem', flexWrap: 'wrap' }}>
                  <span style={{ color: '#6b7280' }}>🎯 Chính <b style={{ color: '#b45309' }}>{mainQty}</b></span>
                  <span style={{ color: '#d1d5db' }}>·</span>
                  <span style={{ color: '#6b7280' }}>🥤 Phụ <b style={{ color: '#0369a1' }}>{subQty}</b></span>
                  <span style={{ color: '#d1d5db' }}>·</span>
                  <span style={{ color: '#6b7280', marginLeft: 'auto' }}>Tổng <b style={{ color: '#111827' }}>{totalQty} món</b></span>
                </div>
                {discountTotal < 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0 0', borderTop: '1px dashed #e5e7eb', marginTop: 4, fontSize: '0.85rem' }}>
                    <span style={{ color: '#6b7280' }}>Tạm tính món</span>
                    <span style={{ fontWeight: 700, color: '#374151' }}>{(grandTotal - discountTotal).toLocaleString('vi-VN')}đ</span>
                  </div>
                )}
                {discountTotal < 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '2px 0', fontSize: '0.85rem' }}>
                    <span style={{ color: '#1d4ed8', fontWeight: 600 }}>⭐ Ưu đãi đã duyệt</span>
                    <span style={{ fontWeight: 800, color: '#047857' }}>{discountTotal.toLocaleString('vi-VN')}đ</span>
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0 4px', borderTop: '1px dashed #e5e7eb', marginTop: 4 }}>
                  <span style={{ fontSize: '1rem', fontWeight: 700, color: '#111827' }}>Khách cần trả</span>
                  <span style={{ fontSize: '1.2rem', fontWeight: 800, color: '#2563eb' }}>{grandTotal.toLocaleString('vi-VN')}đ</span>
                </div>
              </div>

              {/* Action buttons — 3 nút cùng 1 hàng cho gọn */}
              <div style={{ padding: '6px 16px calc(10px + env(safe-area-inset-bottom))', background: 'white', display: 'flex', gap: 6 }}>
                {/* Print — secondary outline */}
                <button
                  onClick={handlePrintInvoice}
                  style={{
                    flex: 1, padding: '8px 0',
                    borderRadius: 100, border: '1.5px solid #2563eb',
                    background: 'white', color: '#2563eb',
                    fontSize: '0.78rem', fontWeight: 700,
                    cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3,
                  }}
                >
                  🖨️ In tạm tính
                </button>

                {/* Huỷ đơn — same handler as the table action bar */}
                <button
                  onClick={() => setCancelConfirm(selectedTable)}
                  style={{
                    flex: 1, padding: '8px 0',
                    borderRadius: 100, border: '1.5px solid #fca5a5',
                    background: 'white', color: '#dc2626',
                    fontSize: '0.78rem', fontWeight: 700,
                    cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3,
                  }}
                >
                  🗑️ Huỷ đơn
                </button>

                {/* Thanh toán — same handler as the table action bar */}
                <button
                  onClick={() => openPaymentConfirm(selectedTable)}
                  style={{
                    flex: 1, padding: '8px 0',
                    borderRadius: 100, border: 'none',
                    background: 'linear-gradient(135deg, #2563eb, #1d4ed8)', color: 'white',
                    fontSize: '0.78rem', fontWeight: 700,
                    cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3,
                    boxShadow: '0 3px 10px rgba(37,99,235,0.3)',
                  }}
                >
                  💵 Thanh toán
                </button>
              </div>
            </div>
          );
        })()
      }
      {/* Custom Delete Confirmation Modal */}
      {
        confirmDelete && (
          <div
            style={{
              position: 'fixed', inset: 0, zIndex: 3000,
              background: 'rgba(0,0,0,0.45)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: 20,
            }}
            onClick={() => setConfirmDelete(null)}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{
                background: 'white',
                borderRadius: 20,
                padding: '28px 24px 20px',
                maxWidth: 340,
                width: '100%',
                textAlign: 'center',
                boxShadow: '0 20px 60px rgba(0,0,0,0.2)',
              }}
            >
              <div style={{ fontSize: '2.5rem', marginBottom: 12 }}>🗑️</div>
              <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#111827', marginBottom: 8 }}>
                Xoá món này?
              </div>
              <div style={{ fontSize: '0.9rem', color: '#6b7280', marginBottom: 24 }}>
                <span style={{ fontWeight: 600, color: '#374151' }}>{confirmDelete.itemName}</span> sẽ bị xoá khỏi bill.
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button
                  onClick={() => setConfirmDelete(null)}
                  style={{
                    flex: 1, padding: '12px 0', borderRadius: 12,
                    border: '1.5px solid #e5e7eb', background: 'white',
                    fontSize: '0.95rem', fontWeight: 600, color: '#374151',
                    cursor: 'pointer'
                  }}
                >
                  Huỷ
                </button>
                <button
                  onClick={() => performDeleteItem(confirmDelete.orderId, confirmDelete.itemId)}
                  style={{
                    flex: 1, padding: '12px 0', borderRadius: 12,
                    border: 'none', background: '#e11d48',
                    fontSize: '0.95rem', fontWeight: 700, color: 'white',
                    cursor: 'pointer'
                  }}
                >
                  Xoá món
                </button>
              </div>
            </div>
          </div>
        )
      }
      {/* ── Custom Payment Confirmation Modal (Redesigned) ── */}
      {
        confirmPayment && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 9999, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}
            onClick={() => setConfirmPayment(null)}>
            <div style={{ background: 'white', borderRadius: '24px 24px 0 0', boxShadow: '0 -20px 60px rgba(0,0,0,0.15)', width: '100%', maxWidth: 640, padding: '24px 20px calc(24px + env(safe-area-inset-bottom))' }}
              onClick={e => e.stopPropagation()}>

              {/* Header */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 24 }}>
                <div>
                  <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#111827', display: 'flex', alignItems: 'center', gap: 8 }}>
                    💳 Thanh toán
                  </div>
                  <div style={{ fontSize: '0.95rem', color: '#6b7280', marginTop: 4 }}>
                    Bàn {confirmPayment.table.table_number}
                    {confirmPayment.transactionCode && ` • Mã Bill: #${confirmPayment.transactionCode}`}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: '0.9rem', color: '#6b7280', fontWeight: 500 }}>Tổng cộng</div>
                  <div style={{ fontSize: '1.65rem', fontWeight: 800, color: '#dc2626', lineHeight: 1.1 }}>
                    {confirmPayment.totalAmount.toLocaleString('vi-VN')}đ
                  </div>
                </div>
              </div>

              {/* Buttons */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>

                {/* Tiền mặt: nhập tiền khách đưa → báo tiền thối → Xác nhận → đóng bàn (không cần chụp tiền). */}
                {/* Khoá nút khi đang xử lý — chặn bấm 2 lần */}
                {(() => {
                  const total = confirmPayment.totalAmount;
                  const given = Number(cashGiven) || 0;
                  const result = cashChange(total, given);
                  const ready = !!result?.change || result?.change === 0;
                  const confirmCash = () => {
                    if (payingHostId || !ready) return;
                    if (wantInvoice && !invoiceBuyer) { setBuyerModal(makeBuyerDraft(invoiceBuyer)); return; }
                    const table = confirmPayment.table;
                    completeTable(table, 'cash', false, total, null, { given, wantInvoice, invoiceBuyer, onDone: () => {
                      setConfirmPayment(null);
                      setSelectedTable(null);
                      setDesktopView('tables');
                      Swal.fire({
                        icon: 'success',
                        title: '✅ Thanh toán tiền mặt!',
                        html: `<span style="font-size:1rem">Bàn <b>B${table.table_number}</b> — <b style="color:#fff;font-size:1.1rem">${total.toLocaleString('vi-VN')}đ</b>${given > total ? ` · thối ${(given - total).toLocaleString('vi-VN')}đ` : ''}</span>`,
                        timer: 3000, timerProgressBar: true, showConfirmButton: false,
                        position: 'top-end', toast: true, background: '#16a34a', color: '#fff', iconColor: '#fff',
                      });
                    } });
                  };
                  return <div style={{ padding: 14, background: '#f0fdf4', border: '1.5px solid #bbf7d0', borderRadius: 16, opacity: payingHostId ? 0.6 : 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <div style={{ fontSize: '1.6rem' }}>💵</div>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: '1.05rem', fontWeight: 800, color: '#16a34a' }}>Tiền mặt</div>
                        <div style={{ fontSize: '0.8rem', color: '#15803d', marginTop: 2, fontWeight: 500 }}>Nhập tiền khách đưa rồi đóng bàn</div>
                      </div>
                    </div>
                    <input
                      inputMode="numeric"
                      aria-label="Khách đưa"
                      placeholder="Khách đưa bao nhiêu?"
                      value={cashGiven ? Number(cashGiven).toLocaleString('vi-VN') : ''}
                      onChange={e => setCashGiven(e.target.value.replace(/\D/g, '').slice(0, 10))}
                      style={{ width: '100%', boxSizing: 'border-box', marginTop: 10, padding: '11px 12px', borderRadius: 12, border: '1.5px solid #86efac', fontSize: '1.15rem', fontWeight: 700, color: '#0f172a', background: 'white', outline: 'none' }}
                    />
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                      {cashChoices(total).map(v => <button key={v} type="button" onClick={() => setCashGiven(String(v))}
                        style={{ padding: '7px 10px', borderRadius: 999, border: `1px solid ${given === v ? '#16a34a' : '#bbf7d0'}`, background: given === v ? '#16a34a' : 'white', color: given === v ? 'white' : '#15803d', fontWeight: 700, fontSize: '0.85rem', cursor: 'pointer' }}>
                        {v === total ? 'Đưa đủ' : v.toLocaleString('vi-VN')}
                      </button>)}
                    </div>
                    {result && <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 12, background: result.short ? '#fef2f2' : 'white', border: `1px solid ${result.short ? '#fecaca' : '#bbf7d0'}`, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontWeight: 700, color: result.short ? '#b91c1c' : '#334155' }}>{result.short ? 'Còn thiếu' : 'Thối lại'}</span>
                      <span style={{ fontSize: '1.35rem', fontWeight: 900, color: result.short ? '#b91c1c' : '#16a34a' }}>{(result.short || result.change).toLocaleString('vi-VN')}đ</span>
                    </div>}
                    <button type="button" onClick={confirmCash} disabled={!ready || !!payingHostId}
                      style={{ width: '100%', marginTop: 10, padding: '13px', borderRadius: 12, border: 'none', background: ready && !payingHostId ? '#16a34a' : '#86efac', color: 'white', fontWeight: 800, fontSize: '1rem', cursor: ready && !payingHostId ? 'pointer' : 'not-allowed' }}>
                      {payingHostId ? '⏳ Đang đóng bàn...' : '✅ Xác nhận đã nhận tiền'}
                    </button>
                  </div>;
                })()}

                {/* Chuyển khoản Button */}
                <div
                  onClick={() => openPaymentModal(confirmPayment.table, confirmPayment.totalAmount)}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '16px', background: '#eff6ff', border: '1.5px solid #bfdbfe',
                    borderRadius: 16, cursor: 'pointer', transition: 'all 0.15s'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                    <div style={{ fontSize: '1.8rem' }}>📲</div>
                    <div>
                      <div style={{ fontSize: '1.05rem', fontWeight: 800, color: '#2563eb' }}>Chuyển khoản</div>
                      <div style={{ fontSize: '0.8rem', color: '#1d4ed8', marginTop: 2, fontWeight: 500 }}>Hiện mã QR cho khách quét</div>
                    </div>
                  </div>
                  <div style={{ color: '#2563eb', fontSize: '1.2rem', fontWeight: 800, paddingRight: 4 }}>
                    ›
                  </div>
                </div>

                {/* Xuất hóa đơn điện tử theo yêu cầu khách */}
                <div style={{ border: `1.5px solid ${wantInvoice ? '#a78bfa' : '#e5e7eb'}`, background: wantInvoice ? '#faf5ff' : '#fff', borderRadius: 14, padding: '12px 14px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={wantInvoice}
                      onChange={e => {
                        const on = e.target.checked;
                        setWantInvoice(on);
                        if (on && !invoiceBuyer) setBuyerModal(makeBuyerDraft(null));
                      }}
                      style={{ width: 20, height: 20, accentColor: '#7c3aed', cursor: 'pointer' }}
                    />
                    <span style={{ fontSize: '1rem', fontWeight: 700, color: '#6d28d9' }}>🧾 Xuất hóa đơn điện tử</span>
                  </label>
                  {wantInvoice && (
                    <div style={{ marginTop: 10 }}>
                      {invoiceBuyer ? (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, background: 'white', border: '1px solid #ddd6fe', borderRadius: 10, padding: '8px 12px' }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#111827', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {invoiceBuyer.type === 'company' ? '🏢 ' : '👤 '}{invoiceBuyer.name || invoiceBuyer.legal_name}
                            </div>
                            <div style={{ fontSize: '0.78rem', color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {invoiceBuyer.tax_code ? `MST ${invoiceBuyer.tax_code}` : (invoiceBuyer.phone || invoiceBuyer.email || 'Cá nhân')}
                            </div>
                          </div>
                          <button type="button" onClick={() => setBuyerModal(makeBuyerDraft(invoiceBuyer))}
                            style={{ flexShrink: 0, padding: '6px 12px', borderRadius: 999, border: '1px solid #c4b5fd', background: 'white', color: '#6d28d9', fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer' }}>
                            Sửa
                          </button>
                        </div>
                      ) : (
                        <button type="button" onClick={() => setBuyerModal(makeBuyerDraft(null))}
                          style={{ width: '100%', padding: '9px', borderRadius: 10, border: '1px dashed #c4b5fd', background: 'white', color: '#7c3aed', fontWeight: 700, fontSize: '0.88rem', cursor: 'pointer' }}>
                          ✏️ Nhập thông tin khách xuất hóa đơn
                        </button>
                      )}
                    </div>
                  )}
                </div>

              </div>
            </div>
          </div>
        )
      }

      {/* ── Modal nhập thông tin người mua (xuất hóa đơn điện tử) ── */}
      {buyerModal && (() => {
        const d = buyerModal;
        const isCompany = d.type === 'company';
        const set = (k, v) => setBuyerModal(prev => ({ ...prev, [k]: v }));
        const nameOk = d.name.trim().length > 0;
        const canSave = isCompany ? (nameOk && d.tax_code.trim() && d.address.trim()) : nameOk;
        const inputStyle = { width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 10, border: '1.5px solid #ddd', fontSize: '0.95rem', color: '#0f172a', background: 'white', outline: 'none' };
        const labelStyle = { fontSize: '0.8rem', fontWeight: 700, color: '#374151', marginBottom: 4, display: 'block' };
        const typeBtn = (val, text) => (
          <button type="button" onClick={() => set('type', val)}
            style={{ flex: 1, padding: '9px', borderRadius: 10, border: `1.5px solid ${d.type === val ? '#7c3aed' : '#e5e7eb'}`, background: d.type === val ? '#7c3aed' : 'white', color: d.type === val ? 'white' : '#374151', fontWeight: 700, fontSize: '0.9rem', cursor: 'pointer' }}>
            {text}
          </button>
        );
        return (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 10001, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
            onClick={() => { setBuyerModal(null); if (!invoiceBuyer) setWantInvoice(false); }}>
            <div style={{ background: 'white', borderRadius: 18, boxShadow: '0 24px 64px rgba(0,0,0,0.25)', width: '100%', maxWidth: 420, maxHeight: '90vh', overflowY: 'auto', padding: 20 }}
              onClick={e => e.stopPropagation()}>
              <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#111827', marginBottom: 4 }}>🧾 Thông tin xuất hóa đơn</div>
              <div style={{ fontSize: '0.82rem', color: '#6b7280', marginBottom: 14 }}>Nhập thông tin khách cần ghi trên hóa đơn.</div>

              <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
                {typeBtn('personal', '👤 Cá nhân')}
                {typeBtn('company', '🏢 Công ty')}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div>
                  <label style={labelStyle}>{isCompany ? 'Tên công ty *' : 'Họ tên *'}</label>
                  <input style={inputStyle} value={d.name} onChange={e => set('name', e.target.value)} placeholder={isCompany ? 'VD: Công ty TNHH ABC' : 'VD: Nguyễn Văn A'} />
                </div>
                {isCompany && (
                  <>
                    <div>
                      <label style={labelStyle}>Mã số thuế *</label>
                      <input style={inputStyle} inputMode="numeric" value={d.tax_code} onChange={e => set('tax_code', e.target.value)} placeholder="VD: 0312345678" />
                    </div>
                    <div>
                      <label style={labelStyle}>Địa chỉ *</label>
                      <input style={inputStyle} value={d.address} onChange={e => set('address', e.target.value)} placeholder="Địa chỉ công ty" />
                    </div>
                    <div>
                      <label style={labelStyle}>Email</label>
                      <input style={inputStyle} type="email" value={d.email} onChange={e => set('email', e.target.value)} placeholder="Email nhận hóa đơn (nếu có)" />
                    </div>
                  </>
                )}
                {!isCompany && (
                  <div>
                    <label style={labelStyle}>Mã số thuế (nếu có)</label>
                    <input style={inputStyle} inputMode="numeric" value={d.tax_code} onChange={e => set('tax_code', e.target.value)} placeholder="Để trống nếu không có" />
                  </div>
                )}
                <div>
                  <label style={labelStyle}>Số điện thoại</label>
                  <input style={inputStyle} inputMode="numeric" value={d.phone} onChange={e => set('phone', e.target.value)} placeholder="Để trống nếu không có" />
                </div>
                {!isCompany && (
                  <div>
                    <label style={labelStyle}>Địa chỉ</label>
                    <input style={inputStyle} value={d.address} onChange={e => set('address', e.target.value)} placeholder="Để trống nếu không có" />
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
                <button type="button" onClick={() => { setBuyerModal(null); if (!invoiceBuyer) setWantInvoice(false); }}
                  style={{ flex: 1, padding: '12px', borderRadius: 10, border: '1.5px solid #e5e7eb', background: 'white', color: '#374151', fontWeight: 700, fontSize: '0.95rem', cursor: 'pointer' }}>
                  Hủy
                </button>
                <button type="button" disabled={!canSave}
                  onClick={() => {
                    const clean = {
                      type: d.type,
                      name: d.name.trim(),
                      legal_name: isCompany ? d.name.trim() : '',
                      tax_code: d.tax_code.trim(),
                      address: d.address.trim(),
                      email: d.email.trim(),
                      phone: d.phone.trim(),
                    };
                    setInvoiceBuyer(clean);
                    setWantInvoice(true);
                    setBuyerModal(null);
                    // Đang mở QR chuyển khoản → đổi QR sang thẻ chính để bill vào Thống kê.
                    if (paymentModal?.mode === 'transfer') applyInvoiceQrAccount(true);
                  }}
                  style={{ flex: 1, padding: '12px', borderRadius: 10, border: 'none', background: canSave ? '#7c3aed' : '#ddd6fe', color: 'white', fontWeight: 800, fontSize: '0.95rem', cursor: canSave ? 'pointer' : 'not-allowed' }}>
                  💾 Lưu
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── Modal kết quả xuất hóa đơn (link PDF để copy gửi khách) ── */}
      {invoiceResult && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 10002, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
          onClick={() => { if (!invoiceResult.loading) setInvoiceResult(null); }}>
          <div style={{ background: 'white', borderRadius: 18, boxShadow: '0 24px 64px rgba(0,0,0,0.25)', width: '100%', maxWidth: 440, maxHeight: '90vh', overflowY: 'auto', padding: 22 }}
            onClick={e => e.stopPropagation()}>
            <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#111827', marginBottom: 14 }}>🧾 Hóa đơn điện tử</div>
            {invoiceResult.loading ? (
              <div style={{ textAlign: 'center', padding: '24px 0', color: '#6b7280' }}>
                <div style={{ fontSize: '1.6rem', marginBottom: 8 }}>⏳</div>
                Đang xuất hóa đơn, vui lòng đợi...
              </div>
            ) : invoiceResult.error ? (
              <div style={{ padding: '14px', borderRadius: 12, background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c', fontWeight: 600 }}>
                {invoiceResult.error}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {invoiceResult.draft && (
                  <div style={{ padding: '8px 12px', borderRadius: 10, background: '#fffbeb', border: '1px solid #fde68a', color: '#b45309', fontSize: '0.85rem', fontWeight: 600 }}>
                    ⚠️ Đang ở chế độ NHÁP — hóa đơn chưa phát hành chính thức.
                  </div>
                )}
                {(invoiceResult.results || []).map((r, i) => (
                  <div key={r.order_id || i} style={{ padding: 14, borderRadius: 12, border: `1px solid ${r.status === 'issued' ? '#bbf7d0' : r.status === 'pending' ? '#fde68a' : '#fecaca'}`, background: r.status === 'issued' ? '#f0fdf4' : r.status === 'pending' ? '#fffbeb' : '#fef2f2' }}>
                    {r.status === 'issued' ? (
                      <>
                        <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#15803d', marginBottom: 6 }}>
                          ✅ Đã xuất{r.series && r.invoice_no ? ` · ${r.series}-${r.invoice_no}` : r.invoice_no ? ` · ${r.invoice_no}` : ''}
                        </div>
                        {r.pdf_url ? (
                          <div style={{ display: 'flex', gap: 8 }}>
                            <input readOnly value={r.pdf_url} onFocus={e => e.target.select()}
                              style={{ flex: 1, minWidth: 0, padding: '8px 10px', borderRadius: 8, border: '1px solid #bbf7d0', background: 'white', fontSize: '0.8rem', color: '#374151' }} />
                            <button type="button" onClick={() => {
                              navigator.clipboard?.writeText(r.pdf_url).then(
                                () => Swal.fire({ icon: 'success', title: 'Đã copy link', timer: 1500, showConfirmButton: false, position: 'top-end', toast: true, background: '#16a34a', color: '#fff', iconColor: '#fff' }),
                                () => {},
                              );
                            }}
                              style={{ flexShrink: 0, padding: '8px 14px', borderRadius: 8, border: 'none', background: '#16a34a', color: 'white', fontWeight: 700, fontSize: '0.85rem', cursor: 'pointer' }}>
                              📋 Copy
                            </button>
                          </div>
                        ) : (
                          <div style={{ fontSize: '0.82rem', color: '#6b7280' }}>Hóa đơn đã xuất nhưng chưa có link PDF — kiểm tra lại ở Thống kê sau ít phút.</div>
                        )}
                      </>
                    ) : r.status === 'pending' ? (
                      <div style={{ fontSize: '0.88rem', color: '#b45309', fontWeight: 600 }}>
                        ⏳ Đang xử lý — hệ thống sẽ tự hoàn tất, xem lại link ở trang Thống kê.
                      </div>
                    ) : (
                      <div style={{ fontSize: '0.88rem', color: '#b91c1c', fontWeight: 600 }}>
                        ❌ Chưa xuất được{r.error ? `: ${r.error}` : '.'}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {!invoiceResult.loading && (
              <button type="button" onClick={() => setInvoiceResult(null)}
                style={{ width: '100%', marginTop: 18, padding: '12px', borderRadius: 10, border: 'none', background: '#374151', color: 'white', fontWeight: 800, fontSize: '0.95rem', cursor: 'pointer' }}>
                Đóng
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── QR Transfer Payment Modal ── */}
      {
        paymentModal?.mode === 'transfer' && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 10000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
            onClick={() => { setPaymentModal(null); setConfirmPayment(null); setQrLoading(false); }}>
            <div style={{ background: 'white', borderRadius: 20, boxShadow: '0 24px 64px rgba(0,0,0,0.2)', width: '100%', maxWidth: 380, overflow: 'hidden' }}
              onClick={e => e.stopPropagation()}>
              {/* Header */}
              <div style={{ background: qrAccount?.overLimit ? '#dc2626' : '#2563eb', padding: '14px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div>
                  <div style={{ color: 'white', fontWeight: 800, fontSize: '1rem' }}>📲 Chuyển khoản</div>
                  <div style={{ color: 'rgba(255,255,255,0.85)', fontSize: '0.8rem' }}>Bàn B{paymentModal.table.table_number} · {paymentModal.total.toLocaleString('vi-VN')}đ</div>
                </div>
                <button onClick={() => { setPaymentModal(null); setQrLoading(false); }}
                  style={{ background: 'rgba(255,255,255,0.2)', border: 'none', borderRadius: '50%', width: 32, height: 32, color: 'white', cursor: 'pointer', fontSize: '1rem', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>✕</button>
              </div>

              {/* QR + account info */}
              <div style={{ padding: '16px 18px' }}>
                {!qrAccount ? (
                  <div style={{ border: '2px solid #bfdbfe', borderRadius: 16, padding: '34px 16px', background: '#f0f9ff', display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: 12 }}>
                    <div style={{ width: 42, height: 42, borderRadius: '50%', border: '4px solid #bfdbfe', borderTopColor: '#2563eb', animation: 'spin 0.8s linear infinite' }} />
                    <div style={{ fontWeight: 800, color: '#1d4ed8' }}>{qrLoading ? 'Đang tạo mã QR...' : 'Chưa có tài khoản QR'}</div>
                    <div style={{ fontSize: '0.85rem', color: '#64748b' }}>Hệ thống đang lấy tài khoản nhận tiền và mã bill.</div>
                  </div>
                ) : (
                <div style={{ border: `2px solid ${qrAccount.overLimit ? '#ef4444' : '#bfdbfe'}`, borderRadius: 16, padding: '24px 16px', background: qrAccount.overLimit ? '#fff7f7' : '#f0f9ff', display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>

                  {/* QR Code (Large, on top) */}
                  <div style={{ padding: 12, background: 'white', borderRadius: 16, border: `1.5px solid ${qrAccount.overLimit ? '#fca5a5' : '#bfdbfe'}`, marginBottom: 16 }}>
                    <img
                      src={buildQrUrl(qrAccount, paymentModal.total, transactionCode || `Thanh toan B${paymentModal.table.table_number}`)}
                      alt="QR"
                      style={{ width: 260, height: 260, display: 'block', objectFit: 'contain', aspectRatio: '1/1' }}
                    />
                  </div>

                  {/* Account Details (Below) */}
                  <div style={{ width: '100%' }}>
                    <div style={{ fontWeight: 800, fontSize: '1.2rem', color: '#0f172a' }}>{qrAccount.bank_name}</div>
                    <div style={{ fontSize: '1.4rem', letterSpacing: 2, fontWeight: 800, color: qrAccount.overLimit ? '#dc2626' : '#1d4ed8', marginTop: 4 }}>{qrAccount.account_number}</div>
                    <div style={{ fontSize: '0.9rem', color: '#475569', marginTop: 4, textTransform: 'uppercase', fontWeight: 600 }}>{qrAccount.account_name}</div>

                    <div style={{ background: 'white', borderRadius: 12, padding: '10px', marginTop: 12, border: '1px dashed #cbd5e1' }}>
                      <div style={{ fontSize: '0.8rem', color: '#64748b', marginBottom: 2 }}>Số tiền cần thanh toán</div>
                      <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#0f172a' }}>{paymentModal.total.toLocaleString('vi-VN')}đ</div>
                    </div>
                  </div>
                </div>
                )}
              </div>

              {/* Xuất hóa đơn điện tử — tick thì đổi QR sang thẻ chính để bill vào Thống kê */}
              <div style={{ padding: '0 18px 10px' }}>
                <div style={{ border: `1.5px solid ${wantInvoice ? '#a78bfa' : '#e5e7eb'}`, background: wantInvoice ? '#faf5ff' : '#fff', borderRadius: 14, padding: '10px 12px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
                    <input type="checkbox" checked={wantInvoice}
                      onChange={e => {
                        const on = e.target.checked;
                        setWantInvoice(on);
                        if (on) { if (!invoiceBuyer) setBuyerModal(makeBuyerDraft(null)); else applyInvoiceQrAccount(true); }
                        else applyInvoiceQrAccount(false);
                      }}
                      style={{ width: 20, height: 20, accentColor: '#7c3aed', cursor: 'pointer' }} />
                    <span style={{ fontSize: '0.95rem', fontWeight: 700, color: '#6d28d9' }}>🧾 Xuất hóa đơn điện tử</span>
                  </label>
                  {wantInvoice && qrInvoiceForced && (
                    <div style={{ marginTop: 6, fontSize: '0.78rem', color: '#7c3aed', fontWeight: 600 }}>✓ QR đã đổi sang thẻ chính — bill sẽ vào Thống kê.</div>
                  )}
                  {wantInvoice && invoiceBuyer && (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 8, background: 'white', border: '1px solid #ddd6fe', borderRadius: 10, padding: '7px 10px' }}>
                      <div style={{ fontSize: '0.85rem', fontWeight: 700, color: '#111827', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                        {invoiceBuyer.type === 'company' ? '🏢 ' : '👤 '}{invoiceBuyer.name || invoiceBuyer.legal_name}
                      </div>
                      <button type="button" onClick={() => setBuyerModal(makeBuyerDraft(invoiceBuyer))}
                        style={{ flexShrink: 0, padding: '5px 10px', borderRadius: 999, border: '1px solid #c4b5fd', background: 'white', color: '#6d28d9', fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer' }}>Sửa</button>
                    </div>
                  )}
                </div>
              </div>

              {/* Confirm button */}
              <div style={{ padding: '0 18px 18px', display: 'flex', gap: 10 }}>
                <button onClick={() => { setPaymentModal(null); setConfirmPayment(null); setTransactionCode(null); setPaymentCountdown(0); setQrLoading(false); }}
                  style={{ flex: 1, padding: '12px', border: '1.5px solid #e5e7eb', borderRadius: 12, background: 'white', color: '#6b7280', fontWeight: 600, cursor: 'pointer', fontSize: '0.9rem' }}>
                  Quay lại
                </button>
                <button
                  disabled={!qrAccount || !!payingHostId}
                  onClick={() => {
                    if (!qrAccount || payingHostId) return;
                    if (wantInvoice && !invoiceBuyer) { setBuyerModal(makeBuyerDraft(invoiceBuyer)); return; }
                    const { table, total } = paymentModal;
                    // Kiểm tra bill rồi mở camera; chụp màn hình CK của khách xong mới đóng bàn.
                    completeTable(table, 'transfer', qrAccount.shouldHideStats, total, qrAccount.id, { wantInvoice, invoiceBuyer, onDone: () => {
                      setPaymentModal(null);
                      setConfirmPayment(null);
                      setTransactionCode(null);
                      setPaymentCountdown(0);
                      setQrLoading(false);
                      setSelectedTable(null);
                      setDesktopView('tables');
                      Swal.fire({
                        icon: 'success',
                        title: '✅ Chuyển khoản thành công!',
                        html: `<span style="font-size:1rem">Bàn <b>B${table.table_number}</b> — <b style="color:#fff;font-size:1.1rem">${total.toLocaleString('vi-VN')}đ</b></span>`,
                        timer: 3000, timerProgressBar: true, showConfirmButton: false,
                        position: 'top-end', toast: true, background: '#1d4ed8', color: '#fff', iconColor: '#fff',
                      });
                    } });
                  }}
                  style={{ flex: 2, padding: '12px', border: 'none', borderRadius: 12, background: (qrAccount && !payingHostId) ? '#2563eb' : '#93c5fd', color: 'white', fontWeight: 800, cursor: (qrAccount && !payingHostId) ? 'pointer' : 'not-allowed', fontSize: '0.95rem' }}>
                  {payingHostId ? '⏳ Đang xử lý...' : '📷 Đã nhận tiền'}
                </button>
              </div>
            </div>
          </div>
        )
      }

      {/* ══ HUỶ ĐƠN CONFIRMATION MODAL ══ */}
      {
        cancelConfirm && (
          <div style={{
            position: 'fixed', inset: 0, zIndex: 3000,
            background: 'rgba(0,0,0,0.5)',
            display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
            animation: 'fadeIn 0.15s ease',
          }}
            onClick={() => setCancelConfirm(null)}
          >
            <div style={{
              background: 'white',
              borderRadius: '24px 24px 0 0',
              width: '100%', maxWidth: 420,
              padding: '28px 20px 36px',
              boxShadow: '0 -12px 48px rgba(220,38,38,0.15)',
              animation: 'slideUp 0.2s ease',
            }}
              onClick={e => e.stopPropagation()}
            >
              {/* Warning icon */}
              <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}>
                <div style={{ width: 64, height: 64, borderRadius: '50%', background: 'linear-gradient(135deg,#fee2e2,#fecaca)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '2rem', boxShadow: '0 4px 20px rgba(220,38,38,0.2)' }}>🗑️</div>
              </div>
              <div style={{ textAlign: 'center', marginBottom: 8 }}>
                <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a' }}>Huỷ toàn bộ đơn?</div>
                <div style={{ fontSize: '0.85rem', color: '#6b7280', marginTop: 4 }}>
                  Bàn <strong>{cancelConfirm.table_number}</strong> — tất cả đơn chưa thanh toán sẽ bị huỷ
                </div>
              </div>
              {/* Warning note */}
              <div style={{
                background: '#fef9c3', border: '1px solid #fde68a',
                borderRadius: 10, padding: '10px 14px',
                fontSize: '0.8rem', color: '#92400e', fontWeight: 500,
                marginTop: 12, marginBottom: 20, textAlign: 'center',
              }}>
                ⚠️ Hành động này <strong>không thể hoàn tác</strong>. Bàn sẽ được trả về trạng thái trống.
              </div>

              {/* Action buttons */}
              <div style={{ display: 'flex', gap: 10 }}>
                <button onClick={() => setCancelConfirm(null)}
                  style={{
                    flex: 1, padding: '13px', border: '1.5px solid #e2e8f0',
                    borderRadius: 14, background: 'white', cursor: 'pointer',
                    fontSize: '0.95rem', fontWeight: 700, color: '#374151',
                  }}>
                  Không, giữ lại
                </button>
                <button
                  onClick={async () => {
                    const t = cancelConfirm;
                    if (!(await cancelTableGroup(t))) return;
                    setCancelConfirm(null);
                    setSelectedTable(null);
                    setAddingToOrder(null);
                    setAddItemSearch('');
                    setActiveMenuCategory('all');
                    setShowBillPreview(false);
                    setPaymentModal(null);
                  }}
                  style={{
                    flex: 1, padding: '13px', border: 'none',
                    borderRadius: 14,
                    background: 'linear-gradient(135deg,#ef4444,#dc2626)',
                    color: 'white', cursor: 'pointer',
                    fontSize: '0.95rem', fontWeight: 800,
                    boxShadow: '0 4px 16px rgba(220,38,38,0.35)',
                  }}>
                  Có, huỷ đơn
                </button>
              </div>
            </div>
          </div>
        )
      }
      {/* ══ LỊCH SỬ BÀN 8H ══ */}
      {
        showTableHistory && (
          <div style={{ position: 'fixed', inset: 0, zIndex: 3100, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }} onClick={() => setShowTableHistory(null)}>
            <div onClick={e => e.stopPropagation()} style={{ width: '100%', maxWidth: 480, maxHeight: '80dvh', background: 'white', borderRadius: '20px 20px 0 0', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <div style={{ padding: '14px 16px 10px', borderBottom: '1px solid #f3f4f6', display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 800, fontSize: '1rem', color: '#1f2937' }}>🕐 Lịch sử Bàn {showTableHistory.table_number}</div>
                  <div style={{ fontSize: '0.72rem', color: '#9ca3af', marginTop: 1 }}>{historyTab === 'opens' ? 'Lượt mở bàn · 6 tiếng gần nhất' : 'Đã thanh toán · 10 tiếng | Đã huỷ · 8 tiếng'}</div>
                </div>
                <button onClick={() => setShowTableHistory(null)} style={{ background: '#f3f4f6', border: 'none', borderRadius: '50%', width: 30, height: 30, cursor: 'pointer', fontSize: '1rem', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>✕</button>
              </div>
              {/* Tabs: Hoá đơn / Lượt mở bàn */}
              <div style={{ display: 'flex', gap: 6, padding: '8px 14px 10px', borderBottom: '1px solid #f3f4f6' }}>
                {[{ k: 'bills', label: '🧾 Hoá đơn' }, { k: 'opens', label: '🔎 Lượt mở bàn' }].map(t => (
                  <button key={t.k} onClick={() => setHistoryTab(t.k)}
                    style={{
                      flex: 1, padding: '8px 0', borderRadius: 8, cursor: 'pointer',
                      border: historyTab === t.k ? '1.5px solid #2563eb' : '1.5px solid #e5e7eb',
                      background: historyTab === t.k ? '#eff6ff' : 'white',
                      color: historyTab === t.k ? '#1d4ed8' : '#6b7280',
                      fontSize: '0.8rem', fontWeight: 700,
                    }}>{t.label}</button>
                ))}
              </div>
              {/* Nút Đồng bộ — chỉ tải lịch sử khi bấm (tiết kiệm data) */}
              <div style={{ padding: '10px 14px', borderBottom: '1px solid #f3f4f6' }}>
                <button
                  onClick={syncTableHistory}
                  disabled={tableHistoryLoading || tableOpenLogLoading}
                  style={{
                    width: '100%', padding: '10px 0', borderRadius: 100, border: 'none',
                    background: (tableHistoryLoading || tableOpenLogLoading) ? '#cbd5e1' : 'linear-gradient(135deg,#2563eb,#1d4ed8)',
                    color: 'white', fontSize: '0.9rem', fontWeight: 800,
                    cursor: (tableHistoryLoading || tableOpenLogLoading) ? 'not-allowed' : 'pointer',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                    boxShadow: (tableHistoryLoading || tableOpenLogLoading) ? 'none' : '0 3px 10px rgba(37,99,235,0.3)',
                  }}
                >
                  {(tableHistoryLoading || tableOpenLogLoading) ? '⏳ Đang tải...' : (historySynced ? '🔄 Đồng bộ lại' : '🔄 Đồng bộ để xem lịch sử')}
                </button>
              </div>
              <div style={{ overflowY: 'auto', flex: 1, padding: '10px 14px 20px' }}>
                {!historySynced ? (
                  (tableHistoryLoading || tableOpenLogLoading) ? (
                    <div style={{ textAlign: 'center', padding: '30px 0', color: '#9ca3af', fontSize: '0.85rem' }}>Đang tải...</div>
                  ) : (
                    <div style={{ textAlign: 'center', padding: '44px 16px', color: '#9ca3af' }}>
                      <div style={{ fontSize: '2.4rem', marginBottom: 10 }}>🔄</div>
                      <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#6b7280' }}>Bấm &quot;Đồng bộ&quot; để tải lịch sử</div>
                      <div style={{ fontSize: '0.75rem', color: '#d1d5db', marginTop: 4 }}>Không tự tải để tiết kiệm dữ liệu</div>
                    </div>
                  )
                ) : historyTab === 'opens' ? (
                  tableOpenLogLoading ? (
                    <div style={{ textAlign: 'center', padding: '30px 0', color: '#9ca3af', fontSize: '0.85rem' }}>Đang tải...</div>
                  ) : tableOpenLog.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: '30px 0', color: '#d1d5db', fontSize: '0.85rem' }}>
                      <div style={{ fontSize: '2rem', marginBottom: 6 }}>📭</div>Chưa có lượt mở bàn trong 6 tiếng qua
                    </div>
                  ) : tableOpenLog.map((log, i) => {
                    const t = new Date(log.opened_at);
                    const timeStr = t.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
                    const dateStr = t.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
                    const isLatest = i === 0;
                    return (
                      <div key={log.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 10px', marginBottom: 6, background: isLatest ? '#eff6ff' : 'white', border: `1px solid ${isLatest ? '#bfdbfe' : '#f3f4f6'}`, borderRadius: 10 }}>
                        <div style={{ fontSize: '1.1rem' }}>{isLatest ? '🟢' : '👤'}</div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: '0.85rem', fontWeight: 700, color: '#111827' }}>{log.staff_name ? `NV: ${log.staff_name}` : 'Không rõ'}</div>
                          <div style={{ fontSize: '0.7rem', color: '#9ca3af' }}>{timeStr} · {dateStr}</div>
                        </div>
                        {isLatest && <span style={{ fontSize: '0.58rem', fontWeight: 800, color: '#2563eb', background: '#dbeafe', borderRadius: 20, padding: '2px 8px', flexShrink: 0 }}>MỞ GẦN NHẤT</span>}
                      </div>
                    );
                  })
                ) : tableHistoryLoading ? (
                  <div style={{ textAlign: 'center', padding: '30px 0', color: '#9ca3af', fontSize: '0.85rem' }}>Đang tải...</div>
                ) : tableHistoryData.length === 0 ? (
                  <div style={{ textAlign: 'center', padding: '30px 0', color: '#d1d5db', fontSize: '0.85rem' }}>
                    <div style={{ fontSize: '2rem', marginBottom: 6 }}>📭</div>Không có lịch sử hoá đơn
                  </div>
                ) : tableHistoryData.filter(order => !order.historyExpiresAt || new Date(order.historyExpiresAt).getTime() > Date.now()).map(order => {
                  const isPaid = order.status === 'paid';
                    const tTime = new Date(order.paid_at || order.updated_at || order.created_at);
                  const timeStr = tTime.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
                  return (
                    <div key={order.id} style={{ borderBottom: '1px solid #f3f4f6', paddingBottom: 10, marginBottom: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                        <span style={{ fontSize: '0.68rem', color: '#9ca3af' }}>{timeStr}</span>
                        <span style={{ fontSize: '0.68rem', fontWeight: 600, color: '#6b7280' }}>•</span>
                        <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#374151' }}>{orderWhoLabel(order)}</span>
                        <span style={{ marginLeft: 'auto', fontSize: '0.62rem', fontWeight: 700, borderRadius: 100, padding: '2px 8px', background: isPaid ? '#dcfce7' : '#fee2e2', color: isPaid ? '#16a34a' : '#dc2626' }}>
                          {isPaid ? '✓ Đã TT' : '✗ Đã huỷ'}
                        </span>
                      </div>
                      {/* Ai thực hiện thao tác */}
                      {(isPaid ? order.paid_by_name : order.cancelled_by_name) && (
                        <div style={{ fontSize: '0.66rem', color: '#9ca3af', paddingLeft: 4, marginBottom: 4 }}>
                          {isPaid ? `💵 Thanh toán bởi ${order.paid_by_name}` : `🗑️ Huỷ bởi ${order.cancelled_by_name}`}
                        </div>
                      )}
                      {(order.order_items || []).map(item => {
                        const optionText = (item.item_options || []).map(o => o.choice).join(' · ') || item.note || '';
                        return (
                          <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: '0.75rem', color: '#6b7280', paddingLeft: 4, marginBottom: 3 }}>
                            <span style={{ flex: 1, minWidth: 0 }}>
                              <span style={{ fontWeight: 600, color: '#374151' }}>{item.quantity}x</span> {item.menu_item?.name || item.item_name || 'Món đã xoá'}
                              {item.is_gift && <span style={{ fontSize: '0.6rem', background: '#dcfce7', color: '#15803d', borderRadius: 4, padding: '0 4px', fontWeight: 700, marginLeft: 4 }}>🎁</span>}
                              {item.added_by_name && <span style={{ fontSize: '0.6rem', background: '#eff6ff', color: '#2563eb', borderRadius: 4, padding: '0 5px', fontWeight: 700, marginLeft: 4 }}>👤 NV: {item.added_by_name}</span>}
                              {optionText && <span style={{ display: 'block', fontSize: '0.68rem', color: '#f59e0b' }}>{optionText}</span>}
                            </span>
                            <span style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{(item.unit_price * item.quantity).toLocaleString('vi-VN')}đ</span>
                          </div>
                        );
                      })}
                      <div style={{ fontSize: '0.66rem', color: '#9ca3af', paddingLeft: 4, marginTop: 1 }}>{(order.order_items || []).length} món</div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6, paddingTop: 4, borderTop: '1px dashed #f3f4f6' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: '0.72rem', color: '#9ca3af' }}>Tổng</span>
                          <span style={{ fontSize: '0.82rem', fontWeight: 800, color: isPaid ? '#16a34a' : '#dc2626' }}>{sumOrderItems([order]).toLocaleString('vi-VN')}đ</span>
                        </div>
                        <button
                          onClick={async (e) => {
                            e.stopPropagation();
                            const btn = e.currentTarget;
                            const orig = btn.textContent;
                            btn.textContent = '⏳'; btn.disabled = true;
                            const { success, error } = await reprintHistory(order);
                            if (!success) Swal.fire('Chưa in được', error || 'Vui lòng thử lại.', 'error');
                            btn.textContent = success ? '✓ Gửii' : '✗ Lỗi';
                            setTimeout(() => { if (btn) { btn.textContent = orig; btn.disabled = false; } }, 2000);
                          }}
                          style={{ background: '#f0f9ff', border: '1px solid #bae6fd', borderRadius: 8, color: '#0284c7', fontSize: '0.7rem', fontWeight: 700, padding: '4px 10px', cursor: 'pointer' }}>
                          🖨️ In lại
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )
      }

      <div style={{ display: 'none' }}>
        <div ref={historyPrintRef} style={{ padding: 16, fontFamily: 'Arial, sans-serif', color: '#000' }}>
          {historyPrintBill && <>
            <h3>Hoá đơn Bàn {historyPrintBill.table_number}</h3>
            <p>{historyPrintBill.bill_code || historyPrintBill.id}</p>
            <p>{new Date(historyPrintBill.paid_at).toLocaleString('vi-VN')}</p>
            <p>{historyPrintBill.payment_method === 'cash' ? 'Tiền mặt' : 'Chuyển khoản'} · {historyPrintBill.paid_by_name || ''}</p>
            {(historyPrintBill.order_items || []).map(item => <div key={item.id} style={{ marginBottom: 8 }}>
              <div>{item.quantity}x {item.menu_item?.name || item.item_name || 'Món'}</div>
              <div>{(item.item_options || []).map(o => o.choice).join(' · ')} {item.note || ''}</div>
              <div>{formatPrice(item.unit_price * item.quantity)}</div>
            </div>)}
            <strong>Tổng: {formatPrice(historyPrintBill.total_amount)}</strong>
          </>}
        </div>
      </div>
      {/* ─── Tab "Tắt / bật món" ngay trên tab Quà hôm nay (chỉ hiện khi đang xem lưới bàn) ─── */}
      {!selectedTable && (
        <button
          onClick={() => setShowDishToggle(true)}
          title="Tắt / bật món nhanh"
          aria-label="Tắt / bật món nhanh"
          style={{
            position: 'fixed', right: 0, top: 'calc(46% - 46px)', transform: 'translateY(-50%)',
            zIndex: 55, width: 10, height: 40,
            border: 'none', borderRadius: '6px 0 0 6px',
            background: 'linear-gradient(135deg,#ef4444,#b91c1c)', color: 'white',
            cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 0, fontSize: '0.7rem', fontWeight: 800, lineHeight: 1,
            boxShadow: '-2px 2px 8px rgba(220,38,38,0.32)',
          }}
        >
          ‹
        </button>
      )}
      {showDishToggle && <DishQuickToggle onClose={() => setShowDishToggle(false)} onSaved={refreshMenuAfterToggle} />}

      {/* ─── Tab "Quà hôm nay" ở mép phải màn hình bàn (chỉ hiện khi đang xem lưới bàn) ─── */}
      {!selectedTable && (
        <button
          onClick={() => { setShowGiftsToday(true); setGiftPending({}); setGiftOffOpen(false); setGiftSearch(''); fetchGiftsToday(); }}
          title="Quà hôm nay & bật/tắt món tặng (admin)"
          style={{
            position: 'fixed', right: 0, top: '46%', transform: 'translateY(-50%)',
            zIndex: 55, width: 10, height: 40,
            border: 'none', borderRadius: '6px 0 0 6px',
            background: 'linear-gradient(135deg,#db2777,#9d174d)', color: 'white',
            cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 0, fontSize: '0.7rem', fontWeight: 800, lineHeight: 1,
            boxShadow: '-2px 2px 8px rgba(219,39,119,0.32)',
          }}
        >
          ‹
        </button>
      )}

      {/* ─── Tab nhỏ "Đánh giá" (★) ngay dưới tab Quà hôm nay — admin và quản lý, chỉ khi xem lưới bàn ─── */}
      {!selectedTable && canSeeReviews(currentStaff?.role) && (
        <button
          onClick={() => setShowReviews(true)}
          title="Đánh giá khách hàng"
          aria-label="Đánh giá khách hàng"
          style={{
            position: 'fixed', right: 0, top: 'calc(46% + 46px)', transform: 'translateY(-50%)',
            zIndex: 55, width: 12, height: 40,
            border: 'none', borderRadius: '6px 0 0 6px',
            background: 'linear-gradient(135deg,#f59e0b,#b45309)', color: 'white',
            cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 0, fontSize: '0.55rem', fontWeight: 800, lineHeight: 1,
            boxShadow: '-2px 2px 8px rgba(217,119,6,0.32)',
          }}
        >
          ★
        </button>
      )}
      {showReviews && (
        <div onClick={() => setShowReviews(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 99998, background: 'rgba(15,23,42,0.45)' }}>
          <div onClick={e => e.stopPropagation()}
            style={{
              position: 'absolute', top: 0, bottom: 0, right: 0,
              width: 'min(92%, 420px)', background: 'white',
              boxShadow: '-8px 0 30px rgba(0,0,0,0.2)', display: 'flex', flexDirection: 'column',
              borderRadius: '16px 0 0 16px', overflow: 'hidden',
            }}>
            <ReviewsPanel embedded onClose={() => setShowReviews(false)} />
          </div>
        </div>
      )}

      {/* Drawer "Quà hôm nay": đã tặng hôm nay + món tặng bật/tắt */}
      {showGiftsToday && (
        <div onClick={() => setShowGiftsToday(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 99998, background: 'rgba(15,23,42,0.45)' }}>
          <div onClick={e => e.stopPropagation()}
            style={{
              position: 'absolute', top: 0, bottom: 0, right: 0,
              width: 'min(85%, 340px)', background: 'white',
              boxShadow: '-8px 0 30px rgba(0,0,0,0.2)', display: 'flex', flexDirection: 'column',
              borderRadius: '16px 0 0 16px', overflow: 'hidden',
            }}>
            <div style={{ padding: 'calc(12px + env(safe-area-inset-top)) 14px 12px', background: '#fdf2f8', borderBottom: '1px solid #fbcfe8', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontWeight: 800, color: '#9d174d', fontSize: '1rem' }}>🎁 Quà hôm nay</span>
              {(() => {
                const nPending = Object.keys(giftPending).length;
                return (
                  <button
                    onClick={saveGiftChanges}
                    disabled={nPending === 0 || giftSaving}
                    style={{
                      marginLeft: 'auto', border: 'none', borderRadius: 8, padding: '6px 12px',
                      cursor: nPending === 0 ? 'default' : 'pointer', fontSize: '0.78rem', fontWeight: 800,
                      background: nPending === 0 ? '#e5e7eb' : 'linear-gradient(135deg,#16a34a,#15803d)',
                      color: nPending === 0 ? '#9ca3af' : 'white',
                      boxShadow: nPending === 0 ? 'none' : '0 3px 10px rgba(22,163,74,0.35)',
                    }}
                  >
                    {giftSaving ? 'Đang lưu…' : nPending > 0 ? `💾 Lưu (${nPending})` : '💾 Lưu'}
                  </button>
                );
              })()}
              <button onClick={() => setShowGiftsToday(false)} style={{ background: 'none', border: 'none', color: '#6b7280', cursor: 'pointer', fontSize: '1.1rem', lineHeight: 1 }}>✕</button>
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: '12px 14px calc(14px + env(safe-area-inset-bottom))' }}>
              {giftsTodayLoading && !giftsTodayData ? (
                <div style={{ textAlign: 'center', color: '#9ca3af', padding: 20 }}>Đang tải…</div>
              ) : (
                <>
                  <div style={{ fontWeight: 800, fontSize: '0.85rem', color: '#0f172a', marginBottom: 8 }}>
                    🎉 Đã tặng hôm nay
                    {giftsTodayData?.given?.length > 0 && <span style={{ color: '#db2777' }}> ({giftsTodayData.given.reduce((s, g) => s + g.qty, 0)} phần)</span>}
                  </div>
                  {(!giftsTodayData?.given || giftsTodayData.given.length === 0) ? (
                    <div style={{ fontSize: '0.82rem', color: '#9ca3af', background: '#f8fafc', borderRadius: 10, padding: '10px 12px', marginBottom: 16 }}>Hôm nay chưa tặng món nào.</div>
                  ) : (
                    <div style={{ marginBottom: 16 }}>
                      {giftsTodayData.given.map(g => (
                        <div key={g.name} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 10px', border: '1px solid #f3e8ff', background: '#faf5ff', borderRadius: 10, marginBottom: 6 }}>
                          <span style={{ fontSize: '0.86rem', fontWeight: 600, color: '#374151' }}>{g.name}</span>
                          <span style={{ fontSize: '0.86rem', fontWeight: 800, color: '#9d174d' }}>×{g.qty}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div style={{ fontWeight: 800, fontSize: '0.85rem', color: '#0f172a', marginBottom: 4 }}>🎁 Món tặng (bấm để bật/tắt)</div>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginBottom: 8, lineHeight: 1.5 }}>
                    Bật/tắt <b>ngay tại đây</b> việc cho khách chọn món làm quà — <b>KHÔNG tắt món ăn</b>.
                    Gạt xong bấm <b>Lưu</b>. Món đang bật ở trên, món chưa bật gom dưới cùng.
                  </div>
                  {(!giftsTodayData?.items || giftsTodayData.items.length === 0) ? (
                    <div style={{ fontSize: '0.82rem', color: '#9ca3af' }}>Chưa tải được danh sách món.</div>
                  ) : (() => {
                    const Row = (it) => {
                      const changed = Object.prototype.hasOwnProperty.call(giftPending, it.id);
                      return (
                        <div key={it.id} onClick={() => stageGiftToggle(it.id, !it.on)}
                          style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 10px', border: `1.5px solid ${changed ? '#fdba74' : it.on ? '#bbf7d0' : '#e5e7eb'}`, background: it.on ? '#f0fdf4' : '#f9fafb', borderRadius: 10, marginBottom: 7, cursor: 'pointer' }}>
                          <div style={{ position: 'relative', width: 40, height: 22, background: it.on ? '#16a34a' : '#d1d5db', borderRadius: 11, flexShrink: 0, transition: 'background .2s' }}>
                            <div style={{ position: 'absolute', top: 2, left: it.on ? 20 : 2, width: 18, height: 18, background: 'white', borderRadius: '50%', transition: 'left .2s' }} />
                          </div>
                          <span style={{ flex: 1, minWidth: 0, fontSize: '0.86rem', fontWeight: 600, color: it.on ? '#15803d' : '#374151' }}>
                            {it.name}
                            {it.dishOff && <span style={{ display: 'block', fontSize: '0.68rem', fontWeight: 600, color: '#f59e0b' }}>⚠️ món đang tắt trên menu</span>}
                          </span>
                          {changed && <span style={{ fontSize: '0.6rem', fontWeight: 800, color: '#ea580c', background: '#ffedd5', borderRadius: 6, padding: '1px 5px', flexShrink: 0 }}>chưa lưu</span>}
                          <span style={{ fontSize: '0.72rem', fontWeight: 800, color: it.on ? '#16a34a' : '#9ca3af', flexShrink: 0 }}>{it.on ? 'BẬT' : 'TẮT'}</span>
                        </div>
                      );
                    };
                    const items = giftsTodayData.items;
                    const gOn = items.filter(i => i.grp === 'on');
                    const gOnOff = items.filter(i => i.grp === 'onOff');
                    const nOff = items.filter(i => i.grp === 'off').length;
                    const q = removeVietnameseTones((giftSearch || '').trim().toLowerCase());
                    const gOff = items.filter(i => i.grp === 'off'
                      && (!q || removeVietnameseTones((i.name || '').toLowerCase()).includes(q)));
                    return (
                      <>
                        {gOn.length === 0
                          ? <div style={{ fontSize: '0.82rem', color: '#9ca3af', marginBottom: 10 }}>Chưa bật món tặng nào.</div>
                          : gOn.map(Row)}

                        {gOnOff.length > 0 && (
                          <>
                            <div style={{ fontWeight: 700, fontSize: '0.76rem', color: '#b45309', margin: '12px 0 6px' }}>⚠️ Đang là quà nhưng món tắt trên menu ({gOnOff.length})</div>
                            {gOnOff.map(Row)}
                          </>
                        )}

                        <button onClick={() => setGiftOffOpen(o => !o)}
                          style={{ width: '100%', marginTop: 12, display: 'flex', alignItems: 'center', gap: 6, background: '#f8fafc', border: '1px solid #e5e7eb', borderRadius: 10, padding: '11px 12px', cursor: 'pointer', fontWeight: 800, fontSize: '0.82rem', color: '#475569' }}>
                          <span style={{ display: 'inline-block', transform: giftOffOpen ? 'rotate(90deg)' : 'none', transition: 'transform .2s' }}>›</span>
                          Chưa là món tặng ({nOff}) — bấm để bật thêm
                        </button>
                        {giftOffOpen && (
                          <div style={{ marginTop: 8 }}>
                            <input value={giftSearch} onChange={e => setGiftSearch(e.target.value)} placeholder="Tìm món…"
                              style={{ width: '100%', padding: '8px 11px', border: '1.5px solid #e5e7eb', borderRadius: 10, fontSize: '0.86rem', marginBottom: 8, boxSizing: 'border-box' }} />
                            {gOff.length === 0
                              ? <div style={{ fontSize: '0.82rem', color: '#9ca3af' }}>Không có món khớp.</div>
                              : gOff.map(Row)}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ─── Chi tiết lượt quay vòng xoay của bàn (chờ Quan tâm / lỗi) ─── */}
      {
        luckyModal && (() => {
          const spins = (luckySpins || []).filter(s => (s.hostTableId || s.tableId) === luckyModal.hostTableId);
          const stateLabel = {
            error: { text: '⚠️ Đã Quan tâm Zalo nhưng quà CHƯA vào bill (nghi lỗi hệ thống)', color: '#dc2626', bg: '#fef2f2', bd: '#fecaca' },
            need_phone: { text: '⏳ Đang tự duyệt quà sau khi khách mở Zalo', color: '#1d4ed8', bg: '#eff6ff', bd: '#bfdbfe' },
            auto_pending: { text: '⚠️ Đã tự duyệt — đang hoàn tất quà vào bill', color: '#c2410c', bg: '#fff7ed', bd: '#fed7aa' },
            choose_gift: { text: '🎁 Đã tự duyệt — chờ khách chọn món/nước quà', color: '#1d4ed8', bg: '#eff6ff', bd: '#bfdbfe' },
            auto_approved: { text: '✅ Đã tự duyệt — quà đã vào bill', color: '#15803d', bg: '#f0fdf4', bd: '#bbf7d0' },
            waiting: { text: '⏳ Đang chờ khách Quan tâm Zalo', color: '#b45309', bg: '#fffbeb', bd: '#fde68a' },
            blocked: { text: '⛔ Lượt quay bị chặn', color: '#6b7280', bg: '#f3f4f6', bd: '#e5e7eb' },
          };
          return (
            <div
              onClick={() => !luckyGrantBusy && setLuckyModal(null)}
              style={{ position: 'fixed', inset: 0, zIndex: 999999, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(15,23,42,0.6)', backdropFilter: 'blur(3px)', padding: 16 }}
            >
              <div onClick={e => e.stopPropagation()} style={{ background: 'white', borderRadius: 16, width: '100%', maxWidth: 420, padding: 20, boxShadow: '0 25px 50px -12px rgba(0,0,0,0.5)', maxHeight: '85vh', overflowY: 'auto' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                  <div style={{ fontWeight: 800, fontSize: '1.05rem', color: '#a21caf' }}>🎰 Vòng xoay — Bàn {luckyModal.tableNumber}</div>
                  <button onClick={() => setLuckyModal(null)} disabled={!!luckyGrantBusy} style={{ background: 'none', border: 'none', fontSize: '1.2rem', cursor: 'pointer', color: '#94a3b8' }}>✕</button>
                </div>
                <div style={{ fontSize: '0.82rem', color: '#64748b', marginBottom: 14 }}>
                  Khách mở Zalo sẽ được tự duyệt, không cần gửi SĐT. Mức giảm được ghi vào bill; món/nước đã chọn được gửi đến máy in theo nhóm món.
                </div>
                {spins.length === 0 ? (
                  <div style={{ padding: 20, textAlign: 'center', color: '#16a34a', fontWeight: 700 }}>✅ Đã xử lý xong, không còn lượt nào chờ.</div>
                ) : spins.map(s => {
                  const st = stateLabel[s.adminState] || stateLabel.waiting;
                  return (
                    <div key={s.id} style={{ border: `1px solid ${st.bd}`, background: st.bg, borderRadius: 12, padding: 13, marginBottom: 10 }}>
                      <div style={{ fontWeight: 800, color: '#0f172a', fontSize: '0.95rem', marginBottom: 3 }}>🎁 {s.prizeLabel || s.prizeType}</div>
                      <div style={{ fontSize: '0.84rem', color: '#334155', lineHeight: 1.7 }}>
                        <div>Khách: <b>{s.customerName || '—'}</b></div>
                        <div>SĐT: <b>{s.customerPhone || '—'}</b></div>
                      </div>
                      <div style={{ marginTop: 7, fontSize: '0.8rem', fontWeight: 700, color: st.color }}>{st.text}</div>
                      {s.autoApprovedAt && <div style={{ marginTop: 6, fontSize: '0.82rem', lineHeight: 1.6 }}>
                        {s.prizeType === 'percent' && <div>Giảm <b>{s.prizeValue}%</b> theo tổng bill.</div>}
                        {['percent', 'amount'].includes(s.prizeType) && s.appliedItemId && <div>Đã trừ: <b>{Number(s.discountAmount).toLocaleString('vi-VN')}đ</b></div>}
                        {s.voucherCode && <div>Voucher lần sau: <b>{s.voucherCode}</b> {s.voucherSent ? '(đã nhắn Zalo)' : '(chưa nhắn được Zalo)'} — không trừ bill hôm nay.</div>}
                        {s.giftName && <div>Quà trên bill: <b>{s.quantity} × {s.giftName}</b>{s.itemOptions?.length > 0 && ` (${s.itemOptions.map(o => o.choice).join(', ')})`}</div>}
                        {s.printStatus && <div style={{ color: ['failed', 'missing', 'cancelled'].includes(s.printStatus) ? '#dc2626' : '#475569' }}>
                          Phiếu {s.prizeType === 'gift_drink' ? 'nước' : 'món'}: {s.printStatus === 'done' ? 'Máy in báo hoàn tất' : s.printStatus === 'failed' ? 'In lỗi — kiểm tra máy in' : s.printStatus === 'missing' ? 'Chưa tạo được lệnh in, hệ thống sẽ thử lại' : s.printStatus === 'cancelled' ? 'Lệnh in đã bị huỷ' : 'Đã gửi lệnh, đang chờ máy in'}
                        </div>}
                        {s.deliveryError && <div style={{ color: '#dc2626' }}>{s.deliveryError}</div>}
                      </div>}
                      {s.adminState === 'blocked' && s.blockReason && (
                        <div style={{ marginTop: 3, fontSize: '0.78rem', color: '#6b7280' }}>Lý do: {s.blockReason}</div>
                      )}
                      {['gift_drink', 'gift_dish', 'gift'].includes(s.prizeType) && !s.giftChosen && (
                        <div style={{ marginTop: 6, fontSize: '0.78rem', color: '#b45309', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '6px 8px' }}>
                          Khách chưa chọn món/nước quà — cần khách chọn ở màn hình vòng xoay trước khi cấp tay.
                        </div>
                      )}
                      {s.adminState !== 'auto_approved' && <button
                        onClick={() => grantLuckyGift(s.id)}
                        disabled={!!luckyGrantBusy || (['gift_drink', 'gift_dish', 'gift'].includes(s.prizeType) && !s.giftChosen)}
                        style={{
                          marginTop: 10, width: '100%', padding: '10px', borderRadius: 10, border: 'none', fontWeight: 800, cursor: 'pointer',
                          background: (['gift_drink', 'gift_dish', 'gift'].includes(s.prizeType) && !s.giftChosen) ? '#e5e7eb' : '#16a34a',
                          color: (['gift_drink', 'gift_dish', 'gift'].includes(s.prizeType) && !s.giftChosen) ? '#9ca3af' : 'white',
                        }}
                      >
                        {luckyGrantBusy === s.id ? 'Đang cấp...' : '🎁 Tặng quà thủ công (ghi vào bill)'}
                      </button>}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })()
      }

      {/* ─── Duyệt ưu đãi đánh giá Google Maps ─── */}
      {
        reviewModal && (
          <div
            onClick={() => !reviewBusy && setReviewModal(null)}
            style={{ position: 'fixed', inset: 0, zIndex: 999999, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(15,23,42,0.6)', backdropFilter: 'blur(3px)', padding: 16 }}
          >
            <div onClick={e => e.stopPropagation()} style={{ background: 'white', borderRadius: 16, width: '100%', maxWidth: 400, padding: 20, boxShadow: '0 25px 50px -12px rgba(0,0,0,0.5)' }}>
              <div style={{ fontWeight: 800, fontSize: '1.05rem', color: getChannel(reviewModal.channel).colorDark, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{
                  background: getChannel(reviewModal.channel).color, color: 'white',
                  borderRadius: 8, width: 28, height: 28,
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.95rem',
                }}>{getChannel(reviewModal.channel).icon}</span>
                {getChannel(reviewModal.channel).name}
              </div>
              <div style={{ fontSize: '0.82rem', color: '#64748b', marginBottom: 14 }}>
                Nhìn màn hình điện thoại của khách để xác nhận, rồi bấm Duyệt.
              </div>

              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, padding: '11px 13px', fontSize: '0.86rem', color: '#334155', lineHeight: 1.75, marginBottom: 14 }}>
                <div>Khách: <b>{reviewModal.customer_name || '—'}</b></div>
                <div>SĐT: <b>{reviewModal.customer_phone || '—'}</b></div>
                <div>
                  Bàn: <b>B{tables.find(t => t.id === reviewModal.host_table_id)?.table_number ?? '?'}</b>
                </div>
                <div style={{ borderTop: '1px dashed #cbd5e1', marginTop: 8, paddingTop: 8 }}>
                  Tổng bill bàn:{' '}
                  <b>{reviewPreview ? `${reviewPreview.total.toLocaleString('vi-VN')}đ` : 'đang tính...'}</b>
                </div>
                <div style={{ color: '#047857' }}>
                  Sẽ giảm{' '}
                  <b style={{ fontSize: '1.05rem' }}>
                    {reviewPreview ? `${reviewPreview.discount.toLocaleString('vi-VN')}đ` : '...'}
                  </b>
                  {reviewPreview ? ` (${reviewPreview.percent}%)` : ''}
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  onClick={() => rejectReviewReward(reviewModal)}
                  disabled={reviewBusy}
                  style={{ flex: 1, padding: '11px 12px', background: '#fff7f7', color: '#dc2626', border: '1.5px solid #fecaca', borderRadius: 10, fontWeight: 700, fontSize: '0.88rem', cursor: 'pointer', opacity: reviewBusy ? 0.6 : 1 }}
                >
                  Từ chối
                </button>
                <button
                  onClick={() => approveReviewReward(reviewModal)}
                  disabled={reviewBusy || !reviewPreview || reviewPreview.discount <= 0}
                  style={{ flex: 1.4, padding: '11px 12px', background: getChannel(reviewModal.channel).color, color: 'white', border: 'none', borderRadius: 10, fontWeight: 800, fontSize: '0.88rem', cursor: 'pointer', opacity: (reviewBusy || !reviewPreview || reviewPreview.discount <= 0) ? 0.6 : 1 }}
                >
                  {reviewBusy ? 'Đang xử lý...' : '✅ Duyệt & trừ tiền'}
                </button>
              </div>

              <button
                onClick={() => setReviewModal(null)}
                disabled={reviewBusy}
                style={{ width: '100%', marginTop: 8, padding: '8px', background: 'transparent', border: 'none', color: '#64748b', fontSize: '0.82rem', fontWeight: 600, cursor: 'pointer' }}
              >
                Để sau
              </button>
            </div>
          </div>
        )
      }

      {/* ─── Print Toast ─── */}
      {
        printToast && (
          <div style={{
            position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
            zIndex: 9999, padding: '10px 20px', borderRadius: 100, fontWeight: 700,
            fontSize: '0.9rem', whiteSpace: 'nowrap', boxShadow: '0 4px 16px rgba(0,0,0,0.15)',
            background: printToast === 'ok' ? '#15803d' : printToast === 'err' ? '#dc2626' : '#2563eb',
            color: 'white', display: 'flex', alignItems: 'center', gap: 8,
          }}>
            {printToast === 'sending' && '🖨️ Đang gửi lệnh in...'}
            {printToast === 'ok' && '✅ Đã gửi lệnh in thành công!'}
            {printToast === 'err' && '❌ Lỗi gửi lệnh in!'}
          </div>
        )
      }
      {/* Đóng bàn bắt buộc có ảnh: màn hình CK trên ĐT khách / tiền mặt khách đưa → Sổ thu chi. */}
      {payProof && (() => {
        const { paymentMethod, snapshot, given, table } = payProof;
        const money = n => `${Number(n).toLocaleString('vi-VN')}đ`;
        const cash = paymentMethod === 'cash';
        const subtitle = `Bàn B${table.table_number} · ${money(snapshot.total)}`
          + (cash && given ? ` · khách đưa ${money(given)} · thối ${money(Math.max(0, given - snapshot.total))}` : '')
          + ' · chụp xong mới đóng bàn';
        return <PaymentProof
          title={cash ? 'Chụp tiền khách đưa' : 'Chụp màn hình CK trên điện thoại khách'}
          subtitle={subtitle}
          saving={!!payProof.saving}
          onPhoto={blob => settleTable(payProof, { blob })}
          onSkip={reason => settleTable(payProof, { skipReason: reason })}
          onBack={() => setPayProof(null)}
        />;
      })()}
    </div >
  );
}
