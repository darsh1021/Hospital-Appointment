// Generates the Postman collection + environment for the Clinic Queue API.
// Run: npm run docs:postman   (writes postman/*.json; re-run whenever routes change)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outDir = process.argv[2] ?? "postman";
mkdirSync(outDir, { recursive: true });

const script = (lines) => [{ listen: "test", script: { type: "text/javascript", exec: lines } }];
const json = (obj) => ({
    mode: "raw",
    raw: JSON.stringify(obj, null, 4),
    options: { raw: { language: "json" } },
});
const url = (path) => {
    const clean = path.replace(/^\//, "");
    return { raw: `{{baseUrl}}/${clean}`, host: ["{{baseUrl}}"], path: clean.split("/") };
};
const bearer = (variable) => ({
    type: "bearer",
    bearer: [{ key: "token", value: `{{${variable}}}`, type: "string" }],
});
const noauth = { type: "noauth" };

const req = ({ name, method = "GET", path, body, auth, tests = [], description }) => ({
    name,
    event: tests.length ? script(tests) : undefined,
    request: {
        method,
        auth,
        header: body ? [{ key: "Content-Type", value: "application/json" }] : [],
        body: body ? json(body) : undefined,
        url: url(path),
        description,
    },
    response: [],
});

const expectStatus = (code) => [
    `pm.test("status is ${code}", () => pm.response.to.have.status(${code}));`,
];
const expectError = (code, errorCode) => [
    ...expectStatus(code),
    `pm.test("error code is ${errorCode}", () => pm.expect(pm.response.json().error.code).to.eql("${errorCode}"));`,
];
const saveToken = (variable) => [
    ...expectStatus(200),
    "const data = pm.response.json().data;",
    `pm.collectionVariables.set("${variable}", data.accessToken);`,
    `pm.test("access token saved to {{${variable}}}", () => pm.expect(data.accessToken).to.be.a("string"));`,
    `pm.test("refresh token is NOT in the body (it's an httpOnly cookie)", () => pm.expect(data).to.not.have.property("refreshToken"));`,
];

// ── Health ───────────────────────────────────────────────────────────────────
const health = {
    name: "0. Health",
    description: "Liveness and readiness probes. No login needed.",
    item: [
        req({
            name: "Health (process is up)",
            path: "/health",
            auth: noauth,
            tests: [
                ...expectStatus(200),
                'pm.test("has request id", () => pm.expect(pm.response.headers.get("X-Request-Id")).to.be.ok);',
            ],
        }),
        req({
            name: "Ready (database answers)",
            path: "/ready",
            auth: noauth,
            tests: expectStatus(200),
            description: "503 SERVICE_UNAVAILABLE when the database is down.",
        }),
        req({
            name: "Unknown route → 404",
            path: "/api/does-not-exist",
            auth: noauth,
            tests: expectError(404, "NOT_FOUND"),
        }),
    ],
};

// ── Staff (defined below the sign-up / clinic-staff blocks) ────────────────────────────────────────────────────────────────────
const staff = {
    name: "1. Staff auth (clinic owner / doctor / receptionist)",
    description: [
        "Clinic staff log in with **email or mobile** + password.",
        "",
        "- Run **Login as owner** first: it saves `{{staffAccessToken}}`, used by every other request in this folder.",
        "- The refresh token comes back as an **httpOnly cookie** (`cq_rt_staff`). Postman keeps it in its cookie jar automatically, so **Refresh** and **Logout** just work.",
        "- Seed logins (password `DevPassword@123`): `dr.mehta@clinic.test` (owner of both clinics + doctor), `dr.shah@clinic.test` (dental doctor), `riya@clinic.test` (skin receptionist), `amit@clinic.test` (dental receptionist).",
        "- 5 wrong passwords for one account lock it for 15 minutes (429).",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "Login as owner (Dr. Mehta)",
            method: "POST",
            path: "/api/auth/staff/login",
            auth: noauth,
            body: { identifier: "{{ownerEmail}}", password: "{{staffPassword}}" },
            tests: [
                ...saveToken("staffAccessToken"),
                'pm.test("owner sees both clinics to switch between", () => pm.expect(data.clinics.length).to.eql(2));',
                'pm.collectionVariables.set("ownerUserId", data.user.id);',
                'if (data.organizations[0]) pm.collectionVariables.set("organizationId", data.organizations[0].id);',
                'if (data.clinics[0]) pm.collectionVariables.set("clinicId", data.clinics.find(c => c.slug === "mehta-skin-clinic")?.clinicId ?? data.clinics[0].clinicId);',
            ],
            description:
                "Returns the access token, the user, and `clinics`: every clinic this person can switch to, with their roles there.",
        }),
        req({
            name: "Login as receptionist (Riya)",
            method: "POST",
            path: "/api/auth/staff/login",
            auth: noauth,
            body: { identifier: "{{receptionistEmail}}", password: "{{staffPassword}}" },
            tests: [
                ...saveToken("staffAccessToken"),
                'pm.test("receptionist sees only her clinic", () => pm.expect(data.clinics.length).to.eql(1));',
            ],
            description:
                "Replaces `{{staffAccessToken}}` with the receptionist's token. Run **Login as owner** again to switch back.",
        }),
        req({
            name: "Login with mobile number",
            method: "POST",
            path: "/api/auth/staff/login",
            auth: noauth,
            body: { identifier: "90000 00001", password: "{{staffPassword}}" },
            tests: saveToken("staffAccessToken"),
            description: "Any format works: `9000000001`, `+91 90000 00001`, `09000000001`.",
        }),
        req({
            name: "Login with wrong password → 401",
            method: "POST",
            path: "/api/auth/staff/login",
            auth: noauth,
            body: { identifier: "{{ownerEmail}}", password: "Wrong@1234" },
            tests: expectError(401, "INVALID_CREDENTIALS"),
            description:
                "Same answer for a wrong password, an unknown email and a disabled account. Counts toward the 5-failure lockout.",
        }),
        req({
            name: "Me (profile + clinics)",
            path: "/api/auth/staff/me",
            tests: expectStatus(200),
        }),
        req({
            name: "Refresh access token",
            method: "POST",
            path: "/api/auth/staff/refresh",
            auth: noauth,
            tests: saveToken("staffAccessToken"),
            description:
                "Uses the `cq_rt_staff` cookie from the last login. Each refresh gives a NEW refresh cookie; the old one stops working.",
        }),
        req({
            name: "Change password",
            method: "POST",
            path: "/api/auth/staff/password",
            body: { currentPassword: "{{staffPassword}}", newPassword: "NewPassword@456" },
            tests: expectStatus(200),
            description:
                "Logs out every OTHER session. ⚠️ After running this, the seed password no longer works for this user: change it back with currentPassword `NewPassword@456` and newPassword `DevPassword@123`.",
        }),
        req({
            name: "Logout all other devices",
            method: "POST",
            path: "/api/auth/staff/logout-all",
            tests: expectStatus(200),
        }),
        req({
            name: "Logout (this session)",
            method: "POST",
            path: "/api/auth/staff/logout",
            auth: noauth,
            tests: expectStatus(204),
            description:
                "Ends the session from the refresh cookie. The access token stops working immediately (try **Me** afterwards: 401).",
        }),
        req({
            name: "Forgot password: send me a code",
            method: "POST",
            path: "/api/auth/staff/password/forgot",
            auth: noauth,
            body: { identifier: "{{receptionistEmail}}" },
            tests: [
                ...expectStatus(200),
                "pm.collectionVariables.set('resetChallengeId', pm.response.json().data.challengeId);",
            ],
            description:
                "A 6-digit code goes by SMS to the mobile on the account (development: printed in the **server console**; put it in `resetCode`). Same answer whether or not the account exists. 30 s between codes.",
        }),
        req({
            name: "Forgot password: set a new one with the code",
            method: "POST",
            path: "/api/auth/staff/password/reset",
            auth: noauth,
            body: {
                challengeId: "{{resetChallengeId}}",
                code: "{{resetCode}}",
                newPassword: "Riya@Desk2026",
            },
            tests: [
                'pm.test("reset (or wrong / expired code)", () => pm.expect([200, 400]).to.include(pm.response.code));',
            ],
            description:
                "Sets the new password and logs the person out on every device. Afterwards log in with the new password (seed users: change it back with **Change password** if you like).",
        }),
    ],
};

// ── Patient ──────────────────────────────────────────────────────────────────
const patient = {
    name: "2. Patient auth (phone-only for now, OTP later)",
    description: [
        "**For now (PATIENT_LOGIN_MODE=PHONE_ONLY):** run **Phone-only login**: mobile number only, no code. Saves `{{patientAccessToken}}`.",
        "That's temporary until an SMS provider is set up (see docs/TODO.md); the number is not verified.",
        "",
        "**With OTP (PATIENT_LOGIN_MODE=OTP):** patients log in with a mobile number and a 6-digit SMS code:",
        "",
        "1. **Request OTP**: saves `{{challengeId}}`.",
        "2. Read the code in the **server console** (development prints SMS instead of sending them): `SMS (not sent: SMS_PROVIDER=console) ... 123456 is your login code`.",
        "3. Put it in the `otpCode` variable (Environment), then run **Verify OTP**: saves `{{patientAccessToken}}`.",
        "",
        "Limits: 30 s between codes, 3 codes per number per 10 min, 10 per IP per hour, 5 wrong tries per code, codes expire in 5 min.",
    ].join("\n"),
    auth: bearer("patientAccessToken"),
    item: [
        req({
            name: "Login config (which screen to show)",
            path: "/api/auth/patient/config",
            auth: noauth,
            tests: expectStatus(200),
            description:
                "`loginMode`: OTP or PHONE_ONLY. The app shows the code screen only for OTP.",
        }),
        req({
            name: "Phone-only login (temporary, no OTP)",
            method: "POST",
            path: "/api/auth/patient/phone-login",
            auth: noauth,
            body: { phone: "{{patientPhone}}" },
            tests: [
                'pm.test("logged in (or OTP mode is on)", () => pm.expect([200, 403]).to.include(pm.response.code));',
                "if (pm.response.code === 200) pm.collectionVariables.set('patientAccessToken', pm.response.json().data.accessToken);",
            ],
            description:
                "Only works while PATIENT_LOGIN_MODE=PHONE_ONLY (403 otherwise). 20 per 15 minutes per network.",
        }),
        req({
            name: "Request OTP",
            method: "POST",
            path: "/api/auth/patient/otp/request",
            auth: noauth,
            body: { phone: "{{patientPhone}}" },
            tests: [
                ...expectStatus(200),
                'pm.collectionVariables.set("challengeId", pm.response.json().data.challengeId);',
                'pm.test("challengeId saved", () => pm.expect(pm.collectionVariables.get("challengeId")).to.be.ok);',
                'console.log("Now copy the 6-digit code from the SERVER console into the otpCode variable, then run Verify OTP.");',
            ],
        }),
        req({
            name: "Verify OTP",
            method: "POST",
            path: "/api/auth/patient/otp/verify",
            auth: noauth,
            body: { challengeId: "{{challengeId}}", code: "{{otpCode}}" },
            tests: saveToken("patientAccessToken"),
            description:
                "Wrong code → 400 OTP_INVALID with `attemptsLeft`. Expired / used / too many tries → 400 OTP_EXPIRED.",
        }),
        req({
            name: "Me (account + family profiles)",
            path: "/api/auth/patient/me",
            tests: expectStatus(200),
        }),
        req({
            name: "Refresh access token",
            method: "POST",
            path: "/api/auth/patient/refresh",
            auth: noauth,
            tests: saveToken("patientAccessToken"),
        }),
        req({
            name: "Logout",
            method: "POST",
            path: "/api/auth/patient/logout",
            auth: noauth,
            tests: expectStatus(204),
        }),
        req({
            name: "Invalid phone → 422",
            method: "POST",
            path: "/api/auth/patient/otp/request",
            auth: noauth,
            body: { phone: "12345" },
            tests: expectError(422, "VALIDATION_FAILED"),
        }),
    ],
};

// ── Platform ─────────────────────────────────────────────────────────────────
const platform = {
    name: "3. Platform auth (our staff: super admin / finance / support)",
    description: [
        "Separate login for the SaaS owner's team. Sessions last 8 hours.",
        "",
        "Seed logins (password `DevPassword@123`): `superadmin@platform.test`, `finance@platform.test`, `support@platform.test`.",
        "A platform token is rejected by clinic routes and vice versa.",
    ].join("\n"),
    auth: bearer("platformAccessToken"),
    item: [
        req({
            name: "Login as super admin",
            method: "POST",
            path: "/api/platform/auth/login",
            auth: noauth,
            body: { email: "{{platformEmail}}", password: "{{platformPassword}}" },
            tests: [
                ...saveToken("platformAccessToken"),
                'pm.test("role is SUPER_ADMIN", () => pm.expect(data.user.role).to.eql("SUPER_ADMIN"));',
            ],
        }),
        req({ name: "Me", path: "/api/platform/auth/me", tests: expectStatus(200) }),
        req({
            name: "Refresh access token",
            method: "POST",
            path: "/api/platform/auth/refresh",
            auth: noauth,
            tests: saveToken("platformAccessToken"),
        }),
        req({
            name: "Logout",
            method: "POST",
            path: "/api/platform/auth/logout",
            auth: noauth,
            tests: expectStatus(204),
        }),
        req({
            name: "Clinic token on platform route → 401",
            path: "/api/platform/auth/me",
            auth: bearer("staffAccessToken"),
            tests: expectError(401, "UNAUTHORIZED"),
            description: "Run a staff login first. Shows the two logins can never be swapped.",
        }),
    ],
};

// ── Owner sign-up (inserted at the top of the staff folder) ──────────────────
const signupRequest = req({
    name: "Sign up as a new clinic owner",
    method: "POST",
    path: "/api/auth/staff/signup",
    auth: noauth,
    body: {
        name: "Dr. Kavita Rao",
        email: "kavita.{{$timestamp}}@newclinic.test",
        phone: "",
        password: "Kavita@2026",
        organizationName: "Rao Skin Care",
        clinic: {
            name: "Rao Skin Clinic",
            category: "Dermatology",
            city: "Pune",
            state: "Maharashtra",
        },
        doctor: { specialty: "Dermatology", qualification: "MBBS, MD", feePaise: 50000 },
        payout: {
            upiId: "drkavita@okicici",
            bankAccount: {
                accountHolderName: "Dr. Kavita Rao",
                accountNumber: "50100987654321",
                confirmAccountNumber: "50100987654321",
                ifsc: "HDFC0001234",
            },
        },
    },
    tests: [
        ...expectStatus(201),
        "const data = pm.response.json().data;",
        'pm.collectionVariables.set("staffAccessToken", data.accessToken);',
        'pm.collectionVariables.set("clinicId", data.clinic.id);',
        'pm.collectionVariables.set("organizationId", data.organization.id);',
        'pm.test("trial started", () => pm.expect(data.subscription.status).to.eql("TRIALING"));',
        'pm.test("owner of the new clinic", () => pm.expect(data.clinics[0].orgRole).to.eql("OWNER"));',
    ],
    description: [
        "Creates the owner's account, their organization, the first clinic and a **14-day free trial**, then logs them in.",
        "Saves `{{staffAccessToken}}` and `{{clinicId}}` (the new clinic).",
        "The email uses `{{$timestamp}}` so you can run it repeatedly. `phone` is optional (leave empty or give a 10-digit mobile).",
        "`planCode` is optional (`clinic-1` or `clinic-2`; default: the first public plan). Limit: 5 sign-ups per hour per IP.",
        '`doctor` is optional: "I am also the doctor" creates the owner\'s doctor profile straight away (then set timings in folder 6).',
        "`payout` is optional: where patients' online payments go (UPI ID and/or bank account). Can be added later in folder 8.",
        "Saves `{{organizationId}}` too.",
    ].join("\n"),
});

// ── Clinic staff management ──────────────────────────────────────────────────
const clinicStaff = {
    name: "4. Clinic staff (owner / admin adds doctors & receptionists)",
    description: [
        "Manage the staff of one clinic: `/api/clinics/{{clinicId}}/staff`. Needs an owner or clinic ADMIN token.",
        "",
        "**Run first:** *1. Staff auth → Login as owner* (sets `{{staffAccessToken}}` and `{{clinicId}}` = Mehta Skin Clinic).",
        "",
        "**Temporary passwords:** a new person gets a temporary password (yours, or generated and shown ONCE in the response).",
        "They log in with it and must set their own password first: every other staff route answers `403 PASSWORD_CHANGE_REQUIRED` until then.",
        "",
        "Suggested order: Add receptionist → Login as new staff → (try List staff: 403) → Set own password → Promote / Remove access / Reset password.",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "List staff",
            path: "/api/clinics/{{clinicId}}/staff",
            tests: expectStatus(200),
        }),
        req({
            name: "Add receptionist (generated temporary password)",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/staff",
            body: {
                name: "Neha Kulkarni",
                email: "neha.{{$timestamp}}@clinic.test",
                role: "RECEPTIONIST",
            },
            tests: [
                ...expectStatus(201),
                "const data = pm.response.json().data;",
                'pm.collectionVariables.set("newStaffUserId", data.staff.userId);',
                'pm.collectionVariables.set("newStaffLogin", data.loginWith);',
                'pm.collectionVariables.set("newStaffTempPassword", data.temporaryPassword);',
                'pm.test("temporary password returned once", () => pm.expect(data.temporaryPassword).to.match(/^Temp-/));',
                'console.log("Give this to the new staff member:", data.loginWith, data.temporaryPassword);',
            ],
            description:
                "Saves `{{newStaffUserId}}`, `{{newStaffLogin}}` and `{{newStaffTempPassword}}`. The email uses `{{$timestamp}}` so you can run it repeatedly. Staff can be added by `email` or `phone` (10-digit mobile), or both.",
        }),
        req({
            name: "Add receptionist (owner sets the temporary password)",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/staff",
            body: {
                name: "Sana Shaikh",
                email: "sana.{{$timestamp}}@clinic.test",
                role: "RECEPTIONIST",
                temporaryPassword: "Welcome@123",
            },
            tests: expectStatus(201),
            description:
                "The temporary password must pass the normal rules (8+ chars, upper, lower, number, symbol).",
        }),
        req({
            name: "Add doctor (new account)",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/staff",
            body: {
                name: "Dr. Anil Desai",
                email: "anil.{{$timestamp}}@clinic.test",
                role: "DOCTOR",
                doctor: {
                    specialty: "Dermatology",
                    qualification: "MBBS, MD (Dermatology)",
                    registrationNumber: "MMC-2016-12345",
                    feePaise: 50000,
                },
            },
            tests: expectStatus(201),
            description:
                "`doctor` is required for the DOCTOR role. `feePaise` is in paise (50000 = ₹500). Counts toward the plan's doctor limit (403 PLAN_LIMIT_REACHED when full).",
        }),
        req({
            name: "Add an existing doctor from another clinic",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/staff",
            body: {
                name: "Dr. Rohan Shah",
                email: "dr.shah@clinic.test",
                role: "DOCTOR",
                doctor: { specialty: "Dermatology" },
            },
            tests: [
                ...expectStatus(201),
                'pm.test("keeps their own login", () => pm.expect(pm.response.json().data.existingAccount).to.eql(true));',
            ],
            description:
                "Dr. Shah already works at the dental clinic: no new account or password, he just gets access here too. Running it twice gives 409.",
        }),
        req({
            name: "Login as the new staff member (temporary password)",
            method: "POST",
            path: "/api/auth/staff/login",
            auth: noauth,
            body: { identifier: "{{newStaffLogin}}", password: "{{newStaffTempPassword}}" },
            tests: [
                ...expectStatus(200),
                "const data = pm.response.json().data;",
                'pm.collectionVariables.set("newStaffAccessToken", data.accessToken);',
                'pm.test("must change password", () => pm.expect(data.user.mustChangePassword).to.eql(true));',
            ],
            description: "Saves `{{newStaffAccessToken}}` (separate from the owner's token).",
        }),
        req({
            name: "New staff: any other route → 403 PASSWORD_CHANGE_REQUIRED",
            path: "/api/clinics/{{clinicId}}/staff",
            auth: bearer("newStaffAccessToken"),
            tests: expectError(403, "PASSWORD_CHANGE_REQUIRED"),
        }),
        req({
            name: "New staff: set own password",
            method: "POST",
            path: "/api/auth/staff/password",
            auth: bearer("newStaffAccessToken"),
            body: { currentPassword: "{{newStaffTempPassword}}", newPassword: "Neha@Desk2026" },
            tests: [
                ...expectStatus(200),
                'pm.collectionVariables.set("newStaffTempPassword", "Neha@Desk2026");',
            ],
            description:
                "Clears the temporary-password flag. From now on they log in with `Neha@Desk2026`.",
        }),
        req({
            name: "Change roles (make receptionist + admin)",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}/staff/{{newStaffUserId}}",
            body: { roles: ["RECEPTIONIST", "ADMIN"] },
            tests: expectStatus(200),
            description:
                "`roles` is the complete new set. Only the organization owner/admin can give the ADMIN role. Adding DOCTOR needs `doctor` details if they have no doctor profile here.",
        }),
        req({
            name: "Remove access to this clinic",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}/staff/{{newStaffUserId}}",
            body: { isActive: false },
            tests: expectStatus(200),
            description:
                'Takes effect on their very next request. Their login still works for other clinics they belong to. Restore with `{ "roles": ["RECEPTIONIST"] }` or `{ "isActive": true }`.',
        }),
        req({
            name: "Restore access",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}/staff/{{newStaffUserId}}",
            body: { isActive: true },
            tests: expectStatus(200),
        }),
        req({
            name: "Reset password (forgot password)",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/staff/{{newStaffUserId}}/reset-password",
            body: {},
            tests: [
                ...expectStatus(200),
                'pm.collectionVariables.set("newStaffTempPassword", pm.response.json().data.temporaryPassword);',
                'console.log("New temporary password:", pm.response.json().data.temporaryPassword);',
            ],
            description:
                'Gives a new temporary password (or send `{ "temporaryPassword": "..." }`), logs the person out everywhere and forces a password change. Refused (403) if they also work for another organization.',
        }),
        req({
            name: "Change your own access → 403",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}/staff/{{ownerUserId}}",
            body: { isActive: false },
            tests: expectStatus(403),
            description:
                "Nobody can change their own access (so you can't lock yourself out). `{{ownerUserId}}` is saved by Login as owner.",
        }),
    ],
};

// ── Staff working hours (added to the clinic staff folder) ───────────────────
clinicStaff.item.push(
    req({
        name: "Set working hours (duty roster)",
        method: "PUT",
        path: "/api/clinics/{{clinicId}}/staff/{{newStaffUserId}}/working-hours",
        body: {
            shifts: [
                { weekday: 1, start: "09:00", end: "14:00", label: "Morning desk" },
                { weekday: 1, start: "16:00", end: "20:00", label: "Evening desk" },
                { weekday: 2, start: "09:00", end: "14:00", label: "Morning desk" },
                { weekday: 3, start: "09:00", end: "14:00", label: "Morning desk" },
            ],
        },
        tests: expectStatus(200),
        description: [
            "Admin only. Replaces this person's whole week at this clinic (send `[]` to clear it).",
            "`weekday`: 0 = Sunday … 6 = Saturday. Times are 24-hour `HH:MM` in the clinic's time zone.",
            "Rules: end after start, at least 15 minutes, no overlapping shifts on the same day, at most 4 a day.",
            "Works for every role (receptionist, admin, doctor). A doctor's *OPD timings* (what patients book) are set separately in folder 6.",
        ].join("\n"),
    }),
    req({
        name: "Get working hours",
        path: "/api/clinics/{{clinicId}}/staff/{{newStaffUserId}}/working-hours",
        tests: expectStatus(200),
    }),
    req({
        name: "Overlapping shifts → 422",
        method: "PUT",
        path: "/api/clinics/{{clinicId}}/staff/{{newStaffUserId}}/working-hours",
        body: {
            shifts: [
                { weekday: 1, start: "09:00", end: "14:00" },
                { weekday: 1, start: "13:00", end: "15:00" },
            ],
        },
        tests: expectError(422, "VALIDATION_FAILED"),
        description:
            "The error says which row is wrong: `body.shifts.1: Overlaps Monday 09:00–14:00`.",
    }),
);

// ── Clinic settings ──────────────────────────────────────────────────────────
const clinicSettings = {
    name: "5. Clinic settings (and adding clinics)",
    description: [
        "**Run first:** *1. Staff auth → Login as owner* (sets `{{clinicId}}` and `{{organizationId}}`).",
        "",
        "- Any staff can read the clinic; only the clinic admin (or the organization owner) can change it.",
        "- `bookingOpensAt` is when booking for a day opens (clinic time). `00:00` = midnight.",
        "- `advanceBookingDays`: 0 = same day only, 1 = can also book tomorrow. Up to the plan's `maxAdvanceBookingDays` (set by the super admin).",
        "- `dashboardHistoryDays`: how many past days the dashboards list. Tokens are never deleted.",
        "- `publicTrackingEnabled`: false = the live queue is shown only to the patient logged in with OTP.",
        "- `maxTokensPerPhonePerDay`: tokens one mobile number may hold per day (`null` = no limit).",
        "- `autoCloseAfterMinutes`: a session still open this long after its planned end is closed automatically (`null` = never).",
        "- `cancellationCutoffMinutes`: patients can't cancel online from this many minutes before the session starts (`null` = no cutoff; the desk always can).",
        "- `requirePatientGender` / `requirePatientAge`: booking asks for them (clinic admin).",
        "- These five settings are organization **OWNER** only: history days, tracking link, tokens per phone, auto-close, cancellation cutoff.",
        "- `defaultMaxTokensPerSession`: the clinic-wide token cap (a doctor's or shift's cap overrides it).",
        "- Adding a clinic is an organization action and respects the plan's clinic limit (403 PLAN_LIMIT_REACHED).",
        "- `page`: text for the clinic's single public page (tagline, about, brand colour, facilities, languages, Google Maps link, social links). Only the fields sent change; `null` or `[]` clears. Links must be https and on the right site. No images.",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({ name: "Get clinic", path: "/api/clinics/{{clinicId}}", tests: expectStatus(200) }),
        req({
            name: "Booking QR code (SVG)",
            path: "/api/clinics/{{clinicId}}/qr.svg",
            tests: expectStatus(200),
            description:
                "The QR code of the clinic's booking page. Add `?download=1` to save it as a file.",
        }),
        req({
            name: "Printable poster (open in a browser)",
            path: "/api/clinics/{{clinicId}}/poster",
            tests: expectStatus(200),
            description:
                'A4 poster for the reception desk: clinic, big QR code, "Scan to book your token" (English + Hindi), doctors\' timings. Open the URL in a browser (with the staff token) and print or save as PDF. The QR points to PUBLIC_APP_URL/c/<slug>.',
        }),
        req({
            name: "Update clinic settings",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}",
            body: {
                phone: "98111 22222",
                addressLine: "2nd floor, Sai Complex, FC Road",
                city: "Pune",
                state: "Maharashtra",
                pinCode: "411004",
                bookingOpensAt: "00:00",
                advanceBookingDays: 0,
                defaultMaxTokensPerSession: 400,
                dashboardHistoryDays: 30,
                publicTrackingEnabled: true,
                maxTokensPerPhonePerDay: 3,
                autoCloseAfterMinutes: 120,
                cancellationCutoffMinutes: 30,
                requirePatientGender: false,
                requirePatientAge: false,
            },
            tests: expectStatus(200),
            description:
                "Send only the fields you want to change. `slug` changes the public page address `/c/<slug>`.",
        }),
        req({
            name: "Update public page text",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}",
            body: {
                page: {
                    tagline: "Skin, hair and nail care since 2010",
                    about: "Two experienced dermatologists. Walk-ins welcome; book online to skip the wait.",
                    brandColor: "#0E7C86",
                    facilities: ["Parking", "Wheelchair access", "AC waiting room", "Pharmacy"],
                    languages: ["English", "Hindi", "Marathi"],
                    mapUrl: "https://maps.app.goo.gl/example",
                    social: {
                        website: "https://mehtaskin.example.com",
                        instagram: "https://www.instagram.com/mehtaskin",
                        facebook: null,
                        youtube: null,
                        whatsapp: "98111 22222",
                    },
                },
            },
            tests: expectStatus(200),
            description:
                "Clinic admin or owner. Shown to patients on `GET /api/public/clinics/<slug>` as `clinic.page` (with a ready-made `whatsappUrl`). Send only what changes; `null` clears a field.",
        }),
        req({
            name: "List the organization's clinics",
            path: "/api/organizations/{{organizationId}}/clinics",
            tests: expectStatus(200),
            description:
                "Owner / organization admin only. Includes `limits.maxClinics` from the plan.",
        }),
        req({
            name: "Add a clinic",
            method: "POST",
            path: "/api/organizations/{{organizationId}}/clinics",
            body: {
                name: "Mehta Hair Clinic",
                category: "Trichology",
                city: "Pune",
                state: "Maharashtra",
            },
            tests: [
                'pm.test("created, or blocked by the plan limit", () => pm.expect([201, 403]).to.include(pm.response.code));',
            ],
            description:
                "Seed data's plan allows 2 clinics and Mehta Healthcare already has 2, so this returns 403 PLAN_LIMIT_REACHED until the plan is upgraded.",
        }),
    ],
};

// ── Doctors, OPD schedule, leave days ───────────────────────────────────────
const doctors = {
    name: "6. Doctors (OPD schedule, leave days)",
    description: [
        "**Run first:** *Login as owner*, then **List doctors** (saves `{{doctorId}}`).",
        "",
        "- Reading: any staff of the clinic. Changing: clinic admin only.",
        "- **OPD schedule** = when patients can book this doctor. `maxTokens` / `feePaise` on a shift override the doctor's own values for that shift.",
        "- Token cap of a day's session = shift cap → doctor cap → clinic default → no cap.",
        "- **Exceptions**: `CLOSED` (leave / holiday) or `CUSTOM_HOURS` for one date. Refused if tokens are already booked that day.",
        "- Doctors are created by adding staff with the DOCTOR role (folder 4).",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "List doctors",
            path: "/api/clinics/{{clinicId}}/doctors",
            tests: [
                ...expectStatus(200),
                "const doctors = pm.response.json().data.doctors;",
                'if (doctors.length) pm.collectionVariables.set("doctorId", doctors[0].id);',
                'pm.test("doctorId saved", () => pm.expect(pm.collectionVariables.get("doctorId")).to.be.ok);',
            ],
            description:
                "Add `?includeInactive=true` (admins) to also see doctors whose access was removed.",
        }),
        req({
            name: "Get doctor (+ schedule, upcoming leave)",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}",
            tests: expectStatus(200),
        }),
        req({
            name: "Update doctor profile / fee / cap",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}",
            body: {
                qualification: "MBBS, MD (Dermatology)",
                feePaise: 50000,
                maxTokensPerSession: 400,
                defaultConsultMinutes: 8,
                bio: "15 years of experience in clinical dermatology.",
            },
            tests: expectStatus(200),
            description:
                "`feePaise` in paise (50000 = ₹500). `defaultConsultMinutes` seeds the waiting-time estimate.",
        }),
        req({
            name: "Set weekly OPD schedule",
            method: "PUT",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}/schedule",
            body: {
                shifts: [
                    ...[1, 2, 3, 4, 5, 6].map((weekday) => ({
                        weekday,
                        start: "10:00",
                        end: "13:00",
                        label: "Morning OPD",
                    })),
                    ...[1, 2, 3, 4, 5].map((weekday) => ({
                        weekday,
                        start: "17:00",
                        end: "21:00",
                        label: "Evening OPD",
                        maxTokens: 150,
                    })),
                ],
            },
            tests: expectStatus(200),
            description:
                "Replaces the whole week (send `[]` to clear). Old shifts are switched off, not deleted, so existing sessions keep their history.",
        }),
        req({
            name: "Get OPD schedule",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}/schedule",
            tests: expectStatus(200),
        }),
        req({
            name: "Add a leave day",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}/exceptions",
            body: { date: "{{leaveDate}}", type: "CLOSED", reason: "Medical conference" },
            tests: [
                'pm.test("created (or already marked)", () => pm.expect([201, 409]).to.include(pm.response.code));',
                'if (pm.response.code === 201) pm.collectionVariables.set("exceptionId", pm.response.json().data.exception.id);',
            ],
            description:
                "Set `leaveDate` (YYYY-MM-DD, today or later) in the environment. One entry per doctor per day.",
        }),
        req({
            name: "Add custom hours for a day",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}/exceptions",
            body: {
                date: "{{customHoursDate}}",
                type: "CUSTOM_HOURS",
                start: "11:00",
                end: "12:30",
                reason: "Half day",
            },
            tests: [
                'pm.test("created (or already marked)", () => pm.expect([201, 409]).to.include(pm.response.code));',
            ],
        }),
        req({
            name: "List leave days / custom hours",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}/exceptions",
            tests: expectStatus(200),
            description:
                "Default range: today → 90 days ahead. Or pass `?from=YYYY-MM-DD&to=YYYY-MM-DD`.",
        }),
        req({
            name: "Remove a leave day",
            method: "DELETE",
            path: "/api/clinics/{{clinicId}}/doctors/{{doctorId}}/exceptions/{{exceptionId}}",
            tests: expectStatus(204),
        }),
    ],
};

// ── Custom registration fields ───────────────────────────────────────────────
const formFields = {
    name: "7. Custom registration fields",
    description: [
        "Extra questions on the booking form (name and mobile are always asked).",
        "",
        "- Types: TEXT, TEXTAREA, NUMBER, DATE, BOOLEAN, SELECT, MULTI_SELECT (the last two need `options`).",
        '- `key` is derived from the label ("Blood group" → `blood_group`) and never changes: answers are stored under it.',
        '- DELETE only hides the field; answers already given are kept. Restore with PATCH `{ "isActive": true }`.',
        "- Reading: any staff. Changing: clinic admin. Max 30 fields per clinic.",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "List form fields",
            path: "/api/clinics/{{clinicId}}/form-fields",
            tests: expectStatus(200),
        }),
        req({
            name: "Add a dropdown field",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/form-fields",
            body: {
                label: "Blood group",
                type: "SELECT",
                options: ["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"],
            },
            tests: [
                'pm.test("created (or already exists)", () => pm.expect([201, 409]).to.include(pm.response.code));',
                "const d = pm.response.json();",
                'if (pm.response.code === 201) pm.collectionVariables.set("fieldId", d.data.field.id);',
                'if (pm.response.code === 409 && d.error.details) pm.collectionVariables.set("fieldId", d.error.details.fieldId);',
            ],
        }),
        req({
            name: "Add a text field",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/form-fields",
            body: { label: "Address", type: "TEXTAREA", required: false },
            tests: [
                'pm.test("created (or already exists)", () => pm.expect([201, 409]).to.include(pm.response.code));',
            ],
        }),
        req({
            name: "Edit a field",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}/form-fields/{{fieldId}}",
            body: { label: "Blood group (if known)", required: false, sortOrder: 5 },
            tests: expectStatus(200),
        }),
        req({
            name: "Hide a field",
            method: "DELETE",
            path: "/api/clinics/{{clinicId}}/form-fields/{{fieldId}}",
            tests: expectStatus(204),
        }),
        req({
            name: "Restore a hidden field",
            method: "PATCH",
            path: "/api/clinics/{{clinicId}}/form-fields/{{fieldId}}",
            body: { isActive: true },
            tests: expectStatus(200),
        }),
    ],
};

// ── Organization & payout account ────────────────────────────────────────────
const organization = {
    name: "8. Organization & payout account",
    description: [
        "The owner's business: details, plan, and the **payout account** where patients' online payments go.",
        "",
        "**Run first:** *1. Staff auth → Login as owner* (saves `{{organizationId}}`).",
        "",
        "- Give a **UPI ID**, a **bank account**, or both. The account number is stored encrypted; responses only show `••••1234`.",
        "- Changing the payout account is **OWNER only** and needs the owner's **password** again (a stolen session can't redirect money).",
        "- New details start as `UNVERIFIED` (bank verification comes with the payments module).",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "Get organization (details, plan, payout)",
            path: "/api/organizations/{{organizationId}}",
            tests: expectStatus(200),
        }),
        req({
            name: "Update organization details",
            method: "PATCH",
            path: "/api/organizations/{{organizationId}}",
            body: { billingEmail: "accounts@mehtahealthcare.test", gstin: "27ABCDE1234F1Z5" },
            tests: expectStatus(200),
            description: "Owner / organization admin. `gstin` is printed on our invoices.",
        }),
        req({
            name: "Get payout account",
            path: "/api/organizations/{{organizationId}}/payout-account",
            tests: expectStatus(200),
        }),
        req({
            name: "Set payout account (UPI + bank)",
            method: "PUT",
            path: "/api/organizations/{{organizationId}}/payout-account",
            body: {
                password: "{{staffPassword}}",
                payout: {
                    upiId: "drmehta@okhdfcbank",
                    bankAccount: {
                        accountHolderName: "Dr. Priya Mehta",
                        accountNumber: "50100123456789",
                        confirmAccountNumber: "50100123456789",
                        ifsc: "HDFC0001234",
                        bankName: "HDFC Bank",
                    },
                },
            },
            tests: [
                ...expectStatus(200),
                'pm.test("account number is masked", () => pm.expect(pm.response.json().data.payoutAccount.bankAccount.accountNumber).to.eql("••••6789"));',
            ],
            description:
                "Replaces the whole payout account. Sample numbers only: use the real ones in production. Only the OWNER can do this.",
        }),
        req({
            name: "Set payout account (UPI only)",
            method: "PUT",
            path: "/api/organizations/{{organizationId}}/payout-account",
            body: { password: "{{staffPassword}}", payout: { upiId: "drmehta@okhdfcbank" } },
            tests: expectStatus(200),
        }),
        req({
            name: "Wrong password → 422",
            method: "PUT",
            path: "/api/organizations/{{organizationId}}/payout-account",
            body: { password: "Wrong@1234", payout: { upiId: "someone@okaxis" } },
            tests: expectError(422, "VALIDATION_FAILED"),
        }),
    ],
};

// ── Platform admin: plans, prices, features, customer deals ──────────────────
const platformAdmin = {
    name: "9. Platform admin: plans, features, customer deals",
    description: [
        "Your (the SaaS owner's) control panel. **Run first:** *3. Platform auth → Login as super admin* (and *Login as owner* for `{{organizationId}}`).",
        "",
        "- Every platform role can **read**; only **SUPER_ADMIN** can change anything.",
        "- Limits: `maxClinics`, `maxStaff` (owner included), `maxDoctors`, `maxTokensPerDayPerClinic`, `maxAdvanceBookingDays` (0 = same day only). `null` = unlimited.",
        "- `featureKeys` are the switches the app checks (see *List features*). `highlights` is only pricing-page text.",
        "- Changes apply to customers on their **next request**.",
        "- A new price is for new buyers only; existing customers keep what they pay.",
        "- A **customer deal** (override) changes limits / features for one organization, optionally until a date.",
    ].join("\n"),
    auth: bearer("platformAccessToken"),
    item: [
        req({
            name: "List plans",
            path: "/api/platform/plans",
            tests: [
                ...expectStatus(200),
                "const plans = pm.response.json().data.plans;",
                'const p = plans.find((x) => x.code === "clinic-1") || plans[0];',
                'if (p) pm.collectionVariables.set("planId", p.id);',
            ],
            description:
                "Saves `{{planId}}` (the clinic-1 plan). Shows limits, features, prices and how many customers each plan has.",
        }),
        req({ name: "Get plan", path: "/api/platform/plans/{{planId}}", tests: expectStatus(200) }),
        req({
            name: "Create a plan",
            method: "POST",
            path: "/api/platform/plans",
            body: {
                code: "starter-{{$timestamp}}",
                name: "Starter",
                description: "For a single doctor with one receptionist.",
                highlights: ["1 clinic", "Up to 5 staff", "100 tokens a day", "SMS alerts"],
                featureKeys: ["SMS_ALERTS"],
                limits: {
                    maxClinics: 1,
                    maxStaff: 5,
                    maxDoctors: 2,
                    maxTokensPerDayPerClinic: 100,
                },
                smsCreditsMonthly: 300,
                isPublic: true,
                sortOrder: 1,
                prices: [
                    { interval: "MONTHLY", amountPaise: 39900 },
                    { interval: "YEARLY", amountPaise: 399000 },
                ],
            },
            tests: expectStatus(201),
            description:
                "The code uses `{{$timestamp}}` so you can run it repeatedly. A public plan needs a MONTHLY price.",
        }),
        req({
            name: "Change a plan's limits and features",
            method: "PATCH",
            path: "/api/platform/plans/{{planId}}",
            body: {
                limits: { maxStaff: 7, maxTokensPerDayPerClinic: 150, maxAdvanceBookingDays: 2 },
                featureKeys: ["SMS_ALERTS", "CUSTOM_FORM_FIELDS"],
                highlights: [
                    "1 clinic",
                    "Up to 7 staff",
                    "150 tokens a day",
                    "Custom registration fields",
                ],
            },
            tests: expectStatus(200),
            description:
                "Only the limits you send change. `featureKeys` replaces the whole list. `isPublic: false` hides the plan from new buyers; `isActive: false` retires it.",
        }),
        req({
            name: "Change a plan's price",
            method: "POST",
            path: "/api/platform/plans/{{planId}}/prices",
            body: { interval: "MONTHLY", amountPaise: 59900 },
            tests: [
                'pm.test("created (or already that price)", () => pm.expect([201, 409]).to.include(pm.response.code));',
            ],
            description:
                "New buyers pay the new price. The response's `customersKeepingOldPrice` says how many existing customers keep the old one.",
        }),
        req({
            name: "List features",
            path: "/api/platform/features",
            tests: expectStatus(200),
            description: "The catalogue, and which plans include each feature.",
        }),
        req({
            name: "Add a feature",
            method: "POST",
            path: "/api/platform/features",
            body: {
                key: "PRESCRIPTIONS",
                name: "Digital prescriptions",
                description: "Doctors write and print prescriptions from the app.",
                category: "Clinical",
            },
            tests: [
                'pm.test("created (or exists)", () => pm.expect([201, 409]).to.include(pm.response.code));',
            ],
            description:
                "Adds it to the catalogue so plans can include it. (The feature itself still has to be built in the app; until then it switches nothing on.)",
        }),
        req({
            name: "Switch a feature off for everyone",
            method: "PATCH",
            path: "/api/platform/features/TV_DISPLAY",
            body: { isActive: false },
            tests: expectStatus(200),
            description:
                'Kill switch: off for every customer whatever their plan. Send `{ "isActive": true }` to turn it back on.',
        }),
        req({
            name: "Customer: effective plan and usage",
            path: "/api/platform/organizations/{{organizationId}}/entitlements",
            tests: expectStatus(200),
            description:
                'What this customer gets right now (plan + deal), how much they use ("3 of 5 staff"), and their deal if any.',
        }),
        req({
            name: "Customer: give a custom deal",
            method: "PUT",
            path: "/api/platform/organizations/{{organizationId}}/override",
            body: {
                limits: { maxStaff: 10, maxTokensPerDayPerClinic: null },
                addFeatureKeys: ["ONLINE_PAYMENTS"],
                removeFeatureKeys: [],
                reason: "Launch offer for early customers",
                expiresAt: "2027-03-31T23:59:59+05:30",
            },
            tests: expectStatus(200),
            description:
                "Replaces this customer's deal. `null` limit = unlimited. Omit `expiresAt` for no end date.",
        }),
        req({
            name: "Customer: remove the deal",
            method: "DELETE",
            path: "/api/platform/organizations/{{organizationId}}/override",
            tests: [
                'pm.test("removed (or there was none)", () => pm.expect([204, 404]).to.include(pm.response.code));',
            ],
        }),
        req({
            name: "Background jobs: status",
            path: "/api/platform/jobs",
            tests: expectStatus(200),
            description:
                "Each job, its schedule, whether it is running, and its last run and result.",
        }),
        req({
            name: "Background jobs: run auto-close now",
            method: "POST",
            path: "/api/platform/jobs/auto-close-sessions/run",
            tests: expectStatus(200),
            description:
                "Super admin. Jobs: `auto-close-sessions`, `doctor-statistics`, `platform-metrics`, `clean-up`. They also run by themselves (auto-close every 5 min, the rest nightly at 02:30 IST).",
        }),
    ],
};

// ── Booking: patients (public page + self-booking) ───────────────────────────
const pickOpenSession = [
    "const day = pm.response.json().data;",
    "let picked = null;",
    "for (const d of day.doctors) { const s = d.sessions.find((x) => x.status === 'OPEN' || (x.phase && x.phase !== 'ENDED')); if (s) { picked = { doctorId: d.doctor.id, start: s.start }; break; } }",
    "if (picked) { pm.collectionVariables.set('bookingDoctorId', picked.doctorId); pm.collectionVariables.set('sessionStart', picked.start); console.log('Will book', picked); }",
    "else console.log('No bookable session right now (all ended / not open / clinic closed today). Try during OPD hours or set an all-day schedule in folder 6.');",
];

const patientBooking = {
    name: "10. Patient booking (public page, book, my tokens)",
    description: [
        "What patients do. **Run first:** *2. Patient auth* (Request OTP → Verify OTP) for `{{patientAccessToken}}`.",
        "",
        "1. **Clinic page** and **Availability** need no login. Availability saves `{{bookingDoctorId}}` and `{{sessionStart}}` from the first OPEN session.",
        "2. **Book a token** → saves `{{patientTokenId}}` and `{{publicCode}}` (the tracking code on the slip).",
        "",
        "Rules: booking opens at the clinic's opening time (midnight by default), same day unless advance booking is on,",
        "one live token per patient per session, session caps and the plan's daily limit (e.g. 100 tokens/day).",
        "Seed doctors work Mon–Sat 10:00–13:00 and 17:00–21:00 (Asia/Kolkata): outside those hours nothing is OPEN.",
    ].join("\n"),
    auth: bearer("patientAccessToken"),
    item: [
        req({
            name: "Clinic page (public)",
            path: "/api/public/clinics/{{clinicSlug}}",
            auth: noauth,
            tests: expectStatus(200),
            description:
                "Clinic details, doctors with their weekly timings, and the extra booking-form questions.",
        }),
        req({
            name: "Availability today (public)",
            path: "/api/public/clinics/{{clinicSlug}}/availability",
            auth: noauth,
            tests: [...expectStatus(200), ...pickOpenSession],
            description:
                "Each session: OPEN, FULL, NOT_OPEN_YET (with `opensAt`), ENDED or UNAVAILABLE. Add `?date=YYYY-MM-DD` for another day.",
        }),
        req({
            name: "Book a token",
            method: "POST",
            path: "/api/public/clinics/{{clinicSlug}}/bookings",
            body: {
                doctorId: "{{bookingDoctorId}}",
                date: "{{today}}",
                start: "{{sessionStart}}",
                patient: { name: "Rahul Sharma", gender: "MALE" },
                answers: {},
            },
            tests: [
                'pm.test("booked (or already has a token in this session)", () => pm.expect([201, 409]).to.include(pm.response.code));',
                "if (pm.response.code === 201) { const t = pm.response.json().data.token; pm.collectionVariables.set('patientTokenId', t.id); pm.collectionVariables.set('publicCode', t.publicCode); console.log('Token #' + t.tokenNumber, t.trackPath); }",
            ],
            description:
                '`patient`: `{ "patientId": "…" }` for an existing family member, or `{ name, gender?, dob? }` for a new one. `answers`: the clinic\'s custom form fields, e.g. `{ "blood_group": "B+" }`.',
        }),
        req({
            name: "Book for a family member",
            method: "POST",
            path: "/api/public/clinics/{{clinicSlug}}/bookings",
            body: {
                doctorId: "{{bookingDoctorId}}",
                date: "{{today}}",
                start: "{{sessionStart}}",
                patient: { name: "Anaya Sharma", gender: "FEMALE", dob: "2018-04-02" },
            },
            tests: [
                'pm.test("booked (or already booked)", () => pm.expect([201, 409]).to.include(pm.response.code));',
            ],
        }),
        req({
            name: "My tokens (upcoming)",
            path: "/api/patient/tokens",
            tests: expectStatus(200),
            description: "`?scope=past` or `?scope=all` for history.",
        }),
        req({
            name: "My token",
            path: "/api/patient/tokens/{{patientTokenId}}",
            tests: expectStatus(200),
        }),
        req({
            name: "Cancel my token",
            method: "POST",
            path: "/api/patient/tokens/{{patientTokenId}}/cancel",
            body: { reason: "Can't make it today" },
            tests: [
                'pm.test("cancelled (or no longer cancellable)", () => pm.expect([200, 409]).to.include(pm.response.code));',
            ],
            description: "Only before being called. The token number is never reused.",
        }),
    ],
};

// ── Booking: the reception desk ──────────────────────────────────────────────
const receptionDesk = {
    name: "11. Reception desk (walk-ins, tokens, payments)",
    description: [
        "What the receptionist does. **Run first:** *1. Staff auth → Login as receptionist* (or owner): sets `{{staffAccessToken}}` and `{{clinicId}}`.",
        "",
        "- **Day board** saves `{{bookingDoctorId}}` / `{{sessionStart}}` from a session that hasn't ended.",
        "- Walk-ins are marked ARRIVED; phone bookings stay BOOKED. **A mobile number is required** for every patient.",
        "- One mobile number can hold at most the clinic's `maxTokensPerPhonePerDay` tokens a day (all family members, online + desk).",
        "- Take payment with the booking (`payment: { method: CASH | UPI | CARD }`) or later with *Record payment*.",
        "- URGENT goes to the front of the waiting line. Doctors can view the list but not book.",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "Day board (today's sessions)",
            path: "/api/clinics/{{clinicId}}/sessions",
            tests: [...expectStatus(200), ...pickOpenSession],
            description:
                "Every doctor's sessions today: tokens booked, cap, remaining, phase (UPCOMING / RUNNING / ENDED). `?date=` for another day.",
        }),
        req({
            name: "Walk-in, paid in cash",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/tokens",
            body: {
                doctorId: "{{bookingDoctorId}}",
                start: "{{sessionStart}}",
                source: "WALK_IN",
                patient: { name: "Suresh Patil", phone: "98220 00002", gender: "MALE", age: 45 },
                payment: { method: "CASH" },
            },
            tests: [
                'pm.test("booked (or already has a token)", () => pm.expect([201, 409]).to.include(pm.response.code));',
                "if (pm.response.code === 201) pm.collectionVariables.set('deskTokenId', pm.response.json().data.token.id);",
            ],
        }),
        req({
            name: "Phone booking, pay later",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/tokens",
            body: {
                doctorId: "{{bookingDoctorId}}",
                start: "{{sessionStart}}",
                source: "RECEPTION",
                patient: { name: "Meena Kulkarni", phone: "98220 00003" },
                notes: "Called at 9:10, coming at 11",
            },
            tests: [
                'pm.test("booked (or already has a token)", () => pm.expect([201, 409]).to.include(pm.response.code));',
                "if (pm.response.code === 201) pm.collectionVariables.set('unpaidTokenId', pm.response.json().data.token.id);",
            ],
        }),
        req({
            name: "Walk-in without a mobile number → 422",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/tokens",
            body: {
                doctorId: "{{bookingDoctorId}}",
                start: "{{sessionStart}}",
                patient: { name: "Lakshmi Bai" },
            },
            tests: expectError(422, "VALIDATION_FAILED"),
            description: "Every booking needs the patient's mobile number, walk-ins included.",
        }),
        req({
            name: "Urgent patient (front of the line)",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/tokens",
            body: {
                doctorId: "{{bookingDoctorId}}",
                start: "{{sessionStart}}",
                priority: "URGENT",
                patient: { name: "Emergency Case", phone: "98220 00004" },
            },
            tests: [
                'pm.test("booked (or already booked)", () => pm.expect([201, 409]).to.include(pm.response.code));',
            ],
        }),
        req({
            name: "Check in an online patient (arrived + paid)",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/tokens/{{patientTokenId}}/check-in",
            body: { payment: { method: "CASH" } },
            tests: [
                'pm.test("checked in (or already checked in)", () => pm.expect([200, 409]).to.include(pm.response.code));',
            ],
            description:
                "The patient booked online (folder 10) and reached the desk: BOOKED → ARRIVED. Send `payment` to mark the fee paid at the same time, or `{}` to collect later. Only arrived patients get called.",
        }),
        req({
            name: "Today's tokens (queue order)",
            path: "/api/clinics/{{clinicId}}/tokens",
            tests: expectStatus(200),
            description:
                "Filters: `?doctorId=`, `?sessionId=`, `?status=BOOKED|ARRIVED|…`, `?date=YYYY-MM-DD`.",
        }),
        req({
            name: "Get token",
            path: "/api/clinics/{{clinicId}}/tokens/{{unpaidTokenId}}",
            tests: expectStatus(200),
        }),
        req({
            name: "Record payment (UPI)",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/tokens/{{unpaidTokenId}}/payments",
            body: { method: "UPI", remarks: "Paid to clinic QR" },
            tests: [
                'pm.test("paid (or nothing due)", () => pm.expect([201, 409]).to.include(pm.response.code));',
            ],
            description:
                "Default amount: whatever is still due. Or send `amountPaise` for a part payment.",
        }),
        req({
            name: "Cancel a token",
            method: "POST",
            path: "/api/clinics/{{clinicId}}/tokens/{{deskTokenId}}/cancel",
            body: { reason: "Patient left" },
            tests: [
                'pm.test("cancelled (or no longer cancellable)", () => pm.expect([200, 409]).to.include(pm.response.code));',
            ],
            description:
                "If it was paid, the response shows `refundDue` (refunds come with the payments module).",
        }),
        req({
            name: "Search patients",
            path: "/api/clinics/{{clinicId}}/patients?search=patil",
            tests: expectStatus(200),
            description: "By name, phone digits or file number: find repeat visitors.",
        }),
    ],
};

// ── The live queue (doctor / desk) and patient tracking ──────────────────────
const q = (action) =>
    `/api/clinics/{{clinicId}}/queue/sessions/{{sessionId}}${action ? `/${action}` : ""}`;
const saveCurrent = [
    "const d = pm.response.json().data;",
    "if (d && d.current) pm.collectionVariables.set('currentTokenId', d.current.id); else pm.collectionVariables.set('currentTokenId', '');",
    "if (d && d.current) console.log('With the doctor: #' + d.current.tokenNumber, d.current.patientName);",
];
const okOr409 = [
    'pm.test("done (or the queue is not in that state)", () => pm.expect([200, 409]).to.include(pm.response.code));',
];

const liveQueue = {
    name: "12. Live queue (doctor's Next / Skip / Pause)",
    description: [
        "Running a session. **Run first:** *Login as owner* (Dr. Mehta is also a doctor) and book a few tokens in folder 11.",
        "",
        "1. **Pick today's session** saves `{{sessionId}}` (a session exists once someone has booked into it).",
        "2. **Next** finishes the patient with the doctor and calls the next one who is at the clinic (ARRIVED). Online patients must be checked in at the desk first.",
        "3. **Skip** = called but not here: pushed back 3 places. Skipped twice → out of the line until **Recall**.",
        "4. **Pause** (lunch) stops the ETA clock and shows patients when the doctor is back.",
        "5. **Close** ends the shift: not-arrived and skipped → NO_SHOW; statistics updated.",
        "",
        "Every action returns the fresh queue: who is in, the line with positions and ETAs. Doctors run only their own sessions; reception and admins can run any.",
        "`expectedCurrentTokenId` (saved automatically) protects against double taps: if the queue moved, you get 409 QUEUE_CHANGED instead of skipping someone.",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "Pick today's session",
            path: "/api/clinics/{{clinicId}}/sessions",
            tests: [
                ...expectStatus(200),
                "const day = pm.response.json().data;",
                "let s = null; for (const d of day.doctors) { s = d.sessions.find((x) => x.sessionId && x.status !== 'CLOSED'); if (s) break; }",
                "if (s) { pm.collectionVariables.set('sessionId', s.sessionId); console.log('Session', s.start, '-', s.end, s.tokensBooked, 'tokens'); }",
                "else console.log('No open session today yet: book a token first (folder 11).');",
            ],
        }),
        req({ name: "View the queue", path: q(""), tests: [...expectStatus(200), ...saveCurrent] }),
        req({
            name: "Start session",
            method: "POST",
            path: q("start"),
            body: {},
            tests: okOr409,
            description: "Optional: Next starts it too.",
        }),
        req({
            name: "Next patient",
            method: "POST",
            path: q("next"),
            body: { expectedCurrentTokenId: "{{currentTokenId}}" },
            tests: [...okOr409, ...saveCurrent],
            description:
                "Send `{}` to skip the double-tap check. An empty `{{currentTokenId}}` means nobody is with the doctor.",
        }),
        req({
            name: "Skip (patient not here)",
            method: "POST",
            path: q("skip"),
            body: { expectedCurrentTokenId: "{{currentTokenId}}", callNext: true },
            tests: [
                ...okOr409,
                ...saveCurrent,
                "const d = pm.response.json().data; if (d && d.waiting) { const s = d.waiting.find((w) => w.status === 'SKIPPED') || (d.leftTheLine || [])[0]; if (s) pm.collectionVariables.set('skippedTokenId', s.id); }",
            ],
        }),
        req({
            name: "Recall a skipped patient",
            method: "POST",
            path: q("recall"),
            body: { tokenId: "{{skippedTokenId}}" },
            tests: okOr409,
            description: "They came back: front of the line.",
        }),
        req({
            name: "Finish current (no next)",
            method: "POST",
            path: q("complete"),
            body: {},
            tests: [...okOr409, ...saveCurrent],
        }),
        req({
            name: "Pause for lunch",
            method: "POST",
            path: q("pause"),
            body: { reason: "Lunch", minutes: 45 },
            tests: okOr409,
            description: 'Or `{ "until": "14:00" }` (clinic time).',
        }),
        req({ name: "Resume", method: "POST", path: q("resume"), body: {}, tests: okOr409 }),
        req({
            name: "Close session",
            method: "POST",
            path: q("close"),
            body: {},
            tests: okOr409,
            description: "End of the shift. Can't be undone.",
        }),
        req({
            name: "Patient: my live position",
            path: "/api/patient/tokens/{{patientTokenId}}/live",
            auth: bearer("patientAccessToken"),
            tests: expectStatus(200),
            description:
                "Logged-in patient (folder 2 + a booking in folder 10): now serving, how many ahead, estimated time. No other patients' names.",
        }),
        req({
            name: "Tracking link (no login)",
            path: "/api/public/track/{{publicCode}}",
            auth: noauth,
            tests: [
                'pm.test("shown, or the clinic is login-only", () => pm.expect([200, 403]).to.include(pm.response.code));',
            ],
            description:
                "The code on the slip. 403 when the owner turned `publicTrackingEnabled` off.",
        }),
    ],
};

// ── Dashboards & reports ─────────────────────────────────────────────────────
const reports = {
    name: "13. Dashboards & reports",
    description: [
        "**Run first:** *1. Staff auth → Login as owner* (Dr. Mehta: owner AND a doctor) or *Login as receptionist*.",
        "",
        "- **Owner / admin:** clinic summary and all-clinics overview. `?from=YYYY-MM-DD&to=YYYY-MM-DD` (default: last 30 days).",
        "- **Reception:** today at the desk (also open to admins).",
        "- **Doctor:** my day (`?date=` for another day).",
        "- **Peak hours** and **CSV export** need the plan's `ADVANCED_REPORTS` feature.",
        "- Every range is clipped to the owner's history window (`dashboardHistoryDays`); `range.clipped` says when.",
        "- Revenue = money actually received, on the day of the token. Cancelled tokens are counted separately.",
    ].join("\n"),
    auth: bearer("staffAccessToken"),
    item: [
        req({
            name: "Owner: clinic summary (last 30 days)",
            path: "/api/clinics/{{clinicId}}/reports/summary",
            tests: expectStatus(200),
            description:
                "Totals (patients, new vs returning, revenue, no-show rate, wait and consult times), by source, by payment method, day by day, vs the previous period, per doctor.",
        }),
        req({
            name: "Owner: clinic summary for a date range",
            path: "/api/clinics/{{clinicId}}/reports/summary?from={{reportFrom}}&to={{today}}",
            tests: expectStatus(200),
            description: "Set `reportFrom` in the environment (YYYY-MM-DD).",
        }),
        req({
            name: "Owner: all clinics overview",
            path: "/api/organizations/{{organizationId}}/reports/summary",
            tests: expectStatus(200),
            description:
                "Totals for the whole business, each clinic side by side (with its share of revenue), combined day by day.",
        }),
        req({
            name: "Reception: today",
            path: "/api/clinics/{{clinicId}}/reports/today",
            tests: expectStatus(200),
            description:
                "Tokens by state, money taken today by method (and by you, for the cash drawer), unpaid tokens, each session's fill.",
        }),
        req({
            name: "Doctor: my day",
            path: "/api/clinics/{{clinicId}}/reports/my-day",
            tests: expectStatus(200),
            description:
                "Your sessions today, done / waiting / not arrived, your consultation time, your usual numbers, the last 7 days. Doctors only.",
        }),
        req({
            name: "Advanced: peak hours",
            path: "/api/clinics/{{clinicId}}/reports/peak-hours",
            tests: [
                'pm.test("shown, or not in this plan", () => pm.expect([200, 403]).to.include(pm.response.code));',
            ],
            description:
                "Busiest hours and weekdays (by when patients were called). Needs ADVANCED_REPORTS.",
        }),
        req({
            name: "Advanced: export tokens (CSV)",
            path: "/api/clinics/{{clinicId}}/reports/export.csv",
            tests: [
                'pm.test("file, or not in this plan", () => pm.expect([200, 403]).to.include(pm.response.code));',
            ],
            description:
                "Every token with patient, mobile, status, fee, paid, times. Opens in Excel. At most 92 days. Use *Send and Download*.",
        }),
    ],
};

// Sign-up goes first in the staff folder
staff.item.unshift(signupRequest);

const collectionEvents = [
    {
        listen: "prerequest",
        script: {
            type: "text/javascript",
            exec: [
                "// {{today}} = today's date in India (clinic time), used by booking requests",
                "pm.collectionVariables.set('today', new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10));",
            ],
        },
    },
];

const collection = {
    event: collectionEvents,
    info: {
        // Fixed id: Postman recognises the collection on re-import and offers "Replace" instead of
        // creating a duplicate. Never change it.
        _postman_id: "5f6b2c1e-8a4d-4c3b-9e2f-1d7a6b5c4e30",
        name: "Clinic Queue API",
        description: [
            "Clinic Queue SaaS backend (rebuilt API).",
            "",
            "**Setup**: import this collection and `clinic-queue.local.postman_environment.json`, select the **Clinic Queue – Local** environment, and start the backend (`npm run dev` in `Backend/`, Docker Postgres running).",
            "",
            "Every response has one shape:",
            "- success: `{ success: true, data }`",
            "- failure: `{ success: false, error: { code, message, details?, requestId } }`",
            "",
            "Tokens are saved automatically into collection variables by the login requests' test scripts.",
            "More folders (clinic setup, booking, queue, payments) are added as those APIs are built.",
        ].join("\n"),
        schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    item: [
        health,
        staff,
        patient,
        platform,
        clinicStaff,
        clinicSettings,
        doctors,
        formFields,
        organization,
        platformAdmin,
        patientBooking,
        receptionDesk,
        liveQueue,
        reports,
    ],
    variable: [
        { key: "staffAccessToken", value: "" },
        { key: "patientAccessToken", value: "" },
        { key: "platformAccessToken", value: "" },
        { key: "challengeId", value: "" },
        { key: "clinicId", value: "" },
        { key: "ownerUserId", value: "" },
        { key: "newStaffUserId", value: "" },
        { key: "newStaffLogin", value: "" },
        { key: "newStaffTempPassword", value: "" },
        { key: "newStaffAccessToken", value: "" },
        { key: "organizationId", value: "" },
        { key: "doctorId", value: "" },
        { key: "exceptionId", value: "" },
        { key: "fieldId", value: "" },
        { key: "planId", value: "" },
        { key: "resetChallengeId", value: "" },
        { key: "clinicSlug", value: "mehta-skin-clinic" },
        { key: "today", value: "" },
        { key: "bookingDoctorId", value: "" },
        { key: "sessionStart", value: "" },
        { key: "patientTokenId", value: "" },
        { key: "publicCode", value: "" },
        { key: "deskTokenId", value: "" },
        { key: "unpaidTokenId", value: "" },
        { key: "sessionId", value: "" },
        { key: "currentTokenId", value: "" },
        { key: "skippedTokenId", value: "" },
    ],
};

const environment = {
    // Fixed id for the same reason as the collection's _postman_id.
    id: "a3c9e8d7-2b1f-4e6a-8c5d-9f0e1a2b3c41",
    name: "Clinic Queue – Local",
    values: [
        { key: "baseUrl", value: "http://localhost:5000", type: "default", enabled: true },
        { key: "ownerEmail", value: "dr.mehta@clinic.test", type: "default", enabled: true },
        { key: "receptionistEmail", value: "riya@clinic.test", type: "default", enabled: true },
        { key: "staffPassword", value: "DevPassword@123", type: "secret", enabled: true },
        { key: "patientPhone", value: "9876543210", type: "default", enabled: true },
        { key: "otpCode", value: "", type: "default", enabled: true },
        {
            key: "leaveDate",
            value: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
            type: "default",
            enabled: true,
        },
        {
            key: "customHoursDate",
            value: new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10),
            type: "default",
            enabled: true,
        },
        { key: "resetCode", value: "", type: "default", enabled: true },
        {
            key: "reportFrom",
            value: new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10),
            type: "default",
            enabled: true,
        },
        { key: "platformEmail", value: "superadmin@platform.test", type: "default", enabled: true },
        { key: "platformPassword", value: "DevPassword@123", type: "secret", enabled: true },
    ],
    _postman_variable_scope: "environment",
};

writeFileSync(
    join(outDir, "clinic-queue.postman_collection.json"),
    JSON.stringify(collection, null, 4) + "\n",
);
writeFileSync(
    join(outDir, "clinic-queue.local.postman_environment.json"),
    JSON.stringify(environment, null, 4) + "\n",
);
const count = (items) => items.reduce((n, i) => n + (i.item ? count(i.item) : 1), 0);
console.log(`wrote ${count(collection.item)} requests in ${collection.item.length} folders`);
