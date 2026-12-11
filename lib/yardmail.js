// Email the nearest yards that have an email address on file, in addition to the SMS.
// Yards answer email much better than SMS (the parts desk reads it), and replies land in info@wreckly.ca.
const db = require('./db');
const { sendMail } = require('./mail');
const { partText, vehicleText, yardNotes } = require('./yardsms');
const { fitsYard } = require('./yardfit');

const MAX_EMAILED = 8;
const RADIUS_KM = 150;
// A yard that got this many request emails in the last WINDOW_DAYS and never replied stops getting them
// (until it replies: yards.email_replied). Same idea as the SMS "silent" rule.
const SILENT_EMAILS = 5;
const WINDOW_DAYS = 7;

async function recentEmailCounts() {
  const since = new Date(Date.now() - WINDOW_DAYS * 864e5).toISOString();
  const rows = await db.list('yard_emails', 'sent_at=gte.' + encodeURIComponent(since) + '&limit=10000').catch(() => []);
  const n = {};
  for (const r of rows) n[r.yard_id] = (n[r.yard_id] || 0) + 1;
  return n;
}

function km(aLat, aLng, bLat, bLng) {
  const R = 6371, d = Math.PI / 180;
  const x = Math.sin((bLat - aLat) * d / 2) ** 2 +
    Math.cos(aLat * d) * Math.cos(bLat * d) * Math.sin((bLng - aLng) * d / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Yards with an email, closest first. Not limited by sms_ok: email is a separate channel.
async function nearbyEmailYards(lat, lng, make) {
  const [rows, sent] = await Promise.all([
    db.list('yards', 'active=is.true&email=like.*@*&lat=not.is.null&limit=1000'),
    recentEmailCounts(),
  ]);
  return rows
    .filter((y) => y.email_replied || (sent[y.id] || 0) < SILENT_EMAILS)
    .map((y) => ({ ...y, distance_km: Math.round(km(lat, lng, y.lat, y.lng) * 10) / 10 }))
    .filter((y) => y.distance_km <= RADIUS_KM && fitsYard(y.company, make))
    .sort((a, b) => a.distance_km - b.distance_km)
    // One email per address (some chains share an inbox)
    .filter((y, i, all) => all.findIndex((z) => z.email.toLowerCase() === y.email.toLowerCase()) === i)
    .slice(0, MAX_EMAILED);
}

function askEmail(r) {
  const ref = String(r.id).slice(0, 8).toUpperCase();
  const lines = [
    'Hi,',
    '',
    `We have a customer looking for a used part. Do you have it?`,
    '',
    `Part: ${partText(r.part)}`,
    `Vehicle: ${vehicleText(r)}`,
  ];
  if (r.vin) lines.push(`VIN: ${r.vin}`);
  const notes = yardNotes(r.notes);
  if (notes) lines.push(`Notes: ${notes}`);
  if (r.postal) lines.push(`Customer area: ${String(r.postal).slice(0, 3)}`);
  lines.push(
    '',
    'If you have it, just reply with the price, mileage, warranty and a photo if you can.',
    '',
    'Thanks!',
    '',
    `Ref #${ref}`,
    `(If you'd rather not get part requests from Wreckly, reply "remove" and we'll take you off the list.)`,
  );
  return { subject: `Part request #${ref}: ${partText(r.part)} - ${vehicleText(r)}`, text: lines.join('\n') };
}

async function emailYards(r, lat, lng) {
  const yards = await nearbyEmailYards(lat, lng, r.make);
  const msg = askEmail(r);
  const lines = [];
  for (const y of yards) {
    try {
      await sendMail({ to: y.email, ...msg });
      await db.insert('yard_emails', { yard_id: y.id, request_id: r.id }).catch((e) => console.error('yard_emails log', e.message));
      lines.push(`  ✉ ${y.company} (${y.city || '-'}, ~${y.distance_km} km) ${y.email}`);
    } catch (e) {
      console.error('yard email failed', y.company, e.message);
      lines.push(`  ✗ ${y.company} ${y.email}: ${e.message.slice(0, 80)}`);
    }
  }
  return { emailed: lines.filter((l) => l.includes('✉')).length, summary: lines.join('\n') };
}

module.exports = { emailYards, askEmail, nearbyEmailYards };
