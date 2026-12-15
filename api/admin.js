// /api/admin?action=...   Orders desk for the team (needs the ADMIN_KEY, sent as the X-Admin-Key header).
//   GET  products                      teas and prices
//   GET  pending                       WhatsApp / desk orders waiting for payment
//   GET  recent                        latest paid orders, with invoice links
//   POST mark-paid   { order_ref, method: cash|upi|card|bank, reference }
//   POST cancel      { order_ref }
//   POST check-coupon { coupon, items, customer:{email?,phone?} }   returns the discount
//   POST new-order   { customer:{name,phone,email?}, address:{line1?,line2?,city?,state,pin?}, items:[{id,qty}],
//                      delivery_paise, coupon?, paid: true|false, method, reference }
import { timingSafeEqual } from 'node:crypto';
import { getSql } from './_lib/db.js';
import { newOrderRef } from './_lib/shop.js';
import { issueInvoice, invoiceUrl } from './_lib/invoice.js';
import { sendOrderConfirmation } from './_lib/notify.js';
import { checkCoupon, normaliseCode } from './_lib/coupons.js';

const STATES = ['Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal'];
const METHODS = { cash: 'Cash', upi: 'upi', card: 'card', bank: 'Bank transfer' };   // as shown on the invoice
const PAID = ['paid', 'shipped', 'delivered'];
const str = (v, n = 160) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const site = () => (process.env.SITE_URL || 'https://openroots.in').replace(/\/$/, '');
const payLink = (ref) => site() + '/pay/?ref=' + encodeURIComponent(ref);

function authorised(req) {
  const want = process.env.ADMIN_KEY || '';
  const got = String(req.headers['x-admin-key'] || '');
  if (!want || got.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

async function orderSummary(sql, where) {
  const rows = await where;
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const items = await sql`SELECT order_id, product_name, quantity, unit_price_paise FROM order_items WHERE order_id = ANY(${ids}) ORDER BY product_name`;
  return rows.map((r) => ({
    order_ref: r.order_ref, status: r.status, channel: r.order_channel, created_at: r.created_at, paid_at: r.paid_at,
    name: r.name, phone: r.phone, email: r.email, address: r.shipping_address,
    subtotal: Number(r.subtotal_paise), shipping: Number(r.shipping_paise), total: Number(r.total_paise),
    discount: Number(r.discount_paise || 0), coupon: r.coupon_code || null,
    items: items.filter((i) => i.order_id === r.id).map((i) => ({ name: i.product_name, qty: Number(i.quantity), price: Number(i.unit_price_paise) })),
    invoice_number: r.invoice_number || null,
    invoice_url: PAID.includes(r.status) ? invoiceUrl(r.order_ref) : null,
    pay_link: r.status === 'created' ? payLink(r.order_ref) : null,
  }));
}

// Marks an order paid by cash / UPI / card / bank, issues the invoice and emails the customer.
async function markPaid(sql, ref, method, reference) {
  const m = METHODS[method] ? method : 'cash';
  const [o] = await sql`UPDATE orders SET status = 'paid', paid_at = coalesce(paid_at, now())
                        WHERE order_ref = ${ref} AND status IN ('created', 'failed') RETURNING id, total_paise`;
  if (!o) {
    const [x] = await sql`SELECT status FROM orders WHERE order_ref = ${ref}`;
    return { ok: false, status: x ? 409 : 404, message: x ? `This order is already ${x.status}.` : 'No order with that number.' };
  }
  await sql`INSERT INTO payments (order_id, provider, method, amount_paise, status, reference)
            VALUES (${o.id}, 'manual', ${METHODS[m]}, ${o.total_paise}, 'captured', ${reference || null})`;
  let invoice = null, emailed = false;
  try { invoice = await issueInvoice(sql, o.id); } catch (e) { console.error('desk: invoice failed', e); }
  const [c] = await sql`SELECT c.email FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ${o.id}`;
  if (c && c.email) {
    try { const r = await sendOrderConfirmation(sql, o.id); emailed = Boolean(r && r.sent); } catch (e) { console.error('desk: email failed', e); }
  }
  return { ok: true, order_ref: ref, invoice_url: invoiceUrl(ref), invoice_number: invoice && invoice.invoice_number || null, emailed };
}

export function createHandler(getDb = getSql) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!authorised(req)) return res.status(401).json({ message: 'Wrong or missing admin key.' });
    const url = new URL(req.url || '/', 'http://x');
    const action = String((req.query && req.query.action) || url.searchParams.get('action') || '');
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
    const b = body && typeof body === 'object' ? body : {};

    try {
      const sql = getDb();

      if (action === 'products') {
        const rows = await sql`SELECT id, name, price_paise FROM products WHERE active ORDER BY name`;
        return res.status(200).json({ products: rows.map((p) => ({ id: p.id, name: p.name, price: Number(p.price_paise) })), site: site() });
      }

      if (action === 'pending') {
        const list = await orderSummary(sql, sql`
          SELECT o.*, c.name, c.phone, c.email FROM orders o JOIN customers c ON c.id = o.customer_id
          WHERE o.status = 'created' AND o.order_channel IN ('whatsapp', 'manual') AND o.created_at > now() - interval '60 days'
          ORDER BY o.created_at DESC LIMIT 100`);
        return res.status(200).json({ orders: list });
      }

      if (action === 'recent') {
        const list = await orderSummary(sql, sql`
          SELECT o.*, c.name, c.phone, c.email FROM orders o JOIN customers c ON c.id = o.customer_id
          WHERE o.status = ANY(${PAID}) ORDER BY coalesce(o.paid_at, o.created_at) DESC LIMIT 30`);
        return res.status(200).json({ orders: list });
      }

      if (req.method !== 'POST') return res.status(405).json({ message: 'Use POST.' });

      if (action === 'mark-paid') {
        const ref = str(b.order_ref, 20).toUpperCase();
        const r = await markPaid(sql, ref, str(b.method, 10), str(b.reference, 120));
        return res.status(r.ok ? 200 : r.status).json(r);
      }

      if (action === 'cancel') {
        const ref = str(b.order_ref, 20).toUpperCase();
        const done = await sql`UPDATE orders SET status = 'cancelled' WHERE order_ref = ${ref} AND status = 'created' RETURNING id`;
        return done.length ? res.status(200).json({ ok: true }) : res.status(409).json({ message: 'Only unpaid orders can be cancelled.' });
      }

      if (action === 'check-coupon') {
        const qty = new Map();
        for (const it of Array.isArray(b.items) ? b.items : []) { const q = Number(it && it.qty); if (it && typeof it.id === 'string' && Number.isInteger(q) && q > 0) qty.set(it.id, (qty.get(it.id) || 0) + q); }
        if (!qty.size) return res.status(422).json({ message: 'Add teas first.', errors: { coupon: 'Add teas first.' } });
        const ps = await sql`SELECT id, price_paise FROM products WHERE active AND id = ANY(${[...qty.keys()]})`;
        const subtotal = ps.reduce((s, p) => s + Number(p.price_paise) * qty.get(p.id), 0);
        const c = b.customer || {};
        const r = await checkCoupon(sql, { code: b.coupon, email: c.email, phone: c.phone, subtotal });
        return r.ok ? res.status(200).json({ coupon: r.code, discount: r.discount }) : res.status(422).json({ message: r.error, errors: { coupon: r.error } });
      }

      if (action === 'new-order') {
        const c = b.customer || {}, a = b.address || {};
        const name = str(c.name, 80), phone = str(c.phone, 16).replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, ''), email = str(c.email, 120).toLowerCase();
        const addr = { line1: str(a.line1), line2: str(a.line2), city: str(a.city, 60) || 'New Delhi', state: str(a.state, 60) || 'Delhi', pin: str(a.pin, 6) };
        const errors = {};
        if (name.length < 2) errors.name = 'Enter their name.';
        if (!/^[6-9]\d{9}$/.test(phone)) errors.phone = 'Enter a 10-digit mobile number.';
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors.email = 'That email doesn’t look right (or leave it empty).';
        if (!STATES.includes(addr.state)) errors.state = 'Choose a state.';
        if (addr.pin && !/^[1-9]\d{5}$/.test(addr.pin)) errors.pin = 'PIN code must be 6 digits (or leave it empty).';
        const qty = new Map();
        for (const it of Array.isArray(b.items) ? b.items : []) {
          const q = Number(it && it.qty);
          if (it && typeof it.id === 'string' && Number.isInteger(q) && q > 0 && q <= 50) qty.set(it.id, (qty.get(it.id) || 0) + q);
        }
        if (!qty.size) errors.items = 'Add at least one tea.';
        const delivery = Math.round(Number(b.delivery_paise || 0));
        if (!Number.isFinite(delivery) || delivery < 0 || delivery > 100000) errors.delivery = 'Check the delivery amount.';
        if (Object.keys(errors).length) return res.status(422).json({ message: 'Please check the highlighted fields.', errors });

        const products = await sql`SELECT id, name, price_paise FROM products WHERE active AND id = ANY(${[...qty.keys()]})`;
        if (products.length !== qty.size) return res.status(422).json({ message: 'One of the teas isn’t available.', errors: { items: 'One of the teas isn’t available.' } });
        const lines = products.map((p) => ({ product_id: p.id, product_name: p.name, unit_price: Number(p.price_paise), qty: qty.get(p.id) }));
        const subtotal = lines.reduce((s, l) => s + l.unit_price * l.qty, 0);
        let discount = 0, appliedCode = null;
        if (normaliseCode(b.coupon)) {
          const cr = await checkCoupon(sql, { code: b.coupon, email, phone, subtotal });
          if (!cr.ok) return res.status(422).json({ message: cr.error, errors: { coupon: cr.error } });
          discount = cr.discount; appliedCode = cr.code;
        }
        const total = subtotal - discount + delivery;
        const ref = newOrderRef();
        const shippingAddress = { name, phone, line1: addr.line1, line2: addr.line2, city: addr.city, state: addr.state, pin: addr.pin };

        // Customer: by email if given, otherwise the last customer with this phone number, otherwise new.
        let cust;
        if (email) {
          [cust] = await sql`INSERT INTO customers (name, email, phone) VALUES (${name}, ${email}, ${phone})
                             ON CONFLICT ((lower(email))) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone RETURNING id`;
        } else {
          [cust] = await sql`SELECT id FROM customers WHERE phone = ${phone} ORDER BY created_at DESC LIMIT 1`;
          if (!cust) [cust] = await sql`INSERT INTO customers (name, email, phone) VALUES (${name}, NULL, ${phone}) RETURNING id`;
        }
        const [o] = await sql`
          WITH o AS (
            INSERT INTO orders (order_ref, customer_id, shipping_address, subtotal_paise, shipping_paise, total_paise, order_channel, discount_paise, coupon_code, notes)
            VALUES (${ref}, ${cust.id}, ${JSON.stringify(shippingAddress)}::jsonb, ${subtotal}, ${delivery}, ${total}, 'manual', ${discount}, ${appliedCode},
                    ${JSON.stringify({ entered_on: 'orders-desk' })}::jsonb)
            RETURNING id
          ), i AS (
            INSERT INTO order_items (order_id, product_id, product_name, unit_price_paise, quantity)
            SELECT o.id, x.product_id, x.product_name, x.unit_price, x.qty
            FROM o, jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS x(product_id text, product_name text, unit_price int, qty int)
            RETURNING order_id
          )
          SELECT o.id FROM o`;
        if (b.paid === true) {
          const r = await markPaid(sql, ref, str(b.method, 10), str(b.reference, 120));
          return res.status(201).json({ ...r, total, phone, name });
        }
        return res.status(201).json({ ok: true, order_ref: ref, total, phone, name, pay_link: payLink(ref), unpaid: true, id: o.id });
      }

      return res.status(404).json({ message: 'Unknown action.' });
    } catch (err) {
      console.error('admin ' + action + ' failed', err);
      return res.status(500).json({ message: 'Something went wrong: ' + String(err.message || err).slice(0, 200) });
    }
  };
}

export default createHandler();
