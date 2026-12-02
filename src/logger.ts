import pino from "pino";

/**
 * Logs go to stderr so that stdout carries only the JSON results that
 * agents (Claude Code, Cursor, Antigravity, ...) parse.
 */
export function createLogger(name = "greenhouse") {
  const level = process.env.LOG_LEVEL ?? "info";
  if (process.stderr.isTTY && process.env.NODE_ENV !== "test") {
    return pino({
      name,
      level,
      transport: {
        target: "pino-pretty",
        options: { colorize: true, destination: 2 },
      },
    });
  }
  return pino({ name, level }, pino.destination(2));
}

export const logger = createLogger();
