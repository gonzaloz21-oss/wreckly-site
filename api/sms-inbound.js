// Twilio "A message comes in" webhook: yards reply YES <price> / NO to a part request.
const db = require('../lib/db');
const { readRaw, money } = require('../lib/util');
const { verifyTwilio, toE164 } = require('../lib/sms');
const { notifyAdmin } = require('../lib/mail');
const { sendBestOffer } = require('../lib/offer');
const Y = require('../lib/yardsms');

const xmlEsc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
function twiml(res, message) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/xml');
  res.end('<?xml version="1.0" encoding="UTF-8"?><Response>' + (message ? '<Message>' + xmlEsc(message) + '</Message>' : '') + '</Response>');
}

const STOP_WORDS = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|arret|arrêt)\s*$/i;
const NO_WORDS = /^\s*(no|n|nop|nope|nah|nothing|sorry|non|don'?t|do not|not available|none|negative|sold|(i |we )?didn'?t (find|found)( it)?|not found|can'?t find|we don'?t|i don'?t)\b/i;
const YES_WORDS = /^\s*(yes|y|yeah|yea|ya|yep|yup|sure|si|sí|oui|ok|okay|have it|have one|got it|got one|i have|we have|i got|we got|available)\b/i;

// Carrier/landline auto-replies: the number can't get texts.
const NO_SMS = /(does not|doesn'?t|cannot|can'?t|unable to) (accept|receive|get) (sms|text)/i;

// Returns { kind: 'stop'|'nosms'|'no'|'yes'|'unclear', priceCents, ref }
function parseReply(body) {
  const text = String(body || '').trim();
  if (STOP_WORDS.test(text)) return { kind: 'stop' };
  if (NO_SMS.test(text)) return { kind: 'nosms' };
  const refMatch = text.match(/#\s*([0-9A-F]{8})\b/i);
  const ref = refMatch ? refMatch[1].toLowerCase() : null;
  const rest = refMatch ? text.replace(refMatch[0], ' ') : text;
  if (NO_WORDS.test(rest)) return { kind: 'no', ref };
  // First number that looks like a price (skip years like 2015 unless written as $2015)
  let priceCents = null;
  for (const m of rest.replace(/,/g, '').matchAll(/(\$\s*)?(\d{2,6}(?:\.\d{1,2})?)/g)) {
    const v = parseFloat(m[2]);
    if (!m[1] && Number.isInteger(v) && v >= 1980 && v <= 2030) continue;
    priceCents = Math.round(v * 100);
    break;
  }
  if (YES_WORDS.test(rest) || (priceCents && /\$|\d/.test(rest) && rest.length < 60)) {
    return { kind: 'yes', priceCents: priceCents && priceCents >= 1000 ? priceCents : null, ref };
  }
  return { kind: 'unclear', ref };
}

module.exports = async (req, res) => {
  const raw = (await readRaw(req)).toString('utf8');
  const params = Object.fromEntries(new URLSearchParams(raw));
  const url = (process.env.SITE_URL || 'https://wreckly.ca').replace(/\/$/, '') + '/api/sms-inbound';
  if (!verifyTwilio(url, params, req.headers['x-twilio-signature'])) {
    console.warn('sms-inbound: bad Twilio signature');
    res.statusCode = 403; return res.end('Forbidden');
  }

  const from = toE164(params.From) || params.From;
  const body = String(params.Body || '').slice(0, 500);
  const reply = parseReply(body);

  try {
    // Opt-out: Twilio already confirms STOP to the sender; we stop texting that yard.
    if (reply.kind === 'stop') {
      await db.patchWhere('yards', 'phone=eq.' + encodeURIComponent(from), { sms_ok: false });
      await db.patchWhere('shops', 'phone=eq.' + encodeURIComponent(from), { sms_ok: false }).catch(() => {});
      await notifyAdmin('Opted out of SMS: ' + from, `${from} replied "${body}". Don't text them anymore.`);
      return twiml(res);
    }

    // Open quotes sent to this number in the last 7 days, newest first
    const since = new Date(Date.now() - 7 * 864e5).toISOString();
    const open = await db.list('quotes', 'yard_phone=eq.' + encodeURIComponent(from) +
      '&status=in.(sent,unclear,yes,no)&created_at=gt.' + since + '&order=created_at.desc&limit=20');

    if (!open.length) {
      // A registered shop texting us a part request
      const shop = (await db.list('shops', 'phone=eq.' + encodeURIComponent(from) + '&limit=1').catch(() => []))[0];
      if (shop) {
        await notifyAdmin('Part request by SMS from shop ' + shop.company, `${shop.company} (${shop.city || '-'})\nContact: ${shop.contact || '-'} ${from} <${shop.email}>\n\nMessage:\n${body}\n\nCreate the request in the admin panel or reply to them from Twilio.`);
        return twiml(res, `Thanks ${shop.contact || shop.company}, got it. We'll check with the yards and get back to you. - Wreckly`);
      }
      // A buyer replying to us (older rows store the phone as typed, so try the common formats)
      const buyer = await findBuyerRequest(from).catch(() => null);
      if (buyer) {
        const ref = '#' + String(buyer.id).slice(0, 8).toUpperCase();
        await notifyAdmin(`SMS from buyer ${buyer.name} ${ref}: ${buyer.part}`, `${buyer.name} ${from} <${buyer.email}>\nRequest ${ref}: ${buyer.part} - ${buyer.year} ${buyer.make} ${buyer.model} (status: ${buyer.status})\n\nMessage:\n${body}\n\nReply to them from Twilio or by email.`);
        return twiml(res);
      }
      const yard = (await db.list('yards', 'phone=eq.' + encodeURIComponent(from) + '&limit=1'))[0];
      const who = yard ? `${yard.company} (${yard.city})` : 'Unknown number';
      await notifyAdmin('SMS from ' + who + ' ' + from, `Message:\n${body}\n\nNo open request for this number. Reply to them from Twilio or call them if needed.`);
      return twiml(res);
    }

    let q = open.find((x) => x.status === 'sent' || x.status === 'unclear') || open[0];
    if (reply.ref) q = open.find((x) => String(x.request_id).startsWith(reply.ref)) || q;
    const r = await db.get('requests', q.request_id);
    const refTxt = '#' + String(q.request_id).slice(0, 8).toUpperCase();
    const now = new Date().toISOString();

    // Number can't receive texts: stop texting it and close this quote.
    if (reply.kind === 'nosms') {
      await db.patchWhere('yards', 'phone=eq.' + encodeURIComponent(from), { sms_ok: false });
      await db.update('quotes', q.id, { status: 'failed', reply: body, replied_at: now });
      await notifyAdmin(`${q.yard_name} can't get texts`, `${q.yard_name} ${from} auto-replied:\n${body}\n\nWe won't text them anymore. Call them if needed (${refTxt}).`);
      await maybeDispatchNow(q.request_id);
      return twiml(res);
    }

    // A real answer from the yard: keep texting it in future requests (only responders and signups get texts)
    await db.patchWhere('yards', 'phone=eq.' + encodeURIComponent(from) + '&responder=is.false', { responder: true }).catch(() => {});

    if (reply.kind === 'no') {
      await db.update('quotes', q.id, { status: 'no', reply: body, replied_at: now });
      await maybeDispatchNow(q.request_id);
      return twiml(res, Y.noText());
    }

    if (reply.kind === 'yes' && reply.priceCents) {
      await db.update('quotes', q.id, { status: 'yes', price_cents: reply.priceCents, reply: body, replied_at: now });
      if (r && r.status !== 'paid' && !r.offer_sent_at) {
        await db.patchWhere('requests', 'id=eq.' + r.id + '&first_yes_at=is.null', { first_yes_at: now });
        await maybeDispatchNow(q.request_id);
        return twiml(res, Y.gotPriceText());
      }
      return twiml(res, Y.alreadyFoundText());
    }

    if (reply.kind === 'yes') {
      await db.update('quotes', q.id, { status: 'unclear', reply: body, replied_at: now });
      return twiml(res, Y.askPriceText());
    }

    await db.update('quotes', q.id, { status: 'unclear', reply: body, replied_at: now });
    await notifyAdmin(`Unclear yard reply ${refTxt} from ${q.yard_name}`, `${q.yard_name} ${from} wrote:\n${body}\n\nRequest: ${r ? r.part + ' - ' + r.year + ' ' + r.make + ' ' + r.model : q.request_id}\nNo automatic reply was sent. Text or call them back (${from}). If they quoted a price, add it in the admin panel.`);
    return twiml(res);
  } catch (e) {
    console.error('sms-inbound', e);
    await notifyAdmin('SMS reply error from ' + from, `Message:\n${body}\n\nError: ${e.message}`);
    return twiml(res);
  }
};

// Latest request from this buyer's phone. Matches +1XXXXXXXXXX and the formats people type.
async function findBuyerRequest(e164) {
  const d = String(e164 || '').replace(/\D/g, '').slice(-10);
  if (d.length !== 10) return null;
  const a = d.slice(0, 3), b = d.slice(3, 6), c = d.slice(6);
  const forms = [d, '1' + d, '+1' + d, `${a}-${b}-${c}`, `(${a}) ${b}-${c}`, `(${a})${b}-${c}`, `${a} ${b} ${c}`, `${a}.${b}.${c}`, `+1 ${a}-${b}-${c}`, `+1 (${a}) ${b}-${c}`, `1-${a}-${b}-${c}`];
  const or = '(' + forms.map((f) => 'phone.eq.' + encodeURIComponent('"' + f + '"')).join(',') + ')';
  const rows = await db.list('requests', 'or=' + or + '&order=created_at.desc&limit=1');
  return rows[0] || null;
}

// If every contacted yard has answered, send the buyer the best offer right away.
async function maybeDispatchNow(requestId) {
  const pending = await db.list('quotes', 'request_id=eq.' + requestId + '&status=in.(sent,unclear)&limit=1');
  if (pending.length) return;
  try { await sendBestOffer(requestId); } catch (e) { console.error('dispatch now', e.message); }
}

module.exports.parseReply = parseReply;
