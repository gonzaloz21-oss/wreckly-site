// Scheduled every 15 minutes (see netlify.toml):
// 0) texts yards for requests that came in outside business hours (nights, weekends, holidays)
// 1) sends the best offer once the wait after the first YES has passed
const db = require('../../lib/db');
const { sendMail, notifyAdmin } = require('../../lib/mail');
const { sendSms, toE164 } = require('../../lib/sms');
const { sendBestOffer, ref } = require('../../lib/offer');
const { addressToLatLng, postalToLatLng } = require('../../lib/geo');
const { textYards } = require('../../lib/yardsend');
const { isBusinessHours, nextBusinessDay, tzForPostal } = require('../../lib/hours');
const { valueNote, chaseCheck } = require('../../lib/value');

const WAIT_MIN = Number(process.env.OFFER_WAIT_MIN || 60);
const CALL_AFTER_HOURS = 3;

exports.handler = async () => {
  const log = [];
  const open = isBusinessHours();
  try {
    // 0) Requests held outside business hours: text the yards once it's business hours where the yards are
    {
      const held = await db.list('requests', 'sms_hold=is.true&status=eq.new&limit=10');
      for (const r of held) {
        if (!isBusinessHours(new Date(), tzForPostal(r.postal))) continue;
        const claimed = await db.patchWhere('requests', 'id=eq.' + r.id + '&sms_hold=is.true', { sms_hold: false });
        if (!claimed.length) continue;
        // Cheap / not worth chasing: don't text or email yards (Gonzalo offers the $20 report instead)
        if (!chaseCheck(r.part, r.notes, r.year).yes) { log.push(ref(r.id) + ' held request skipped (report only)'); continue; }
        try {
          const out = await textYards(r);
          await notifyAdmin(`Yards texted #${ref(r.id)}: ${r.part} - ${r.year} ${r.make} ${r.model}`,
            `This request came in outside yard hours. Yards were texted now.\n\nPart value: ${valueNote(r.part)}\n\nYards texted (${out.texted}):\n${out.summary}`);
          log.push(ref(r.id) + ' held request texted');
        } catch (e) { log.push(ref(r.id) + ' held text error ' + e.message); await notifyAdmin('Held request failed #' + ref(r.id), e.message); }
      }
    }

    const cutoff = new Date(Date.now() - WAIT_MIN * 60e3).toISOString();
    const ready = await db.list('requests', 'status=in.(new,no_stock)&offer_sent_at=is.null&first_yes_at=lt.' + cutoff + '&limit=20');
    for (const r of ready) {
      try { log.push(ref(r.id) + ' ' + JSON.stringify(await sendBestOffer(r.id))); }
      catch (e) { log.push(ref(r.id) + ' offer error ' + e.message); await notifyAdmin('Auto-offer failed #' + ref(r.id), e.message); }
    }

    // (Removed Dec 23: the 3-hour 'Call yards' admin email; Gonzalo didn't want it.)
    // (Removed Dec 23: the 'No yard reply in 2 days' admin email; Gonzalo didn't want it.)
  } catch (e) {
    console.error('dispatch', e);
    return { statusCode: 500 };
  }

  // 3) Put yards on the map, a few per run (free geocoders allow ~1 request per second)
  try {
    const todo = await db.list('yards', 'lat=is.null&active=is.true&geo_failed_at=is.null&order=id.asc&limit=8');
    for (const y of todo) {
      let pos = null;
      if (y.address) pos = await addressToLatLng(y.address, y.city, y.province || undefined).catch(() => null);
      if (!pos && y.postal_code) pos = await postalToLatLng(y.postal_code).catch(() => null);
      if (!pos && y.city) pos = await addressToLatLng('', y.city, y.province || undefined).catch(() => null);
      if (pos) { await db.update('yards', y.id, pos); log.push('geo ok ' + y.id); }
      else { await db.update('yards', y.id, { geo_failed_at: new Date().toISOString() }); log.push('geo failed ' + y.id); }
      await new Promise((r) => setTimeout(r, 1100));
    }
  } catch (e) { console.error('geo backfill', e.message); }
  if (log.length) console.log('dispatch:', log.join(' | '));
  return { statusCode: 200 };
};
