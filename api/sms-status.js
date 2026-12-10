// Twilio delivery report for texts sent to yards. A 30006 ("landline or unreachable carrier")
// means the number can't receive SMS: mark the yard as landline so it isn't texted again
// (it still gets the request by email and shows up in the "call these" list).
const db = require('../lib/db');
const { readRaw } = require('../lib/util');
const { verifyTwilio, toE164 } = require('../lib/sms');

module.exports = async (req, res) => {
  const raw = (await readRaw(req)).toString('utf8');
  const p = Object.fromEntries(new URLSearchParams(raw));
  const url = (process.env.SITE_URL || 'https://wreckly.ca').replace(/\/$/, '') + '/api/sms-status';
  if (!verifyTwilio(url, p, req.headers['x-twilio-signature'])) {
    res.statusCode = 403; return res.end('Forbidden');
  }
  try {
    if (String(p.ErrorCode) === '30006') {
      const to = toE164(p.To) || p.To;
      await db.patchWhere('yards', 'phone=eq.' + encodeURIComponent(to) + '&landline=is.false', { landline: true });
      if (p.MessageSid) {
        await db.patchWhere('quotes', 'sms_sid=eq.' + encodeURIComponent(p.MessageSid), { status: 'failed', error: 'landline (Twilio 30006)' });
      }
      console.log('sms-status: flagged landline', to);
    }
  } catch (e) { console.error('sms-status', e.message); }
  res.statusCode = 204; res.end();
};
