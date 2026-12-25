# Backend structure

The backend is organised **by feature** (modules), and inside each feature **by layer**
(routes → controller → service). Everything about one feature sits in one folder, so a feature can
grow, be tested, or later be split into its own service without touching the others.

```
Backend/
├── prisma/                     schema.prisma + migrations (the database)
├── generated/prisma/           Prisma client (generated, not committed)
├── scripts/                    dev tools: ER diagram, Postman generator
├── postman/                    Postman collection + environment (generated: npm run docs:postman)
├── docs/                       design docs, ER diagram, this file
├── tests/
│   ├── unit/                   no database: utils, middleware           npm test
│   ├── integration/            real HTTP + real test database           npm run test:integration
│   └── helpers/                shared test helpers
└── src/
    ├── server.ts               process entry: DB init, HTTP + sockets, graceful shutdown
    ├── app.ts                  builds the Express app: global middleware in a fixed order
    ├── routes/
    │   └── index.ts            THE map of the API: mounts every module's router under /api
    ├── modules/                one folder per feature
    │   ├── auth/
    │   │   ├── session.service.ts      sessions in the DB: issue, rotate, revoke
    │   │   ├── session.http.ts         refresh-token cookie + login response helpers
    │   │   ├── password.service.ts     shared password checks (timing-safe login, strength)
    │   │   ├── staff/                  clinic staff login + owner sign-up
    │   │   │   ├── staff-auth.routes.ts
    │   │   │   ├── staff-auth.controller.ts
    │   │   │   ├── staff-auth.service.ts
    │   │   │   ├── staff-auth.validation.ts
    │   │   │   └── workspace.service.ts    clinics a user can switch between
    │   │   ├── patient/                patient phone-OTP login  (same four files)
    │   │   └── platform/               our staff's login        (same four files)
    │   ├── staff/                      clinic staff, temporary passwords, working hours (duty roster)
    │   │   ├── staff.routes.ts
    │   │   ├── staff.controller.ts
    │   │   ├── staff.service.ts
    │   │   └── staff.validation.ts
    │   ├── clinics/                    clinic details & booking rules; adding clinics (plan limit)
    │   ├── doctors/                    doctor profile, weekly OPD schedule, leave days / custom hours
    │   ├── form-fields/                custom registration fields (+ form-fields.rules.ts: answer checks)
    │   ├── sessions/                   a doctor's shifts on a date (schedule − leave + custom hours); day board
    │   ├── bookings/                   booking.engine.ts: THE place tokens are issued / cancelled; reception desk
    │   ├── online-booking/             public clinic page, patient self-booking, "my tokens"
    │   ├── patients/                   patient profiles per clinic, form answers, search
    │   ├── reports/                    dashboards: owner summary + all clinics, reception today, doctor my day, peak hours, CSV
    │   ├── organizations/              the business: details, payout account (UPI / bank, encrypted)
    │   ├── entitlements/               what a customer gets: plan limits + features + custom deal
    │   ├── platform/                   OUR admin panel (super admin)
    │   │   ├── catalog/                plans, prices, feature catalogue
    │   │   └── overrides/              per-customer deals
    │   └── audit/                      audit.service.ts: one recordAudit() used by every module
    ├── middleware/             cross-cutting request handling: auth, clinic access, validation,
    │                           rate limits, errors, security headers, request id
    ├── integrations/           outside services (SMS today; payments, WhatsApp, email later)
    ├── config/                 env (validated at startup), Prisma client
    ├── database/               startup checks + dev seed data
    ├── realtime/               live updates: socket.io server, watch rules, change announcements
    ├── jobs/                   background jobs: auto-close, nightly statistics / metrics / clean-up
    ├── docs/                   OpenAPI generator (served at /api/docs in development)
    ├── types/                  TypeScript additions (req.auth, req.clinicAccess, …)
    └── utils/                  pure helpers: time zones, money, phone, OTP, JWT, queue ETA maths
```

## The four files of a module

| File              | Does                                                                                                                                                                          | Never                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `x.routes.ts`     | URL + method → middleware chain → controller function. Reads like a table of contents.                                                                                        | contain logic or database calls                                               |
| `x.controller.ts` | Reads the **already validated** request (`req.body`, `req.valid`, `req.auth`, `req.clinicAccess`), calls the service, sends the response (`ok`, `created`, cookies, headers). | talk to the database, hold business rules                                     |
| `x.service.ts`    | Business rules and database work. Takes plain values, returns plain objects, throws `AppError`s.                                                                              | touch `req` / `res` (so it can be reused by jobs, sockets, scripts and tests) |
| `x.validation.ts` | zod schemas for body / query / params, plus their TypeScript types (`z.infer`).                                                                                               | contain logic                                                                 |

A request flows:

```
HTTP request
  → app.ts global middleware   (request id, security headers, CORS, JSON body, cookies, rate limit)
  → routes/index.ts            (which module)
  → x.routes.ts                (requireStaff / requireClinicAccess / validate)
  → x.controller.ts            (HTTP in/out)
  → x.service.ts               (rules + Prisma)
  ← AppError? → middleware/errorHandler.ts turns it into { success:false, error:{ code, message } }
```

## Conventions

- **File names:** `kebab-case` + layer suffix: `staff-auth.service.ts`, `staff.routes.ts`.
- **Imports:** ESM with `.js` extensions (TypeScript `NodeNext`), relative paths.
- **Responses:** always through `utils/http.ts`: `{ success: true, data }`; errors through `AppError`
  (`utils/errors.ts`) with a stable `code` the frontend can switch on.
- **Money:** integer paise (`utils/money.ts`). **Time:** clinic time zone helpers (`utils/time.ts`).
- **Organization data:** routes under `/api/organizations/:organizationId/...` use `requireOrganizationAccess`.
- **Role per route:** after `requireClinicAccess()` on a router, gate single routes with
  `requireClinicRole("ADMIN")` (no extra database query).
- **Tokens:** never create a Token outside `bookings/booking.engine.ts` (one place for caps, numbering, locks).
- **Audit:** every change that matters goes through `recordAudit()` in `modules/audit`.
- **Plans:** never hard-code a limit or a plan name. Gate premium routes with
  `requireFeature("KEY")`; check numbers with `assertWithinLimit()` from `modules/entitlements`.
  The super admin changes both at runtime.
- **Clinic data:** every route under `/api/clinics/:clinicId/...` uses `requireClinicAccess`, and
  services get the resulting `ClinicAccess`, never a raw clinic id from the client.
- **Swappable dependencies** (SMS, later payments): passed into the service by a factory
  (`createPatientAuthService(sms)`), so tests use a fake.

## Adding a new feature (example: `doctors`)

1. `src/modules/doctors/doctors.validation.ts`: request schemas.
2. `doctors.service.ts`: the rules and queries.
3. `doctors.controller.ts`: one function per endpoint.
4. `doctors.routes.ts`: `export const doctorsRouter = Router({ mergeParams: true })`.
5. Mount it in `src/routes/index.ts`: `api.use("/clinics/:clinicId/doctors", doctorsRouter)`.
6. Tests in `tests/integration/doctors.test.ts`; Postman requests in `scripts/generate-postman.mjs`.
