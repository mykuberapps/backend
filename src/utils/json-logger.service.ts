import { LoggerService, LogLevel } from '@nestjs/common';

/**
 * P2.3 — Structured JSON Logger
 *
 * In production (NODE_ENV=production): emits single-line JSON objects per log
 * event so log aggregators (CloudWatch, Datadog, ELK) can parse them natively.
 *
 * In development: falls back to NestJS-style readable output with level prefix
 * so the local terminal stays legible.
 *
 * Format (production):
 * {"timestamp":"...","level":"info","context":"MediaService","message":"...","pid":1234}
 */
export class JsonLoggerService implements LoggerService {
  private readonly isProd = process.env.NODE_ENV === 'production';
  private readonly pid = process.pid;

  // ── Core emit ──────────────────────────────────────────────────────────────

  private emit(level: string, message: any, context?: string) {
    const msg = typeof message === 'object' ? JSON.stringify(message) : String(message ?? '');

    if (this.isProd) {
      // Single-line JSON — safe for log shipper ingestion
      process.stdout.write(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level,
          context: context || 'App',
          message: msg,
          pid: this.pid,
        }) + '\n',
      );
    } else {
      // Human-readable dev output: [LEVEL] [Context] message
      const ts = new Date().toISOString();
      const ctx = context ? `[${context}]` : '';
      const lvlTag = level.toUpperCase().padEnd(5);
      process.stdout.write(`${ts} ${lvlTag} ${ctx} ${msg}\n`);
    }
  }

  private emitError(level: string, message: any, stack?: string, context?: string) {
    const msg = typeof message === 'object' ? JSON.stringify(message) : String(message ?? '');

    if (this.isProd) {
      process.stderr.write(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level,
          context: context || 'App',
          message: msg,
          stack: stack || null,
          pid: this.pid,
        }) + '\n',
      );
    } else {
      const ts = new Date().toISOString();
      const ctx = context ? `[${context}]` : '';
      process.stderr.write(`${ts} ERROR ${ctx} ${msg}${stack ? '\n' + stack : ''}\n`);
    }
  }

  // ── NestJS LoggerService interface ────────────────────────────────────────

  log(message: any, context?: string) {
    this.emit('info', message, context);
  }

  debug(message: any, context?: string) {
    this.emit('debug', message, context);
  }

  verbose(message: any, context?: string) {
    this.emit('verbose', message, context);
  }

  warn(message: any, context?: string) {
    this.emit('warn', message, context);
  }

  error(message: any, stack?: string, context?: string) {
    this.emitError('error', message, stack, context);
  }

  fatal(message: any, stack?: string, context?: string) {
    this.emitError('fatal', message, stack, context);
  }

  // Allow NestJS to set the log levels at runtime (no-op — we handle all levels)
  setLogLevels(_levels: LogLevel[]) {}
}
