# To do

Open work for the backend, most important first. Done modules are listed in
[MODULES.md](MODULES.md).

_Last updated: 27 Dec 2026_

---

## 1. Patient OTP verification (temporary shortcut in place)

**Now:** `PATIENT_LOGIN_MODE=PHONE_ONLY` (in `.env`). Patients log in with their mobile number
only (`POST /api/auth/patient/phone-login`), then book with name and the clinic's questions.
The number is **not verified**: anyone who types a number can act as its owner, see that
number's tokens and family names, and book or cancel for it.

**Why:** no SMS provider is set up yet. The full OTP flow is already built and tested
(`/otp/request`, `/otp/verify`); it is switched off, not missing.

**Steps to switch OTP on:**

- [ ] Start **DLT registration** (mandatory for business SMS in India; one-time entity fee of about ₹5,900, takes a few days)
    - [ ] Register the business (entity) on a DLT portal
    - [ ] Register a sender ID (header), e.g. `CLNQUE`
    - [ ] Register every SMS template word for word (texts in `src/integrations/sms.ts`, `SMS_TEXT`):
        - `OTP`: patient login code
        - `PASSWORD_RESET`: staff "forgot password" code
- [ ] Pick an SMS provider: **Fast2SMS** (₹50 free credit to test) or **MSG91**; both about ₹0.15 per OTP
- [ ] Add the provider to `src/integrations/sms.ts` (one small file) and its key to `.env` (`SMS_PROVIDER`, `SMS_API_KEY`, `SMS_SENDER_ID`, `SMS_TEMPLATE_ID`)
- [ ] Test with a few real phones (codes arrive, resend after 30 s, wrong-code lockout)
- [ ] Set `PATIENT_LOGIN_MODE=OTP` and restart. `/phone-login` then answers 403 and the app shows the OTP screen (it reads `GET /api/auth/patient/config`)
- [ ] Remove `ALLOW_UNVERIFIED_PATIENTS_IN_PRODUCTION` from production settings if it was set
- [ ] Optional: delete the phone-only code (`phoneLogin`, `phoneLoginRateLimit`, its tests and the Postman request)
- [ ] Staff "forgot password" starts working in production at the same time (it is switched off while SMS only prints to the console)

**Until then:**

- [ ] Don't go live with real patients in phone-only mode. Production refuses it unless
      `ALLOW_UNVERIFIED_PATIENTS_IN_PRODUCTION=true` is set on purpose.
- Accounts created in phone-only mode stay `verifiedAt = null` and become verified the first
  time the owner logs in with OTP, so nothing has to be migrated.

**Related, after OTP is on:**

- [ ] Voice-call OTP fallback when SMS doesn't arrive (MSG91 and others offer it)
- [ ] WhatsApp OTP as a cheaper or more reliable channel
- [ ] Watch for SMS-pumping abuse: alert when OTP requests per hour spike
- [ ] Show "verified" vs "unverified" numbers to reception
- [ ] Patient consent at first login ("my details are stored by this clinic"), for the DPDP Act

---

## 2. Notifications (needs the SMS provider above)

- [ ] Booking confirmation: "Token #14 with Dr. Mehta, 28 Dec 10:00–13:00. Track: …/track/K7P2QX"
- [ ] "Your turn is near" when 3 patients are ahead (count chosen by the clinic)
- [ ] "You were skipped, please see the desk"
- [ ] Leave day / session cancelled: tell everyone booked that day
- [ ] Use `NotificationLog` and the plan's `smsCreditsMonthly`, `SMS_ALERTS` and `WHATSAPP_ALERTS`
- [ ] DLT template for each message

## 3. Subscription billing (owners pay the platform)

- [ ] Razorpay subscriptions for plans (monthly / yearly)
- [ ] GST invoices (`PlatformInvoice`, `computeGst` already exists)
- [ ] Renewals, failed payments → PAST_DUE → read-only (read-only is already enforced)
- [ ] Trial ending reminders
- [ ] Moving existing customers to a new price (with notice)

## 4. Platform (super admin) dashboard

- [ ] MRR, revenue, customers, trial → paid conversion, churn
- [ ] Nightly job filling `PlatformDailyMetrics`
- [ ] Customer list with search and usage

## 5. Online patient payments (about a month after launch)

- [ ] Patient pays by UPI / card when booking; money goes to the owner's payout account
- [ ] Token marked paid automatically (gateway webhook, `WebhookEvent`)
- [ ] Refunds for cancelled paid tokens (today the API only reports `refundDue`)
- [ ] Bank account verification (penny drop) → `PayoutAccount.verificationStatus = VERIFIED`
- [ ] Gated by the plan's `ONLINE_PAYMENTS` feature

## 6. Smaller items found along the way

- [x] "I am also the doctor" at owner sign-up (`doctor` in the sign-up body)
- [x] Self-service "forgot password" for staff, by SMS code (`/api/auth/staff/password/forgot` + `/reset`). Works in development now (code in the server console); in production once SMS is set up
- [ ] "Forgot password" by **email** for staff without a mobile number (needs an email provider: SES / SendGrid / Resend…)
- [ ] Two-factor login for platform staff (columns `totpSecret`, `twoFactorEnabled` already exist)
- [x] QR code and printable A4 poster per clinic (`/api/clinics/:id/qr.svg`, `/poster`), pointing to `PUBLIC_APP_URL/c/<slug>`
- [ ] Set `PUBLIC_APP_URL` to the real patient-app domain before printing posters for customers
- [ ] Poster as a ready-made PDF download (today: open the HTML page and print / save as PDF)
- [ ] Poster in more languages (Marathi, Tamil, …), chosen by the clinic
- [x] Age instead of date of birth at the desk (stored as year of birth); clinic setting to require gender / age
- [x] Online cancellation cutoff, set by the owner (`cancellationCutoffMinutes`; the desk can always cancel)
- [ ] Tell the patient app when cancelling has closed (a `cancellableUntil` on the token) so it hides the button
- [x] Flaky unit test "hashing does not freeze the event loop" rewritten to count event-loop turns instead of milliseconds
- [x] Public page text per clinic (`page` on the clinic: tagline, about, brand colour, facilities, languages, map link, social links). Text only, single page
- [ ] Show the public page text in the clinic's booking page (frontend)
- [ ] Doctor profile extras for the page (years of experience, languages), if owners ask
- [ ] **Separate product, not this project:** a full website builder for clinics and other businesses (logo and photos, many pages, testimonials, custom domains). Kept out of here on purpose so the queue product stays focused

## 7. API description

- [x] OpenAPI 3 generated from the routes (`/api/docs`, `/api/openapi.json`, `npm run docs:openapi`); see [API.md](API.md)
- [ ] Response schemas for each endpoint, so the frontend also gets typed `data` (today only requests are typed)
- [ ] Re-run `npm run docs:openapi` in CI so `docs/openapi.json` never goes stale

## 8. Before launch (production readiness)

- [ ] Hosting and deployment (Node + Postgres), HTTPS, `TRUST_PROXY` behind the load balancer
- [ ] Database backups and a tested restore
- [ ] Monitoring and error alerts; log retention
- [x] Background jobs (`src/jobs`): auto-close forgotten sessions at the owner's time (`autoCloseAfterMinutes`, every 5 min), nightly doctor statistics, platform metrics and clean-up (02:30 IST); super admin sees / runs them at `/api/platform/jobs`
- [ ] Keep job run history in the database (today the last run is kept in memory and lost on restart)
- [ ] Alert the platform team when a job fails (today: error in the server log)
- [ ] Tell the clinic when a session was auto-closed (reception dashboard banner / notification)
- [ ] Several server processes: socket.io Redis adapter and queue events through Redis (see [REALTIME.md](REALTIME.md))
- [ ] Real secrets in production (never the development `.env`)
