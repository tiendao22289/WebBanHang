// Xem PDF hóa đơn điện tử ngay trên trình duyệt thay vì tải về.
// Server nhà cung cấp (Mắt Bão) trả Content-Disposition: attachment → trình duyệt buộc tải.
// Route này đọc PDF từ pdf_url đã lưu (theo order_id, tránh SSRF) rồi trả lại với "inline"
// để mở thẳng trong tab. Chỉ admin đã đăng nhập mới xem được.
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireStatusAdmin } from '@/lib/statusAuth';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function statusDatabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function GET(request) {
  const authCode = await requireStatusAdmin(request).catch(() => 503);
  if (authCode !== 200) return NextResponse.json({ error: 'Chỉ admin được xem hóa đơn.' }, { status: authCode });

  const orderId = new URL(request.url).searchParams.get('order_id') || '';
  if (!UUID.test(orderId)) return NextResponse.json({ error: 'Thiếu mã đơn.' }, { status: 400 });

  const { data, error } = await statusDatabase().from('einvoice_jobs')
    .select('pdf_url, invoice_no').eq('order_id', orderId).maybeSingle();
  if (error || !data?.pdf_url) return NextResponse.json({ error: 'Chưa có PDF hóa đơn.' }, { status: 404 });

  // Chỉ nhận link https của nhà cung cấp (pdf_url do SePay trả về), tránh bị lợi dụng gọi URL nội bộ.
  let upstream;
  try { upstream = new URL(data.pdf_url); } catch { return NextResponse.json({ error: 'Link PDF không hợp lệ.' }, { status: 400 }); }
  if (upstream.protocol !== 'https:') return NextResponse.json({ error: 'Link PDF không hợp lệ.' }, { status: 400 });

  let res;
  try { res = await fetch(data.pdf_url, { redirect: 'follow', signal: AbortSignal.timeout(20000) }); }
  catch { return NextResponse.json({ error: 'Không tải được PDF từ nhà cung cấp.' }, { status: 502 }); }
  if (!res.ok) return NextResponse.json({ error: 'Không tải được PDF từ nhà cung cấp.' }, { status: 502 });

  const buf = await res.arrayBuffer();
  const safe = String(data.invoice_no || 'hoadon').replace(/[^\w.-]/g, '') || 'hoadon';
  return new NextResponse(buf, { status: 200, headers: {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${safe}.pdf"`,
    'Cache-Control': 'private, max-age=300',
  } });
}
