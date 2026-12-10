// POST /api/founding50/apply  saves a Founding 50 application to Neon.
import { getSql } from '../_lib/db.js';
import { validate, spamReason, ipHash, MAX_PER_IP_PER_HOUR } from '../_lib/founding50.js';

export function createHandler(getDb = getSql) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ message: 'Method not allowed.' });
    }

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }

    const { data, errors } = validate(body);
    if (Object.keys(errors).length) {
      return res.status(422).json({ message: 'Please check the highlighted fields.', errors });
    }

    try {
      const sql = getDb();
      const fingerprint = ipHash(req);

      const [{ recent }] = await sql`
        SELECT count(*)::int AS recent FROM founding_applications
        WHERE meta->>'ip_hash' = ${fingerprint} AND created_at > now() - interval '1 hour'`;
      if (recent >= MAX_PER_IP_PER_HOUR) {
        return res.status(429).json({ message: 'Too many attempts. Please wait a while and try again.' });
      }

      // Possible spam is still saved (as declined, with a note) so a real person is never lost.
      const spam = spamReason(body);
      // Only people who've bought from us can apply.
      const [order] = await sql`SELECT o.status, lower(c.email) AS order_email FROM orders o JOIN customers c ON c.id = o.customer_id
                                WHERE o.order_ref = ${data.order_number}`;
      if (!order || !['paid', 'confirmed', 'shipped', 'delivered'].includes(order.status)) {
        return res.status(422).json({ message: 'Please check the highlighted fields.', errors: { order_number: 'We couldn’t find a paid order with that number. Please check your confirmation email.' } });
      }

      // Filling the form again updates the same application instead of making a new one.
      // Found by order number first, then by email.
      const [byOrder] = await sql`SELECT id, lower(email) AS email FROM founding_applications
                                  WHERE upper(order_number) = ${data.order_number} ORDER BY root_number NULLS LAST, created_at LIMIT 1`;
      const [byEmail] = await sql`SELECT id, order_number FROM founding_applications WHERE lower(email) = ${data.email}`;
      let existing = null;
      if (byOrder) {
        // The order number alone isn't proof: the email must be the one on the application, or the one on the order.
        const sameOwner = !byOrder.email || byOrder.email === data.email || order.order_email === data.email;
        if (!sameOwner) {
          return res.status(422).json({ message: 'Please check the highlighted fields.', errors: { order_number: 'This order number has already been used for an application. Use the email you applied with, or the one on the order.' } });
        }
        if (byEmail && byEmail.id !== byOrder.id) {
          return res.status(409).json({ message: 'You already have an application with this email. Please use the same order number as before, or message us and we’ll sort it out.', errors: { email: 'You already have an application with this email.' } });
        }
        existing = byOrder.id;
      } else if (byEmail) {
        existing = byEmail.id;
      }

      const meta = {
        ip_hash: fingerprint,
        spam_flag: spam || undefined,
        elapsed_ms: typeof body.elapsed_ms === 'number' ? body.elapsed_ms : null,
        user_agent: String(req.headers['user-agent'] || '').slice(0, 300),
        source: 'the-original-roots',
      };

      if (existing && spam) {
        // Looks automated: don't let it overwrite a real person's answers.
        console.warn('founding50/apply: possible spam re-submission ignored', { id: existing, reason: spam });
        return res.status(200).json({ ok: true, updated: true });
      }
      if (existing) {
        // Their answers are replaced with the new ones. Card number, status and your notes are kept.
        await sql`
          UPDATE founding_applications SET
            first_name = ${data.first_name}, email = ${data.email}, instagram = ${data.instagram || null}, city = ${data.city},
            teas = ${data.teas}, tea_why = ${data.tea_why}, rooting_for = ${data.rooting_for}, why = ${data.why},
            order_number = coalesce(order_number, ${data.order_number}),
            marketing_opt_in = marketing_opt_in OR ${data.marketing_opt_in},
            meta = meta || ${JSON.stringify({ ...meta, last_resubmitted_at: new Date().toISOString() })}::jsonb
          WHERE id = ${existing}`;
        console.log('founding50/apply updated', { id: existing });
        const [st] = await sql`SELECT places_left, is_full FROM founding50_status`;
        return res.status(200).json({ ok: true, updated: true, places_left: st?.places_left ?? null, is_full: st?.is_full ?? false });
      }

      await sql`
        INSERT INTO founding_applications
          (first_name, email, instagram, city, teas, tea_why, order_number, rooting_for, why, marketing_opt_in, meta,
           status, internal_notes)
        VALUES
          (${data.first_name}, ${data.email}, ${data.instagram || null}, ${data.city}, ${data.teas},
           ${data.tea_why}, ${data.order_number || null}, ${data.rooting_for}, ${data.why},
           ${data.marketing_opt_in}, ${JSON.stringify(meta)}::jsonb,
           ${spam ? 'declined' : 'pending'}, ${spam ? 'Auto-flagged as possible spam: ' + spam + '. Review before deleting.' : null})`;
      console.log('founding50/apply saved', { email_domain: data.email.split('@')[1], flagged: spam || false });

      const [status] = await sql`SELECT places_left, is_full FROM founding50_status`;
      return res.status(201).json({ ok: true, places_left: status?.places_left ?? null, is_full: status?.is_full ?? false });
    } catch (err) {
      if (err && err.code === '23505') {
        return res.status(409).json({
          message: 'You’ve already applied with this email. We’ll be in touch soon.',
          errors: { email: 'You’ve already applied with this email.' },
        });
      }
      console.error('founding50/apply failed', err);
      return res.status(500).json({ message: 'Something went wrong on our side. Please try again in a moment.' });
    }
  };
}

export default createHandler();
