import type { Express } from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/** Start an Express app on a random free port and return a tiny fetch wrapper (no supertest needed). */
export const serve = async (app: Express) => {
    const server: Server = await new Promise((resolve) => {
        const s = app.listen(0, () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const request = async (path: string, init: RequestInit & { json?: unknown } = {}) => {
        const headers = new Headers(init.headers);
        let body = init.body;
        if (init.json !== undefined) {
            headers.set("content-type", "application/json");
            body = JSON.stringify(init.json);
        }
        const res = await fetch(base + path, { ...init, headers, body });
        const text = await res.text();
        let json: any = null;
        try {
            json = text ? JSON.parse(text) : null;
        } catch {
            json = null;
        }
        return { status: res.status, headers: res.headers, json, text };
    };

    const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
    return { request, close, base, server };
};
