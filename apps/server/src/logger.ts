import { closeSync, fchmodSync, fstatSync, openSync, renameSync, writeSync } from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import type { DestinationStream, Logger, StreamEntry } from 'pino';
import type { LogLevel } from './config.ts';
import { ensurePrivateDir } from './paths.ts';

export type { Logger } from 'pino';

const SENSITIVE_KEY = /secret|token|password|passwd|authorization|cookie|api[-_]?key|credential/i;
const CENSOR = '[Redacted]';
const MAX_DEPTH = 8;

function isPlain(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns a copy with every sensitive-looking key censored, at any depth. Only plain
 * objects and arrays are walked; class instances (requests, errors) go to serializers.
 */
export function redactSensitive(value: unknown, depth = 0): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return Array.isArray(value) || isPlain(value) ? '[Truncated]' : value;
  if (Array.isArray(value)) return value.map((item) => redactSensitive(item, depth + 1));
  if (!isPlain(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? CENSOR : redactSensitive(inner, depth + 1);
  }
  return out;
}

function pathOnly(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

export interface LoggerOptions {
  level: LogLevel;
  /** When set, logs are also appended to `<dataDir>/logs/server.log`. */
  dataDir?: string;
  /** Primary output; defaults to stdout. */
  stream?: DestinationStream;
  /** Human-readable output (dev TTY only). Falls back to JSON when pino-pretty is absent. */
  pretty?: boolean;
  /** Size at which the log file is rotated; defaults to LOG_MAX_BYTES. */
  logMaxBytes?: number;
}

export const LOG_MAX_BYTES = 5 * 1024 * 1024;
/** `server.log` plus `server.log.1` .. `server.log.<LOG_FILES_KEPT - 1>` (newest first). */
export const LOG_FILES_KEPT = 3;

/**
 * Append-only log file, owner-readable only, rotated by size. Writes are synchronous: the
 * volume is low and nothing is lost on exit. A failing disk never breaks the caller.
 */
class RotatingLogFile {
  readonly #file: string;
  readonly #maxBytes: number;
  #fd: number;
  #size: number;

  constructor(file: string, maxBytes: number) {
    this.#file = file;
    this.#maxBytes = maxBytes;
    ensurePrivateDir(path.dirname(file));
    [this.#fd, this.#size] = this.#open();
  }

  #open(): [number, number] {
    const fd = openSync(this.#file, 'a', 0o600);
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    return [fd, fstatSync(fd).size];
  }

  write(line: string): void {
    try {
      const bytes = Buffer.byteLength(line);
      if (this.#size > 0 && this.#size + bytes > this.#maxBytes) {
        closeSync(this.#fd);
        for (let i = LOG_FILES_KEPT - 1; i >= 1; i--) {
          try {
            renameSync(i === 1 ? this.#file : `${this.#file}.${i - 1}`, `${this.#file}.${i}`);
          } catch {
            // that generation does not exist yet
          }
        }
        [this.#fd, this.#size] = this.#open();
      }
      writeSync(this.#fd, line);
      this.#size += bytes;
    } catch {
      // Logging must not take the server down.
    }
  }
}

export function logFilePath(dataDir: string): string {
  return path.join(dataDir, 'logs', 'server.log');
}

export async function createLogger(options: LoggerOptions): Promise<Logger> {
  const level = options.level;
  let primary: DestinationStream = options.stream ?? process.stdout;

  if (options.pretty && !options.stream) {
    try {
      const pretty = (await import('pino-pretty')).default;
      primary = pretty({ colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' });
    } catch {
      // pino-pretty is a dev dependency; JSON on stdout is the fallback.
    }
  }

  const streams: StreamEntry[] = [];
  if (level !== 'silent') {
    streams.push({ level, stream: primary });
    if (options.dataDir) {
      const file = new RotatingLogFile(
        logFilePath(options.dataDir),
        options.logMaxBytes ?? LOG_MAX_BYTES,
      );
      streams.push({ level, stream: file });
    }
  }

  return pino(
    {
      level,
      base: { service: 'jarqa-studio-server', pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        log: (obj) => redactSensitive(obj) as Record<string, unknown>,
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
          'headers.authorization',
          'headers.cookie',
        ],
        censor: CENSOR,
      },
      serializers: {
        // Deliberately no headers, query string or body: they may carry credentials.
        req: (req: { method?: string; url?: string; ip?: string }) => ({
          method: req.method,
          url: pathOnly(req.url),
          remoteAddress: req.ip,
        }),
        res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
        err: pino.stdSerializers.err,
      },
    },
    pino.multistream(streams),
  );
}
