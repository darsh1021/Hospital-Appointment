# Backend modules

Status of the Clinic Queue backend: what is built (and tested), and what is left before the
frontend can be connected end to end.

_Last updated: 27 Dec 2026 · 190 unit tests + 211 integration tests passing · Postman: 121 requests · OpenAPI: 93 operations · open work: [TODO.md](TODO.md)_

How the code is organised (routes → controller → service → validation per module) is described
in [BACKEND_STRUCTURE.md](BACKEND_STRUCTURE.md); the database design in
[DATABASE_DESIGN.md](DATABASE_DESIGN.md).

---

## Completed

### Foundation

| #   | Module         | What it does                                                                                                                                                                           | Where                                                     |
| --- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1   | **Database**   | 37 tables, 8 migrations, ER diagram (`npm run docs:er`), dev seed (demo clinic, plans, platform staff)                                                                                 | `prisma/`, `docs/er-diagram.html`, `src/database/seed.ts` |
| 2   | **Utilities**  | Clinic time zones and the booking window, money in paise + GST, Indian phone numbers, slugs, OTP, JWT, encryption (AES-256-GCM), weekly shifts, queue / ETA maths                      | `src/utils/`                                              |
| 3   | **Middleware** | Security headers, CORS, request id + logging, one error format, login checks (staff / patient / platform), clinic + organization access, roles, plan features, validation, rate limits | `src/middleware/`                                         |
| 4   | **Audit log**  | One `recordAudit()` for every change that matters (who, what, when, from where)                                                                                                        | `src/modules/audit/`                                      |

### Accounts and access

| #   | Module             | What it does                                                                                                                                                                                                                                 | API                              |
| --- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 5   | **Auth: staff**    | Owner sign-up (organization + first clinic + 14-day trial + optional payout account), login by email or mobile, refresh, logout, logout everywhere, change password, forced change of temporary passwords; "I am also the doctor" at sign-up | `/api/auth/staff/*`              |
| 6   | **Auth: patient**  | Mobile number + SMS OTP (first login creates the account), refresh, logout, family profiles. **For now: phone-only login** (`PATIENT_LOGIN_MODE=PHONE_ONLY`, number not verified) until an SMS provider is set up, see [TODO.md](TODO.md)    | `/api/auth/patient/*`            |
| 7   | **Auth: platform** | Separate login for our own staff (super admin / finance / support), 8-hour sessions, every login audited                                                                                                                                     | `/api/platform/auth/*`           |
| 8   | **Staff**          | Add doctors / receptionists / admins with a temporary password, change roles, remove access, reset password, **working hours (duty roster)** per person                                                                                      | `/api/clinics/:clinicId/staff/*` |

### Clinic setup

| #   | Module            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | API                                                        |
| --- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 9   | **Organizations** | Business details, GSTIN, plan and usage, **payout account** (UPI ID and/or bank account, encrypted, owner-only with password)                                                                                                                                                                                                                                                                                                                                                                                                      | `/api/organizations/:organizationId/*`                     |
| 10  | **Clinics**       | Details, time zone, booking opening time, **advance booking days** (owner, within the plan), default token cap, owner-only settings (**dashboard history days**, **public tracking link on/off**, **tokens per phone per day**), adding clinics within the plan; online cancellation cutoff (owner), require patient gender / age, booking QR code and printable A4 poster (`/qr.svg`, `/poster`); **public page text** (`page`: tagline, about, brand colour, facilities, languages, map link, social links; text only, one page) | `/api/clinics/:clinicId`, `/api/organizations/:id/clinics` |
| 11  | **Doctors**       | Profile, fee, token cap, usual consultation time, **weekly OPD schedule**, leave days and custom hours                                                                                                                                                                                                                                                                                                                                                                                                                             | `/api/clinics/:clinicId/doctors/*`                         |
| 12  | **Form fields**   | Custom registration questions chosen by the clinic (text, number, date, yes/no, dropdown, multi-choice), required or optional                                                                                                                                                                                                                                                                                                                                                                                                      | `/api/clinics/:clinicId/form-fields/*`                     |

### Plans (the SaaS business)

| #   | Module             | What it does                                                                                                                                                          | API                                                        |
| --- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 13  | **Entitlements**   | What each customer gets: plan limits (clinics, staff, doctors, tokens per day, advance-booking days) + feature switches + custom deals, checked live on every request | `src/modules/entitlements/`                                |
| 14  | **Platform admin** | Super admin: create / edit plans, change prices (existing customers keep theirs), feature catalogue with a kill switch, per-customer deals                            | `/api/platform/plans`, `/features`, `/organizations/:id/*` |

### Booking

| #   | Module                     | What it does                                                                                                                                                                                                                                                                                                                                                                           | API                                                                    |
| --- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 15  | **Sessions**               | A doctor's shifts on a date (schedule − leave + custom hours), created on the first booking with the cap frozen; the reception **day board**                                                                                                                                                                                                                                           | `/api/clinics/:clinicId/sessions`                                      |
| 16  | **Booking engine**         | The one place tokens are issued: booking window, shift exists and hasn't ended, one token per patient per session (same name on the same number = same person), owner's tokens-per-phone-per-day limit, session cap, plan's daily limit, unique numbers under load (lock + atomic counter + unique index)                                                                              | `src/modules/bookings/booking.engine.ts`                               |
| 17  | **Online booking**         | Public clinic page, availability (OPEN / FULL / NOT_OPEN_YET / ENDED), book for yourself or family (answers to the clinic's form), my tokens, cancel                                                                                                                                                                                                                                   | `/api/public/clinics/:slug/*`, `/api/patient/tokens/*`                 |
| 18  | **Reception desk**         | Walk-ins and phone bookings (**mobile number required**), URGENT priority, **check-in** (arrived + paid in one step), cash / UPI / card payments, cancellation with refund-due, the day's token list                                                                                                                                                                                   | `/api/clinics/:clinicId/tokens/*`                                      |
| 19  | **Patients**               | Profiles per clinic, form answers kept on the profile, search by name / phone / file number, visit history (within the owner's history window); age instead of date of birth (stored as year of birth)                                                                                                                                                                                 | `/api/clinics/:clinicId/patients/*`                                    |
| 20  | **Queue engine**           | Doctor's Start / **Next** / Skip (absent patient pushed back 3 places; twice = out until recalled) / Recall / Complete / Pause (lunch) / Close (NO_SHOW marked); double-tap protection; consultation times recorded; live **ETA** per waiting patient; doctor statistics + daily summary at close                                                                                      | `/api/clinics/:clinicId/queue/sessions/:sessionId/*`                   |
| 21  | **Patient live view**      | "Now serving #12 · you are 3rd · about 11:40" for the logged-in patient, and by tracking link (numbers only) when the owner allows it                                                                                                                                                                                                                                                  | `/api/patient/tokens/:id/live`, `/api/public/track/:code`              |
| 22  | **Live updates (sockets)** | Doctor taps Next → reception screen, day board, patients' phones and tracking pages update instantly; login-checked watch rooms (staff: session / clinic, patient: own token, guest: tracking code if allowed); one update per tap. See [REALTIME.md](REALTIME.md)                                                                                                                     | `socket.io` at `/socket.io`                                            |
| 23  | **Dashboards & reports**   | Owner: clinic summary (patients, new vs returning, revenue by method, no-show rate, wait / consult times, per doctor, day by day, vs previous period) and all-clinics overview. Reception: today (tokens by state, money taken today incl. by you, unpaid). Doctor: my day + last 7 days. Plan feature ADVANCED_REPORTS: peak hours, CSV export. All within the owner's history window | `/api/clinics/:id/reports/*`, `/api/organizations/:id/reports/summary` |
| 24  | **Background jobs**        | Auto-close sessions the doctor forgot, at each owner's `autoCloseAfterMinutes` (every 5 min, exactly like Close: no-shows, statistics, live updates); nightly doctor statistics, platform metrics, clean-up (02:30 IST); safe with several servers (database lock); super admin sees and runs them                                                                                     | `src/jobs/`, `/api/platform/jobs`                                      |
| 25  | **Staff forgot password**  | Code by SMS to the account's mobile → new password, logged out everywhere; same answer for unknown accounts; OTP-grade limits; off in production until SMS is set up                                                                                                                                                                                                                   | `/api/auth/staff/password/forgot`, `/reset`                            |

### Tooling

| Item       | What it does                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tests      | `npm test` (unit, no database) and `npm run test:integration` (real HTTP + a separate `_test` database)                                                                                    |
| Postman    | `npm run docs:postman` regenerates `postman/*.json`; import with **Replace**                                                                                                               |
| OpenAPI    | Generated from the routes: `/api/docs` (Swagger UI, development), `/api/openapi.json`, `npm run docs:openapi` → `docs/openapi.json`. Typed requests for the frontend, see [API.md](API.md) |
| Formatting | Prettier (`npm run format`); TypeScript strict, `npm run typecheck`                                                                                                                        |

---

## Still to build (before / alongside the frontend)

| #   | Module                      | What it will do                                                                                          | Priority                      |
| --- | --------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 24  | **Notifications**           | Real SMS provider (MSG91 / Twilio, DLT templates), "your turn is near" alerts, WhatsApp later            | Needed                        |
| 25  | **Platform dashboard**      | Our revenue, MRR, customers, usage; nightly metrics job                                                  | Can follow                    |
| 26  | **Subscription billing**    | Owners pay us (Razorpay), GST invoices, renewals, suspension when unpaid, moving customers to new prices | Can follow                    |
| 27  | **Online patient payments** | Patient pays online, money goes to the owner's payout account, token marked paid automatically           | Later (~1 month after launch) |
| 28  | **Production readiness**    | Deployment, backups, monitoring, nightly jobs, real SMS keys                                             | Before launch                 |

**Frontend can start now**: the whole core loop (book → wait with a live ETA that updates by itself → get called) is in place. [REALTIME.md](REALTIME.md) shows how screens connect.
Login, clinic setup, booking and queue APIs are stable and in Postman.

---

## Patient journey (as built)

1. **Sign up / log in** with mobile number + OTP. No password. (At the desk, the receptionist enters the mobile number: it is required for every booking.)
2. **Choose the clinic, doctor and session** on the clinic's page.
3. **Fill the patient's details**: name (always), gender and date of birth (optional), plus the
   questions the clinic added (e.g. address). Required questions must be answered.
   The details are saved on that family member's profile, so next time only new questions are asked.
4. **Token assigned**: number + tracking code, fee due at the clinic. The same name twice in one session on one number is refused, and one number can hold at most the clinic's daily limit (default 3).
5. **At the clinic**, the receptionist checks the patient in and marks the fee paid.
6. **Live queue** (module 22) shows the patient their position and estimated time.
