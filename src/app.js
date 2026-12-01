'use strict';
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const { getSetting, post, balance, audit, notify } = require('./db');
const { TASK_TYPES, fundedTasks, commissionFor, rewardFor, normalizePhone } = require('./money');

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const COOKIE = 'kl_session';
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** BR-9: funds received = funds not yet spent + paid to earners + commission. */
function reconcile(db) {
  const one = (sql) => db.prepare(sql).get().v;
  const funded = one("SELECT COALESCE(SUM(amount),0) v FROM ledger WHERE account LIKE 'camp:%' AND kind IN ('fund','refund')");
  const unspent = one("SELECT COALESCE(SUM(amount),0) v FROM ledger WHERE account LIKE 'camp:%'");
  const paid = one("SELECT COALESCE(SUM(amount),0) v FROM ledger WHERE account LIKE 'earner:%' AND kind = 'reward'");
  const commission = one("SELECT COALESCE(SUM(amount),0) v FROM ledger WHERE account = 'platform'");
  const ledgerTotal = one('SELECT COALESCE(SUM(amount),0) v FROM ledger');
  return { funded, unspent, paid, commission, balanced: funded === unspent + paid + commission && ledgerTotal === 0 };
}

function createApp({ db, payments, config = {} }) {
  const cfg = {
    jwtSecret: config.jwtSecret || crypto.randomBytes(32).toString('hex'),
    devOtp: !!config.devOtp,
    secureCookies: !!config.secureCookies,
    rateMax: config.rateMax ?? 10,
    sms: config.sms || ((phone, text) => console.log('[sms] to ' + phone + ': ' + text)),
  };
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  // NFR-4: baseline security headers. The interface uses only its own scripts and styles.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
    if (cfg.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(express.json({ limit: '20kb' }));
  app.use(cookieParser());

  const wrap = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res)).then((out) => { if (out !== undefined && !res.headersSent) res.json(out); }).catch(next);

  // ---- rate limiting (NFR-4) ----
  const hits = new Map();
  const limit = (name) => (req, res, next) => {
    const key = name + ':' + req.ip + ':' + (req.body && req.body.phone ? String(req.body.phone) : '');
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < now) { h = { n: 0, reset: now + 15 * 60 * 1000 }; hits.set(key, h); }
    if (++h.n > cfg.rateMax) return next(new HttpError(429, 'Too many attempts. Try again in a few minutes.'));
    next();
  };

  // ---- sessions and roles (FR-4) ----
  function setSession(res, user) {
    const token = jwt.sign({ id: user.id, role: user.role }, cfg.jwtSecret, { expiresIn: '7d' });
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: cfg.secureCookies, maxAge: 7 * 24 * 3600 * 1000 });
  }
  const auth = (...roles) => (req, res, next) => {
    try {
      const payload = jwt.verify(req.cookies[COOKIE] || '', cfg.jwtSecret);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.id);
      if (!user || user.status !== 'active') throw new HttpError(401, 'Please log in again.');
      if (roles.length && !roles.includes(user.role)) throw new HttpError(403, 'You do not have access to this area.');
      req.user = user;
      next();
    } catch (e) {
      next(e instanceof HttpError ? e : new HttpError(401, 'Please log in.'));
    }
  };

  // ---- one-time codes (FR-2, FR-5, FR-3) ----
  function issueOtp(user, purpose) {
    db.prepare('UPDATE otps SET used = 1 WHERE user_id = ? AND purpose = ? AND used = 0').run(user.id, purpose);
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    db.prepare('INSERT INTO otps (user_id, purpose, code_hash, expires_at) VALUES (?, ?, ?, ?)').run(user.id, purpose, sha(code), Date.now() + 10 * 60 * 1000);
    cfg.sms(user.phone, 'Your KaziLink code is ' + code + '. It expires in 10 minutes.');
    return code;
  }
  function checkOtp(user, purpose, code) {
    const row = db.prepare('SELECT * FROM otps WHERE user_id = ? AND purpose = ? AND used = 0 ORDER BY id DESC LIMIT 1').get(user.id, purpose);
    if (!row || row.expires_at < Date.now() || row.attempts >= 5) throw new HttpError(400, 'That code has expired. Request a new one.');
    db.prepare('UPDATE otps SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    const a = Buffer.from(sha(code)), b = Buffer.from(row.code_hash);
    if (!crypto.timingSafeEqual(a, b)) throw new HttpError(400, 'That code is not correct.');
    db.prepare('UPDATE otps SET used = 1 WHERE id = ?').run(row.id);
  }
  const userByPhone = (phone) => {
    const p = normalizePhone(phone);
    return p ? db.prepare('SELECT * FROM users WHERE phone = ?').get(p) : null;
  };
  const withDev = (obj, code) => (cfg.devOtp ? { ...obj, devOtp: code } : obj);

  // =========================================================== auth
  app.post('/api/auth/register', limit('register'), wrap(async (req) => {
    const { name, phone, email, password, role } = req.body || {};
    if (!['earner', 'advertiser'].includes(role)) throw new HttpError(400, 'Choose earner or advertiser.');
    if (typeof name !== 'string' || name.trim().length < 2 || name.length > 80) throw new HttpError(400, 'Enter your name.');
    const p = normalizePhone(phone);
    if (!p) throw new HttpError(400, 'Enter a Kenyan mobile number like 0712 345 678.');
    if (typeof password !== 'string' || password.length < 8 || password.length > 100) throw new HttpError(400, 'Password must be at least 8 characters.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
    if (db.prepare('SELECT id FROM users WHERE phone = ?').get(p)) throw new HttpError(409, 'That number is already registered.');
    const hash = await bcrypt.hash(password, 10);
    const info = db.prepare('INSERT INTO users (role, name, phone, email, password_hash) VALUES (?, ?, ?, ?, ?)').run(role, name.trim(), p, email || null, hash);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    return withDev({ message: 'We sent a code to your phone.' }, issueOtp(user, 'verify'));
  }));

  app.post('/api/auth/verify', limit('verify'), wrap(async (req, res) => {
    const user = userByPhone((req.body || {}).phone);
    if (!user || user.status !== 'pending') throw new HttpError(400, 'That code is not correct.');
    checkOtp(user, 'verify', String((req.body || {}).code || ''));
    db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(user.id);
    setSession(res, user);
    return { id: user.id, role: user.role, name: user.name };
  }));

  app.post('/api/auth/login', limit('login'), wrap(async (req, res) => {
    const { phone, password } = req.body || {};
    const user = userByPhone(phone);
    const ok = await bcrypt.compare(String(password || ''), user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) throw new HttpError(401, 'Phone number or password is not correct.');
    if (user.status === 'suspended') throw new HttpError(403, 'This account is suspended. Contact support.');
    if (user.status === 'pending') {
      const code = issueOtp(user, 'verify');
      throw new HttpError(403, 'Verify your phone number to continue.', withDev({ needsVerification: true }, code));
    }
    if (user.role === 'admin') return withDev({ needs2fa: true }, issueOtp(user, 'login2fa')); // FR-5
    setSession(res, user);
    return { id: user.id, role: user.role, name: user.name };
  }));

  app.post('/api/auth/2fa', limit('2fa'), wrap(async (req, res) => {
    const user = userByPhone((req.body || {}).phone);
    if (!user || user.role !== 'admin' || user.status !== 'active') throw new HttpError(400, 'That code is not correct.');
    checkOtp(user, 'login2fa', String((req.body || {}).code || ''));
    setSession(res, user);
    return { id: user.id, role: user.role, name: user.name };
  }));

  app.post('/api/auth/logout', (req, res) => { res.clearCookie(COOKIE); res.json({ ok: true }); });

  app.post('/api/auth/forgot', limit('forgot'), wrap(async (req) => {
    const user = userByPhone((req.body || {}).phone);
    let code;
    if (user && user.status === 'active') code = issueOtp(user, 'reset');
    return withDev({ message: 'If that number is registered, we sent a code.' }, code);
  }));

  app.post('/api/auth/reset', limit('reset'), wrap(async (req) => {
    const { phone, code, password } = req.body || {};
    const user = userByPhone(phone);
    if (!user) throw new HttpError(400, 'That code is not correct.');
    if (typeof password !== 'string' || password.length < 8 || password.length > 100) throw new HttpError(400, 'Password must be at least 8 characters.');
    checkOtp(user, 'reset', String(code || ''));
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(password, 10), user.id);
    return { message: 'Password changed. You can log in now.' };
  }));

  // Public check used by the web interface on load: signed in or not, never an error.
  app.get('/api/session', wrap(async (req) => {
    try {
      const payload = jwt.verify(req.cookies[COOKIE] || '', cfg.jwtSecret);
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.id);
      if (u && u.status === 'active') return { user: { id: u.id, role: u.role, name: u.name, phone: u.phone, idVerified: !!u.id_verified } };
    } catch (e) { /* not signed in */ }
    return { user: null };
  }));

  app.get('/api/me', auth(), wrap(async (req) => {
    const u = req.user;
    return { id: u.id, role: u.role, name: u.name, phone: u.phone, idVerified: !!u.id_verified };
  }));

  // =========================================================== earner
  const campaignCounts = `
    (SELECT COUNT(*) FROM submissions s WHERE s.campaign_id = c.id AND s.status = 'approved') AS approved,
    (SELECT COUNT(*) FROM submissions s WHERE s.campaign_id = c.id AND s.status = 'pending') AS pending`;
  const shape = (c) => {
    const total = fundedTasks(c.budget, c.price);
    return {
      id: c.id, advertiser: c.advertiser, title: c.title, type: c.type, instructions: c.instructions,
      price: c.price, reward: rewardFor(c.price, c.commission_rate), commission: commissionFor(c.price, c.commission_rate),
      budget: c.budget, status: c.status, totalSpots: total, approved: c.approved, pending: c.pending,
      spotsLeft: Math.max(0, total - c.approved - c.pending),
    };
  };

  app.get('/api/tasks', auth('earner'), wrap(async (req) => {
    const rows = db.prepare(`SELECT c.*, u.name AS advertiser, ${campaignCounts},
      (SELECT status FROM submissions s WHERE s.campaign_id = c.id AND s.earner_id = ?) AS my_status
      FROM campaigns c JOIN users u ON u.id = c.advertiser_id WHERE c.status = 'live' ORDER BY c.id DESC`).all(req.user.id);
    return rows.map((r) => ({ ...shape(r), mySubmission: r.my_status || null }));
  }));

  app.post('/api/tasks/:id/submit', auth('earner'), wrap(async (req) => {
    const proof = String((req.body || {}).proof || '').trim();
    if (proof.length < 4 || proof.length > 2000) throw new HttpError(400, 'Add a link, code or order number as proof (4 to 2000 characters).');
    const id = Number(req.params.id);
    return db.transaction(() => {
      const c = db.prepare(`SELECT c.*, '' AS advertiser, ${campaignCounts} FROM campaigns c WHERE c.id = ?`).get(id);
      if (!c || c.status !== 'live') throw new HttpError(404, 'This task is not available.');
      if (db.prepare('SELECT 1 FROM submissions WHERE campaign_id = ? AND earner_id = ?').get(id, req.user.id)) throw new HttpError(409, 'You have already submitted this task.'); // BR-7
      if (shape(c).spotsLeft < 1) throw new HttpError(409, 'All spots for this task are taken.'); // BR-6
      const info = db.prepare('INSERT INTO submissions (campaign_id, earner_id, proof) VALUES (?, ?, ?)').run(id, req.user.id, proof);
      return { id: info.lastInsertRowid, status: 'pending' };
    })();
  }));

  app.get('/api/my/submissions', auth('earner'), wrap(async (req) =>
    db.prepare(`SELECT s.id, s.status, s.proof, s.created_at AS createdAt, c.title, c.price, c.commission_rate AS rate
      FROM submissions s JOIN campaigns c ON c.id = s.campaign_id WHERE s.earner_id = ? ORDER BY s.id DESC`).all(req.user.id)
      .map((r) => ({ id: r.id, status: r.status, proof: r.proof, createdAt: r.createdAt, title: r.title, reward: rewardFor(r.price, r.rate) }))));

  app.get('/api/my/wallet', auth('earner'), wrap(async (req) => {
    const acct = 'earner:' + req.user.id;
    const pending = db.prepare(`SELECT c.price, c.commission_rate AS rate FROM submissions s JOIN campaigns c ON c.id = s.campaign_id
      WHERE s.earner_id = ? AND s.status = 'pending'`).all(req.user.id).reduce((t, r) => t + rewardFor(r.price, r.rate), 0);
    const paidOut = db.prepare("SELECT COALESCE(SUM(amount),0) v FROM withdrawals WHERE earner_id = ? AND status = 'paid'").get(req.user.id).v;
    const history = db.prepare(`SELECT l.created_at AS at, l.kind, l.amount, c.title FROM ledger l LEFT JOIN campaigns c ON c.id = l.campaign_id
      WHERE l.account = ? ORDER BY l.id DESC LIMIT 50`).all(acct);
    const withdrawals = db.prepare('SELECT id, amount, destination, status, created_at AS createdAt FROM withdrawals WHERE earner_id = ? ORDER BY id DESC LIMIT 20').all(req.user.id);
    return { available: balance(db, acct), pending, paidOut, minWithdrawal: getSetting(db, 'min_withdrawal'), idVerified: !!req.user.id_verified, history, withdrawals };
  }));

  app.post('/api/my/withdrawals', auth('earner'), wrap(async (req) => {
    const amount = (req.body || {}).amount;
    const dest = normalizePhone((req.body || {}).phone || req.user.phone);
    const min = getSetting(db, 'min_withdrawal');
    if (!req.user.id_verified) throw new HttpError(403, 'Your ID must be verified before your first withdrawal.'); // FR-13
    if (!Number.isInteger(amount) || amount < min) throw new HttpError(400, 'The minimum withdrawal is KSh ' + min + '.'); // BR-8
    if (!dest) throw new HttpError(400, 'Enter a Safaricom or Airtel number like 0712 345 678.');
    return db.transaction(() => {
      if (amount > balance(db, 'earner:' + req.user.id)) throw new HttpError(400, 'You do not have that much available.'); // BR-8
      const info = db.prepare('INSERT INTO withdrawals (earner_id, amount, destination) VALUES (?, ?, ?)').run(req.user.id, amount, dest);
      const wid = info.lastInsertRowid;
      post(db, 'withdraw_hold', [{ account: 'earner:' + req.user.id, amount: -amount }, { account: 'wd:' + wid, amount }], { ref: 'withdrawal ' + wid });
      return { id: wid, status: 'pending' };
    })();
  }));

  app.get('/api/my/notifications', auth(), wrap(async (req) =>
    db.prepare('SELECT id, text, created_at AS createdAt FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(req.user.id)));

  // =========================================================== advertiser
  app.post('/api/adv/topup', auth('advertiser'), wrap(async (req) => {
    const amount = (req.body || {}).amount;
    if (!Number.isInteger(amount) || amount < 100 || amount > 500000) throw new HttpError(400, 'Enter an amount between KSh 100 and KSh 500,000.');
    const result = await payments.collect({ phone: req.user.phone, amount });
    if (!result.ok) throw new HttpError(402, 'The payment was not completed.');
    db.transaction(() => {
      post(db, 'topup', [{ account: 'external', amount: -amount }, { account: 'adv:' + req.user.id, amount }], { ref: result.providerRef });
      audit(db, req.user.id, 'advertiser.topup', 'user ' + req.user.id, 'KSh ' + amount + ' ref ' + result.providerRef);
    })();
    return { balance: balance(db, 'adv:' + req.user.id) };
  }));

  app.get('/api/adv/summary', auth('advertiser'), wrap(async (req) => ({
    balance: balance(db, 'adv:' + req.user.id),
    commissionRate: getSetting(db, 'commission_rate'),
    minPrice: getSetting(db, 'min_price'),
    minTasks: getSetting(db, 'min_campaign_tasks'),
    types: TASK_TYPES,
  })));

  app.post('/api/adv/campaigns', auth('advertiser'), wrap(async (req) => {
    const { title, type, instructions, price, budget } = req.body || {};
    const minPrice = getSetting(db, 'min_price'), minTasks = getSetting(db, 'min_campaign_tasks');
    if (typeof title !== 'string' || title.trim().length < 5 || title.length > 120) throw new HttpError(400, 'Give the task a title of 5 to 120 characters.');
    if (!TASK_TYPES.includes(type)) throw new HttpError(400, 'Choose a task type.');
    if (typeof instructions !== 'string' || instructions.trim().length < 10 || instructions.length > 2000) throw new HttpError(400, 'Explain what to do and what proof is needed (10 to 2000 characters).');
    if (!Number.isInteger(price) || price < minPrice) throw new HttpError(400, 'Price per task must be at least KSh ' + minPrice + '.');
    if (!Number.isInteger(budget) || budget < price * minTasks) throw new HttpError(400, 'Budget must cover at least ' + minTasks + ' tasks.');
    const rate = getSetting(db, 'commission_rate');
    return db.transaction(() => {
      const bal = balance(db, 'adv:' + req.user.id);
      if (budget > bal) throw new HttpError(400, 'Your balance is KSh ' + bal + '. Add funds first.');
      const info = db.prepare('INSERT INTO campaigns (advertiser_id, title, type, instructions, price, budget, commission_rate) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(req.user.id, title.trim(), type, instructions.trim(), price, budget, rate);
      const cid = info.lastInsertRowid;
      // BR-2: the full budget is taken from the advertiser and held before the campaign can go live.
      post(db, 'fund', [{ account: 'adv:' + req.user.id, amount: -budget }, { account: 'camp:' + cid, amount: budget }], { campaignId: cid });
      audit(db, req.user.id, 'campaign.create', 'campaign ' + cid, 'budget KSh ' + budget + ', price KSh ' + price + ', rate ' + rate + '%');
      return { id: cid, status: 'pending', fundedTasks: fundedTasks(budget, price), reward: rewardFor(price, rate), commission: commissionFor(price, rate) };
    })();
  }));

  app.get('/api/adv/campaigns', auth('advertiser'), wrap(async (req) =>
    db.prepare(`SELECT c.*, '' AS advertiser, ${campaignCounts} FROM campaigns c WHERE c.advertiser_id = ? ORDER BY c.id DESC`).all(req.user.id)
      .map((c) => ({ ...shape(c), spent: c.approved * c.price, remaining: balance(db, 'camp:' + c.id) }))));

  const ownCampaign = (req) => {
    const c = db.prepare('SELECT * FROM campaigns WHERE id = ? AND advertiser_id = ?').get(Number(req.params.id), req.user.id);
    if (!c) throw new HttpError(404, 'Campaign not found.');
    return c;
  };
  app.post('/api/adv/campaigns/:id/pause', auth('advertiser'), wrap(async (req) => {
    const c = ownCampaign(req);
    if (c.status !== 'live') throw new HttpError(409, 'Only a live campaign can be paused.');
    db.prepare("UPDATE campaigns SET status = 'paused' WHERE id = ?").run(c.id);
    return { status: 'paused' };
  }));
  app.post('/api/adv/campaigns/:id/resume', auth('advertiser'), wrap(async (req) => {
    const c = ownCampaign(req);
    if (c.status !== 'paused') throw new HttpError(409, 'Only a paused campaign can be resumed.');
    db.prepare("UPDATE campaigns SET status = 'live' WHERE id = ?").run(c.id);
    return { status: 'live' };
  }));

  app.get('/api/adv/campaigns/:id/export.csv', auth('advertiser'), (req, res, next) => {
    try {
      const c = ownCampaign(req);
      const safe = (v) => {
        let s = String(v ?? '');
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
        return '"' + s.replace(/"/g, '""') + '"';
      };
      const rows = db.prepare(`SELECT s.id, u.name, s.status, s.proof, s.created_at FROM submissions s JOIN users u ON u.id = s.earner_id
        WHERE s.campaign_id = ? ORDER BY s.id`).all(c.id);
      const csv = ['submission,earner,status,proof,submitted_at'].concat(rows.map((r) => [r.id, r.name, r.status, r.proof, r.created_at].map(safe).join(','))).join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="campaign-' + c.id + '-results.csv"');
      res.send(csv);
    } catch (e) { next(e); }
  });

  // =========================================================== admin
  const admin = auth('admin');

  app.get('/api/admin/overview', admin, wrap(async () => ({
    ...reconcile(db),
    pendingCampaigns: db.prepare("SELECT COUNT(*) n FROM campaigns WHERE status = 'pending'").get().n,
    pendingSubmissions: db.prepare("SELECT COUNT(*) n FROM submissions WHERE status = 'pending'").get().n,
    pendingWithdrawals: db.prepare("SELECT COUNT(*) n FROM withdrawals WHERE status = 'pending'").get().n,
  })));

  app.get('/api/admin/queues', admin, wrap(async () => {
    const campaigns = db.prepare(`SELECT c.*, u.name AS advertiser, ${campaignCounts} FROM campaigns c JOIN users u ON u.id = c.advertiser_id
      WHERE c.status = 'pending' ORDER BY c.id`).all().map(shape);
    const submissions = db.prepare(`SELECT s.id, s.proof, s.campaign_id, u.name AS earner, c.title, c.price, c.commission_rate AS rate, a.name AS advertiser,
        (SELECT COUNT(*) FROM submissions o WHERE o.campaign_id = s.campaign_id AND o.id <> s.id AND lower(trim(o.proof)) = lower(trim(s.proof))) AS dupes
      FROM submissions s JOIN users u ON u.id = s.earner_id JOIN campaigns c ON c.id = s.campaign_id JOIN users a ON a.id = c.advertiser_id
      WHERE s.status = 'pending' ORDER BY s.id`).all().map((r) => ({
      id: r.id, earner: r.earner, title: r.title, advertiser: r.advertiser, proof: r.proof,
      reward: rewardFor(r.price, r.rate), flagged: r.dupes > 0, // FR-24
    }));
    const withdrawals = db.prepare(`SELECT w.id, w.amount, w.destination, w.created_at AS createdAt, u.name AS earner, u.id_verified AS idVerified
      FROM withdrawals w JOIN users u ON u.id = w.earner_id WHERE w.status = 'pending' ORDER BY w.id`).all();
    return { campaigns, submissions, withdrawals };
  }));

  const pendingOr409 = (table, id, label) => {
    const row = db.prepare('SELECT * FROM ' + table + ' WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, label + ' not found.');
    if (row.status !== 'pending') throw new HttpError(409, 'This ' + label.toLowerCase() + ' has already been decided.');
    return row;
  };

  app.post('/api/admin/campaigns/:id/approve', admin, wrap(async (req) => db.transaction(() => {
    const c = pendingOr409('campaigns', req.params.id, 'Campaign');
    db.prepare("UPDATE campaigns SET status = 'live' WHERE id = ?").run(c.id);
    audit(db, req.user.id, 'campaign.approve', 'campaign ' + c.id, c.title);
    notify(db, c.advertiser_id, 'Your campaign "' + c.title + '" is now live.');
    return { status: 'live' };
  })()));

  app.post('/api/admin/campaigns/:id/reject', admin, wrap(async (req) => db.transaction(() => {
    const c = pendingOr409('campaigns', req.params.id, 'Campaign');
    const held = balance(db, 'camp:' + c.id);
    db.prepare("UPDATE campaigns SET status = 'rejected' WHERE id = ?").run(c.id);
    if (held > 0) post(db, 'refund', [{ account: 'camp:' + c.id, amount: -held }, { account: 'adv:' + c.advertiser_id, amount: held }], { campaignId: c.id });
    audit(db, req.user.id, 'campaign.reject', 'campaign ' + c.id, 'refunded KSh ' + held);
    notify(db, c.advertiser_id, 'Your campaign "' + c.title + '" was not approved. KSh ' + held + ' was returned to your balance.');
    return { status: 'rejected', refunded: held };
  })()));

  app.post('/api/admin/submissions/:id/approve', admin, wrap(async (req) => db.transaction(() => {
    const s = pendingOr409('submissions', req.params.id, 'Submission');
    const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(s.campaign_id);
    if (c.status === 'rejected') throw new HttpError(409, 'This campaign was rejected.');
    if (balance(db, 'camp:' + c.id) < c.price) throw new HttpError(409, 'The campaign budget is used up.');
    const commission = commissionFor(c.price, c.commission_rate);
    const reward = c.price - commission;
    // BR-5: the reward comes only from this campaign's held budget, when a submission is approved.
    const entries = [
      { account: 'camp:' + c.id, amount: -c.price, kind: 'spend' },
      { account: 'earner:' + s.earner_id, amount: reward, kind: 'reward' },
    ];
    if (commission > 0) entries.push({ account: 'platform', amount: commission, kind: 'commission' });
    post(db, 'approve', entries, { campaignId: c.id, ref: 'submission ' + s.id });
    db.prepare("UPDATE submissions SET status = 'approved', reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(req.user.id, s.id);
    audit(db, req.user.id, 'submission.approve', 'submission ' + s.id, 'KSh ' + reward + ' to earner, KSh ' + commission + ' commission');
    notify(db, s.earner_id, 'Approved: "' + c.title + '". KSh ' + reward + ' added to your wallet.');
    return { status: 'approved', reward, commission };
  })()));

  app.post('/api/admin/submissions/:id/reject', admin, wrap(async (req) => db.transaction(() => {
    const s = pendingOr409('submissions', req.params.id, 'Submission');
    const c = db.prepare('SELECT title FROM campaigns WHERE id = ?').get(s.campaign_id);
    db.prepare("UPDATE submissions SET status = 'rejected', reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(req.user.id, s.id); // BR-6: spot reopens
    audit(db, req.user.id, 'submission.reject', 'submission ' + s.id, c.title);
    notify(db, s.earner_id, 'Not approved: "' + c.title + '". Check the instructions and proof needed.');
    return { status: 'rejected' };
  })()));

  app.post('/api/admin/withdrawals/:id/pay', admin, wrap(async (req) => {
    const id = Number(req.params.id);
    // Claim the request first so two admins cannot trigger the payout twice.
    const claimed = db.prepare("UPDATE withdrawals SET status = 'processing' WHERE id = ? AND status = 'pending'").run(id);
    if (claimed.changes !== 1) throw new HttpError(409, 'This withdrawal has already been handled.');
    const w = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
    let result;
    try { result = await payments.payout({ phone: w.destination, amount: w.amount }); } catch (e) { result = { ok: false }; }
    if (!result.ok) {
      db.prepare("UPDATE withdrawals SET status = 'pending' WHERE id = ?").run(id);
      throw new HttpError(502, 'The payment provider did not send the money. Try again.');
    }
    db.transaction(() => {
      post(db, 'payout', [{ account: 'wd:' + id, amount: -w.amount }, { account: 'external', amount: w.amount }], { ref: result.providerRef });
      db.prepare("UPDATE withdrawals SET status = 'paid', provider_ref = ?, paid_at = datetime('now') WHERE id = ?").run(result.providerRef, id);
      audit(db, req.user.id, 'withdrawal.pay', 'withdrawal ' + id, 'KSh ' + w.amount + ' to ' + w.destination + ' ref ' + result.providerRef);
      notify(db, w.earner_id, 'KSh ' + w.amount + ' was sent to ' + w.destination + '.');
    })();
    return { status: 'paid', providerRef: result.providerRef };
  }));

  app.post('/api/admin/withdrawals/:id/reject', admin, wrap(async (req) => db.transaction(() => {
    const w = pendingOr409('withdrawals', req.params.id, 'Withdrawal');
    db.prepare("UPDATE withdrawals SET status = 'rejected' WHERE id = ?").run(w.id);
    post(db, 'withdraw_release', [{ account: 'wd:' + w.id, amount: -w.amount }, { account: 'earner:' + w.earner_id, amount: w.amount }], { ref: 'withdrawal ' + w.id });
    audit(db, req.user.id, 'withdrawal.reject', 'withdrawal ' + w.id, 'KSh ' + w.amount + ' returned to wallet');
    notify(db, w.earner_id, 'Your withdrawal of KSh ' + w.amount + ' was not sent. The money is back in your wallet.');
    return { status: 'rejected' };
  })()));

  app.get('/api/admin/settings', admin, wrap(async () => ({
    commissionRate: getSetting(db, 'commission_rate'), minWithdrawal: getSetting(db, 'min_withdrawal'),
  })));

  app.put('/api/admin/settings', admin, wrap(async (req) => {
    const { commissionRate, minWithdrawal } = req.body || {};
    const set = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
    db.transaction(() => {
      if (commissionRate !== undefined) {
        if (!Number.isInteger(commissionRate) || commissionRate < 10 || commissionRate > 30) throw new HttpError(400, 'Commission must be a whole number from 10 to 30 percent.');
        set.run(String(commissionRate), 'commission_rate'); // FR-26: new campaigns only
        audit(db, req.user.id, 'settings.commission', 'commission_rate', commissionRate + '%');
      }
      if (minWithdrawal !== undefined) {
        if (!Number.isInteger(minWithdrawal) || minWithdrawal < 100 || minWithdrawal > 10000) throw new HttpError(400, 'Minimum withdrawal must be between KSh 100 and KSh 10,000.');
        set.run(String(minWithdrawal), 'min_withdrawal');
        audit(db, req.user.id, 'settings.min_withdrawal', 'min_withdrawal', 'KSh ' + minWithdrawal);
      }
    })();
    return { commissionRate: getSetting(db, 'commission_rate'), minWithdrawal: getSetting(db, 'min_withdrawal') };
  }));

  app.get('/api/admin/users', admin, wrap(async () =>
    db.prepare('SELECT id, role, name, phone, status, id_verified AS idVerified, created_at AS createdAt FROM users ORDER BY id DESC LIMIT 200').all()));

  const targetUser = (req) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u) throw new HttpError(404, 'User not found.');
    return u;
  };
  app.post('/api/admin/users/:id/suspend', admin, wrap(async (req) => {
    const u = targetUser(req);
    if (u.role === 'admin') throw new HttpError(403, 'Admin accounts cannot be suspended here.');
    db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(u.id);
    audit(db, req.user.id, 'user.suspend', 'user ' + u.id, u.name);
    return { status: 'suspended' };
  }));
  app.post('/api/admin/users/:id/reinstate', admin, wrap(async (req) => {
    const u = targetUser(req);
    if (u.status !== 'suspended') throw new HttpError(409, 'This account is not suspended.');
    db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(u.id);
    audit(db, req.user.id, 'user.reinstate', 'user ' + u.id, u.name);
    return { status: 'active' };
  }));
  app.post('/api/admin/users/:id/verify-id', admin, wrap(async (req) => {
    const u = targetUser(req);
    if (u.role !== 'earner') throw new HttpError(400, 'Only earners need ID verification.');
    db.prepare('UPDATE users SET id_verified = 1 WHERE id = ?').run(u.id);
    audit(db, req.user.id, 'user.verify_id', 'user ' + u.id, u.name);
    notify(db, u.id, 'Your ID was verified. You can now withdraw.');
    return { idVerified: true };
  }));

  app.get('/api/admin/audit', admin, wrap(async () =>
    db.prepare(`SELECT a.id, a.action, a.target, a.detail, a.created_at AS createdAt, u.name AS actor
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.id DESC LIMIT 100`).all()));

  // =========================================================== static files and errors
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
    if (err.type === 'entity.parse.failed' || err.status === 400) return res.status(400).json({ error: 'Invalid request.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong. Try again.' });
  });

  return app;
}

module.exports = { createApp, reconcile, HttpError };
