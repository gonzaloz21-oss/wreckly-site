// Shop signup (body shops, mechanics, dealers): they leave their own email and cell,
// which also gives us consent to text and email them about parts.
const db = require('../lib/db');
const { send, readJson, clip, limited } = require('../lib/util');
const { notifyAdmin, sendMail } = require('../lib/mail');
const { toE164 } = require('../lib/phone');

const TEXT_LINE = '(236) 243-3551';

module.exports = async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  try {
    const d = await readJson(req);
    if (d.website) return send(res, 200, { ok: true });
    if (limited(req)) return send(res, 429, { error: 'Too many requests. Please try again later.' });
    const row = {
      company: clip(d.shop, 120), contact: clip(d.contact, 80), email: clip(d.email, 120).toLowerCase(),
      phone: clip(d.phone, 30), city: clip(d.city, 60), shop_type: clip(d.type, 60),
      notes: clip(d.notes, 600), source: clip(d.src, 40) || 'signup', sms_ok: true, active: true,
    };
    if (!row.company || !row.email || !row.phone)
      return send(res, 400, { error: 'Please fill in the required fields.' });
    if (!/^\S+@\S+\.\S+$/.test(row.email)) return send(res, 400, { error: 'Please enter a valid email.' });
    const e164 = toE164(row.phone);
    if (!e164) return send(res, 400, { error: 'Please enter a 10-digit phone number.' });
    row.phone = e164;

    await db.insert('shops', row);
    await notifyAdmin('New shop signup: ' + row.company,
      `Shop: ${row.company} (${row.city || '-'})\nType: ${row.shop_type || '-'}\nContact: ${row.contact || '-'} ${row.phone} <${row.email}>\nNotes: ${row.notes || '-'}\nSource: ${row.source}\n\nTexts from ${row.phone} will now show up with the shop's name.`);
    await sendMail({
      to: row.email,
      subject: 'Welcome to Wreckly: how to send us a part request',
      text: `Hi ${row.contact || row.company},\n\nThanks for signing up ${row.company} with Wreckly.\n\nWhenever you need a used part, just text us at ${TEXT_LINE} or reply to this email with:\n- Year, make and model (VIN helps)\n- The part you need\n\nWe contact salvage yards across Ontario, compare prices from multiple yards and send you the options with price, mileage and warranty.\n\nSave our number so it's handy next time.`,
    }).catch((e) => console.error('shop welcome', e.message));
    return send(res, 200, { ok: true });
  } catch (e) {
    console.error('shop error', e);
    return send(res, 500, { error: 'Something went wrong. Please email info@wreckly.ca.' });
  }
};
