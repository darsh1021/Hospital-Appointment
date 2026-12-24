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
    ],
};

// ── Patient ──────────────────────────────────────────────────────────────────
const patient = {
    name: "2. Patient auth (phone OTP)",
    description: [
        "Patients log in with a mobile number and a 6-digit SMS code.",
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
    },
    tests: [
        ...expectStatus(201),
        "const data = pm.response.json().data;",
        'pm.collectionVariables.set("staffAccessToken", data.accessToken);',
        'pm.collectionVariables.set("clinicId", data.clinic.id);',
        'pm.test("trial started", () => pm.expect(data.subscription.status).to.eql("TRIALING"));',
        'pm.test("owner of the new clinic", () => pm.expect(data.clinics[0].orgRole).to.eql("OWNER"));',
    ],
    description: [
        "Creates the owner's account, their organization, the first clinic and a **14-day free trial**, then logs them in.",
        "Saves `{{staffAccessToken}}` and `{{clinicId}}` (the new clinic).",
        "The email uses `{{$timestamp}}` so you can run it repeatedly. `phone` is optional (leave empty or give a 10-digit mobile).",
        "`planCode` is optional (`clinic-1` or `clinic-2`; default: the first public plan). Limit: 5 sign-ups per hour per IP.",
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

// Sign-up goes first in the staff folder
staff.item.unshift(signupRequest);

const collection = {
    info: {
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
    item: [health, staff, patient, platform, clinicStaff],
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
    ],
};

const environment = {
    name: "Clinic Queue – Local",
    values: [
        { key: "baseUrl", value: "http://localhost:5000", type: "default", enabled: true },
        { key: "ownerEmail", value: "dr.mehta@clinic.test", type: "default", enabled: true },
        { key: "receptionistEmail", value: "riya@clinic.test", type: "default", enabled: true },
        { key: "staffPassword", value: "DevPassword@123", type: "secret", enabled: true },
        { key: "patientPhone", value: "9876543210", type: "default", enabled: true },
        { key: "otpCode", value: "", type: "default", enabled: true },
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
