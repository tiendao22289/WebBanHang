// Cầu nối dữ liệu cho einvoiceRun: bọc client Supabase (service_role) thành đúng
// giao diện mà runEinvoiceOnce cần. Chỉ chạy server-side.
//
// Bill cần xuất hóa đơn = đúng những bill tính vào Thống kê (trạng thái paid/completed,
// tiền mặt/chuyển khoản, không ẩn, không phải BAO_BEP). Quota đã xoá các bill không
// được chọn nên chúng không lọt vào đây.

/** 'YYYY-MM-DD' theo giờ VN của một mốc thời gian. */
export function vnDate(ts) {
  return new Date(new Date(ts).getTime() + 7 * 3600000).toISOString().slice(0, 10);
}

const DUP = /duplicate|conflict|already exists|23505/i;

export function makeEinvoiceDb(db) {
  return {
    // Bill đủ điều kiện, chưa có job. startDate 'YYYY-MM-DD' (giờ VN) chặn xuất bill cũ.
    // paidBefore (ISO): chỉ lấy đơn đã thanh toán (paid_at) từ mốc này trở về trước —
    // tức đã trả tiền cách đây ≥ 5 phút, chừa đệm phòng khi bill vừa thanh toán còn bị sửa.
    // Null (đợt quét cuối ngày) → bỏ điều kiện này, quét hết đơn còn lại kể cả đơn chưa có paid_at.
    async listOrdersToQueue({ startDate, paidBefore = null } = {}) {
      let q = db.from('orders')
        .select('id, total_amount, payment_method, created_at, paid_at')
        .in('status', ['paid', 'completed'])
        .in('payment_method', ['cash', 'transfer'])
        .or('is_hidden_from_stats.is.null,is_hidden_from_stats.eq.false')
        .is('einvoice_no', null) // chưa xuất HĐĐT (bỏ qua đơn khách đã xuất trực tiếp lúc thanh toán)
        .neq('customer_phone', 'BAO_BEP')
        .order('created_at', { ascending: true })
        .limit(300);
      if (startDate) q = q.gte('created_at', `${startDate}T00:00:00+07:00`);
      if (paidBefore) q = q.not('paid_at', 'is', null).lte('paid_at', paidBefore);
      const { data: orders, error } = await q;
      if (error) throw new Error(`đọc orders lỗi: ${error.message}`);
      if (!orders || orders.length === 0) return [];

      const ids = orders.map((o) => o.id);
      const { data: jobs, error: je } = await db.from('einvoice_jobs').select('order_id').in('order_id', ids);
      if (je) throw new Error(`đọc einvoice_jobs lỗi: ${je.message}`);
      const has = new Set((jobs || []).map((j) => j.order_id));

      return orders
        .filter((o) => !has.has(o.id) && Math.round(Number(o.total_amount)) > 0)
        .map((o) => ({
          id: o.id,
          amount: Math.round(Number(o.total_amount)),
          payment_method: o.payment_method,
          business_date: vnDate(o.paid_at || o.created_at),
        }));
    },

    // Đợt chốt 2h sáng: dời đơn "sót" của ngày cũ (tạo TRƯỚC đầu ngày mới dayStartIso)
    // sang mốc đầu ngày mới newStamp — đặt created_at + paid_at = newStamp — để gộp vào
    // hóa đơn ngày mới (khách ngồi qua nửa đêm). Chỉ đơn đủ điều kiện xuất, chưa có job.
    // Đơn chưa thanh toán (status khác paid/completed) không bị đụng tới. Trả số đơn đã dời.
    async rolloverStragglers({ startDate, dayStartIso, newStamp }) {
      let q = db.from('orders')
        .select('id, total_amount')
        .in('status', ['paid', 'completed'])
        .in('payment_method', ['cash', 'transfer'])
        .or('is_hidden_from_stats.is.null,is_hidden_from_stats.eq.false')
        .is('einvoice_no', null) // đơn đã xuất HĐĐT (vd khách yêu cầu lúc 23:58) không dời sang ngày mới
        .neq('customer_phone', 'BAO_BEP')
        .lt('created_at', dayStartIso)
        .order('created_at', { ascending: true })
        .limit(500);
      if (startDate) q = q.gte('created_at', `${startDate}T00:00:00+07:00`);
      const { data: orders, error } = await q;
      if (error) throw new Error(`đọc orders (rollover) lỗi: ${error.message}`);
      if (!orders || orders.length === 0) return { moved: 0 };

      const ids = orders.map((o) => o.id);
      const { data: jobs, error: je } = await db.from('einvoice_jobs').select('order_id').in('order_id', ids);
      if (je) throw new Error(`đọc einvoice_jobs (rollover) lỗi: ${je.message}`);
      const has = new Set((jobs || []).map((j) => j.order_id));

      const targets = orders.filter((o) => !has.has(o.id) && Math.round(Number(o.total_amount)) > 0);
      let moved = 0;
      for (const o of targets) {
        const { error: ue } = await db.from('orders').update({ created_at: newStamp, paid_at: newStamp }).eq('id', o.id);
        if (ue) throw new Error(`dời ngày đơn ${o.id} lỗi: ${ue.message}`);
        moved++;
      }
      return { moved };
    },

    async insertJob(job) {
      const { error } = await db.from('einvoice_jobs').insert({ ...job, status: 'queued' });
      if (error && !DUP.test(`${error.message || ''} ${error.code || ''}`)) {
        throw new Error(`insert job lỗi: ${error.message}`);
      }
    },

    // Đọc 1 job theo order_id (xuất ngay: để biết đã xuất chưa, lấy tracking/pdf đã có).
    async getJob(orderId) {
      const { data, error } = await db.from('einvoice_jobs')
        .select('order_id, status, tracking_code, invoice_no, pdf_url')
        .eq('order_id', orderId).maybeSingle();
      if (error) throw new Error(`đọc job lỗi: ${error.message}`);
      return data || null;
    },

    // Người mua theo yêu cầu khách. Bảng chưa áp migration → trả null (dùng mặc định Khách lẻ).
    async getBuyer(orderId) {
      const { data, error } = await db.from('einvoice_buyers')
        .select('type, name, legal_name, tax_code, address, email, phone')
        .eq('order_id', orderId).maybeSingle();
      if (error) return null;
      return data || null;
    },

    async upsertBuyer(orderId, b) {
      const s = (v) => { const t = (v == null ? '' : String(v).trim()); return t || null; };
      const row = {
        order_id: orderId,
        type: b && b.type === 'company' ? 'company' : 'personal',
        name: s(b && b.name), legal_name: s(b && b.legal_name), tax_code: s(b && b.tax_code),
        address: s(b && b.address), email: s(b && b.email), phone: s(b && b.phone),
        updated_at: new Date().toISOString(),
      };
      const { error } = await db.from('einvoice_buyers').upsert(row, { onConflict: 'order_id' });
      if (error) throw new Error(`lưu người mua lỗi: ${error.message}`);
    },

    async listActiveJobs() {
      const { data, error } = await db.from('einvoice_jobs')
        .select('order_id, reference_code, status, tracking_code, attempts, next_check_at')
        .in('status', ['queued', 'submitted'])
        .limit(500);
      if (error) throw new Error(`đọc jobs lỗi: ${error.message}`);
      return data || [];
    },

    async getOrderForInvoice(orderId) {
      const { data: o, error } = await db.from('orders')
        .select('id, total_amount, payment_method')
        .eq('id', orderId).maybeSingle();
      if (error) throw new Error(`đọc order lỗi: ${error.message}`);
      if (!o) return null;

      const { data: items, error: ie } = await db.from('order_items')
        .select('item_name, quantity, unit_price, is_gift, menu_item_id')
        .eq('order_id', orderId);
      if (ie) throw new Error(`đọc order_items lỗi: ${ie.message}`);

      const enriched = await fillItemNames(db, items || []);
      return {
        order: { id: o.id, payment_method: o.payment_method, amount: Math.round(Number(o.total_amount)) },
        items: enriched,
      };
    },

    async updateJob(orderId, patch) {
      const { error } = await db.from('einvoice_jobs').update(patch).eq('order_id', orderId);
      if (error) throw new Error(`update job lỗi: ${error.message}`);
    },

    // Ghi số hiệu đầy đủ (ký hiệu + số, vd "2C26TSE-100185") lên đơn cho trang Thống kê.
    async markOrderIssued(orderId, einvoiceNo) {
      const { error } = await db.from('orders').update({ einvoice_no: einvoiceNo }).eq('id', orderId);
      if (error) throw new Error(`ghi số hiệu lên orders lỗi: ${error.message}`);
    },
  };
}

// order_items đôi khi không lưu item_name (bản cũ) → lấy tên từ menu_items theo menu_item_id.
async function fillItemNames(db, items) {
  const missing = [...new Set(items.filter((it) => !it.item_name && it.menu_item_id).map((it) => it.menu_item_id))];
  if (missing.length === 0) return items;
  const { data: menu } = await db.from('menu_items').select('id, name').in('id', missing);
  const nameById = new Map((menu || []).map((m) => [m.id, m.name]));
  return items.map((it) => (it.item_name ? it : { ...it, item_name: nameById.get(it.menu_item_id) || it.item_name }));
}
