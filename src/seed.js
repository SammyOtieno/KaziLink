'use strict';
// Creates the admin account and a small set of demo data.
//   npm run seed                      demo users, campaigns and sample activity
//   ADMIN_PHONE=0712... ADMIN_PASSWORD=... npm run seed -- --admin-only
const path = require('path');
const bcrypt = require('bcryptjs');
const { openDb, post, audit } = require('./db');
const { normalizePhone } = require('./money');

const adminOnly = process.argv.includes('--admin-only');
const db = openDb(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'kazilink.db'));

function user(role, name, phone, password, idVerified = 0) {
  const p = normalizePhone(phone);
  const existing = db.prepare('SELECT * FROM users WHERE phone = ?').get(p);
  if (existing) return existing;
  const info = db.prepare("INSERT INTO users (role, name, phone, password_hash, status, id_verified) VALUES (?, ?, ?, ?, 'active', ?)")
    .run(role, name, p, bcrypt.hashSync(password, 10), idVerified);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
}

const adminPhone = process.env.ADMIN_PHONE || '0700000001';
const adminPassword = process.env.ADMIN_PASSWORD || 'admin-demo-1234';
user('admin', 'Site Admin', adminPhone, adminPassword);
console.log('Admin: ' + adminPhone + (process.env.ADMIN_PASSWORD ? '' : ' / ' + adminPassword + '  (demo password, change it before launch)'));

if (!adminOnly) {
  const demo = 'demo-pass-1234';
  const adv = user('advertiser', 'Kijani Coffee', '0700000002', demo);
  const amina = user('earner', 'Amina W.', '0700000003', demo, 1);
  user('earner', 'Brian O.', '0700000004', demo, 1);
  if (!db.prepare('SELECT 1 FROM campaigns').get()) {
    post(db, 'topup', [{ account: 'external', amount: -20000 }, { account: 'adv:' + adv.id, amount: 20000 }], { ref: 'seed' });
    const mk = (title, type, instructions, price, budget) => {
      const id = db.prepare("INSERT INTO campaigns (advertiser_id, title, type, instructions, price, budget, commission_rate, status) VALUES (?, ?, ?, ?, ?, ?, 20, 'live')")
        .run(adv.id, title, type, instructions, price, budget).lastInsertRowid;
      post(db, 'fund', [{ account: 'adv:' + adv.id, amount: -budget }, { account: 'camp:' + id, amount: budget }], { campaignId: id });
      audit(db, null, 'seed.campaign', 'campaign ' + id, title);
      return id;
    };
    mk('Share our new blend on your WhatsApp status', 'Share', 'Post the launch image to your WhatsApp status and keep it up for 24 hours. Paste a link to your screenshot as proof.', 50, 5000);
    mk('Review the Haraka Eats delivery app', 'Review', 'Install the app, place one order, then post an honest review in the Play Store. Paste the review text or link as proof.', 150, 6000);
    mk('Answer a 3-minute survey on mobile data bundles', 'Survey', 'Complete the survey and paste the completion code shown on the last screen.', 60, 3000);
  }
  console.log('Demo accounts (password ' + demo + '): advertiser 0700000002, earner 0700000003 (ID verified), earner 0700000004');
}
