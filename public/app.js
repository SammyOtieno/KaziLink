(function () {
  'use strict';

  var app = document.getElementById('app');
  var S = { me: null, auth: { mode: 'login', phone: '', devOtp: '' }, tab: 'reviews', openTask: null, d: {} };

  /* ---------- helpers ---------- */
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function ksh(n) { return 'KSh ' + Math.round(Number(n) || 0).toLocaleString('en-KE'); }
  function when(s) {
    if (!s) return '';
    var d = new Date(String(s).replace(' ', 'T') + 'Z');
    return isNaN(d) ? esc(s) : d.toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
  }
  var toastTimer;
  function toast(msg, isError) {
    var el = document.getElementById('toast');
    el.textContent = msg;
    el.className = 'toast' + (isError ? ' error' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3500);
  }
  function api(method, path, body) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (!res.ok) {
          var err = new Error((data && data.error) || 'Something went wrong. Try again.');
          err.status = res.status; err.data = data;
          throw err;
        }
        return data;
      });
    });
  }
  function chip(status) {
    var map = { pending: ['warn', 'Awaiting review'], approved: ['good', 'Approved'], rejected: ['bad', 'Rejected'], live: ['good', 'Live'], paused: ['', 'Paused'], paid: ['good', 'Paid'], processing: ['warn', 'Sending'], active: ['good', 'Active'], suspended: ['bad', 'Suspended'] };
    var m = map[status] || ['', status];
    return '<span class="chip ' + m[0] + '">' + esc(m[1]) + '</span>';
  }
  function empty(text) { return '<div class="card empty">' + esc(text) + '</div>'; }
  function stat(k, v, s, key) {
    return '<div class="card stat' + (key ? ' key' : '') + '"><div class="k">' + esc(k) + '</div><div class="v">' + v + '</div>' + (s ? '<div class="s">' + esc(s) + '</div>' : '') + '</div>';
  }
  var RULES = '<p class="rules"><b>How earnings work:</b> every reward is paid from a budget an advertiser has already funded. You never deposit money, and there are no fixed returns or rewards for recruiting other people.</p>';

  /* ---------- auth screens ---------- */
  function devNote() {
    return S.auth.devOtp ? '<p class="banner info">Demo mode: your code is <b>' + esc(S.auth.devOtp) + '</b>. In production it is sent by SMS.</p>' : '';
  }
  function viewAuth() {
    var m = S.auth.mode;
    if (m === 'signup') {
      return '<div class="auth card"><h1>Create your account</h1><p class="hint">Free to join. You never pay to earn.</p>' +
        '<form class="form" data-form="signup">' +
        '<label>I want to<select id="su-role"><option value="earner">Earn by completing tasks</option><option value="advertiser">Promote my business</option></select></label>' +
        '<label>Full name<input id="su-name" type="text" autocomplete="name" required minlength="2"></label>' +
        '<label>Mobile number<input id="su-phone" type="tel" autocomplete="tel" placeholder="0712 345 678" required></label>' +
        '<label>Password (8 or more characters)<input id="su-pass" type="password" autocomplete="new-password" minlength="8" required></label>' +
        '<button class="btn primary" type="submit">Create account</button></form>' +
        '<div class="alt"><button class="btn link" data-a="mode" data-id="login" type="button">I already have an account</button></div></div>';
    }
    if (m === 'verify' || m === '2fa') {
      var title = m === '2fa' ? 'Admin sign-in code' : 'Verify your number';
      return '<div class="auth card"><h1>' + title + '</h1><p class="hint">Enter the 6-digit code we sent to ' + esc(S.auth.phone) + '.</p>' + devNote() +
        '<form class="form" data-form="' + (m === '2fa' ? 'twofa' : 'verify') + '"><label>Code<input id="otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required></label>' +
        '<button class="btn primary" type="submit">Continue</button></form>' +
        '<div class="alt"><button class="btn link" data-a="mode" data-id="login" type="button">Back to log in</button></div></div>';
    }
    if (m === 'forgot') {
      return '<div class="auth card"><h1>Reset your password</h1><p class="hint">We will send a code to your phone.</p>' +
        '<form class="form" data-form="forgot"><label>Mobile number<input id="fp-phone" type="tel" placeholder="0712 345 678" required></label>' +
        '<button class="btn primary" type="submit">Send code</button></form>' +
        '<div class="alt"><button class="btn link" data-a="mode" data-id="login" type="button">Back to log in</button></div></div>';
    }
    if (m === 'reset') {
      return '<div class="auth card"><h1>Choose a new password</h1>' + devNote() +
        '<form class="form" data-form="reset"><label>Code<input id="rs-code" type="text" inputmode="numeric" maxlength="6" required></label>' +
        '<label>New password (8 or more characters)<input id="rs-pass" type="password" autocomplete="new-password" minlength="8" required></label>' +
        '<button class="btn primary" type="submit">Change password</button></form></div>';
    }
    return '<div class="auth card"><h1>Log in to KaziLink</h1><p class="hint">Complete tasks for advertisers and get paid for approved work.</p>' +
      '<form class="form" data-form="login"><label>Mobile number<input id="li-phone" type="tel" autocomplete="tel" placeholder="0712 345 678" required></label>' +
      '<label>Password<input id="li-pass" type="password" autocomplete="current-password" required></label>' +
      '<button class="btn primary" type="submit">Log in</button></form>' +
      '<div class="alt"><button class="btn link" data-a="mode" data-id="signup" type="button">Create an account</button><button class="btn link" data-a="mode" data-id="forgot" type="button">Forgot password?</button></div></div>';
  }

  /* ---------- earner ---------- */
  function viewEarner() {
    var d = S.d, w = d.wallet;
    var tasks = d.tasks.map(function (t) {
      var open = S.openTask === t.id, action;
      if (t.mySubmission) action = '<span class="chip ' + (t.mySubmission === 'approved' ? 'good' : 'warn') + '">' + (t.mySubmission === 'approved' ? 'Completed' : t.mySubmission === 'rejected' ? 'Not approved' : 'Submitted, awaiting review') + '</span>';
      else if (t.spotsLeft < 1) action = '<span class="chip">Fully booked</span>';
      else action = '<button class="btn primary sm" data-a="open" data-id="' + t.id + '" type="button">' + (open ? 'Close' : 'Start task') + '</button>';
      var form = open && !t.mySubmission ? '<form class="form" data-form="submit-proof" data-id="' + t.id + '"><p class="hint">' + esc(t.instructions) + '</p>' +
        '<label>Proof of completion<textarea id="proof-' + t.id + '" placeholder="Paste a link, code or order number" required minlength="4" maxlength="2000"></textarea></label>' +
        '<button class="btn primary" type="submit">Submit for review</button></form>' : '';
      return '<article class="card task"><div class="meta"><span class="chip">' + esc(t.type) + '</span><span>' + esc(t.advertiser) + '</span></div><h3>' + esc(t.title) + '</h3>' +
        '<div class="reward">' + ksh(t.reward) + '<small>paid by the advertiser</small></div><div class="meta"><span>' + t.spotsLeft + ' of ' + t.totalSpots + ' spots left</span></div>' + action + form + '</article>';
    }).join('');
    var subs = d.subs.map(function (s) {
      return '<tr><td>' + esc(s.title) + '</td><td class="num">' + ksh(s.reward) + '</td><td>' + chip(s.status) + '</td></tr>';
    }).join('');
    var labels = { reward: 'Task approved', withdraw_hold: 'Withdrawal requested', withdraw_release: 'Withdrawal returned' };
    var hist = w.history.map(function (h) {
      return '<tr><td>' + when(h.at) + '</td><td>' + esc(labels[h.kind] || h.kind) + (h.title ? '<div class="hint">' + esc(h.title) + '</div>' : '') + '</td><td class="num ' + (h.amount > 0 ? 'pos' : 'neg') + '">' + (h.amount > 0 ? '+' : '-') + ksh(Math.abs(h.amount)) + '</td></tr>';
    }).join('');
    var wds = w.withdrawals.map(function (x) {
      return '<tr><td>' + when(x.createdAt) + '</td><td>' + esc(x.destination) + '</td><td class="num">' + ksh(x.amount) + '</td><td>' + chip(x.status) + '</td></tr>';
    }).join('');
    var notes = d.notes.slice(0, 5).map(function (n) { return '<li><time>' + when(n.createdAt) + '</time><span>' + esc(n.text) + '</span></li>'; }).join('');

    return '<div class="lead"><h1>Hello, ' + esc(S.me.name) + '</h1><p>Complete tasks for advertisers and get paid for each one that is approved. There is no joining fee and no deposit.</p></div>' +
      '<div class="grid stats">' + stat('Available to withdraw', ksh(w.available), 'Approved earnings, minus withdrawals', true) +
      stat('Waiting for review', ksh(w.pending), 'Paid when a task is approved') + stat('Paid out so far', ksh(w.paidOut), 'Sent to your mobile money') + '</div>' +
      (notes ? '<section><h2>Updates</h2><div class="card"><ul class="log">' + notes + '</ul></div></section>' : '') +
      '<section><h2>Open tasks</h2>' + (tasks ? '<div class="grid tasks">' + tasks + '</div>' : empty('No tasks are open right now. Check back soon.')) + '</section>' +
      '<div class="grid two"><section><h2>Withdraw</h2><form class="card form" data-form="withdraw">' +
      (w.idVerified ? '' : '<p class="banner">Your ID must be verified by an admin before your first withdrawal.</p>') +
      '<div class="row2"><label>Amount (KSh)<input id="w-amt" type="number" inputmode="numeric" min="' + w.minWithdrawal + '" step="1" required></label>' +
      '<label>Send to (optional)<input id="w-phone" type="tel" placeholder="' + esc(S.me.phone.replace(/^254/, '0')) + '"></label></div>' +
      '<p class="hint">Minimum ' + ksh(w.minWithdrawal) + '. An admin checks each request before it is sent.</p>' +
      '<button class="btn primary" type="submit"' + (w.idVerified ? '' : ' disabled') + '>Request withdrawal</button>' +
      (wds ? '<div class="scroll"><table><tbody>' + wds + '</tbody></table></div>' : '') + '</form></section>' +
      '<section><h2>My submissions</h2><div class="card scroll">' + (subs ? '<table><thead><tr><th>Task</th><th class="num">Reward</th><th>Status</th></tr></thead><tbody>' + subs + '</tbody></table>' : '<div class="empty">No submissions yet.</div>') + '</div></section></div>' +
      '<section><h2>Wallet history</h2><div class="card scroll">' + (hist ? '<table><tbody>' + hist + '</tbody></table>' : '<div class="empty">Nothing yet.</div>') + '</div></section>' + RULES;
  }

  /* ---------- advertiser ---------- */
  function viewAdvertiser() {
    var sm = S.d.summary, camps = S.d.campaigns;
    var spent = camps.reduce(function (t, c) { return t + c.spent; }, 0);
    var list = camps.map(function (c) {
      var ctl = '';
      if (c.status === 'live') ctl = '<button class="btn sm" data-a="pause" data-id="' + c.id + '" type="button">Pause</button> ';
      if (c.status === 'paused') ctl = '<button class="btn sm" data-a="resume" data-id="' + c.id + '" type="button">Resume</button> ';
      ctl += '<a class="btn sm" href="/api/adv/campaigns/' + c.id + '/export.csv">Download results</a>';
      return '<article class="card task"><div class="meta"><span class="chip">' + esc(c.type) + '</span>' + chip(c.status) + '</div><h3>' + esc(c.title) + '</h3>' +
        '<progress max="' + c.totalSpots + '" value="' + c.approved + '"></progress>' +
        '<div class="meta"><span>' + c.approved + ' approved</span><span>' + c.pending + ' pending</span><span>' + c.spotsLeft + ' open</span></div>' +
        '<div class="meta"><span>Budget ' + ksh(c.budget) + '</span><span>Spent ' + ksh(c.spent) + '</span><span>' + ksh(c.price) + ' per task</span></div><div>' + ctl + '</div></article>';
    }).join('');
    var opts = sm.types.map(function (t) { return '<option>' + esc(t) + '</option>'; }).join('');
    return '<div class="lead"><h1>' + esc(S.me.name) + '</h1><p>Fund a campaign, set the price per task, and pay only for results that are approved. Money not spent stays in your campaign budget.</p></div>' +
      '<div class="grid stats">' + stat('Account balance', ksh(sm.balance), 'Available to fund campaigns', true) + stat('Campaigns', camps.length, camps.filter(function (c) { return c.status === 'live'; }).length + ' live') + stat('Spent on approved results', ksh(spent)) + '</div>' +
      '<div class="grid two"><div class="grid"><section><h2>Add funds</h2><form class="card form" data-form="topup"><label>Amount (KSh)<input id="tp-amt" type="number" inputmode="numeric" min="100" max="500000" step="1" required></label>' +
      '<p class="hint">You will get a payment prompt on your phone. In this demo the payment provider is a sandbox, so no real money moves.</p><button class="btn primary" type="submit">Add funds</button></form></section>' +
      '<section><h2>New campaign</h2><form class="card form" data-form="create">' +
      '<label>Task title<input id="c-title" type="text" minlength="5" maxlength="120" required placeholder="e.g. Share our menu on Facebook"></label>' +
      '<div class="row2"><label>Task type<select id="c-type">' + opts + '</select></label><label>Price per task (KSh)<input id="c-price" type="number" inputmode="numeric" min="' + sm.minPrice + '" value="50" step="1" required></label>' +
      '<label>Budget (KSh)<input id="c-budget" type="number" inputmode="numeric" min="200" value="2500" step="1" required></label></div>' +
      '<label>Instructions and proof needed<textarea id="c-desc" minlength="10" maxlength="2000" required placeholder="What should people do, and what proof should they send?"></textarea></label>' +
      '<div class="preview" id="c-preview"></div><button class="btn primary" type="submit">Fund and submit for approval</button></form></section></div>' +
      '<section><h2>Your campaigns</h2><div class="grid">' + (list || empty('No campaigns yet. Create your first one.')) + '</div></section></div>' + RULES;
  }
  function updatePreview() {
    var p = document.getElementById('c-preview');
    if (!p || !S.d.summary) return;
    var price = Number(document.getElementById('c-price').value) || 0;
    var budget = Number(document.getElementById('c-budget').value) || 0;
    var rate = S.d.summary.commissionRate;
    var fee = Math.round(price * rate / 100);
    p.innerHTML = '<div class="meta"><span><b>' + (price > 0 ? Math.floor(budget / price) : 0) + '</b> tasks funded</span><span>Earner gets <b>' + ksh(price - fee) + '</b></span><span>Platform fee <b>' + ksh(fee) + '</b> (' + rate + '%)</span></div>';
  }

  /* ---------- admin ---------- */
  function viewAdmin() {
    var o = S.d.overview, q = S.d.queues;
    var tabs = [['reviews', 'Task reviews', q.submissions.length], ['campaigns', 'Campaigns', q.campaigns.length], ['payouts', 'Withdrawals', q.withdrawals.length], ['users', 'Users', 0], ['settings', 'Settings and log', 0]];
    var bar = '<div class="tabs" role="group" aria-label="Admin sections">' + tabs.map(function (t) {
      return '<button type="button" data-a="tab" data-id="' + t[0] + '" aria-pressed="' + (S.tab === t[0]) + '">' + t[1] + (t[2] ? ' (' + t[2] + ')' : '') + '</button>';
    }).join('') + '</div>';
    var body = '';
    if (S.tab === 'reviews') {
      body = q.submissions.length ? '<div class="card scroll"><table><thead><tr><th>Earner</th><th>Task</th><th>Proof</th><th class="num">Pays</th><th></th></tr></thead><tbody>' + q.submissions.map(function (s) {
        return '<tr><td>' + esc(s.earner) + '</td><td>' + esc(s.title) + '<div class="hint">' + esc(s.advertiser) + '</div></td><td>' + esc(s.proof) + (s.flagged ? '<div><span class="chip bad">Same proof used twice</span></div>' : '') + '</td><td class="num">' + ksh(s.reward) + '</td>' +
          '<td class="num"><button class="btn sm primary" data-a="sub-ok" data-id="' + s.id + '" type="button">Approve</button> <button class="btn sm danger" data-a="sub-no" data-id="' + s.id + '" type="button">Reject</button></td></tr>';
      }).join('') + '</tbody></table></div>' : empty('No task submissions waiting.');
    } else if (S.tab === 'campaigns') {
      body = q.campaigns.length ? '<div class="card scroll"><table><thead><tr><th>Advertiser</th><th>Campaign</th><th class="num">Budget held</th><th class="num">Per task</th><th></th></tr></thead><tbody>' + q.campaigns.map(function (c) {
        return '<tr><td>' + esc(c.advertiser) + '</td><td>' + esc(c.title) + '<div class="hint">' + esc(c.instructions) + '</div></td><td class="num">' + ksh(c.budget) + '</td><td class="num">' + ksh(c.price) + '</td>' +
          '<td class="num"><button class="btn sm primary" data-a="camp-ok" data-id="' + c.id + '" type="button">Approve</button> <button class="btn sm danger" data-a="camp-no" data-id="' + c.id + '" type="button">Reject and refund</button></td></tr>';
      }).join('') + '</tbody></table></div>' : empty('No campaigns waiting for approval.');
    } else if (S.tab === 'payouts') {
      body = q.withdrawals.length ? '<div class="card scroll"><table><thead><tr><th>Earner</th><th>Send to</th><th>ID</th><th class="num">Amount</th><th></th></tr></thead><tbody>' + q.withdrawals.map(function (x) {
        return '<tr><td>' + esc(x.earner) + '</td><td>' + esc(x.destination) + '</td><td>' + (x.idVerified ? chip('active').replace('Active', 'Verified') : '<span class="chip warn">Not verified</span>') + '</td><td class="num">' + ksh(x.amount) + '</td>' +
          '<td class="num"><button class="btn sm primary" data-a="wd-pay" data-id="' + x.id + '" type="button">Send payment</button> <button class="btn sm danger" data-a="wd-no" data-id="' + x.id + '" type="button">Reject</button></td></tr>';
      }).join('') + '</tbody></table></div>' : empty('No withdrawals waiting.');
    } else if (S.tab === 'users') {
      body = '<div class="card scroll"><table><thead><tr><th>Name</th><th>Role</th><th>Phone</th><th>Status</th><th></th></tr></thead><tbody>' + S.d.users.map(function (u) {
        var a = '';
        if (u.role === 'earner' && !u.idVerified) a += '<button class="btn sm" data-a="u-verify" data-id="' + u.id + '" type="button">Verify ID</button> ';
        if (u.role !== 'admin' && u.status === 'active') a += '<button class="btn sm danger" data-a="u-suspend" data-id="' + u.id + '" type="button">Suspend</button>';
        if (u.status === 'suspended') a += '<button class="btn sm" data-a="u-reinstate" data-id="' + u.id + '" type="button">Reinstate</button>';
        return '<tr><td>' + esc(u.name) + '</td><td>' + esc(u.role) + (u.role === 'earner' ? (u.idVerified ? ' (ID verified)' : ' (ID not verified)') : '') + '</td><td>' + esc(u.phone) + '</td><td>' + chip(u.status) + '</td><td class="num">' + a + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    } else {
      var st = S.d.settings;
      body = '<div class="grid two"><form class="card form" data-form="settings"><label>Platform commission (10 to 30 percent)<input id="st-rate" type="number" min="10" max="30" step="1" value="' + st.commissionRate + '" required></label>' +
        '<label>Minimum withdrawal (KSh)<input id="st-min" type="number" min="100" max="10000" step="1" value="' + st.minWithdrawal + '" required></label>' +
        '<p class="hint">A new commission rate applies to campaigns created from now on. Existing campaigns keep the rate they were funded at.</p><button class="btn primary" type="submit">Save settings</button></form>' +
        '<div class="card"><h3>Audit log</h3><ul class="log">' + S.d.audit.slice(0, 25).map(function (a) {
          return '<li><time>' + when(a.createdAt) + '</time><span><b>' + esc(a.actor || 'System') + '</b> ' + esc(a.action) + ' ' + esc(a.target || '') + (a.detail ? '<span class="hint"> ' + esc(a.detail) + '</span>' : '') + '</span></li>';
        }).join('') + '</ul></div></div>';
    }
    return '<div class="lead"><h1>Admin panel</h1><p>Every shilling paid to an earner comes out of an advertiser budget. The line below checks that the books balance.</p></div>' +
      '<div class="grid stats">' + stat('Advertiser funds received', ksh(o.funded)) + stat('Not yet spent', ksh(o.unspent)) + stat('Paid to earners', ksh(o.paid)) + stat('Platform commission', ksh(o.commission), '', true) + '</div>' +
      '<div class="card recon"><span>Funds received</span><b>' + ksh(o.funded) + '</b><span class="op">=</span><span>not spent</span><b>' + ksh(o.unspent) + '</b><span class="op">+</span><span>earners</span><b>' + ksh(o.paid) + '</b><span class="op">+</span><span>commission</span><b>' + ksh(o.commission) + '</b>' +
      (o.balanced ? '<span class="chip good">Balanced</span>' : '<span class="chip bad">Does not balance. Investigate.</span>') + '</div><section>' + bar + body + '</section>';
  }

  /* ---------- loading and rendering ---------- */
  function render() {
    var top = document.getElementById('top');
    top.hidden = !S.me;
    if (S.me) document.getElementById('who').textContent = S.me.name + ' (' + S.me.role + ')';
    if (!S.me) app.innerHTML = viewAuth();
    else if (S.me.role === 'earner') app.innerHTML = viewEarner();
    else if (S.me.role === 'advertiser') { app.innerHTML = viewAdvertiser(); updatePreview(); }
    else app.innerHTML = viewAdmin();
  }
  function load() {
    var role = S.me.role;
    if (role === 'earner') {
      return Promise.all([api('GET', '/api/tasks'), api('GET', '/api/my/wallet'), api('GET', '/api/my/submissions'), api('GET', '/api/my/notifications')])
        .then(function (r) { S.d = { tasks: r[0], wallet: r[1], subs: r[2], notes: r[3] }; });
    }
    if (role === 'advertiser') {
      return Promise.all([api('GET', '/api/adv/summary'), api('GET', '/api/adv/campaigns')]).then(function (r) { S.d = { summary: r[0], campaigns: r[1] }; });
    }
    var reqs = [api('GET', '/api/admin/overview'), api('GET', '/api/admin/queues')];
    if (S.tab === 'users') reqs.push(api('GET', '/api/admin/users'));
    if (S.tab === 'settings') reqs.push(api('GET', '/api/admin/settings'), api('GET', '/api/admin/audit'));
    return Promise.all(reqs).then(function (r) {
      S.d = { overview: r[0], queues: r[1] };
      if (S.tab === 'users') S.d.users = r[2];
      if (S.tab === 'settings') { S.d.settings = r[2]; S.d.audit = r[3]; }
    });
  }
  function refresh(msg) {
    return load().then(function () { render(); if (msg) toast(msg); }).catch(fail);
  }
  function fail(err) {
    if (err.status === 401 && S.me) { S.me = null; S.auth = { mode: 'login', phone: '', devOtp: '' }; render(); toast('Please log in again.', true); return; }
    toast(err.message, true);
  }
  function enter(user) {
    S.me = user; S.tab = 'reviews'; S.openTask = null;
    return refresh();
  }

  /* ---------- events ---------- */
  var ADMIN_POST = {
    'sub-ok': ['/api/admin/submissions/', '/approve', 'Approved. The earner has been paid.'],
    'sub-no': ['/api/admin/submissions/', '/reject', 'Rejected. The spot is open again.'],
    'camp-ok': ['/api/admin/campaigns/', '/approve', 'Campaign is live.'],
    'camp-no': ['/api/admin/campaigns/', '/reject', 'Rejected and refunded.'],
    'wd-pay': ['/api/admin/withdrawals/', '/pay', 'Payment sent.'],
    'wd-no': ['/api/admin/withdrawals/', '/reject', 'Withdrawal rejected. The money is back in the wallet.'],
    'u-suspend': ['/api/admin/users/', '/suspend', 'Account suspended.'],
    'u-reinstate': ['/api/admin/users/', '/reinstate', 'Account reinstated.'],
    'u-verify': ['/api/admin/users/', '/verify-id', 'ID verified.'],
  };

  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-a]');
    if (!t) return;
    var a = t.getAttribute('data-a'), id = t.getAttribute('data-id');
    if (a === 'mode') { S.auth = { mode: id, phone: S.auth.phone, devOtp: '' }; render(); }
    else if (a === 'open') { S.openTask = S.openTask === Number(id) ? null : Number(id); render(); }
    else if (a === 'tab') { S.tab = id; refresh(); }
    else if (a === 'pause' || a === 'resume') { t.disabled = true; api('POST', '/api/adv/campaigns/' + id + '/' + a, {}).then(function () { return refresh(a === 'pause' ? 'Campaign paused.' : 'Campaign resumed.'); }).catch(fail); }
    else if (ADMIN_POST[a]) {
      var p = ADMIN_POST[a]; t.disabled = true;
      api('POST', p[0] + id + p[1], {}).then(function () { return refresh(p[2]); }).catch(function (err) { fail(err); refresh(); });
    }
  });

  document.getElementById('logout').addEventListener('click', function () {
    api('POST', '/api/auth/logout', {}).then(function () { S.me = null; S.auth = { mode: 'login', phone: '', devOtp: '' }; render(); });
  });

  document.addEventListener('input', function (e) {
    if (e.target.id === 'c-price' || e.target.id === 'c-budget') updatePreview();
  });

  function val(id) { return document.getElementById(id).value; }
  document.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = e.target, name = f.getAttribute('data-form'), id = f.getAttribute('data-id');
    var btn = f.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    var done = function () { if (btn) btn.disabled = false; };
    var p;
    if (name === 'login') {
      var phone = val('li-phone');
      p = api('POST', '/api/auth/login', { phone: phone, password: val('li-pass') }).then(function (r) {
        if (r.needs2fa) { S.auth = { mode: '2fa', phone: phone, devOtp: r.devOtp || '' }; render(); return; }
        return api('GET', '/api/me').then(enter);
      }).catch(function (err) {
        if (err.data && err.data.needsVerification) { S.auth = { mode: 'verify', phone: phone, devOtp: err.data.devOtp || '' }; render(); } else fail(err);
      });
    } else if (name === 'signup') {
      var sp = val('su-phone');
      p = api('POST', '/api/auth/register', { role: val('su-role'), name: val('su-name'), phone: sp, password: val('su-pass') })
        .then(function (r) { S.auth = { mode: 'verify', phone: sp, devOtp: r.devOtp || '' }; render(); }).catch(fail);
    } else if (name === 'verify') {
      p = api('POST', '/api/auth/verify', { phone: S.auth.phone, code: val('otp') }).then(function () { return api('GET', '/api/me').then(enter); }).catch(fail);
    } else if (name === 'twofa') {
      p = api('POST', '/api/auth/2fa', { phone: S.auth.phone, code: val('otp') }).then(function () { return api('GET', '/api/me').then(enter); }).catch(fail);
    } else if (name === 'forgot') {
      var fp = val('fp-phone');
      p = api('POST', '/api/auth/forgot', { phone: fp }).then(function (r) { S.auth = { mode: 'reset', phone: fp, devOtp: r.devOtp || '' }; render(); }).catch(fail);
    } else if (name === 'reset') {
      p = api('POST', '/api/auth/reset', { phone: S.auth.phone, code: val('rs-code'), password: val('rs-pass') })
        .then(function (r) { S.auth = { mode: 'login', phone: '', devOtp: '' }; render(); toast(r.message); }).catch(fail);
    } else if (name === 'submit-proof') {
      p = api('POST', '/api/tasks/' + id + '/submit', { proof: val('proof-' + id) }).then(function () { S.openTask = null; return refresh('Submitted. You are paid once it is approved.'); }).catch(fail);
    } else if (name === 'withdraw') {
      var body = { amount: Number(val('w-amt')) };
      if (val('w-phone').trim()) body.phone = val('w-phone');
      p = api('POST', '/api/my/withdrawals', body).then(function () { return refresh('Withdrawal requested. An admin will send it.'); }).catch(fail);
    } else if (name === 'topup') {
      p = api('POST', '/api/adv/topup', { amount: Number(val('tp-amt')) }).then(function () { return refresh('Funds added.'); }).catch(fail);
    } else if (name === 'create') {
      p = api('POST', '/api/adv/campaigns', { title: val('c-title'), type: val('c-type'), instructions: val('c-desc'), price: Number(val('c-price')), budget: Number(val('c-budget')) })
        .then(function () { return refresh('Funded. Waiting for admin approval.'); }).catch(fail);
    } else if (name === 'settings') {
      p = api('PUT', '/api/admin/settings', { commissionRate: Number(val('st-rate')), minWithdrawal: Number(val('st-min')) }).then(function () { return refresh('Settings saved.'); }).catch(fail);
    }
    if (p) p.then(done, done); else done();
  });

  /* ---------- start ---------- */
  api('GET', '/api/session').then(function (r) { if (r.user) return enter(r.user); S.me = null; render(); }).catch(function () { S.me = null; render(); });
})();
