import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { logger } from "../utils/logger.js";

/** A client-sent id is reused only if it looks like one (stops log injection via the header). */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Give every request an id, echo it as X-Request-Id, and log one line when the response finishes.
 * When a user reports "it failed", the id on their screen finds the exact log line.
 * Logs method, path (no query string: it can hold phone numbers), status, duration and who called.
 */
export const requestContext: RequestHandler = (req, res, next) => {
    const incoming = req.get("x-request-id");
    req.id = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader("X-Request-Id", req.id);

    const started = process.hrtime.bigint();
    res.on("finish", () => {
        if (req.path === "/health") return; // load-balancer pings would drown the log
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        const level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
        logger[level]("http", {
            requestId: req.id,
            method: req.method,
            path: req.baseUrl + req.path,
            status: res.statusCode,
            ms: Math.round(ms),
            actor: req.auth ? `${req.auth.kind}:${req.auth.id}` : undefined,
        });
    });
    next();
};
