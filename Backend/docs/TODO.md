# To do

Open work for the backend, most important first. Done modules are listed in
[MODULES.md](MODULES.md).

_Last updated: 26 Dec 2026_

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
    - [ ] Register the OTP template, exactly as sent: `{#var#} is your login code for {#var#}. It expires in 5 minutes. Do not share it.`
- [ ] Pick an SMS provider: **Fast2SMS** (₹50 free credit to test) or **MSG91**; both about ₹0.15 per OTP
- [ ] Add the provider to `src/integrations/sms.ts` (one small file) and its key to `.env` (`SMS_PROVIDER`, `SMS_API_KEY`, `SMS_SENDER_ID`, `SMS_TEMPLATE_ID`)
- [ ] Test with a few real phones (codes arrive, resend after 30 s, wrong-code lockout)
- [ ] Set `PATIENT_LOGIN_MODE=OTP` and restart. `/phone-login` then answers 403 and the app shows the OTP screen (it reads `GET /api/auth/patient/config`)
- [ ] Remove `ALLOW_UNVERIFIED_PATIENTS_IN_PRODUCTION` from production settings if it was set
- [ ] Optional: delete the phone-only code (`phoneLogin`, `phoneLoginRateLimit`, its tests and the Postman request)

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

- [ ] "I am also the doctor" option at owner sign-up (so a one-doctor clinic is ready at once)
- [ ] Self-service "forgot password" for staff (by SMS / email, after notifications)
- [ ] Two-factor login for platform staff (columns `totpSecret`, `twoFactorEnabled` already exist)
- [ ] QR code poster for each clinic's booking page (`/c/<slug>`)
- [ ] Patient age instead of date of birth at the desk; clinic chooses if gender / age are required
- [ ] Online cancellation cutoff (e.g. not in the last 30 minutes), set by the owner
- [ ] Unit test "hashing does not freeze the event loop" can fail when run right after the
      database tests on a busy machine (50 ms threshold); make it less timing-sensitive

## 7. Before launch (production readiness)

- [ ] Hosting and deployment (Node + Postgres), HTTPS, `TRUST_PROXY` behind the load balancer
- [ ] Database backups and a tested restore
- [ ] Monitoring and error alerts; log retention
- [ ] Nightly jobs: close sessions left open, refresh doctor statistics, platform metrics
- [ ] Several server processes: socket.io Redis adapter and queue events through Redis (see [REALTIME.md](REALTIME.md))
- [ ] Real secrets in production (never the development `.env`)
