/**
 * lib/logger.ts
 * Structured logger dùng chung cho API routes, services, scripts.
 * Output JSON một dòng — dễ grep trong terminal hoặc log aggregator (Vercel, Supabase, v.v).
 */

type LogLevel = "debug" | "info" | "warn" | "error";

interface LogContext {
  [key: string]: unknown;
}

function format(level: LogLevel, message: string, context?: LogContext) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(context ? { context } : {}),
  };
  return JSON.stringify(entry);
}

function write(level: LogLevel, message: string, context?: LogContext) {
  const line = format(level, message, context);
  switch (level) {
    case "error":
      console.error(line);
      break;
    case "warn":
      console.warn(line);
      break;
    default:
      console.log(line);
  }
}

export const logger = {
  debug: (message: string, context?: LogContext) => {
    if (process.env.NODE_ENV !== "production") write("debug", message, context);
  },
  info: (message: string, context?: LogContext) => write("info", message, context),
  warn: (message: string, context?: LogContext) => write("warn", message, context),
  error: (message: string, context?: LogContext) => {
    // Cho phép truyền Error object trực tiếp, tự serialize stack
    const ctx = context && context.error instanceof Error
      ? { ...context, error: { message: context.error.message, stack: context.error.stack } }
      : context;
    write("error", message, ctx);
  },
};
export const log = logger;
export default logger;
