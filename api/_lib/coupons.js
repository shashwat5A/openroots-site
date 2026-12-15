// Coupon codes. The discount is always worked out here, on the server, from the coupons table.
// A code works only if it's active and today is inside its dates (no end date = no expiry).
// Each person (same email or same mobile number) can use a code once; only paid orders count,
// so someone whose payment failed can try again with it.
const PAID = ['paid', 'confirmed', 'shipped', 'delivered'];
const fmt = (p) => '₹' + (p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
export const normaliseCode = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '');

// Returns { ok: true, code, discount (paise) } or { ok: false, error }.
export async function checkCoupon(sql, { code, email, phone, subtotal }) {
  const c = normaliseCode(code);
  if (!c) return { ok: false, error: 'Enter a coupon code.' };
  if (!/^[A-Z0-9]{3,20}$/.test(c)) return { ok: false, error: 'That code isn’t valid.' };
  const [cp] = await sql`SELECT * FROM coupons WHERE code = ${c}`;
  const now = Date.now();
  if (!cp || !cp.active || (cp.starts_at && new Date(cp.starts_at).getTime() > now)) return { ok: false, error: 'That code isn’t valid.' };
  if (cp.ends_at && new Date(cp.ends_at).getTime() < now) return { ok: false, error: 'That code has expired.' };
  if (subtotal < Number(cp.min_subtotal_paise || 0)) return { ok: false, error: `This code needs teas worth ${fmt(Number(cp.min_subtotal_paise))} or more.` };
  const em = String(email || '').trim().toLowerCase(), ph = String(phone || '').replace(/\D/g, '').slice(-10);
  if (em || ph) {
    const [used] = await sql`SELECT 1 AS x FROM orders o JOIN customers cu ON cu.id = o.customer_id
                             WHERE o.coupon_code = ${c} AND o.status = ANY(${PAID})
                               AND ((${em} <> '' AND lower(cu.email) = ${em}) OR (${ph} <> '' AND cu.phone = ${ph})) LIMIT 1`;
    if (used) return { ok: false, error: 'You’ve already used this code.' };
  }
  if (cp.max_uses) {
    const [n] = await sql`SELECT count(*)::int AS n FROM orders WHERE coupon_code = ${c} AND status = ANY(${PAID})`;
    if (n.n >= Number(cp.max_uses)) return { ok: false, error: 'This code has been fully used. Sorry!' };
  }
  let discount = 0;
  if (cp.discount_type === 'percent') {
    discount = Math.floor((subtotal * Number(cp.percent_off)) / 10000) * 100;   // whole rupees, rounded down
    if (cp.max_discount_paise) discount = Math.min(discount, Number(cp.max_discount_paise));
  } else if (cp.discount_type === 'flat') {
    discount = Math.min(Number(cp.amount_off_paise), subtotal);
  } else {
    return { ok: false, error: 'That code isn’t valid.' };   // other kinds aren't supported here yet
  }
  return { ok: true, code: c, discount };
}

// Spreads a discount across invoice lines in proportion to their value (the last line takes the rounding).
export function allocateDiscount(lines, discount) {
  const gross = lines.reduce((s, l) => s + l.gross, 0);
  let left = discount;
  return lines.map((l, i) => {
    const share = i === lines.length - 1 ? left : Math.floor((discount * l.gross) / gross);
    left -= share;
    return share;
  });
}
