# Live updates (socket.io)

Screens stay current without refreshing: when the doctor taps **Next**, the reception screen,
the waiting patients' phones and the tracking page all update within a fraction of a second.

Code: `src/realtime/` · Tests: `tests/integration/realtime.test.ts`

## How it works

```
REST action (Next, Skip, booking, check-in…)
   → queue / booking engine changes the database
   → announces the change on queueEvents (src/realtime/queue-events.ts)
   → socket server waits ~150 ms (one tap = one update), works out the fresh views once
   → pushes them only to the screens WATCHING that session / token
```

Nothing is broadcast to everyone. A screen must log in (same access token as the REST API) and
ask to watch something it is allowed to see. Updates carry the same data as the REST endpoints,
so the app can use one rendering function for both.

## Connecting (frontend)

```ts
import { io } from "socket.io-client";

const socket = io(API_URL, {
    auth: { token: accessToken, kind: "staff" }, // "patient" for patients; omit auth for the tracking page
    transports: ["websocket"],
});

socket.on("connect_error", (err) => {
    /* err.message: "Please log in." etc. → refresh the token / log in */
});
socket.on("session:expired", () => {
    /* the 15-minute access token ran out: refresh it, then socket.auth.token = newToken; socket.connect() */
});
```

Every watch request answers through the callback: `{ ok: true, room, data }` or
`{ ok: false, error: { code, message } }` (same error codes as the REST API).

## Doctor's tablet / reception screen (staff)

```ts
socket.emit("queue:watch", { clinicId, sessionId }, (r) => render(r.data)); // current queue right away
socket.on("queue:update", ({ action, tokenId, queue }) => render(queue)); // queue = GET …/queue/sessions/:id
```

Reception's day board and token list (any session of the clinic):

```ts
socket.emit("clinic:watch", { clinicId }, () => {});
socket.on("clinic:changed", ({ sessionId, action }) => refetchBoard()); // GET /clinics/:id/sessions, /tokens
```

## Patient's phone (logged in with OTP)

```ts
socket.emit("token:watch", { tokenId }, (r) => show(r.data));
socket.on("token:update", ({ view }) => show(view)); // view = GET /api/patient/tokens/:id/live
```

`view.message` is ready to display: "You are 3rd in line." / "You are next." / "It's your turn.
Please go in." / "You were called but weren't here. Please see the reception desk."

## Tracking page (no login)

```ts
const socket = io(API_URL, { transports: ["websocket"] });
socket.emit("track:watch", { code }, (r) => (r.ok ? show(r.data) : showLoginPrompt()));
socket.on("token:update", ({ view }) => show(view));
socket.on("track:stopped", () => showLoginPrompt()); // the owner switched public tracking off
```

## Stop watching

```ts
socket.emit("unwatch", { room }, () => {}); // room = the `room` from the watch answer
```

## Who may watch what

| Watch                         | Who                                                                 | Otherwise                                  |
| ----------------------------- | ------------------------------------------------------------------- | ------------------------------------------ |
| `queue:watch`, `clinic:watch` | staff with any role at that clinic                                  | `NOT_FOUND` (other clinics stay invisible) |
| `token:watch`                 | the patient whose phone booked the token (any family member)        | `NOT_FOUND`                                |
| `track:watch`                 | anyone with the code, if the clinic's `publicTrackingEnabled` is on | `FORBIDDEN`                                |

Patients and the tracking page never receive other patients' names.

## Scaling note

One server process: works as is. Several processes behind a load balancer: add the socket.io
Redis adapter and send `queueEvents` through Redis pub/sub. The watch rules and messages stay
the same.
