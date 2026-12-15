import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { resolveLogLevel, type LogLevel } from './logger.js';
import { modePrivateFile, type AppPaths } from './paths.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export const CHUNK_ALIGNMENT = 256 * 1024;

export const MountSchema = z.object({
  autoMount: z.boolean(),
  driveLetter: z.string().regex(/^auto$|^[A-Z]:$/i),
  mountPoint: z.string(),
  vfsCacheMode: z.enum(['off', 'minimal', 'writes', 'full']),
});

export const ConfigSchema = z.object({
  port: z.number().int().min(1024).max(65535),
  webdavPort: z.number().int().min(1024).max(65535),
  chunkSizeBytes: z
    .number()
    .int()
    .min(8 * MIB)
    .max(4 * GIB)
    .refine(
      (value) => value % CHUNK_ALIGNMENT === 0,
      'chunkSizeBytes deve ser múltiplo de 256 KiB',
    ),
  safetyMarginBytes: z.number().int().min(0).max(GIB),
  downloadConcurrency: z.number().int().min(1).max(8),
  mount: MountSchema,
  webdav: z.object({
    username: z.string().min(1),
    password: z.string().min(16),
  }),
  demo: z.boolean(),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']),
});

export type Config = z.infer<typeof ConfigSchema>;
export type MountConfig = z.infer<typeof MountSchema>;

export type ConfigPatch = {
  chunkSizeBytes?: number;
  safetyMarginBytes?: number;
  downloadConcurrency?: number;
  logLevel?: LogLevel;
  mount?: Partial<MountConfig>;
};

function defaults(): Config {
  return {
    port: Number(process.env.CLOUDHD_PORT ?? 1997),
    webdavPort: Number(process.env.CLOUDHD_PORT ?? 1997) + 1,
    chunkSizeBytes: GIB,
    safetyMarginBytes: 128 * MIB,
    downloadConcurrency: 3,
    mount: {
      autoMount: true,
      driveLetter: 'auto',
      mountPoint: '',
      vfsCacheMode: 'off',
    },
    webdav: {
      username: 'cloudhd',
      password: randomBytes(24).toString('base64url'),
    },
    demo: process.env.CLOUDHD_DEMO === '1',
    logLevel: resolveLogLevel(process.env.CLOUDHD_LOG_LEVEL),
  };
}

function merge(base: Config, raw: Record<string, unknown>): Config {
  return {
    ...base,
    ...raw,
    mount: {
      ...base.mount,
      ...((raw.mount as Record<string, unknown> | undefined) ?? {}),
    },
    webdav: {
      ...base.webdav,
      ...((raw.webdav as Record<string, unknown> | undefined) ?? {}),
    },
  } as Config;
}

export class ConfigStore {
  private current: Config;

  constructor(private readonly paths: AppPaths) {
    const base = defaults();
    if (existsSync(paths.configFile)) {
      const raw = JSON.parse(readFileSync(paths.configFile, 'utf8')) as Record<string, unknown>;
      this.current = ConfigSchema.parse(merge(base, raw));
    } else {
      this.current = ConfigSchema.parse(base);
      this.persist();
    }
    if (!this.current.webdav.password) {
      this.current.webdav.password = randomBytes(24).toString('base64url');
      this.persist();
    }
  }

  get(): Readonly<Config> {
    return this.current;
  }

  update(patch: ConfigPatch): Config {
    const candidate: Config = {
      ...this.current,
      ...patch,
      mount: { ...this.current.mount, ...(patch.mount ?? {}) },
    };
    this.current = ConfigSchema.parse(candidate);
    this.persist();
    return this.current;
  }

  private persist(): void {
    const tmp = `${this.paths.configFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.current, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.paths.configFile);
    modePrivateFile(this.paths.configFile);
  }
}
