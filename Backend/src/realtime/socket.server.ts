import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { prisma } from "../config/db.js";
import { patientViewsForSession, staffQueueView } from "../modules/queue/queue.service.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { type QueueChange, queueEvents } from "./queue-events.js";
import { type SocketUser, assertStaffAtClinic, authenticateSocket } from "./socket.auth.js";

/**
 * Live updates over socket.io. Nothing is broadcast to everyone: each screen asks to WATCH
 * something it is allowed to see, and only then receives updates for it.
 *
 *  Connect:  io(url, { auth: { token: accessToken, kind: "staff" | "patient" } })   (no token = guest)
 *
 *  Client → server (each answers through the ack callback: { ok: true, data } | { ok: false, error })
 *    "queue:watch"   { clinicId, sessionId }   staff   → fresh queue now, then "queue:update" on change
 *    "clinic:watch"  { clinicId }              staff   → "clinic:changed" for any session of the clinic
 *    "token:watch"   { tokenId }               patient → their position now, then "token:update"
 *    "track:watch"   { code }                  anyone  → same, by tracking code (if the clinic allows)
 *    "unwatch"       { room }                  stop receiving one of the above
 *
 *  Server → client
 *    "queue:update"   { sessionId, action, tokenId, queue }  staff view, same as GET …/queue/sessions/:id
 *    "clinic:changed" { sessionId, action, tokenId }          refresh the day board / token list
 *    "token:update"   { tokenId, action, view }               patient view, same as GET …/tokens/:id/live
 *    "track:stopped"  { reason }                              the owner switched public tracking off
 *    "session:expired"                                        log in again / refresh the token, then reconnect
 *
 * Bursts are merged: one tap on Next (finish + call) sends ONE update per screen, ~150 ms later.
 * With several server processes, add the socket.io Redis adapter and publish queueEvents
 * through Redis; nothing else changes.
 */

const ROOM = {
    session: (sessionId: string) => `session:${sessionId}`,
    clinic: (clinicId: string) => `clinic:${clinicId}`,
    token: (tokenId: string) => `token:${tokenId}`,
    track: (tokenId: string) => `track:${tokenId}`,
};

const COALESCE_MS = 150;

type Ack = (
    r:
        | { ok: true; data?: unknown; room?: string }
        | { ok: false; error: { code: string; message: string } },
) => void;

const toError = (e: unknown) =>
    e instanceof AppError
        ? { code: e.code, message: e.message }
        : { code: "INTERNAL", message: "Something went wrong." };

const str = (v: unknown, max = 40) =>
    typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

export type RealtimeOptions = { corsOrigins: string[] };

export const createRealtime = (http: HttpServer, opts: RealtimeOptions) => {
    const io = new Server(http, {
        path: "/socket.io",
        cors: { origin: opts.corsOrigins, credentials: true },
        maxHttpBufferSize: 10_000, // clients only send small watch requests
    });

    // ── Who is connecting ────────────────────────────────────────────────────
    io.use((socket, next) => {
        authenticateSocket(socket.handshake.auth as { token?: unknown; kind?: unknown })
            .then((user) => {
                socket.data.user = user;
                next();
            })
            .catch((e) => {
                const err = new Error(toError(e).message) as Error & { data?: unknown };
                err.data = toError(e);
                next(err);
            });
    });

    io.on("connection", (socket: Socket) => {
        const user = socket.data.user as SocketUser;

        // Access tokens are short-lived: disconnect when this one expires so the app reconnects
        // with a fresh one (and a revoked login stops receiving updates soon after).
        if (user.kind !== "guest") {
            const ms = Math.max(0, user.expiresAt.getTime() - Date.now());
            const timer = setTimeout(() => {
                socket.emit("session:expired");
                socket.disconnect(true);
            }, ms);
            socket.on("disconnect", () => clearTimeout(timer));
        }

        const handle = (
            event: string,
            fn: (payload: Record<string, unknown>) => Promise<{ room: string; data?: unknown }>,
        ) =>
            socket.on(event, (payload: unknown, ack?: Ack) => {
                const reply: Ack = typeof ack === "function" ? ack : () => {};
                fn(
                    payload && typeof payload === "object"
                        ? (payload as Record<string, unknown>)
                        : {},
                )
                    .then(({ room, data }) => {
                        void socket.join(room);
                        reply({ ok: true, room, data });
                    })
                    .catch((e) => reply({ ok: false, error: toError(e) }));
            });

        const needStaff = () => {
            if (user.kind !== "staff")
                throw new AppError(401, "UNAUTHORIZED", "Staff login required.");
            return user;
        };

        handle("queue:watch", async (p) => {
            const u = needStaff();
            const clinicId = str(p.clinicId);
            const sessionId = str(p.sessionId);
            if (!clinicId || !sessionId)
                throw new AppError(422, "VALIDATION_FAILED", "Give clinicId and sessionId.");
            await assertStaffAtClinic(u.id, clinicId);
            const data = await staffQueueView(clinicId, sessionId); // 404 if the session isn't this clinic's
            return { room: ROOM.session(sessionId), data };
        });

        handle("clinic:watch", async (p) => {
            const u = needStaff();
            const clinicId = str(p.clinicId);
            if (!clinicId) throw new AppError(422, "VALIDATION_FAILED", "Give clinicId.");
            await assertStaffAtClinic(u.id, clinicId);
            return { room: ROOM.clinic(clinicId) };
        });

        handle("token:watch", async (p) => {
            if (user.kind !== "patient")
                throw new AppError(401, "UNAUTHORIZED", "Log in with your mobile number.");
            const tokenId = str(p.tokenId);
            const token = tokenId
                ? await prisma.token.findFirst({
                      where: { id: tokenId, patient: { accountId: user.id } },
                      select: { id: true, sessionId: true },
                  })
                : null;
            if (!token) throw new AppError(404, "NOT_FOUND", "Token not found.");
            const data = (await patientViewsForSession(token.sessionId, [token.id])).get(token.id);
            return { room: ROOM.token(token.id), data };
        });

        handle("track:watch", async (p) => {
            const code = str(p.code, 12)?.toUpperCase();
            const token = code
                ? await prisma.token.findUnique({
                      where: { publicCode: code },
                      select: {
                          id: true,
                          sessionId: true,
                          clinic: { select: { publicTrackingEnabled: true, isActive: true } },
                      },
                  })
                : null;
            if (!token || !token.clinic.isActive)
                throw new AppError(404, "NOT_FOUND", "Unknown tracking code.");
            if (!token.clinic.publicTrackingEnabled) {
                throw new AppError(
                    403,
                    "FORBIDDEN",
                    "This clinic shows the live queue only in the app. Log in with your mobile number.",
                );
            }
            const data = (await patientViewsForSession(token.sessionId, [token.id])).get(token.id);
            return { room: ROOM.track(token.id), data };
        });

        socket.on("unwatch", (p: unknown, ack?: Ack) => {
            const room =
                p && typeof p === "object" ? str((p as { room?: unknown }).room, 80) : null;
            if (room) void socket.leave(room);
            if (typeof ack === "function") ack({ ok: true });
        });
    });

    // ── Pushing changes ──────────────────────────────────────────────────────
    const pending = new Map<string, { change: QueueChange }>();

    const hasMembers = (room: string) => (io.sockets.adapter.rooms.get(room)?.size ?? 0) > 0;

    const flush = async (sessionId: string) => {
        const entry = pending.get(sessionId);
        pending.delete(sessionId);
        if (!entry) return;
        const { change } = entry;
        const brief = { sessionId, action: change.action, tokenId: change.tokenId ?? null };

        io.to(ROOM.clinic(change.clinicId)).emit("clinic:changed", brief);

        if (hasMembers(ROOM.session(sessionId))) {
            const queue = await staffQueueView(change.clinicId, sessionId);
            io.to(ROOM.session(sessionId)).emit("queue:update", { ...brief, queue });
        }

        // Every waiting patient's position may have moved: update everyone watching this session.
        const tokens = await prisma.token.findMany({ where: { sessionId }, select: { id: true } });
        const watched = tokens
            .map((t) => t.id)
            .filter((id) => hasMembers(ROOM.token(id)) || hasMembers(ROOM.track(id)));
        if (!watched.length) return;

        const clinic = await prisma.clinic.findUnique({
            where: { id: change.clinicId },
            select: { publicTrackingEnabled: true },
        });
        const views = await patientViewsForSession(sessionId, watched);
        for (const id of watched) {
            const view = views.get(id);
            if (!view) continue;
            io.to(ROOM.token(id)).emit("token:update", {
                tokenId: id,
                action: change.action,
                view,
            });
            if (clinic?.publicTrackingEnabled) {
                io.to(ROOM.track(id)).emit("token:update", {
                    tokenId: id,
                    action: change.action,
                    view,
                });
            } else if (hasMembers(ROOM.track(id))) {
                io.to(ROOM.track(id)).emit("track:stopped", {
                    reason: "The clinic now shows the live queue only in the app.",
                });
                io.in(ROOM.track(id)).socketsLeave(ROOM.track(id));
            }
        }
    };

    const unsubscribe = queueEvents.onChange((change) => {
        const entry = pending.get(change.sessionId);
        if (entry) {
            entry.change = change; // the latest action describes the burst
            return;
        }
        pending.set(change.sessionId, { change });
        setTimeout(() => {
            flush(change.sessionId).catch((err) =>
                logger.error("live update failed", { err, sessionId: change.sessionId }),
            );
        }, COALESCE_MS);
    });

    return {
        io,
        close: async () => {
            unsubscribe();
            await new Promise<void>((resolve) => io.close(() => resolve()));
        },
    };
};
