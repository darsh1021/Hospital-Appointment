/**
 * Tiny structured logger: one JSON line per event in production (easy to ship to any log service),
 * readable single lines in development, silent in tests unless LOG_LEVEL says otherwise.
 *
 * Never log secrets, OTPs, passwords, tokens or full phone numbers. Use maskPhone() from phone.ts.
 */

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const nodeEnv = process.env.NODE_ENV ?? "development";
const configured =
    (process.env.LOG_LEVEL as Level | "silent" | undefined) ??
    (nodeEnv === "test" ? "silent" : "info");
const minLevel = configured === "silent" ? Infinity : (ORDER[configured] ?? ORDER.info);
const pretty = nodeEnv !== "production";

const serializeError = (e: unknown) =>
    e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : e;

const write = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < minLevel) return;
    const data = fields?.err ? { ...fields, err: serializeError(fields.err) } : fields;
    const line = pretty
        ? `${new Date().toISOString().slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${msg}${
              data && Object.keys(data).length ? " " + JSON.stringify(data) : ""
          }`
        : JSON.stringify({ time: new Date().toISOString(), level, msg, ...data });
    (level === "error" || level === "warn" ? process.stderr : process.stdout).write(line + "\n");
};

export const logger = {
    debug: (msg: string, fields?: Record<string, unknown>) => write("debug", msg, fields),
    info: (msg: string, fields?: Record<string, unknown>) => write("info", msg, fields),
    warn: (msg: string, fields?: Record<string, unknown>) => write("warn", msg, fields),
    error: (msg: string, fields?: Record<string, unknown>) => write("error", msg, fields),
};
