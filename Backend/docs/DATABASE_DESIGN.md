# Database Design: Clinic Token Queue SaaS

Status: **v2, adopted** (v1 + platform control plane). The schema is [`prisma/schema.prisma`](../prisma/schema.prisma).

---

## 1. What the database has to support

| Flow                | What happens                                                                      | Tables it touches                                                      |
| ------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Customer onboarding | An owner buys a plan for N clinics, then creates their clinics                    | `Organization`, `Subscription`, `Plan`, `OrganizationMember`, `Clinic` |
| Switch clinic       | The owner flips between "Skin Clinic" and "Dental Clinic" like switching accounts | `OrganizationMember` → `Clinic`                                        |
| Staff per clinic    | The owner assigns a receptionist to one clinic only                               | `User`, `Membership`                                                   |
| Doctor timetable    | Admin sets "Dr. Mehta: Mon–Sat 10:00–13:00, 17:00–21:00, max 40 tokens"           | `Doctor`, `DoctorSchedule`, `ScheduleException`                        |
| Online booking      | Patient enters phone → OTP → name → gets token #15                                | `OtpChallenge`, `PatientAccount`, `Patient`, `QueueSession`, `Token`   |
| Reception booking   | Receptionist books for a walk-in and takes cash                                   | `Patient`, `Token`, `Payment`                                          |
| Live queue          | Doctor taps Start / Next / Skip / Pause, and everyone's ETA updates               | `QueueSession`, `Token`, `SessionBreak`, `QueueEvent`                  |
| Tracking            | Patient opens `/track/K7P2QX`, with no login                                      | `Token.publicCode` → `QueueSession`                                    |
| Alerts              | "3 patients ahead of you" on WhatsApp/SMS                                         | `NotificationLog`                                                      |
| Payments            | Cash, UPI, Razorpay with webhooks, refunds                                        | `Payment`, `WebhookEvent`                                              |
| Custom fields       | Admin adds "Address", "Blood group" to the form                                   | `FormField`, `Patient.customData`                                      |
| Analytics           | Revenue, patients per day, average wait, no-show rate                             | `DailyDoctorStats` (rollup), `DoctorStats`                             |
| Compliance          | Who viewed or changed patient data                                                | `AuditLog`                                                             |

---

## 2. The big design decisions

### 2.1 Multi-tenancy: one database, `clinicId` on every tenant row

Options:

1. **Database per clinic.** Strongest isolation, but painful to run with thousands of small clinics.
2. **Schema per clinic.** Migrations become N migrations, so it's painful too.
3. **Shared tables with a `clinicId` column.** ✅ Chosen.

Rules:

- **Every** tenant-owned table carries `clinicId`, even when you could get it through a join (for example `Token` → `QueueSession` → `clinicId`). That makes it cheap to filter and index on, and impossible to forget.
- In code, every query goes through a tenant-scoped helper (a Prisma client extension that injects `where: { clinicId }`). In practice "a receptionist at clinic A can see clinic B" is a bug that comes back again and again unless it's enforced in one place.
- Later, as defense in depth: Postgres **Row-Level Security** policies on `clinicId`.

### 2.1a Organization: one subscription, many isolated clinics

A customer is an **Organization**, not a clinic. Example: Dr. Mehta buys the "2 clinics, ₹900/month" plan and runs a Skin Clinic and a Dental Clinic.

```
Organization "Mehta Healthcare" ── Subscription (Plan: 2 clinics, ₹900)
 ├── OrganizationMember: Dr. Mehta (OWNER)   → can open BOTH clinics
 ├── Clinic "Mehta Skin Clinic"   ── Membership: Riya (RECEPTIONIST)  → only this clinic
 │                                ── Membership: Dr. Mehta (DOCTOR)
 └── Clinic "Mehta Dental Clinic" ── Membership: Amit (RECEPTIONIST)  → only this clinic
                                  ── Membership: Dr. Shah (DOCTOR)
```

- **Data isolation is unchanged.** Every clinic-owned row still carries `clinicId`. The organization only groups clinics for **billing** and for the **owner's view**. Riya can never see Dental Clinic data.
- **Pricing tiers** are `Plan` rows: `clinic-1` = ₹500 with `maxClinics` 1, `clinic-2` = ₹900 with `maxClinics` 2, and so on. "Add clinic" is refused once the organization reaches its plan's `maxClinics`. Upgrading means pointing the subscription at a bigger plan.
- **Access rule** (one function in code):
  `canAccess(user, clinic) = user is OrganizationMember of clinic.organizationId OR user has an active Membership at clinic`
- **Switching clinics** works like switching accounts. After login the API returns the list of clinics the user can access. The frontend picks one, and every request carries it (`/api/clinics/:clinicId/...`). The server re-checks `canAccess` on every request. The token never "contains" a clinic, so switching needs no re-login.
- **Revenue:** per clinic means `WHERE clinicId = ?`. The owner's combined view means `WHERE clinicId IN (org's clinics)`, read from `DailyDoctorStats`.
- **Roles at two levels:**
    - `OrgRole`: `OWNER` or `ADMIN`, covering all clinics in the organization.
    - `StaffRole` (`Membership`): `ADMIN` (manager of one clinic), `DOCTOR` or `RECEPTIONIST`.
    - A doctor-owner is `OWNER` of the organization **plus** `DOCTOR` at the clinic where they consult.

### 2.1b Control plane: the platform owner's side (us)

The database has two separate areas:

```
CONTROL PLANE (us)       PlatformUser · PlatformSession · Plan · PlanPrice · Subscription
                          PlatformInvoice · UsageRecord · PlatformDailyMetrics · SupportAccessGrant
                                   │ bills / supports
TENANT PLANE (customers)  Organization → Clinic → User/Membership → Doctor → Token → Payment …
```

**Platform staff live in their own table: `PlatformUser`.** They are not a flag on `User`.

- Customer staff log in at the clinic app, which checks `User`. Our staff log in at the admin app, which checks `PlatformUser`. They have separate session tables (`AuthSession` / `PlatformSession`) and separate JWT audiences. A clinic account can **never** become a platform account, whatever bug exists in the clinic app.
- Platform staff must use two-factor login (`totpSecret`, `twoFactorEnabled`) and get short sessions.
- `PlatformRole` works on a least-privilege basis:
    - `SUPER_ADMIN`: plans, prices, staff, revenue, support approvals
    - `FINANCE`: invoices, subscriptions, revenue (no clinic data)
    - `SUPPORT`: clinic help through grants only (no revenue)

**Plans vs prices: a price is never edited.**

- `Plan` is the product: name, `description`, `features` (benefits list), limits (`maxClinics`, `maxDoctors`, `smsCreditsMonthly`…), `isPublic`. The SUPER_ADMIN edits these freely.
- `PlanPrice` is one amount for one billing cycle (₹900 monthly, ₹9,000 yearly). To change a price, **deactivate the old row and add a new one**. Existing `Subscription`s keep pointing at their old `planPriceId` (grandfathering), and new buyers only see active prices.
- `Subscription.pricePaise` is what that customer actually pays. It equals the price unless the customer has a custom deal.

**Our revenue is `PlatformInvoice`, not `Payment`.**

- `Payment` is patients paying _clinics_; that's the clinic's money. `PlatformInvoice` is clinics paying _us_: a GST invoice (`subtotal` + 18% GST = `total`, with a CGST+SGST or IGST split), a sequential `invoiceNumber`, and a snapshot of the buyer's name, GSTIN and state.
- Recurring charging is done by **Razorpay Subscriptions**. Its webhooks (stored in `WebhookEvent`, so each is processed once) create or mark invoices.
- Super admin dashboard:
    - **Total revenue** = `SUM(totalPaise) WHERE status = PAID`
    - **MRR** = `SUM(pricePaise)` of `ACTIVE` subscriptions, with yearly prices ÷ 12
    - Trends come from **`PlatformDailyMetrics`**, a nightly snapshot of MRR, revenue, active/new/churned organizations, tokens, SMS and messaging cost.

**Subscription lifecycle:** `TRIALING` → `ACTIVE` → (renewal fails) `PAST_DUE` (grace period, app still works) → `SUSPENDED` (clinics read-only) → `CANCELLED`. `cancelAtPeriodEnd` lets an owner cancel without losing the days already paid for.

**Usage metering:** `UsageRecord` holds one row per clinic per metric per month (tokens, SMS, WhatsApp), updated by an upsert-increment. It enforces plan limits (`smsCreditsMonthly`) and shows what each clinic **costs us** (`costPaise`).

**Support access** works only through a `SupportAccessGrant`: who, which organization or clinic, `READ_ONLY` or `READ_WRITE`, a **reason**, and an **expiry**. Every action under a grant goes to `AuditLog` with `actorPlatformUserId` and `supportGrantId`. Platform staff never browse patient data without one, because this is health data under the DPDP Act.

### 2.2 Staff identity: `User` + `Membership`, not one `Staff` row per clinic

Real situations the old `Staff` table can't handle:

- **The doctor is also the owner/admin.** That's very common in small Indian clinics. One person needs two roles.
- **A doctor sits at clinic A in the morning and clinic B in the evening.** With `Staff.email @unique` they can't exist in both.

So:

- `User` is a global login identity (email/phone + password). It holds no clinic data.
- `Membership` is `(userId, clinicId, role)`. One user can have many memberships, and switches clinic after login.
- `Doctor` is the clinic-specific doctor profile (specialty, fee, registration number, ETA stats). It links to the `User`.
- `User` is **only for customers**. Super admin and the rest of our staff are in `PlatformUser` (§2.1b).

### 2.3 Patient identity: phone ≠ person

In India **one phone number books for the whole family**: a mother books for her child and her father-in-law. The old `Patient.phone @unique` breaks this.

So:

- `PatientAccount` is the global login, keyed by `phone` (OTP). Exactly one per phone number.
- `Patient` is a person _at a clinic_: `(clinicId, accountId, name, gender?, dob?, customData)`. One account has many patients (family members), and the same person at two clinics is two `Patient` rows. Each clinic's medical data stays isolated, as it should.
- Walk-in patients with no phone at all: `accountId` is nullable, so reception can still register them.

### 2.4 Queue model: a `QueueSession` per doctor per shift

This is the core of the product and fixes the old date bugs.

- `DoctorSchedule` is the weekly template ("Mon, 10:00–13:00, max 40").
- `QueueSession` is a _concrete_ instance: "Dr. Mehta, 22 Dec 2026, morning". It holds:
    - `date` (`@db.Date`, in the **clinic's time zone**)
    - planned start and end, the actual `startedAt` and `closedAt`
    - `status`: `SCHEDULED → OPEN → PAUSED ⇄ OPEN → CLOSED`
    - `nextTokenNumber`, the counter used to issue tokens atomically
    - `maxTokens`
    - cached live stats: `currentTokenId`, `servedCount`, `avgServiceSec`
- A `Token` belongs to exactly one session. **No query ever matches on "today's date" again.** The queue is `WHERE sessionId = ?`. Time zones and midnight problems disappear.
- Sessions are created **lazily**: on the first booking or when the doctor opens the session, using an upsert on `@@unique([doctorId, date, startMinute])`. No nightly job is needed to start with.

This also gives us, for free:

- Morning and evening OPD
- Booking for tomorrow or for a later date
- A per-session token cap ("evening is full")
- Leave days (a `ScheduleException` means no session gets created)

### 2.4a Token limits and booking window (admin-customizable)

**Token cap.** The admin sets limits such as 400 or 500. The most specific setting wins:

```
QueueSession.maxTokens = DoctorSchedule.maxTokens            (this shift, e.g. evening = 150)
                      ?? Doctor.maxTokensPerSession          (this doctor, e.g. 400)
                      ?? Clinic.defaultMaxTokensPerSession   (clinic default, e.g. 500)
                      ?? null                                (no cap)
```

- The value is copied onto the session when it's created, so changing the doctor's default doesn't change a day that's already running.
- The admin can still raise or lower **today's** cap live on the session (for example "allow 20 more").
- It's enforced by the atomic token counter (§3). When the cap is reached, the next booking gets "Session full", even with 100 people booking at the same second.

**Booking window.** `Clinic.bookingOpensMinute = 0` means booking for a day opens at **00:00 local time** on that day. `Clinic.advanceBookingDays = 0` means same-day only. Both are per clinic, so a clinic can change them later (for example open at 6 AM, or allow booking tomorrow).

### 2.5 Token ≠ Consultation

- `Token` is the queue entity. It is hot, small, and read on every ETA refresh.
- `Consultation` is the clinical record: symptoms, diagnosis, prescription, follow-up date. It's created when the doctor writes notes, and is 1:1 optional.

Why split them:

- It keeps the queue table lean.
- It lets sensitive health data get different access rules, audit logging and (later) encryption.
- The doctor can tap Next without being forced to write a prescription, which is exactly your bell-button flow.

### 2.6 Token status machine

```
BOOKED ──arrive──▶ ARRIVED ──call──▶ IN_CONSULTATION ──next──▶ COMPLETED
   │                  │                     │
   │                  └──skip──▶ SKIPPED ───┘ (recall puts them back in line)
   └──cancel──▶ CANCELLED          SKIPPED at session close ──▶ NO_SHOW
```

- Walk-ins and reception bookings start at `ARRIVED`, because they're physically present.
- Online bookings start at `BOOKED`. Reception or a QR scan moves them to `ARRIVED`.
- **Enum values are UPPER_CASE with no `@map` tricks.** The old `in_consultation` vs `in-consultation` mismatch came from that.

### 2.7 Display number vs queue order

- `tokenNumber` is what's printed on the slip (15). It never changes.
- `sortKey` is the actual position in line. An emergency inserted between #4 and #5 gets a `sortKey` between theirs. A skipped patient's `sortKey` is moved back a few places.

We use separate columns because priority inserts and skips would otherwise force renumbering everyone's tokens.

### 2.8 Event log as the source of truth for ETA

`QueueEvent` is append-only: `SESSION_OPEN`, `CALL`, `COMPLETE`, `SKIP`, `RECALL`, `PAUSE`, `RESUME`, `CANCEL`, `PRIORITY_INSERT`, `SESSION_CLOSE`. Each row has the actor and a timestamp.

- **ETA:**
    - Service time = `COMPLETE.at − CALL.at` for each token.
    - The exponentially weighted moving average is cached on `QueueSession.avgServiceSec`, so ETA reads don't scan anything.
- **Breaks:** `SessionBreak (startedAt, endedAt, planned)` makes the pause math simple.
- **Seed for each morning:** `DoctorStats` (median and p75 service time, no-show rate, average start delay) is recomputed when each session closes. The first patient of the day gets a sensible estimate instead of "15 min".
- **Audit and debugging:** "why did token 12 jump?" is answerable.

### 2.9 Money

- **Integer paise (`Int`)**, never float, and no `Decimal` arithmetic in JS: ₹500 is stored as `50000`.
- **Snapshot the fee on the token** (`Token.feePaise`). If the doctor raises the fee next month, last month's revenue must not change.
- **`Payment` is 1-to-many with `Token`**: a failed UPI attempt, then cash, then a refund. The old `appointmentId @unique` crashed exactly here.
- Gateway IDs are `@unique`. Combined with `WebhookEvent (provider, eventId) @unique`, the same Razorpay webhook processed twice can't double-mark a payment.
- Revenue counts only `status = PAID`, minus refunds.

### 2.10 Custom registration fields

- `FormField (clinicId, key, label, type, required, options, order, isActive)` holds the definition.
- Values go in `Patient.customData` (JSONB), validated in the app against the clinic's active fields.
- Why JSONB and not a separate value-per-row table: it's one read per patient, can be indexed with GIN if we ever need to search it, and we never join on these values.
- Deleting a field means `isActive = false`, so old patients' data isn't orphaned.
- `name` and phone are the only hard requirements. **dob and gender become optional**, matching your "name + mobile is enough" goal.

### 2.11 OTP

`OtpChallenge` replaces both `OTP` and `PendingBooking`:

- `phone`, `purpose` (`LOGIN | BOOKING | PHONE_CHANGE`)
- `codeHash`: **hashed**, never stored in plain text
- `expiresAt`, `attempts` / `maxAttempts` (5), `consumedAt`
- `payload` (JSONB): the pending booking form for `BOOKING`
- `ip`

Rate limits ("max 3 OTPs per phone per 10 minutes, max 10 per IP per hour") can be answered by counting rows here. We'll move them to Redis later.

### 2.12 Deletes

- **Nothing with history is hard-deleted.** Staff and doctors become `isActive = false`. Patients get `deletedAt`.
- **DPDP right-to-erasure:** anonymize the `Patient` row (name becomes "Deleted patient", phone and customData cleared) but keep tokens and payments for accounting.
- Foreign keys default to `Restrict`, so an accidental cascade can't wipe a clinic's history.

### 2.13 Timestamps and time zones

- Every `DateTime` is `@db.Timestamptz(3)`. Prisma's default is `timestamp` _without_ time zone, which is a classic source of bugs.
- `Clinic.timezone` defaults to `Asia/Kolkata`.
- Schedule times are stored as **minutes from local midnight** (`600` = 10:00) plus the clinic time zone. Fine for India, which has no daylight saving.
- `QueueSession.date` is `@db.Date`, the local calendar date.

---

## 3. Concurrency problems and how each is handled

| Problem                                                      | What goes wrong                     | Fix                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two bookings at once                                         | Both read max = 14 and both get #15 | `UPDATE "QueueSession" SET "nextTokenNumber" = "nextTokenNumber" + 1 WHERE id = $1 AND status <> 'CLOSED' AND ("maxTokens" IS NULL OR "nextTokenNumber" <= "maxTokens") RETURNING "nextTokenNumber" - 1`, which is atomic and enforces the cap. Plus `@@unique([sessionId, tokenNumber])` as a safety net. |
| Doctor double-taps Next, or doctor and reception both tap it | Two patients skipped                | Lock the session row in the transaction (`SELECT … FOR UPDATE`), and the client sends `expectedCurrentTokenId`; reject if it doesn't match.                                                                                                                                                                |
| Two patients "in consultation"                               | Corrupt queue                       | **Partial unique index:** one `IN_CONSULTATION` per session (raw SQL in the migration, because Prisma can't express partial indexes).                                                                                                                                                                      |
| Webhook retries                                              | Payment processed twice             | `WebhookEvent` unique `(provider, eventId)`                                                                                                                                                                                                                                                                |
| OTP brute force                                              | 6-digit code guessed                | `attempts` cap per challenge, plus per-phone and per-IP rate limits                                                                                                                                                                                                                                        |
| Session created twice                                        | Duplicate sessions                  | Upsert on `@@unique([doctorId, date, startMinute])`                                                                                                                                                                                                                                                        |

Partial index to add in the first migration:

```sql
CREATE UNIQUE INDEX "Token_one_in_consultation_per_session"
  ON "Token" ("sessionId") WHERE status = 'IN_CONSULTATION';
```

---

## 4. Growth: what happens at scale

Rough sizing at **1,000 clinics × 3 doctors × 60 tokens/day**:

| Table             | Per day | Per year | Plan                                                                                                                       |
| ----------------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `Token`           | 180k    | ~65M     | Fine with indexes on `(sessionId, sortKey)`, `(clinicId, createdAt)`. Partition by year only if it passes about 200M rows. |
| `QueueEvent`      | ~1M     | ~400M    | **Largest table.** Partition by month and move old partitions to cold storage after 12 months.                             |
| `NotificationLog` | ~400k   | ~150M    | Partition by month, keep 6–12 months.                                                                                      |
| `AuditLog`        | varies  | large    | Partition by month. Keep as long as the law requires.                                                                      |
| Everything else   | small   | small    | Nothing needed.                                                                                                            |

Other growth steps, in the order they'll be needed:

1. **Connection pooling** (PgBouncer or the Neon pooler). Prisma opens many connections.
2. **The live queue snapshot in Redis.** Every patient watching the tracking page shouldn't hit Postgres. Redis is also the Socket.IO adapter once we run more than one server, and holds the rate limits.
3. **Rollup tables.** `DailyDoctorStats` is written when each session closes, and the admin dashboard reads rollups, never raw tokens.
4. **A read replica for analytics.**
5. **Row-Level Security** for tenant isolation at the database level.

---

## 5. Table list (v2)

**Control plane (us):** `PlatformUser`, `PlatformSession`, `SupportAccessGrant`, `PlatformDailyMetrics`, `UsageRecord`
**Plans & SaaS billing:** `Plan`, `PlanPrice`, `Subscription`, `PlatformInvoice`
**Customer accounts:** `Organization`, `OrganizationMember`, `Clinic`
**Identity:** `User`, `Membership`, `AuthSession`, `PatientAccount`, `OtpChallenge`
**Clinic setup:** `Doctor`, `DoctorSchedule`, `ScheduleException`, `FormField`
**Queue:** `QueueSession`, `SessionBreak`, `Token`, `QueueEvent`
**Clinical:** `Patient`, `Consultation`
**Money:** `Payment`, `WebhookEvent`
**Messaging:** `NotificationLog`
**Analytics:** `DoctorStats`, `DailyDoctorStats`
**Compliance:** `AuditLog`

Mapping from the old schema:

| Old                      | New                                                                           |
| ------------------------ | ----------------------------------------------------------------------------- |
| `Hospital`               | `Organization` (customer) + `Clinic` (adds `slug`, `timezone`, booking rules) |
| `Staff`                  | `User` + `OrganizationMember` / `Membership` + `Doctor`                       |
| `Patient`                | `PatientAccount` + `Patient`                                                  |
| `Appointment`            | `Token` (queue) + `Consultation` (clinical)                                   |
| `OTP` + `PendingBooking` | `OtpChallenge`                                                                |
| `Payment`                | `Payment` (paise, 1-to-many, gateway fields)                                  |
| `Notification`           | `NotificationLog` (outbound SMS/WhatsApp)                                     |

---

## 6. Decisions

**Settled (22 Dec 2026):**

- One owner can run several clinics under **one subscription**, each fully isolated. Pricing depends on clinic count (₹500 for 1, ₹900 for 2). See §2.1a.
- The owner can assign receptionists to a single clinic, and switches between clinics like switching accounts.
- Token caps are admin-customizable (doctor, shift and clinic levels). See §2.4a.
- Booking opens at **midnight** for that day, with same-day booking by default.
- Platform staff are a **separate `PlatformUser` table** with their own login (way 2), not a flag on `User`. Our revenue is tracked in `PlatformInvoice`, prices are versioned in `PlanPrice`, and support access goes only through grants. See §2.1b. Applied as migration `20261222120000_platform_control_plane`, which moved the existing super admin row and plan prices across.

**Still open:**

1. **Online payment:** must the patient pay online _before_ a token is issued, or is pay-at-clinic allowed?
2. **Hosting:** which Postgres in production (Neon, Supabase, RDS, a VPS)? This affects pooling and partitioning.
