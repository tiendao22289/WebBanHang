import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStatusAdmin } from '@/lib/statusAuth';

export const dynamic = 'force-dynamic';

const VAT_RATE = 0.08;
const ORDERS_PAGE_SIZE = 1000;

// =============================================================================
// MÚI GIỜ VIỆT NAM (UTC+7)
//
// Server (Vercel) chạy UTC, nên KHÔNG được dùng startOfDay/format của date-fns
// — chúng tính theo timezone của tiến trình. Nếu dùng, khung "Hôm nay" sẽ thành
// 07:00 hôm qua → 07:00 hôm nay theo giờ VN, kéo bill của ngày hôm trước vào.
// Mọi mốc ngày ở đây đều quy đổi tường minh sang giờ VN.
//
// Quy ước: "dayKey" là chuỗi 'YYYY-MM-DD' của ngày theo lịch Việt Nam.
// =============================================================================
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

function vnDayKey(date = new Date()) {
  return new Date(date.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function shiftDayKey(dayKey, days) {
  const d = new Date(`${dayKey}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Mốc UTC thật ứng với 00:00:00.000 và 23:59:59.999 giờ VN của ngày đó
function vnStartOfDay(dayKey) {
  return new Date(`${dayKey}T00:00:00.000+07:00`);
}

function vnEndOfDay(dayKey) {
  return new Date(`${dayKey}T23:59:59.999+07:00`);
}

function vnStartOfMonth(dayKey) {
  return `${dayKey.slice(0, 7)}-01`;
}

function vnEndOfMonth(dayKey) {
  const [year, month] = dayKey.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${dayKey.slice(0, 7)}-${String(lastDay).padStart(2, '0')}`;
}

function vnStartOfQuarter(dayKey) {
  const [year, month] = dayKey.split('-').map(Number);
  const first = Math.floor((month - 1) / 3) * 3 + 1;
  return `${year}-${String(first).padStart(2, '0')}-01`;
}

function vnEndOfQuarter(dayKey) {
  const [year, month] = dayKey.split('-').map(Number);
  const last = Math.floor((month - 1) / 3) * 3 + 3;
  return vnEndOfMonth(`${year}-${String(last).padStart(2, '0')}-01`);
}

function formatDateInput(dayKey) {
  const [year, month, day] = dayKey.split('-');
  return `${day}/${month}/${year}`;
}

function parseDateInput(value) {
  const [day, month, year] = String(value).split('/').map(Number);
  if (!day || !month || !year) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function getSupabaseClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error('Missing Supabase configuration');
  }

  return createClient(supabaseUrl, supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

async function fetchAllOrdersInRange(supabase, startDate, endDate) {
  const allOrders = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('orders')
      .select(`
        id, created_at, total_amount, payment_method, status, customer_phone,
        order_items (
          quantity, unit_price, menu_item_id, item_name,
          menu_item:menu_items(name, category:categories(name))
        )
      `)
      .gte('created_at', startDate.toISOString())
      .lte('created_at', endDate.toISOString())
      .or('is_hidden_from_stats.is.null,is_hidden_from_stats.eq.false')
      .order('created_at', { ascending: true })
      .range(from, from + ORDERS_PAGE_SIZE - 1);

    if (error) throw error;
    if (!data || data.length === 0) break;

    allOrders.push(...data);

    if (data.length < ORDERS_PAGE_SIZE) break;
    from += ORDERS_PAGE_SIZE;
  }

  return allOrders;
}

function buildStats(ordersData) {
  // Bill "Gọi nhân viên" (BAO_BEP, 0đ) được thanh toán cùng bàn nhưng không phải bill bán.
  const validOrders = ordersData.filter(o =>
    o.customer_phone !== 'BAO_BEP' &&
    (o.status === 'completed' || o.status === 'paid') &&
    (o.payment_method === 'cash' || o.payment_method === 'transfer')
  );

  let cashRevenue = 0;
  let transferRevenue = 0;

  validOrders.forEach(o => {
    const amount = o.total_amount || 0;
    if (o.payment_method === 'cash') cashRevenue += amount;
    if (o.payment_method === 'transfer') transferRevenue += amount;
  });

  const totalRevenue = cashRevenue + transferRevenue;
  const netRevenue = Math.round(totalRevenue / (1 + VAT_RATE));
  const vatAmount = totalRevenue - netRevenue;
  const totalOrders = validOrders.length;
  // Dòng giảm giá (menu_item_id null + giá âm) không phải món ăn → bỏ khỏi thống kê món
  const isDiscountLine = (i) => i.menu_item_id == null && (Number(i.unit_price) || 0) < 0;

  // Gộp filter vào thẳng reduce — tránh cấp phát 1 mảng tạm cho MỖI đơn
  // (bảng orders đang ~9.7k dòng, chạy full khi xem thống kê theo tháng)
  const totalItemsSold = validOrders.reduce((sum, o) =>
    sum + (o.order_items?.reduce((subSum, item) => isDiscountLine(item) ? subSum : subSum + item.quantity, 0) || 0), 0
  );
  const avgOrderValue = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;

  const itemMap = {};
  validOrders.forEach(order => {
    order.order_items?.forEach(oi => {
      if (isDiscountLine(oi)) return;
      const name = oi.menu_item?.name || 'Deleted item';
      if (!itemMap[name]) itemMap[name] = { name, quantity: 0, revenue: 0, price: oi.unit_price };
      itemMap[name].quantity += oi.quantity;
      itemMap[name].revenue += oi.unit_price * oi.quantity;
    });
  });

  const allRawItems = Object.values(itemMap).sort((a, b) => b.quantity - a.quantity);
  const topItems = allRawItems.slice(0, 8);

  const revenueMap = {};
  validOrders.forEach(order => {
    const key = vnDayKey(new Date(order.created_at)); // gom nhóm theo ngày VN
    if (revenueMap[key] === undefined) {
      const [, month, day] = key.split('-');
      revenueMap[key] = {
        date: `${day}/${month}`,
        sortKey: key,
        revenue: 0,
      };
    }
    revenueMap[key].revenue += order.total_amount || 0;
  });

  const revenueByDay = Object.values(revenueMap)
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey))
    .map(({ date, revenue }) => ({ date, revenue }));

  const catMap = {};
  validOrders.forEach(order => {
    order.order_items?.forEach(oi => {
      const catName = oi.menu_item?.category?.name || 'Other';
      if (!catMap[catName]) catMap[catName] = 0;
      catMap[catName] += oi.unit_price * oi.quantity;
    });
  });
  const categoryBreakdown = Object.entries(catMap).map(([name, value]) => ({ name, value }));

  const paymentBreakdown = [
    { name: 'Transfer', value: transferRevenue },
    { name: 'Cash', value: cashRevenue },
  ].filter(item => item.value > 0);

  return {
    totalRevenue,
    netRevenue,
    vatAmount,
    cashRevenue,
    transferRevenue,
    totalOrders,
    totalItemsSold,
    avgOrderValue,
    revenueByDay,
    topItems,
    categoryBreakdown,
    paymentBreakdown,
    allRawItems,
    validOrders,
  };
}

// Gắn trạng thái hóa đơn điện tử cho từng bill: einvoiceStatus (issued|failed|submitted|queued|null)
// và einvoiceNo (số hiệu đầy đủ "2C26TSE-100185"). Trạng thái lấy từ einvoice_jobs (luôn có nếu đã
// áp einvoice_sepay.sql); số hiệu lấy từ cột orders.einvoice_no, chưa áp migration thì tạm lấy số trần
// trong job. Thiếu bảng/cột đều bỏ qua êm, không làm hỏng trang Thống kê.
async function attachEinvoice(supabase, validOrders) {
  const ids = (validOrders || []).map(o => o.id);
  if (ids.length === 0) return;
  const { data: jobs, error: je } = await supabase.from('einvoice_jobs')
    .select('order_id, status, invoice_no, pdf_url').in('order_id', ids);
  if (je) return; // chưa áp einvoice_sepay.sql → chưa có hóa đơn điện tử
  const byId = new Map((jobs || []).map(j => [j.order_id, j]));

  let noById = new Map();
  const { data: noRows, error: ne } = await supabase.from('orders').select('id, einvoice_no').in('id', ids);
  if (!ne) noById = new Map((noRows || []).filter(r => r.einvoice_no).map(r => [r.id, r.einvoice_no]));

  for (const o of validOrders) {
    const j = byId.get(o.id);
    o.einvoiceStatus = j?.status || null;
    // Ưu tiên số hiệu đầy đủ trên orders; chưa có cột thì tạm hiện số trần của hóa đơn đã xuất.
    o.einvoiceNo = noById.get(o.id) || (j?.status === 'issued' ? (j.invoice_no || null) : null);
    o.einvoicePdf = j?.pdf_url || null; // link PDF để bấm mã mở hóa đơn
  }
}

function resolveRange(period, customStart, customEnd) {
  const today = vnDayKey();

  switch (period) {
    case 'yesterday': {
      const yesterday = shiftDayKey(today, -1);
      return { startDate: vnStartOfDay(yesterday), endDate: vnEndOfDay(yesterday) };
    }
    case '7days':
      return { startDate: vnStartOfDay(shiftDayKey(today, -6)), endDate: vnEndOfDay(today) };
    case 'month':
      return { startDate: vnStartOfDay(vnStartOfMonth(today)), endDate: vnEndOfDay(vnEndOfMonth(today)) };
    case 'quarter':
      return { startDate: vnStartOfDay(vnStartOfQuarter(today)), endDate: vnEndOfDay(vnEndOfQuarter(today)) };
    case 'custom': {
      const start = parseDateInput(customStart);
      const end = parseDateInput(customEnd);
      if (!start || !end) {
        throw new Error('Vui lòng nhập ngày theo định dạng dd/mm/yyyy');
      }
      return { startDate: vnStartOfDay(start), endDate: vnEndOfDay(end) };
    }
    case 'today':
    default:
      return { startDate: vnStartOfDay(today), endDate: vnEndOfDay(today) };
  }
}

export async function GET(request) {
  // Doanh thu chỉ cho admin đã đăng nhập (trước đây ai biết đường dẫn cũng xem được).
  const authCode = await requireStatusAdmin(request).catch(() => 503);
  if (authCode !== 200) return NextResponse.json({ error: 'Chỉ admin được xem thống kê.' }, { status: authCode });
  try {
    const { searchParams } = new URL(request.url);
    const period = searchParams.get('period') || 'today';
    const customStart = searchParams.get('customStart') || formatDateInput(vnDayKey());
    const customEnd = searchParams.get('customEnd') || formatDateInput(vnDayKey());

    const { startDate, endDate } = resolveRange(period, customStart, customEnd);
    const supabase = getSupabaseClient();
    const ordersData = await fetchAllOrdersInRange(supabase, startDate, endDate);
    const stats = buildStats(ordersData);
    await attachEinvoice(supabase, stats.validOrders);

    return NextResponse.json({ stats });
  } catch (error) {
    console.error('[Admin Stats API] Error:', error);
    return NextResponse.json(
      { error: error?.message || 'Could not load stats' },
      { status: 500 }
    );
  }
}
