'use strict';
// Tests mapped to the SRS: business rules BR-1 to BR-10, key functional requirements and acceptance criteria.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { openDb } = require('../src/db');
const { createApp, reconcile } = require('../src/app');
const { sandbox } = require('../src/payments');
const { fundedTasks, commissionFor, rewardFor, normalizePhone } = require('../src/money');

let db, server, base, appRef, seq = 0;

function client() {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: res.status, body: json, text };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b) };
}

const nextPhone = () => '0711' + String(++seq).padStart(6, '0');

async function signUp(role, name = role + ' ' + seq) {
  const c = client();
  const phone = nextPhone();
  const r = await c.post('/api/auth/register', { name, phone, password: 'password-123', role });
  assert.equal(r.status, 200, r.text);
  const v = await c.post('/api/auth/verify', { phone, code: r.body.devOtp });
  assert.equal(v.status, 200, v.text);
  return { c, phone, id: v.body.id };
}

async function adminClient() {
  const phone = '0700999001';
  if (!db.prepare('SELECT 1 FROM users WHERE phone = ?').get('254700999001')) {
    db.prepare("INSERT INTO users (role, name, phone, password_hash, status) VALUES ('admin', 'Admin', '254700999001', ?, 'active')").run(bcrypt.hashSync('admin-pass-123', 4));
  }
  const c = client();
  const l = await c.post('/api/auth/login', { phone, password: 'admin-pass-123' });
  assert.equal(l.body.needs2fa, true);
  const t = await c.post('/api/auth/2fa', { phone, code: l.body.devOtp });
  assert.equal(t.status, 200, t.text);
  return c;
}

async function fundedAdvertiser(amount = 20000) {
  const adv = await signUp('advertiser');
  const r = await adv.c.post('/api/adv/topup', { amount });
  assert.equal(r.status, 200, r.text);
  return adv;
}

async function newCampaign(adv, admin, { price = 50, budget = 5000, approve = true } = {}) {
  const title = 'Share our product ' + (++seq);
  const r = await adv.c.post('/api/adv/campaigns', { title, type: 'Share', instructions: 'Post it and send us a screenshot link.', price, budget });
  assert.equal(r.status, 200, r.text);
  if (approve) assert.equal((await admin.post('/api/admin/campaigns/' + r.body.id + '/approve')).status, 200);
  return { ...r.body, title };
}

before(async () => {
  db = openDb(':memory:');
  const app = createApp({ db, payments: sandbox, config: { devOtp: true, rateMax: 100000, sms: () => {} } });
  appRef = app;
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());

describe('money rules (BR-3, BR-4)', () => {
  test('funded tasks round down', () => {
    assert.equal(fundedTasks(5000, 50), 100);
    assert.equal(fundedTasks(5010, 50), 100);
    assert.equal(fundedTasks(499, 50), 9);
  });
  test('worked example: KSh 5,000 at KSh 50 and 20 percent', () => {
    assert.equal(commissionFor(50, 20), 10);
    assert.equal(rewardFor(50, 20), 40);
    const approved = 30;
    assert.equal(approved * rewardFor(50, 20), 1200);
    assert.equal(approved * commissionFor(50, 20), 300);
    assert.equal(5000 - approved * 50, 3500);
  });
  test('reward plus commission always equals the price', () => {
    for (const price of [20, 33, 50, 75, 151, 999]) for (const rate of [10, 15, 20, 25, 30]) {
      assert.equal(rewardFor(price, rate) + commissionFor(price, rate), price);
    }
  });
  test('phone numbers are normalised', () => {
    assert.equal(normalizePhone('0712 345 678'), '254712345678');
    assert.equal(normalizePhone('+254712345678'), '254712345678');
    assert.equal(normalizePhone('0112345678'), '254112345678');
    assert.equal(normalizePhone('12345'), null);
  });
});

describe('accounts and access (FR-1 to FR-6)', () => {
  test('a new account cannot log in until the phone is verified, then can', async () => {
    const c = client();
    const phone = nextPhone();
    const reg = await c.post('/api/auth/register', { name: 'Test Person', phone, password: 'password-123', role: 'earner' });
    assert.equal(reg.status, 200);
    assert.equal((await c.get('/api/me')).status, 401);
    const early = await c.post('/api/auth/login', { phone, password: 'password-123' });
    assert.equal(early.status, 403);
    assert.equal(early.body.needsVerification, true);
    const wrong = await c.post('/api/auth/verify', { phone, code: '000000' === early.body.devOtp ? '111111' : '000000' });
    assert.equal(wrong.status, 400);
    assert.equal((await c.post('/api/auth/verify', { phone, code: early.body.devOtp })).status, 200);
    assert.equal((await c.get('/api/me')).body.role, 'earner');
  });

  test('registration rejects weak or invalid input and duplicate numbers', async () => {
    const c = client();
    assert.equal((await c.post('/api/auth/register', { name: 'A', phone: '0712345678', password: 'password-123', role: 'earner' })).status, 400);
    assert.equal((await c.post('/api/auth/register', { name: 'Valid Name', phone: '123', password: 'password-123', role: 'earner' })).status, 400);
    assert.equal((await c.post('/api/auth/register', { name: 'Valid Name', phone: '0712345678', password: 'short', role: 'earner' })).status, 400);
    assert.equal((await c.post('/api/auth/register', { name: 'Valid Name', phone: '0712345678', password: 'password-123', role: 'admin' })).status, 400);
    const e = await signUp('earner');
    const dup = await client().post('/api/auth/register', { name: 'Someone', phone: e.phone, password: 'password-123', role: 'earner' });
    assert.equal(dup.status, 409);
  });

  test('roles only reach their own area (FR-4)', async () => {
    const earner = await signUp('earner');
    const adv = await signUp('advertiser');
    assert.equal((await client().get('/api/tasks')).status, 401);
    assert.equal((await earner.c.get('/api/admin/overview')).status, 403);
    assert.equal((await earner.c.post('/api/adv/topup', { amount: 1000 })).status, 403);
    assert.equal((await adv.c.get('/api/tasks')).status, 403);
    assert.equal((await adv.c.get('/api/admin/queues')).status, 403);
  });

  test('admin login needs a second code (FR-5)', async () => {
    const phone = '0700999001';
    await adminClient();
    const c = client();
    const l = await c.post('/api/auth/login', { phone, password: 'admin-pass-123' });
    assert.equal(l.body.needs2fa, true);
    assert.equal((await c.get('/api/admin/overview')).status, 401);
    assert.equal((await c.post('/api/auth/2fa', { phone, code: '123456' === l.body.devOtp ? '654321' : '123456' })).status, 400);
    assert.equal((await c.post('/api/auth/2fa', { phone, code: l.body.devOtp })).status, 200);
    assert.equal((await c.get('/api/admin/overview')).status, 200);
  });

  test('password reset works with a one-time code (FR-3)', async () => {
    const e = await signUp('earner');
    const f = await client().post('/api/auth/forgot', { phone: e.phone });
    const r = await client().post('/api/auth/reset', { phone: e.phone, code: f.body.devOtp, password: 'new-password-456' });
    assert.equal(r.status, 200, r.text);
    assert.equal((await client().post('/api/auth/login', { phone: e.phone, password: 'password-123' })).status, 401);
    assert.equal((await client().post('/api/auth/login', { phone: e.phone, password: 'new-password-456' })).status, 200);
  });

  test('a suspended account loses access at once (FR-6)', async () => {
    const admin = await adminClient();
    const e = await signUp('earner');
    assert.equal((await e.c.get('/api/tasks')).status, 200);
    assert.equal((await admin.post('/api/admin/users/' + e.id + '/suspend')).status, 200);
    assert.equal((await e.c.get('/api/tasks')).status, 401);
    assert.equal((await client().post('/api/auth/login', { phone: e.phone, password: 'password-123' })).status, 403);
    assert.equal((await admin.post('/api/admin/users/' + e.id + '/reinstate')).status, 200);
    assert.equal((await e.c.get('/api/tasks')).status, 200);
  });

  test('login attempts are rate limited (NFR-4)', async () => {
    const limited = createApp({ db, payments: sandbox, config: { devOtp: true, rateMax: 3, sms: () => {} } });
    const s = await new Promise((resolve) => { const x = limited.listen(0, '127.0.0.1', () => resolve(x)); });
    try {
      const url = 'http://127.0.0.1:' + s.address().port + '/api/auth/login';
      const codes = [];
      for (let i = 0; i < 5; i++) {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '0711999999', password: 'x' }) });
        codes.push(r.status);
      }
      assert.deepEqual(codes, [401, 401, 401, 429, 429]);
    } finally { s.close(); }
  });
});

describe('acceptance criterion 2: KSh 5,000 campaign at KSh 50 and 20 percent', () => {
  test('100 funded tasks; 10 approvals pay earners KSh 400 and the platform KSh 100', async () => {
    const admin = await adminClient();
    const before = (await admin.get('/api/admin/overview')).body;
    const adv = await fundedAdvertiser(5000);
    const camp = await newCampaign(adv, admin, { price: 50, budget: 5000 });
    assert.equal(camp.fundedTasks, 100);
    assert.equal(camp.reward, 40);
    assert.equal(camp.commission, 10);
    // BR-2: the budget was taken from the advertiser when the campaign was created
    assert.equal((await adv.c.get('/api/adv/summary')).body.balance, 0);

    const earners = [];
    for (let i = 0; i < 10; i++) {
      const e = await signUp('earner');
      earners.push(e);
      assert.equal((await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'https://img.example/proof-' + i + '-' + seq })).status, 200);
    }
    const ids = (await admin.get('/api/admin/queues')).body.submissions.filter((x) => x.title === camp.title).map((x) => x.id);
    assert.equal(ids.length, 10);
    for (const id of ids) assert.equal((await admin.post('/api/admin/submissions/' + id + '/approve')).status, 200);

    const after = (await admin.get('/api/admin/overview')).body;
    assert.equal(after.paid - before.paid, 400);
    assert.equal(after.commission - before.commission, 100);
    assert.equal(after.unspent - before.unspent, 4500);
    assert.equal(after.balanced, true); // acceptance criterion 3
    for (const e of earners) assert.equal((await e.c.get('/api/my/wallet')).body.available, 40);
    const c = (await adv.c.get('/api/adv/campaigns')).body[0];
    assert.equal(c.spent, 500);
    assert.equal(c.remaining, 4500);
  });
});

describe('business rules for tasks', () => {
  test('BR-1: earners cannot deposit money or fund anything', async () => {
    const e = await signUp('earner');
    for (const path of ['/api/adv/topup', '/api/my/deposit', '/api/adv/campaigns']) {
      const r = await e.c.post(path, { amount: 1000 });
      assert.ok([403, 404].includes(r.status), path + ' returned ' + r.status);
    }
    assert.equal((await e.c.get('/api/my/wallet')).body.available, 0);
  });

  test('BR-2: a campaign needs the full budget in the advertiser balance', async () => {
    const adv = await fundedAdvertiser(1000);
    const r = await adv.c.post('/api/adv/campaigns', { title: 'Too big a campaign', type: 'Share', instructions: 'Do the thing and send proof.', price: 50, budget: 1500 });
    assert.equal(r.status, 400);
    assert.equal((await adv.c.get('/api/adv/summary')).body.balance, 1000);
  });

  test('campaign input is validated', async () => {
    const adv = await fundedAdvertiser(10000);
    const base = { title: 'A valid title here', type: 'Share', instructions: 'Do the thing and send proof.', price: 50, budget: 1000 };
    const bad = [{ price: 10 }, { price: 50.5 }, { budget: 400 }, { type: 'Gambling' }, { title: 'abc' }, { instructions: 'short' }, { budget: -5 }];
    for (const patch of bad) assert.equal((await adv.c.post('/api/adv/campaigns', { ...base, ...patch })).status, 400, JSON.stringify(patch));
    assert.equal((await adv.c.post('/api/adv/campaigns', base)).status, 200);
  });

  test('a campaign is not visible to earners until an admin approves it', async () => {
    const admin = await adminClient();
    const adv = await fundedAdvertiser();
    const camp = await newCampaign(adv, admin, { approve: false });
    const e = await signUp('earner');
    assert.equal((await e.c.get('/api/tasks')).body.some((t) => t.id === camp.id), false);
    assert.equal((await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'https://x.example/1' })).status, 404);
    await admin.post('/api/admin/campaigns/' + camp.id + '/approve');
    assert.equal((await e.c.get('/api/tasks')).body.some((t) => t.id === camp.id), true);
  });

  test('BR-7: an earner can submit once per campaign', async () => {
    const admin = await adminClient();
    const camp = await newCampaign(await fundedAdvertiser(), admin);
    const e = await signUp('earner');
    assert.equal((await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'https://x.example/a' })).status, 200);
    assert.equal((await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'https://x.example/b' })).status, 409);
  });

  test('BR-6: a pending submission holds a spot and a rejection releases it', async () => {
    const admin = await adminClient();
    const camp = await newCampaign(await fundedAdvertiser(), admin, { price: 50, budget: 500 }); // 10 spots
    const people = [];
    for (let i = 0; i < 11; i++) people.push(await signUp('earner'));
    for (let i = 0; i < 10; i++) assert.equal((await people[i].c.post('/api/tasks/' + camp.id + '/submit', { proof: 'proof-number-' + i + '-' + camp.id })).status, 200);
    const full = await people[10].c.post('/api/tasks/' + camp.id + '/submit', { proof: 'proof-number-10-' + camp.id });
    assert.equal(full.status, 409);
    const queue = (await admin.get('/api/admin/queues')).body.submissions;
    const target = queue.find((s) => s.proof === 'proof-number-0-' + camp.id);
    assert.equal((await admin.post('/api/admin/submissions/' + target.id + '/reject')).status, 200);
    assert.equal((await people[10].c.post('/api/tasks/' + camp.id + '/submit', { proof: 'proof-number-10-' + camp.id })).status, 200);
  });

  test('a submission cannot be decided twice, so a reward is never paid twice', async () => {
    const admin = await adminClient();
    const camp = await newCampaign(await fundedAdvertiser(), admin);
    const e = await signUp('earner');
    await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'https://x.example/once-' + camp.id });
    const sub = (await admin.get('/api/admin/queues')).body.submissions.find((s) => s.proof.endsWith('once-' + camp.id));
    assert.equal((await admin.post('/api/admin/submissions/' + sub.id + '/approve')).status, 200);
    assert.equal((await admin.post('/api/admin/submissions/' + sub.id + '/approve')).status, 409);
    assert.equal((await admin.post('/api/admin/submissions/' + sub.id + '/reject')).status, 409);
    assert.equal((await e.c.get('/api/my/wallet')).body.available, 40);
  });

  test('FR-24: repeated proof inside a campaign is flagged', async () => {
    const admin = await adminClient();
    const camp = await newCampaign(await fundedAdvertiser(), admin);
    const a = await signUp('earner'), b = await signUp('earner'), c = await signUp('earner');
    await a.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'https://img.example/same-' + camp.id });
    await b.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'HTTPS://img.example/SAME-' + camp.id + ' ' });
    await c.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'https://img.example/unique-' + camp.id });
    const q = (await admin.get('/api/admin/queues')).body.submissions;
    assert.equal(q.filter((s) => s.proof.toLowerCase().includes('same-' + camp.id)).every((s) => s.flagged), true);
    assert.equal(q.find((s) => s.proof.includes('unique-' + camp.id)).flagged, false);
  });

  test('FR-22: rejecting a campaign refunds the whole budget', async () => {
    const admin = await adminClient();
    const adv = await fundedAdvertiser(3000);
    const camp = await newCampaign(adv, admin, { price: 50, budget: 2000, approve: false });
    assert.equal((await adv.c.get('/api/adv/summary')).body.balance, 1000);
    const r = await admin.post('/api/admin/campaigns/' + camp.id + '/reject');
    assert.equal(r.body.refunded, 2000);
    assert.equal((await adv.c.get('/api/adv/summary')).body.balance, 3000);
    assert.equal((await admin.post('/api/admin/campaigns/' + camp.id + '/reject')).status, 409);
    assert.equal((await admin.get('/api/admin/overview')).body.balanced, true);
  });

  test('FR-26: a new commission rate applies only to new campaigns', async () => {
    const admin = await adminClient();
    const adv = await fundedAdvertiser();
    const old = await newCampaign(adv, admin, { price: 100, budget: 2000 });
    assert.equal(old.reward, 80);
    assert.equal((await admin.put('/api/admin/settings', { commissionRate: 25 })).status, 200);
    const fresh = await newCampaign(adv, admin, { price: 100, budget: 2000 });
    assert.equal(fresh.reward, 75);
    const e = await signUp('earner');
    const tasks = (await e.c.get('/api/tasks')).body;
    assert.equal(tasks.find((t) => t.id === old.id).reward, 80);
    assert.equal((await admin.put('/api/admin/settings', { commissionRate: 60 })).status, 400);
    assert.equal((await admin.put('/api/admin/settings', { commissionRate: 20 })).status, 200);
  });

  test('FR-20: an advertiser can pause and resume; paused tasks are hidden', async () => {
    const admin = await adminClient();
    const adv = await fundedAdvertiser();
    const camp = await newCampaign(adv, admin);
    const e = await signUp('earner');
    assert.equal((await adv.c.post('/api/adv/campaigns/' + camp.id + '/pause')).status, 200);
    assert.equal((await e.c.get('/api/tasks')).body.some((t) => t.id === camp.id), false);
    assert.equal((await adv.c.post('/api/adv/campaigns/' + camp.id + '/resume')).status, 200);
    assert.equal((await e.c.get('/api/tasks')).body.some((t) => t.id === camp.id), true);
    const other = await signUp('advertiser');
    assert.equal((await other.c.post('/api/adv/campaigns/' + camp.id + '/pause')).status, 404);
  });

  test('FR-21: CSV export stops spreadsheet formula injection', async () => {
    const admin = await adminClient();
    const adv = await fundedAdvertiser();
    const camp = await newCampaign(adv, admin);
    const e = await signUp('earner');
    await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: '=HYPERLINK("http://evil.example","click")' });
    const r = await adv.c.get('/api/adv/campaigns/' + camp.id + '/export.csv');
    assert.equal(r.status, 200);
    assert.match(r.text, /submission,earner,status,proof,submitted_at/);
    assert.ok(r.text.includes('"\'=HYPERLINK'), r.text);
  });
});

describe('withdrawals (FR-12, FR-13, BR-8)', () => {
  test('needs ID verification, a valid amount and enough balance', async () => {
    const admin = await adminClient();
    const camp = await newCampaign(await fundedAdvertiser(), admin, { price: 100, budget: 5000 });
    const camp2 = await newCampaign(await fundedAdvertiser(), admin, { price: 100, budget: 5000 });
    const camp3 = await newCampaign(await fundedAdvertiser(), admin, { price: 100, budget: 5000 });
    const e = await signUp('earner');
    for (const c of [camp, camp2, camp3]) await e.c.post('/api/tasks/' + c.id + '/submit', { proof: 'withdraw-proof-' + c.id });
    const q = (await admin.get('/api/admin/queues')).body.submissions.filter((s) => s.proof.startsWith('withdraw-proof-' + camp.id) || s.proof.startsWith('withdraw-proof-' + camp2.id) || s.proof.startsWith('withdraw-proof-' + camp3.id));
    for (const s of q) await admin.post('/api/admin/submissions/' + s.id + '/approve');
    assert.equal((await e.c.get('/api/my/wallet')).body.available, 240);

    assert.equal((await e.c.post('/api/my/withdrawals', { amount: 240 })).status, 403); // FR-13
    assert.equal((await admin.post('/api/admin/users/' + e.id + '/verify-id')).status, 200);
    assert.equal((await e.c.post('/api/my/withdrawals', { amount: 100 })).status, 400); // below KSh 200
    assert.equal((await e.c.post('/api/my/withdrawals', { amount: 300 })).status, 400); // above balance
    assert.equal((await e.c.post('/api/my/withdrawals', { amount: 200.5 })).status, 400);
    assert.equal((await e.c.post('/api/my/withdrawals', { amount: -200 })).status, 400);
    assert.equal((await e.c.post('/api/my/withdrawals', { amount: 200, phone: 'abc' })).status, 400);

    const ok = await e.c.post('/api/my/withdrawals', { amount: 200 });
    assert.equal(ok.status, 200, ok.text);
    assert.equal((await e.c.get('/api/my/wallet')).body.available, 40);
    assert.equal((await e.c.post('/api/my/withdrawals', { amount: 200 })).status, 400); // the money is on hold
    const wid = ok.body.id;

    // BR-8: a rejected withdrawal returns the money
    assert.equal((await admin.post('/api/admin/withdrawals/' + wid + '/reject')).status, 200);
    assert.equal((await e.c.get('/api/my/wallet')).body.available, 240);

    // paying it moves the money out once only
    const again = await e.c.post('/api/my/withdrawals', { amount: 240 });
    assert.equal((await admin.post('/api/admin/withdrawals/' + again.body.id + '/pay')).status, 200);
    assert.equal((await admin.post('/api/admin/withdrawals/' + again.body.id + '/pay')).status, 409);
    const w = (await e.c.get('/api/my/wallet')).body;
    assert.equal(w.available, 0);
    assert.equal(w.paidOut, 240);
    assert.equal((await admin.get('/api/admin/overview')).body.balanced, true);
  });

  test('a failed payout leaves the request pending and the money held', async () => {
    const failing = { async collect() { return { ok: true, providerRef: 'x' }; }, async payout() { return { ok: false }; } };
    const app = createApp({ db, payments: failing, config: { devOtp: true, rateMax: 100000, sms: () => {} } });
    const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
    const saved = base;
    base = 'http://127.0.0.1:' + s.address().port;
    try {
      const admin = await adminClient();
      const camp = await newCampaign(await fundedAdvertiser(), admin, { price: 100, budget: 5000 });
      const e = await signUp('earner');
      await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'failed-payout-' + camp.id });
      const sub = (await admin.get('/api/admin/queues')).body.submissions.find((x) => x.proof === 'failed-payout-' + camp.id);
      await admin.post('/api/admin/submissions/' + sub.id + '/approve');
      db.prepare('UPDATE users SET id_verified = 1 WHERE id = ?').run(e.id);
      db.prepare("UPDATE settings SET value = '50' WHERE key = 'min_withdrawal'").run();
      const w = await e.c.post('/api/my/withdrawals', { amount: 80 });
      assert.equal(w.status, 200, w.text);
      const pay = await admin.post('/api/admin/withdrawals/' + w.body.id + '/pay');
      assert.equal(pay.status, 502);
      assert.equal(db.prepare('SELECT status FROM withdrawals WHERE id = ?').get(w.body.id).status, 'pending');
      assert.equal((await e.c.get('/api/my/wallet')).body.available, 0);
      db.prepare("UPDATE settings SET value = '200' WHERE key = 'min_withdrawal'").run();
    } finally { base = saved; s.close(); }
  });
});

describe('ledger, audit and reporting (BR-9, FR-27, FR-28)', () => {
  test('the ledger and audit log cannot be edited or deleted', () => {
    assert.ok(db.prepare('SELECT COUNT(*) n FROM ledger').get().n > 0);
    assert.ok(db.prepare('SELECT COUNT(*) n FROM audit_log').get().n > 0);
    assert.throws(() => db.prepare('UPDATE ledger SET amount = 1').run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM ledger').run(), /append-only/);
    assert.throws(() => db.prepare("UPDATE audit_log SET action = 'x'").run(), /read-only/);
    assert.throws(() => db.prepare('DELETE FROM audit_log').run(), /read-only/);
  });

  test('every ledger transaction balances to zero and funds reconcile', async () => {
    const bad = db.prepare('SELECT tx_id FROM ledger GROUP BY tx_id HAVING SUM(amount) <> 0').all();
    assert.deepEqual(bad, []);
    const r = reconcile(db);
    assert.equal(r.balanced, true);
    assert.equal(r.funded, r.unspent + r.paid + r.commission);
  });

  test('admin actions appear in the audit log with who did them', async () => {
    const admin = await adminClient();
    const log = (await admin.get('/api/admin/audit')).body;
    const actions = new Set(log.map((l) => l.action));
    for (const a of ['campaign.approve', 'submission.approve', 'submission.reject', 'campaign.reject', 'withdrawal.pay', 'withdrawal.reject', 'settings.commission', 'user.suspend']) {
      assert.ok(actions.has(a), 'missing ' + a);
    }
    assert.ok(log.find((l) => l.action === 'campaign.approve').actor);
  });

  test('earners are told when a decision is made (FR-14)', async () => {
    const admin = await adminClient();
    const camp = await newCampaign(await fundedAdvertiser(), admin);
    const e = await signUp('earner');
    await e.c.post('/api/tasks/' + camp.id + '/submit', { proof: 'notify-proof-' + camp.id });
    const sub = (await admin.get('/api/admin/queues')).body.submissions.find((s) => s.proof === 'notify-proof-' + camp.id);
    await admin.post('/api/admin/submissions/' + sub.id + '/approve');
    const n = (await e.c.get('/api/my/notifications')).body;
    assert.match(n[0].text, /Approved/);
  });

  test('BR-10: every reward traces to an approved submission, and no route pays returns or referral bonuses', () => {
    const rewards = db.prepare("SELECT ref FROM ledger WHERE kind = 'reward'").all();
    assert.ok(rewards.length > 0);
    for (const r of rewards) {
      const id = Number(/^submission (\d+)$/.exec(r.ref || '')[1]);
      assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(id).status, 'approved');
    }
    // the only things that ever credit an earner wallet are approved work and a returned withdrawal
    const kinds = db.prepare("SELECT DISTINCT kind FROM ledger WHERE account LIKE 'earner:%' AND amount > 0").all().map((k) => k.kind).sort();
    assert.deepEqual(kinds, ['reward', 'withdraw_release']);
    const routes = (appRef.router || appRef._router).stack.filter((l) => l.route).map((l) => Object.keys(l.route.methods)[0].toUpperCase() + ' ' + l.route.path);
    assert.ok(routes.length > 30);
    for (const r of routes) assert.doesNotMatch(r, /referr|bonus|interest|deposit|invest|return/i, r);
  });
});

describe('web safety', () => {
  test('security headers are sent and errors do not leak internals', async () => {
    const r = await fetch(base + '/api/me');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(r.headers.get('x-powered-by'), null);
    const bad = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    assert.equal(bad.status, 400);
    assert.doesNotMatch(await bad.text(), /SyntaxError|at /);
  });

  test('session cookie is HttpOnly and SameSite=Strict', async () => {
    const phone = nextPhone();
    const c = client();
    const reg = await c.post('/api/auth/register', { name: 'Cookie Test', phone, password: 'password-123', role: 'earner' });
    const res = await fetch(base + '/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone, code: reg.body.devOtp }) });
    const sc = res.headers.get('set-cookie');
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Strict/);
  });
});
