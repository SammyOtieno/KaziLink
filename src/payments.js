'use strict';
// Payment provider adapter (SRS section 6.1).
//
// The sandbox adapter below succeeds instantly and moves no real money, so the whole
// system can be run and tested without provider credentials. To go live, implement the
// same two methods against a licensed provider (M-Pesa Daraja, Flutterwave or Paystack)
// and select it with PAYMENTS_PROVIDER. The rest of the code does not change.

const crypto = require('crypto');

const sandbox = {
  name: 'sandbox',
  /** Collect money from an advertiser (STK push in a real provider). */
  async collect({ phone, amount }) {
    return { ok: true, providerRef: 'SBX-IN-' + crypto.randomBytes(5).toString('hex') };
  },
  /** Send money to an earner's mobile money number (B2C in a real provider). */
  async payout({ phone, amount }) {
    return { ok: true, providerRef: 'SBX-OUT-' + crypto.randomBytes(5).toString('hex') };
  },
};

function getProvider(name = process.env.PAYMENTS_PROVIDER || 'sandbox') {
  if (name === 'sandbox') return sandbox;
  throw new Error('Payment provider "' + name + '" is not implemented. See src/payments.js.');
}

module.exports = { getProvider, sandbox };
