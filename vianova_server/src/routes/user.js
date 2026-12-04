'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const crypto = require('crypto');
const { signUser, signKiosk, authUser, authKiosk, newToken } = require('../auth');
const { sendVerifyMail, sendResetMail, sendKioskWelcomeMail, mailMode } = require('../mail');
const gmo = require('../gmo');
const { mapBike, mapRental, mapNews, mapStore, reAlnum, reEmail, validPw, genRentalId, genOrderId, memberRank, RANKS } = require('../util');

// Tiny in-memory attempt limiter (per key, sliding window). Enough to stop
// password guessing against the shop-terminal login and reset-mail flooding.
const attempts = new Map();
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  attempts.set(key, list);
  return list.length > max;
}

const router = express.Router();

const publicUser = (u) => ({ memberId: u.member_id, email: u.email, emailVerified: !!u.email_verified });

// Shape the register/resend response around what was actually sent:
//  - mock mode    -> return the confirm link so it can be opened in dev
//  - ethereal     -> return the Ethereal preview URL so the mail can be viewed
//  - real SMTP    -> nothing extra; the user opens the link from their inbox
function mailResponse(result) {
  const out = { ok: true, mailSent: !!result.sent };
  if (mailMode() === 'mock') out.devConfirmUrl = result.url;
  if (result.preview) out.previewUrl = result.preview;
  return out;
}

// Base URL for email links: explicit PUBLIC_URL, otherwise derived from the
// request (works on Render / behind an HTTPS proxy with trust proxy enabled).
const reqBase = (req) => (config.publicUrlSet ? config.publicUrl : `${req.protocol}://${req.get('host')}`);

/* ---------- register + email confirmation ---------- */
router.post('/register', async (req, res) => {
  const memberId = String(req.body.memberId || '').trim();
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');

  if (!memberId || !reAlnum(memberId) || memberId.length > 12) return res.status(400).json({ error: 'INVALID_ID' });
  if (!reEmail(email)) return res.status(400).json({ error: 'INVALID_EMAIL' });
  if (!validPw(password)) return res.status(400).json({ error: 'WEAK_PASSWORD' });
  if (db.prepare('SELECT 1 FROM users WHERE member_id=?').get(memberId)) return res.status(409).json({ error: 'ID_TAKEN' });

  const token = newToken();
  db.prepare(
    `INSERT INTO users (member_id,email,password_hash,email_verified,verify_token,created_at)
     VALUES (?,?,?,0,?,?)`,
  ).run(memberId, email, bcrypt.hashSync(password, 10), token, new Date().toISOString());

  const result = await sendVerifyMail(email, token, reqBase(req));
  res.json(mailResponse(result));
});

router.post('/resend', async (req, res) => {
  const key = String(req.body.memberId || req.body.email || '').trim();
  const u = db.prepare('SELECT * FROM users WHERE member_id=? OR email=?').get(key, key);
  if (!u) return res.status(404).json({ error: 'NOT_FOUND' });
  if (u.email_verified) return res.json({ ok: true, alreadyVerified: true });
  const token = newToken();
  db.prepare('UPDATE users SET verify_token=? WHERE member_id=?').run(token, u.member_id);
  const result = await sendVerifyMail(u.email, token, reqBase(req));
  res.json(mailResponse(result));
});

// Opened from the email link in the browser → returns an HTML page.
router.get('/confirm', (req, res) => {
  const token = String(req.query.token || '');
  const u = token && db.prepare('SELECT * FROM users WHERE verify_token=?').get(token);
  const ok = !!u;
  if (u) db.prepare('UPDATE users SET email_verified=1, verify_token=NULL WHERE member_id=?').run(u.member_id);
  res
    .status(ok ? 200 : 400)
    .type('html')
    .send(confirmPage(ok));
});

/* ---------- login ---------- */
router.post('/login', (req, res) => {
  const memberId = String(req.body.memberId || '').trim();
  const password = String(req.body.password || '');
  const u = db.prepare('SELECT * FROM users WHERE member_id=?').get(memberId);
  if (!u || !bcrypt.compareSync(password, u.password_hash)) return res.status(401).json({ error: 'BAD_CREDENTIALS' });
  if (!u.email_verified) return res.status(403).json({ error: 'EMAIL_NOT_VERIFIED', email: u.email });
  res.json({ token: signUser(u.member_id), user: publicUser(u) });
});

// 「パスワードを忘れた方」: email a reset link to every account on that address
// (or the one member ID). Always answers ok, so it never reveals whether an
// address is registered.
router.post('/forgot', async (req, res) => {
  const key = String(req.body.email || req.body.memberId || '').trim();
  if (!key || tooMany('forgot:' + req.ip, 5, 15 * 60 * 1000) || tooMany('forgot:' + key.toLowerCase(), 3, 60 * 60 * 1000)) {
    return res.json({ ok: true });
  }
  const users = db
    .prepare('SELECT * FROM users WHERE member_id=? OR lower(email)=lower(?) LIMIT 5')
    .all(key, key);
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  for (const u of users) {
    const token = newToken();
    db.prepare('UPDATE users SET reset_token=?, reset_expires=? WHERE member_id=?').run(token, expires, u.member_id);
    await sendResetMail(u.email, token, reqBase(req), u.member_id);
  }
  res.json({ ok: true });
});

// Password (re)set page opened from the emailed link. Also used by members
// created at a shop terminal to choose their first password. Opening the link
// proves the inbox, so a successful set also verifies the email address.
const resetUser = (token) => {
  if (!token) return null;
  const u = db.prepare('SELECT * FROM users WHERE reset_token=?').get(token);
  return u && u.reset_expires && u.reset_expires > new Date().toISOString() ? u : null;
};

router.get('/reset', (req, res) => {
  const token = String(req.query.token || '');
  const u = resetUser(token);
  if (!u) return res.status(400).type('html').send(resetInvalidPage());
  res.type('html').send(resetFormPage(token, u.member_id, ''));
});

router.post('/reset', (req, res) => {
  const token = String(req.body.token || '');
  const u = resetUser(token);
  if (!u) return res.status(400).type('html').send(resetInvalidPage());
  const pw = String(req.body.password || '');
  if (!validPw(pw)) {
    return res.status(400).type('html').send(resetFormPage(token, u.member_id, 'パスワードは8文字以上で、英字と数字を両方含めてください。'));
  }
  if (pw !== String(req.body.password2 || '')) {
    return res.status(400).type('html').send(resetFormPage(token, u.member_id, '確認用のパスワードが一致しません。'));
  }
  db.prepare(
    'UPDATE users SET password_hash=?, email_verified=1, verify_token=NULL, reset_token=NULL, reset_expires=NULL WHERE member_id=?',
  ).run(bcrypt.hashSync(pw, 10), u.member_id);
  res.type('html').send(resetDonePage(u.member_id));
});

router.get('/me', authUser, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE member_id=?').get(req.memberId);
  if (!u) return res.status(401).json({ error: 'AUTH_REQUIRED' });
  res.json({ user: publicUser(u) });
});

// Account deletion (退会) — store-review requirement. Refused while a rental or
// lease is active; completed rental records are retained for bookkeeping/legal
// purposes (stated in the privacy policy), only the login account is removed.
router.delete('/me', authUser, (req, res) => {
  const active = db
    .prepare(
      `SELECT 1 FROM rentals WHERE member_id=?
         AND (returned_at IS NULL OR returned_at='')
         AND (payment_status IS NULL OR payment_status IN ('paid','pending'))`,
    )
    .get(req.memberId);
  if (active) return res.status(409).json({ error: 'ACTIVE_RENTAL' });
  db.prepare('DELETE FROM users WHERE member_id=?').run(req.memberId);
  res.json({ ok: true });
});

// Membership rank (会員ランク) + the benefit text of every rank, so the app can
// show what the customer has now and what the next rank unlocks.
router.get('/membership', authUser, (req, res) => {
  const benefits = {};
  for (const r of RANKS) {
    benefits[r] = db.prepare('SELECT value FROM settings WHERE key=?').get('rank_benefit_' + r)?.value || '';
  }
  const u = db.prepare('SELECT purchase_type FROM users WHERE member_id=?').get(req.memberId);
  res.json({
    rank: memberRank(req.memberId),
    ranks: RANKS,
    benefits,
    purchaseType: (u && u.purchase_type) || '',
  });
});

/* ---------- public data ---------- */
router.get('/bikes', (_req, res) => {
  res.json({ bikes: db.prepare('SELECT * FROM bikes').all().map(mapBike) });
});

router.get('/terms', (_req, res) => {
  const rows = db.prepare('SELECT lang,text FROM terms').all();
  const terms = { ja: '', en: '', zh: '', ko: '' };
  for (const r of rows) terms[r.lang] = r.text;
  res.json({ terms });
});

router.get('/stores', (_req, res) => {
  res.json({ stores: db.prepare('SELECT * FROM stores ORDER BY name').all().map(mapStore) });
});

/* ---------- member data (auth) ---------- */
router.get('/news', authUser, (req, res) => {
  const rows = db
    .prepare("SELECT * FROM news WHERE target='' OR target=? ORDER BY date DESC")
    .all(req.memberId);
  res.json({ news: rows.map(mapNews) });
});

router.get('/rentals', authUser, (req, res) => {
  // The certificate shows active (not returned), paid rentals only. NULL
  // payment_status = legacy/admin rows, treated as paid.
  const rows = db
    .prepare(
      `SELECT * FROM rentals WHERE member_id=?
         AND (returned_at IS NULL OR returned_at='')
         AND (payment_status IS NULL OR payment_status='paid')
       ORDER BY started_at DESC`,
    )
    .all(req.memberId);
  res.json({ rentals: rows.map(mapRental) });
});

/* ---------- rental application + payment ---------- */
// Validate the application and snapshot bike/store into a rentals row.
// paymentStatus 'paid' (mock/immediate) or 'pending' (awaiting GMO result).
function insertRentalRow(req, opts) {
  const { bikeId, storeId, name, birth, postalCode, addr, tel } = req.body || {};
  const bike = db.prepare('SELECT * FROM bikes WHERE id=?').get(String(bikeId || ''));
  if (!bike) return { error: 'BIKE_NOT_FOUND', status: 404 };
  if (bike.rented) return { error: 'BIKE_UNAVAILABLE', status: 409 };
  if (!name || !birth || !addr || !tel) return { error: 'INVALID_FIELDS', status: 400 };
  const store = storeId ? db.prepare('SELECT * FROM stores WHERE id=?').get(String(storeId)) : null;

  const rentalId = genRentalId();
  const orderId = genOrderId(rentalId);
  const paid = opts.paymentStatus === 'paid';
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO rentals (rental_id,member_id,bike_id,bike_name,spec_short,price_monthly,
        customer_name,birthdate,postal_code,address,phone,started_at,product_type,
        bike_color,bike_security_no,order_id,payment_status,amount,
        store_id,store_name,store_address,store_phone,store_hours,store_holiday,channel)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      rentalId, req.memberId, bike.id, bike.name, bike.spec_short, bike.price_monthly,
      String(name), String(birth), String(postalCode || ''), String(addr), String(tel),
      paid ? new Date().toISOString() : '', bike.product_type || 'rental',
      bike.color || '', bike.security_no || '', orderId, opts.paymentStatus, bike.price_monthly,
      store ? store.id : '', store ? store.name : '', store ? store.address : '',
      store ? store.phone : '', store ? store.hours : '', store ? (store.holiday || '') : '',
      opts.channel || '',
    );
    // Hold the unit immediately so it can't be double-booked while paying.
    db.prepare('UPDATE bikes SET rented = 1 WHERE id=?').run(bike.id);
  });
  tx();
  return { rentalId, orderId, amount: bike.price_monthly };
}

// Legacy/mock direct-create endpoint (kept for compatibility). The app now uses
// /payments/start, which routes to GMO when configured.
router.post('/rentals', authUser, (req, res) => {
  // With real payments on, a rental can only come from /payments/start.
  if (gmo.isConfigured()) return res.status(403).json({ error: 'PAYMENT_REQUIRED' });
  const r = insertRentalRow(req, { paymentStatus: 'paid' });
  if (r.error) return res.status(r.status).json({ error: r.error });
  const row = db.prepare('SELECT * FROM rentals WHERE rental_id=?').get(r.rentalId);
  res.json({ rental: mapRental(row) });
});

// Start payment for an application.
//  - GMO configured  → create a pending rental, return the hosted GMO URL.
//  - not configured  → mock: create a paid rental immediately, return it.
router.post('/payments/start', authUser, async (req, res) => {
  if (!gmo.isConfigured()) {
    const r = insertRentalRow(req, { paymentStatus: 'paid' });
    if (r.error) return res.status(r.status).json({ error: r.error });
    const row = db.prepare('SELECT * FROM rentals WHERE rental_id=?').get(r.rentalId);
    return res.json({ mock: true, rental: mapRental(row) });
  }

  const r = insertRentalRow(req, { paymentStatus: 'pending' });
  if (r.error) return res.status(r.status).json({ error: r.error });

  const retUrl = `${reqBase(req)}/api/payments/return?orderId=${encodeURIComponent(r.orderId)}`;
  let out;
  try {
    out = await gmo.createPaymentUrl({ orderId: r.orderId, amount: r.amount, retUrl });
  } catch (e) {
    out = { ok: false, errInfo: e.message };
  }
  if (!out.ok) {
    // Roll back the held bike + pending row so the customer can retry.
    releaseOrder(r.orderId, 'failed');
    return res.status(502).json({ error: 'GMO_URL_FAILED', detail: out.errCode || out.errInfo || '' });
  }
  res.json({ orderId: r.orderId, linkUrl: out.linkUrl, amount: r.amount });
});

// Confirm an order as paid: stamp started_at and re-assert the bike hold.
// The hold is re-asserted because a slow 結果通知 can arrive after the app has
// already released it (customer left the payment screen), which would otherwise
// leave a paid rental with the bike shown as available.
function confirmPaid(orderId, base) {
  const row = db.prepare('SELECT * FROM rentals WHERE order_id=?').get(orderId);
  if (!row) return;
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE rentals SET payment_status='paid',
         started_at=CASE WHEN started_at IS NULL OR started_at='' THEN ? ELSE started_at END
       WHERE order_id=?`,
    ).run(new Date().toISOString(), orderId);
    // Only while the rental is still running — never re-hold a returned bike.
    if (row.bike_id && !row.returned_at) {
      db.prepare('UPDATE bikes SET rented=1 WHERE id=?').run(row.bike_id);
    }
  });
  tx();
  sendKioskWelcome(orderId, base).catch((e) => console.error('[kiosk] welcome mail', orderId, e.message));
}

// Once a shop-terminal order is paid, email the customer their member ID and a
// link to set the password. Claimed with a conditional UPDATE so the 結果通知,
// the return page and the terminal's polling can't send it twice.
async function sendKioskWelcome(orderId, base) {
  const row = db.prepare('SELECT * FROM rentals WHERE order_id=?').get(orderId);
  if (!row || row.channel !== 'kiosk' || row.payment_status !== 'paid') return;
  const claim = db
    .prepare("UPDATE rentals SET welcome_sent=? WHERE order_id=? AND (welcome_sent IS NULL OR welcome_sent='')")
    .run(new Date().toISOString(), orderId);
  if (!claim.changes) return;
  const u = db.prepare('SELECT * FROM users WHERE member_id=?').get(row.member_id);
  if (!u) return;
  const token = newToken();
  const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('UPDATE users SET reset_token=?, reset_expires=? WHERE member_id=?').run(token, expires, u.member_id);
  await sendKioskWelcomeMail(u.email, token, base, {
    name: row.customer_name,
    memberId: u.member_id,
    rentalId: row.rental_id,
    bikeName: row.bike_name,
    amount: row.amount,
    storeName: row.store_name,
  });
}

// Mark a pending order failed and release its held bike.
function releaseOrder(orderId, status) {
  const row = db.prepare('SELECT * FROM rentals WHERE order_id=?').get(orderId);
  if (!row) return;
  const tx = db.transaction(() => {
    db.prepare('UPDATE rentals SET payment_status=? WHERE order_id=?').run(status, orderId);
    if (row.bike_id) db.prepare('UPDATE bikes SET rented=0 WHERE id=?').run(row.bike_id);
  });
  tx();
}

// Confirm an order only once GMO itself reports it paid for the amount we
// charged. The 結果通知, the return page and the app's status check all come
// through here, so a request that merely claims Status=CAPTURE cannot mark an
// order paid. Returns GMO's view of the order, or null when it could not ask.
async function verifyOrder(orderId, base) {
  const row = db.prepare('SELECT * FROM rentals WHERE order_id=?').get(orderId);
  // NULL payment_status = legacy/admin row, already treated as paid.
  if (!row || !gmo.isConfigured() || !row.payment_status || row.payment_status === 'paid') return null;
  let t;
  try {
    t = await gmo.searchTrade(orderId);
  } catch (e) {
    console.error('[GMO] searchTrade error', orderId, e.message);
    return null;
  }
  if (!t.ok) {
    console.warn('[GMO] searchTrade', orderId, t.errCode, t.errInfo);
    return null;
  }
  if (t.paid && t.amount === row.amount) {
    confirmPaid(orderId, base);
    console.log('[GMO] verified paid', orderId, t.status, t.amount);
  } else if (t.paid) {
    console.error('[GMO] amount mismatch', orderId, 'gmo', t.amount, 'expected', row.amount);
  }
  return t;
}

// GMO result notification (結果通知). POST application/x-www-form-urlencoded.
// Must respond with plain "0" (received OK) so GMO stops retrying.
router.post('/payments/notify', async (req, res) => {
  const n = gmo.readNotification(req.body || {});
  console.log('[GMO] notify', n.orderId, n.status, n.paid ? 'PAID' : 'not-paid');
  if (n.orderId) {
    const t = await verifyOrder(n.orderId, reqBase(req));
    // Release the held bike only when both the notification and GMO say unpaid.
    const row = db.prepare('SELECT * FROM rentals WHERE order_id=?').get(n.orderId);
    if (t && !t.paid && !n.paid && row && row.payment_status === 'pending') {
      releaseOrder(n.orderId, 'failed');
    }
  }
  res.type('text/plain').send('0');
});

// Browser return target after the GMO page (戻り先URL). GMO's "サイトに戻る"
// button submits a FORM POST here, so accept every method — a GET-only route
// fell through to the 404 handler and showed a raw JSON error to the customer.
// The posted result parameters are also applied as a safety net in case the
// 結果通知 (webhook) has not arrived yet.
router.all('/payments/return', async (req, res) => {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  const n = gmo.readNotification(src);
  if (n.orderId) await verifyOrder(n.orderId, reqBase(req));
  // Shop-terminal orders go back to the in-store page, which shows the result.
  if (String(req.query.to || '') === 'kiosk') {
    const oid = String(req.query.orderId || n.orderId || '').replace(/[^A-Za-z0-9]/g, '');
    return res.redirect(303, `/store/?order=${oid}`);
  }
  res.type('html').send(returnPage());
});

// The app polls this after the WebView returns, to learn the final status.
router.get('/payments/:orderId/status', authUser, async (req, res) => {
  let row = db.prepare('SELECT * FROM rentals WHERE order_id=? AND member_id=?').get(req.params.orderId, req.memberId);
  if (!row) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
  if (row.payment_status && row.payment_status !== 'paid') {
    await verifyOrder(row.order_id, reqBase(req));
    row = db.prepare('SELECT * FROM rentals WHERE order_id=?').get(row.order_id);
  }
  res.json({ paymentStatus: row.payment_status || 'paid', rentalId: row.rental_id });
});

// User backed out of the GMO page — release the hold if still pending.
router.post('/payments/:orderId/cancel', authUser, (req, res) => {
  const row = db.prepare('SELECT * FROM rentals WHERE order_id=? AND member_id=?').get(req.params.orderId, req.memberId);
  if (row && row.payment_status === 'pending') releaseOrder(req.params.orderId, 'failed');
  res.json({ ok: true });
});

/* ---------- shop terminal (店頭申込 iPad, served at /store) ---------- */
// A shop iPad is registered once with the shared STORE_KIOSK_PASSWORD and a
// store; from then on customers apply and pay on it. Each application creates
// a new member (never attaches to an existing account, so a mistyped email
// can't expose someone else's contract) and, once paid, emails the member ID
// plus a link to set the password for the app.

router.post('/kiosk/login', (req, res) => {
  if (!config.kioskPassword) return res.status(503).json({ error: 'KIOSK_DISABLED' });
  if (tooMany('kiosk:' + req.ip, 10, 15 * 60 * 1000)) return res.status(429).json({ error: 'TOO_MANY_ATTEMPTS' });
  const given = crypto.createHash('sha256').update(String(req.body.password || '').trim()).digest();
  const want = crypto.createHash('sha256').update(config.kioskPassword).digest();
  if (!crypto.timingSafeEqual(given, want)) return res.status(401).json({ error: 'BAD_PASSWORD' });
  const store = db.prepare('SELECT * FROM stores WHERE id=?').get(String(req.body.storeId || ''));
  if (!store) return res.status(404).json({ error: 'STORE_NOT_FOUND' });
  res.json({ token: signKiosk(store.id), store: mapStore(store) });
});

// 郵便番号 → 住所 for the terminal (zipaddress.net, fetched server-side so the
// browser page doesn't depend on that API's CORS headers).
router.get('/kiosk/postal', authKiosk, (req, res) => {
  const zip = String(req.query.zip || '').replace(/[^0-9]/g, '');
  if (zip.length !== 7) return res.json({ address: '' });
  const https = require('https');
  const r = https.get(`https://api.zipaddress.net/?zipcode=${zip}`, { timeout: 5000 }, (up) => {
    let body = '';
    up.on('data', (c) => (body += c));
    up.on('end', () => {
      try {
        const j = JSON.parse(body);
        res.json({ address: j && j.code === 200 && j.data && j.data.fullAddress ? String(j.data.fullAddress) : '' });
      } catch {
        res.json({ address: '' });
      }
    });
  });
  r.on('timeout', () => r.destroy(new Error('timeout')));
  r.on('error', () => { if (!res.headersSent) res.json({ address: '' }); });
});

router.get('/kiosk/me', authKiosk, (req, res) => {
  const store = db.prepare('SELECT * FROM stores WHERE id=?').get(req.kioskStoreId);
  // A deleted store un-registers its terminals.
  if (!store) return res.status(401).json({ error: 'KIOSK_AUTH_REQUIRED' });
  res.json({ store: mapStore(store), payment: gmo.isConfigured() ? 'gmo' : 'mock' });
});

function genKioskMemberId() {
  for (;;) {
    const id = 'VN' + String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    if (!db.prepare('SELECT 1 FROM users WHERE member_id=?').get(id)) return id;
  }
}

router.post('/kiosk/apply', authKiosk, async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim();
  const birth = String(b.birth || '').trim();
  if (!reEmail(email) || !/^\d{4}-\d{2}-\d{2}$/.test(birth)) return res.status(400).json({ error: 'INVALID_FIELDS' });
  for (const k of ['name', 'addr', 'tel']) {
    if (!String(b[k] || '').trim()) return res.status(400).json({ error: 'INVALID_FIELDS' });
  }
  const bike = db.prepare('SELECT * FROM bikes WHERE id=?').get(String(b.bikeId || ''));
  if (!bike) return res.status(404).json({ error: 'BIKE_NOT_FOUND' });
  if (bike.rented) return res.status(409).json({ error: 'BIKE_UNAVAILABLE' });

  // New member with an unusable random password; the welcome mail's link sets
  // the real one (and verifies the address).
  const memberId = genKioskMemberId();
  db.prepare(
    `INSERT INTO users (member_id,email,password_hash,email_verified,verify_token,created_at)
     VALUES (?,?,?,0,NULL,?)`,
  ).run(memberId, email, bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10), new Date().toISOString());

  req.memberId = memberId;
  req.body = {
    bikeId: bike.id,
    storeId: req.kioskStoreId,
    name: String(b.name).trim(),
    birth,
    postalCode: String(b.postalCode || '').trim(),
    addr: String(b.addr).trim(),
    tel: String(b.tel).trim(),
  };
  const mock = !gmo.isConfigured();
  const r = insertRentalRow(req, { paymentStatus: mock ? 'paid' : 'pending', channel: 'kiosk' });
  if (r.error) {
    db.prepare('DELETE FROM users WHERE member_id=?').run(memberId);
    return res.status(r.status).json({ error: r.error });
  }
  const base = reqBase(req);
  if (mock) {
    await sendKioskWelcome(r.orderId, base);
    return res.json({ mock: true, orderId: r.orderId });
  }

  const retUrl = `${base}/api/payments/return?orderId=${encodeURIComponent(r.orderId)}&to=kiosk`;
  let out;
  try {
    out = await gmo.createPaymentUrl({ orderId: r.orderId, amount: r.amount, retUrl });
  } catch (e) {
    out = { ok: false, errInfo: e.message };
  }
  if (!out.ok) {
    releaseOrder(r.orderId, 'failed');
    return res.status(502).json({ error: 'GMO_URL_FAILED', detail: out.errCode || out.errInfo || '' });
  }
  res.json({ orderId: r.orderId, linkUrl: out.linkUrl, amount: r.amount });
});

// The terminal's own orders only (same store, kiosk channel).
const kioskOrder = (req) =>
  db
    .prepare("SELECT * FROM rentals WHERE order_id=? AND channel='kiosk' AND store_id=?")
    .get(String(req.params.orderId), req.kioskStoreId);

router.get('/kiosk/orders/:orderId', authKiosk, async (req, res) => {
  let row = kioskOrder(req);
  if (!row) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
  if (row.payment_status === 'pending') {
    await verifyOrder(row.order_id, reqBase(req));
    row = kioskOrder(req);
  }
  const u = db.prepare('SELECT email FROM users WHERE member_id=?').get(row.member_id);
  res.json({
    paymentStatus: row.payment_status || 'paid',
    rentalId: row.rental_id,
    memberId: row.member_id,
    email: u ? u.email : '',
    name: row.customer_name,
    bikeName: row.bike_name,
    amount: row.amount,
  });
});

router.post('/kiosk/orders/:orderId/cancel', authKiosk, (req, res) => {
  const row = kioskOrder(req);
  if (row && row.payment_status === 'pending') releaseOrder(row.order_id, 'failed');
  // The member was created just for this application; drop it if nothing was paid.
  if (row && row.payment_status !== 'paid') {
    const paid = db
      .prepare("SELECT 1 FROM rentals WHERE member_id=? AND (payment_status IS NULL OR payment_status='paid')")
      .get(row.member_id);
    if (!paid) db.prepare('DELETE FROM users WHERE member_id=? AND email_verified=0').run(row.member_id);
  }
  res.json({ ok: true });
});

function returnPage() {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>お支払い手続き</title>
  <style>body{margin:0;font-family:system-ui,'Noto Sans JP',sans-serif;background:#F6F4EE;color:#16201F;
    display:grid;place-items:center;min-height:100vh}
  .box{background:#fff;border:1px solid #E6E8E1;border-radius:18px;padding:36px 28px;max-width:360px;width:90%;
    text-align:center;box-shadow:0 8px 30px rgba(18,58,64,.08)}
  .ic{width:76px;height:76px;border-radius:50%;background:#15B9811a;color:#15B981;display:grid;place-items:center;
    font-size:40px;margin:0 auto 16px}
  h1{font-size:20px;margin:0 0 8px}p{color:#5F706F;font-size:14px;line-height:1.7;margin:0}</style></head>
  <body><div class="box"><div class="ic">✓</div><h1>お手続きを受け付けました</h1>
  <p>アプリに戻って結果をご確認ください。この画面は自動的に閉じられます。</p></div></body></html>`;
}

const escHtml = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function pageShell(title, inner) {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escHtml(title)}</title>
  <style>body{margin:0;font-family:system-ui,'Noto Sans JP',sans-serif;background:#F6F4EE;color:#16201F;
    display:grid;place-items:center;min-height:100vh}
  .box{background:#fff;border:1px solid #E6E8E1;border-radius:18px;padding:32px 26px;max-width:380px;width:90%;
    box-shadow:0 8px 30px rgba(18,58,64,.08)}
  .c{text-align:center}
  .ic{width:72px;height:72px;border-radius:50%;display:grid;place-items:center;font-size:36px;margin:0 auto 14px}
  h1{font-size:20px;margin:0 0 8px}p{color:#5F706F;font-size:14px;line-height:1.7;margin:0}
  .id{font-size:22px;font-weight:800;letter-spacing:1px;color:#123A40;margin:6px 0 14px}
  label{display:block;font-size:13px;font-weight:700;color:#3D4D4B;margin:16px 0 6px}
  input{box-sizing:border-box;width:100%;font-size:17px;padding:12px 13px;border:1.5px solid #E6E8E1;border-radius:11px}
  input:focus{outline:none;border-color:#15B981}
  .err{background:#FDEEE8;color:#B4441F;border-radius:10px;padding:10px 12px;font-size:13px;margin-top:14px}
  button{margin-top:22px;width:100%;background:#15B981;color:#fff;border:0;border-radius:12px;font-size:16px;font-weight:700;padding:14px}
  .hint{font-size:12px;color:#9aa6a2;margin-top:6px}</style></head>
  <body><div class="box">${inner}</div></body></html>`;
}

function resetFormPage(token, memberId, error) {
  return pageShell(
    'パスワードの設定',
    `<h1>パスワードの設定</h1>
    <p>アプリにログインするためのパスワードを決めてください。</p>
    <label>会員ID</label><div class="id">${escHtml(memberId)}</div>
    <form method="post" action="/api/reset">
      <input type="hidden" name="token" value="${escHtml(token)}">
      <input type="hidden" name="username" value="${escHtml(memberId)}" autocomplete="username">
      <label for="pw">新しいパスワード</label>
      <input id="pw" name="password" type="password" autocomplete="new-password" required minlength="8">
      <div class="hint">8文字以上・英字と数字を両方含める</div>
      <label for="pw2">もう一度入力</label>
      <input id="pw2" name="password2" type="password" autocomplete="new-password" required minlength="8">
      ${error ? `<div class="err">${escHtml(error)}</div>` : ''}
      <button type="submit">設定する</button>
    </form>`,
  );
}

function resetInvalidPage() {
  return pageShell(
    'リンクが無効です',
    `<div class="c"><div class="ic" style="background:#E8643C1a;color:#E8643C">!</div>
    <h1>リンクが無効です</h1>
    <p>リンクの有効期限が切れているか、すでに使用済みです。アプリのログイン画面の「パスワードを忘れた方」から、もう一度お手続きください。</p></div>`,
  );
}

function resetDonePage(memberId) {
  return pageShell(
    'パスワードを設定しました',
    `<div class="c"><div class="ic" style="background:#15B9811a;color:#15B981">✓</div>
    <h1>パスワードを設定しました</h1>
    <p>アプリ「Vianova Cycle Pass」で、次の会員IDと設定したパスワードでログインしてください。</p>
    <div class="id">${escHtml(memberId)}</div></div>`,
  );
}

function confirmPage(ok) {
  const title = ok ? 'メールアドレスを確認しました' : 'リンクが無効です';
  const sub = ok
    ? 'ご登録が完了しました。アプリに戻ってログインしてください。'
    : 'リンクの有効期限が切れているか、すでに使用済みです。アプリから再送してください。';
  const color = ok ? '#15B981' : '#E8643C';
  const mark = ok ? '✓' : '!';
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>body{margin:0;font-family:system-ui,'Noto Sans JP',sans-serif;background:#F6F4EE;color:#16201F;
    display:grid;place-items:center;min-height:100vh}
  .box{background:#fff;border:1px solid #E6E8E1;border-radius:18px;padding:36px 28px;max-width:360px;width:90%;
    text-align:center;box-shadow:0 8px 30px rgba(18,58,64,.08)}
  .ic{width:76px;height:76px;border-radius:50%;background:${color}1a;color:${color};display:grid;place-items:center;
    font-size:40px;margin:0 auto 16px}
  h1{font-size:20px;margin:0 0 8px}p{color:#5F706F;font-size:14px;line-height:1.7;margin:0}</style></head>
  <body><div class="box"><div class="ic">${mark}</div><h1>${title}</h1><p>${sub}</p></div></body></html>`;
}

module.exports = router;
