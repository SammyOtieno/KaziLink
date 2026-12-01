'use strict';
const path = require('path');
const { openDb } = require('./db');
const { createApp } = require('./app');
const { getProvider } = require('./payments');

const production = process.env.NODE_ENV === 'production';
if (production && !process.env.JWT_SECRET) {
  console.error('JWT_SECRET must be set in production.');
  process.exit(1);
}

const db = openDb(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'kazilink.db'));
const app = createApp({
  db,
  payments: getProvider(),
  config: {
    jwtSecret: process.env.JWT_SECRET,
    secureCookies: production,
    trustProxy: production,
    devOtp: !production && process.env.OTP_DEV !== '0', // show one-time codes on screen while developing
  },
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log('KaziLink running at http://localhost:' + port));
