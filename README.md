# KaziLink

Advertiser-funded task and marketing platform. Phase 1 of the KaziLink SRS.
Advertisers fund campaigns; earners complete tasks and are paid only for approved work, from that campaign's budget. There are no earner deposits, no fixed returns and no recruiting rewards.

## Run it

Needs Node.js 22.13 or newer (the current LTS or any newer version). The database is the SQLite built into Node, so nothing needs compiling.

```
npm install
npm run seed        # demo admin, advertiser, earners and campaigns
npm start           # http://localhost:3000
npm test            # 33 tests mapped to the SRS rules
```

Demo logins (all passwords `demo-pass-1234` except admin):

| Role | Phone | Password |
| --- | --- | --- |
| Admin | 0700000001 | admin-demo-1234 |
| Advertiser | 0700000002 | demo-pass-1234 |
| Earner (ID verified) | 0700000003 | demo-pass-1234 |
| Earner | 0700000004 | demo-pass-1234 |

In development, one-time codes (phone verification, admin sign-in, password reset) are shown on screen. In production they are only sent by SMS.

## How the money works

Every movement is a balanced entry in a double-entry ledger (`ledger` table). The ledger and `audit_log` are append-only: database triggers reject any update or delete.

1. Advertiser adds funds: external -> advertiser balance.
2. Advertiser creates a campaign: the whole budget moves to a campaign hold (BR-2). An admin approves it; if rejected the budget is refunded.
3. Admin approves a submission: campaign hold -> earner wallet (price minus commission) and platform (commission) (BR-4, BR-5). A submission can only be decided once.
4. Earner withdraws: wallet -> withdrawal hold. Admin sends it (hold -> external) or rejects it (hold -> wallet).

The admin panel checks BR-9 live: funds received = not yet spent + paid to earners + commission.

## Before you go live

These are deliberately left for you, because they need accounts, keys or legal sign-off:

- **Real payments.** `src/payments.js` ships a sandbox that moves no money. Implement `collect` (STK push or checkout) and `payout` (B2C or payout API) for M-Pesa Daraja, Flutterwave or Paystack, and set `PAYMENTS_PROVIDER`. Add provider callbacks that confirm payment before crediting.
- **SMS.** One-time codes use a stub in `config.sms` that logs to the console. Plug in Africa's Talking or similar in `src/server.js`.
- **ID verification.** Phase 1 is manual: an admin presses "Verify ID" in Users. Replace with a KYC provider when ready.
- **Proof images.** Proof is text, a link or a code. Image upload (FR-8) needs file storage and is not built.
- **Admin sign-in code.** The second step (FR-5) is an SMS code. Move to an authenticator app if you prefer.
- **Hosting.** Use HTTPS (cookies are Secure in production), set `JWT_SECRET`, change the seeded admin password or create your own with `ADMIN_PHONE` and `ADMIN_PASSWORD`, back up the SQLite file daily (NFR-3), and run behind a reverse proxy.
- **Legal.** Register with the Data Protection Commissioner, use a registered company and a licensed payment provider, and have a Kenyan lawyer review the terms.
- **Scale.** SQLite is fine for the Phase 1 target (5,000 users). Move to PostgreSQL or MySQL if you outgrow it.
- **Node's SQLite is marked experimental.** It works and the tests cover it, but pin your Node version in production and re-run `npm test` when you upgrade.

## Layout

```
src/db.js        schema, ledger helpers, triggers
src/money.js     price, commission and reward rules
src/app.js       API (auth, earner, advertiser, admin)
src/payments.js  payment provider adapter
src/seed.js      admin and demo data
public/          web interface (no build step)
test/            tests mapped to SRS requirement IDs
```
