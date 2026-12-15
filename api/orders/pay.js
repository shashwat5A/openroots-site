// /api/orders/pay?ref=OR-XXXXXXXX   Pay link for an order placed on WhatsApp or at the orders desk.
//   GET   shows what's being paid for
//   POST  { ref }  opens a Razorpay payment for that order. The existing verify/webhook/status
//         functions then mark it paid, issue the invoice and email the customer, exactly like a website order.
import { getSql } from '../_lib/db.js';
import { razorpay, razorpayKeys } from '../_lib/shop.js';
import { invoiceUrl } from '../_lib/invoice.js';

const PAID = ['paid', 'shipped', 'delivered'];

export function createHandler(getDb = getSql, rzp = razorpay) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
    const url = new URL(req.url || '/', 'http://x');
    const ref = String((body && body.ref) || (req.query && req.query.ref) || url.searchParams.get('ref') || '').trim().toUpperCase();
    if (!/^OR-[A-Z0-9]{8}$/.test(ref)) return res.status(400).json({ message: 'That payment link isn’t complete. Please check it, or message us on WhatsApp.' });
    try {
      const sql = getDb();
      const [o] = await sql`SELECT o.id, o.order_ref, o.status, o.subtotal_paise, o.shipping_paise, o.total_paise, c.name, c.email, c.phone
                            FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.order_ref = ${ref}`;
      if (!o) return res.status(404).json({ message: 'We couldn’t find that order. Please message us on WhatsApp.' });
      const paid = PAID.includes(o.status);

      if (req.method === 'GET') {
        const items = await sql`SELECT product_name, quantity, unit_price_paise FROM order_items WHERE order_id = ${o.id} ORDER BY product_name`;
        return res.status(200).json({
          order_ref: o.order_ref, status: o.status, paid, payable: ['created', 'failed'].includes(o.status),
          first_name: String(o.name || '').split(' ')[0],
          items: items.map((i) => ({ name: i.product_name, qty: Number(i.quantity), price: Number(i.unit_price_paise) })),
          subtotal: Number(o.subtotal_paise), shipping: Number(o.shipping_paise), total: Number(o.total_paise),
          invoice_url: paid ? invoiceUrl(o.order_ref) : null,
        });
      }
      if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return res.status(405).json({ message: 'Method not allowed.' }); }
      if (paid) return res.status(409).json({ message: 'This order is already paid. Thank you!', paid: true, invoice_url: invoiceUrl(o.order_ref) });
      if (!['created', 'failed'].includes(o.status)) return res.status(409).json({ message: 'This order can’t be paid online. Please message us on WhatsApp.' });
      const { live, keyId, mode } = razorpayKeys();
      if (!live) return res.status(503).json({ message: 'Online payment isn’t switched on yet.' });

      const r = await rzp('/orders', { method: 'POST', body: { amount: Number(o.total_paise), currency: 'INR', receipt: o.order_ref, notes: { order_ref: o.order_ref } } });
      await sql`UPDATE orders SET razorpay_order_id = ${r.id}, status = 'created' WHERE id = ${o.id} AND status IN ('created', 'failed')`;
      return res.status(201).json({
        order_ref: o.order_ref, razorpay_order_id: r.id, key_id: keyId, mode, amount: Number(o.total_paise), currency: 'INR',
        prefill: { name: o.name, email: o.email || undefined, contact: o.phone ? '+91' + o.phone : undefined },
      });
    } catch (err) {
      console.error('orders/pay failed', err);
      return res.status(500).json({ message: 'We couldn’t start the payment. Please try again in a moment.' });
    }
  };
}

export default createHandler();
