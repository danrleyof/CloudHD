export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_KEYS =
  /(token|secret|password|authorization|code_verifier|refresh_token|access_token|client_secret)/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[deep]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEYS.test(key) ? '[redacted]' : redact(child, depth + 1);
  }
  return out;
}

export class Logger {
  constructor(private readonly level: LogLevel = 'info') {}

  child(_scope: string): Logger {
    return this;
  }

  debug(message: string, data?: unknown): void {
    this.write('debug', message, data);
  }

  info(message: string, data?: unknown): void {
    this.write('info', message, data);
  }

  warn(message: string, data?: unknown): void {
    this.write('warn', message, data);
  }

  error(message: string, data?: unknown): void {
    this.write('error', message, data);
  }

  private write(level: LogLevel, message: string, data?: unknown): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const suffix = data === undefined ? '' : ` ${JSON.stringify(redact(data))}`;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}${suffix}`;
    if (level === 'error') process.stderr.write(`${line}\n`);
    else process.stdout.write(`${line}\n`);
  }
}

export function resolveLogLevel(value: string | undefined): LogLevel {
  if (value === 'debug' || value === 'warn' || value === 'error' || value === 'info') return value;
  return 'info';
}
