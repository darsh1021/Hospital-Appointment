# API reference for the frontend

The API description (OpenAPI 3) is **generated from the routes themselves**: every endpoint, the
login it needs, and the exact rules for request bodies, query strings and path parameters (field
names, required / optional, lengths, allowed values). Add or change a route and it updates itself.

## Browse it

With the backend running in development:

- **Interactive browser:** <http://localhost:5000/api/docs> (Swagger UI). Click **Authorize**, paste an
  access token, and try requests from the page.
- **Raw spec:** <http://localhost:5000/api/openapi.json>
- **File in the repo:** [`openapi.json`](openapi.json) (regenerate with `npm run docs:openapi`)

Not served in production.

## Typed API functions (React + TypeScript)

```bash
# in the frontend project
npx openapi-typescript http://localhost:5000/api/openapi.json -o src/api/schema.d.ts
npm install openapi-fetch
```

```ts
import createClient from "openapi-fetch";
import type { paths } from "./api/schema";

const api = createClient<paths>({ baseUrl: "http://localhost:5000", credentials: "include" });

// the body is type-checked: a wrong field name or value is a compile error
const { data, error } = await api.POST("/api/clinics/{clinicId}/tokens", {
    params: { path: { clinicId } },
    body: {
        doctorId,
        start: "10:00",
        source: "WALK_IN",
        patient: { name: "Suresh", phone: "9822000002", age: 45 },
    },
    headers: { Authorization: `Bearer ${accessToken}` },
});
```

Re-run the `openapi-typescript` command whenever the backend changes.

## What is typed and what isn't (yet)

|                                                | Typed from the spec                                                                                                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request bodies, query strings, path parameters | ✅ exactly                                                                                                                                                                         |
| Which login a route needs                      | ✅ (in each operation's description)                                                                                                                                               |
| Error responses                                | ✅ `{ success: false, error: { code, message, details?, requestId } }`                                                                                                             |
| Success responses                              | Envelope only: `{ success: true, data }`. See the shape of `data` by trying the request (Swagger **Try it out** or Postman); not yet typed as schemas (see [TODO.md](TODO.md)) |

## Conventions (all endpoints)

- **Login:** `Authorization: Bearer <accessToken>` (15 minutes). Refresh with `POST /api/auth/{staff|patient}/refresh` or `/api/platform/auth/refresh`, which use the httpOnly refresh cookie (send requests with `credentials: "include"`).
- **Money:** integer paise (`50000` = ₹500). **Dates:** clinic-local `YYYY-MM-DD`. **Times:** `HH:MM` (24-hour).
- **Errors:** switch on `error.code` (`VALIDATION_FAILED`, `BOOKING_CLOSED`, `SESSION_FULL`, `PLAN_LIMIT_REACHED`, `FEATURE_NOT_IN_PLAN`, `QUEUE_CHANGED`, …); `error.details` names each bad field (`"body.patient.phone"`).
- **Patient login screen:** `GET /api/auth/patient/config` says whether to show phone-only or OTP.
- **Live updates:** socket.io, see [REALTIME.md](REALTIME.md).
