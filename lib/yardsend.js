// Text the nearest yards about a request and log each one in `quotes`.
// Used by /api/request (business hours) and by dispatch (requests held overnight / weekends).
const db = require('./db');
const { postalToLatLng } = require('./geo');
const { sendSms, toE164 } = require('./sms');
const { askText } = require('./yardsms');
const { fitsYard } = require('./yardfit');
const { emailYards } = require('./yardmail');

const MAX_TEXTED = 10;

// Yard SMS paused (Dec 29, 2026): no yard ever answered the automatic texts.
// To turn back on, set YARD_SMS_ENABLED=true in Netlify. Emails to yards are not affected.
const YARD_SMS_ENABLED = process.env.YARD_SMS_ENABLED === 'true';

// Mass texts to yards almost never got a "yes" (Dec 2026: ~1000 texts, 3 useful answers), so only
// yards that have answered before or signed up on /yards get texted. Everyone else: email + call list.
async function textableIds() {
  const rows = await db.list('yards', 'or=(responder.is.true,source.eq.signup)&limit=2000').catch(() => []);
  return new Set(rows.map((y) => y.id));
}

async function textYards(r) {
  let yards = [];
  let geoNote = '';
  let mail = { emailed: 0, summary: '' };
  try {
    const { lat, lng } = await postalToLatLng(r.postal);
    // Ask for extra so specialist yards that don't fit this make can be dropped
    yards = await db.nearbyYards(lat, lng, 150, 20);
    // Email channel: yards with an address on file (separate from SMS; never blocks the texts)
    mail = await emailYards(r, lat, lng).catch((e) => { console.error('emailYards', e.message); return { emailed: 0, summary: '  email error: ' + e.message }; });
  } catch (e) {
    geoNote = 'Geo/yard lookup failed: ' + e.message;
    console.error(geoNote);
  }
  const fit = yards.filter((y) => fitsYard(y.company, r.make));
  const allowed = YARD_SMS_ENABLED ? await textableIds() : new Set();
  const textable = YARD_SMS_ENABLED ? fit.filter((y) => !y.landline && allowed.has(y.id)).slice(0, MAX_TEXTED) : [];
  const landlines = fit.filter((y) => y.landline);

  const lines = [];
  const calls = [];
  const msg = askText(r);
  for (const yard of textable) {
    const name = yard.company || 'Yard';
    const phone = toE164(yard.phone);
    const q = { request_id: r.id, yard_id: yard.id, yard_name: name, yard_phone: phone || yard.phone, distance_km: yard.distance_km };
    if (!phone) {
      await db.insert('quotes', { ...q, status: 'failed', error: 'no valid phone' }).catch((e) => console.error('quote insert', e.message));
      calls.push(`  📞 ${name} (${yard.city}, ~${yard.distance_km} km) ${yard.phone || '-'}: no valid mobile number`);
      continue;
    }
    try {
      // Delivery reports go to /api/sms-status, which flags landlines (Twilio 30006) so they aren't texted again
      const out = await sendSms(phone, msg, { statusCallback: (process.env.SITE_URL || 'https://wreckly.ca').replace(/\/$/, '') + '/api/sms-status' });
      await db.insert('quotes', { ...q, status: 'sent', sms_sid: out.sid || null });
      lines.push(`  ✓ ${name} (${yard.city}, ~${yard.distance_km} km) ${phone}`);
    } catch (e) {
      console.error('SMS failed for', name, e.message);
      await db.insert('quotes', { ...q, status: 'failed', error: e.message.slice(0, 300) }).catch(() => {});
      calls.push(`  📞 ${name} (${yard.city}, ~${yard.distance_km} km) ${phone}: SMS failed`);
    }
  }
  for (const yard of landlines) {
    const name = yard.company || 'Yard';
    // Landline: texts never arrive (Twilio 30006). Log it so it can be called.
    await db.insert('quotes', { request_id: r.id, yard_id: yard.id, yard_name: name, yard_phone: yard.phone, distance_km: yard.distance_km, status: 'failed', error: 'landline: call' })
      .catch((e) => console.error('quote insert', e.message));
    calls.push(`  📞 ${name} (${yard.city}, ~${yard.distance_km} km) ${yard.phone || '-'}: landline`);
  }
  await db.update('requests', r.id, { yards_texted_at: new Date().toISOString(), sms_hold: false }).catch((e) => console.error('mark texted', e.message));

  const summary = (lines.length ? lines.join('\n') : '  (none)') +
    (mail.summary ? `\n\nYards emailed (${mail.emailed}), replies come to info@wreckly.ca:\n` + mail.summary : '') +
    (calls.length ? '\n\nCALL these (no SMS):\n' + calls.join('\n') : '') +
    (geoNote ? '\n\n' + geoNote : '');
  return { texted: lines.length + mail.emailed, toCall: calls.length, summary, geoNote };
}

module.exports = { textYards };
