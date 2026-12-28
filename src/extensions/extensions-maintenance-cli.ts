/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import { type DynamicModule, Module, NotFoundException } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import Dockerode from 'dockerode';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { AuditModule } from 'src/audit/audit.module';
import { DbModule, DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import * as schema from 'src/db/schema';
import { DockerModule } from 'src/docker/docker.module';
import { DockerService } from 'src/docker/docker.service';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from 'src/servers/rcon-admission.service';
import { SystemEventsModule } from 'src/system-events/system-events.module';
import { EXTENSIONS_BOOT_SNAPSHOT, type ExtensionsBootSnapshot } from './extensions.config';
import { ExtensionsService } from './extensions.service';
import { ExtensionsCustodyService } from './extensions-custody.service';
import { ExtensionsD8Service } from './extensions-d8.service';
import { ExtensionsDrainState } from './extensions-drain';
import { ExtensionsEffectService } from './extensions-effect.service';
import { ExtensionsFenceService } from './extensions-fence.service';
import { ExtensionsInspectorService } from './extensions-inspector.service';
import {
  type ExtensionsMaintenanceCommand,
  type ExtensionsMaintenanceContainerProbe,
  type ExtensionsMaintenanceDrainCommand,
  type ExtensionsMaintenanceEnv,
  type ExtensionsMaintenanceEnvSource,
  ExtensionsMaintenanceError,
  extensionsMaintenanceUsage,
  parseExtensionsMaintenanceArgs,
  refuseExtensionsMaintenance,
  resolveExtensionsMaintenanceBoot,
  resolveExtensionsMaintenanceEnv,
} from './extensions-maintenance';
import {
  type ExtensionsDrainDependencies,
  type ExtensionsMaintenanceDrainResult,
  type ExtensionsMaintenanceTargetResult,
  runExtensionsDurableDrain,
  runExtensionsMaintenance,
} from './extensions-maintenance-runner';
import { ExtensionsPrestartService } from './extensions-prestart.service';
import { ExtensionsStorageProbeService } from './extensions-storage-probe.service';
import { ExtensionsWorkerService } from './extensions-worker.service';

export interface ExtensionsMaintenanceCliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export interface ExtensionsMaintenanceCliDependencies {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly euid?: number;
  readonly expectedUid?: number;
  readonly now?: () => number;
  readonly resolveBoot?: (source: ExtensionsMaintenanceEnvSource) => ExtensionsBootSnapshot;
  readonly runTarget?: (
    command: Exclude<ExtensionsMaintenanceCommand, ExtensionsMaintenanceDrainCommand>,
    env: ExtensionsMaintenanceEnv,
    options: {
      readonly expectedUid: number;
      readonly euid: number;
      readonly now: () => number;
    },
  ) => Promise<ExtensionsMaintenanceTargetResult>;
  readonly runDrain?: (
    command: Extract<ExtensionsMaintenanceCommand, { readonly verb: 'drain' }>,
    source: ExtensionsMaintenanceEnvSource,
  ) => Promise<ExtensionsMaintenanceDrainResult>;
}

const envSourceOf = (
  raw: Readonly<Record<string, string | undefined>>,
): ExtensionsMaintenanceEnvSource => ({
  get: (key: string): string | undefined => raw[key],
});

export const dockerServiceContainerProbe = (
  docker: Pick<DockerService, 'inspectContainerRunEvidence'>,
): ExtensionsMaintenanceContainerProbe => ({
  inspectRun: async (containerId: string) => {
    try {
      const run = await docker.inspectContainerRunEvidence(containerId);
      return {
        kind: 'ok',
        run: {
          id: run.id,
          managedLabel: run.managedLabel,
          serverIdLabel: run.serverIdLabel,
          status: run.status,
          running: run.running,
          paused: run.paused,
          restarting: run.restarting,
          dead: run.dead,
          pid: run.pid,
          restartPolicyName: run.restartPolicyName,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        },
      };
    } catch (error) {
      if (error instanceof NotFoundException) return { kind: 'not_found' };
      return { kind: 'unavailable' };
    }
  },
});

/**
 * Minimal Nest application context for the durable operator drain: no HTTP
 * server, no controllers, no guards. It composes the same extension services
 * the backend uses (worker, effect, custody, prestart, D-8) against the
 * maintenance database connection and the host Docker socket.
 */
@Module({})
class ExtensionsMaintenanceRuntimeModule {}

export const buildExtensionsMaintenanceModule = (boot: ExtensionsBootSnapshot): DynamicModule => ({
  module: ExtensionsMaintenanceRuntimeModule,
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    DbModule,
    AuditModule,
    SystemEventsModule,
    DockerModule,
  ],
  providers: [
    { provide: EXTENSIONS_BOOT_SNAPSHOT, useValue: boot },
    {
      provide: RconAdmissionService,
      inject: [DRIZZLE],
      useFactory: (db: DrizzleDB) =>
        new RconAdmissionService(undefined, { bootStartedAt: -RCON_BOOT_BARRIER_MS }, db),
    },
    ExtensionsService,
    ExtensionsFenceService,
    ExtensionsDrainState,
    ExtensionsCustodyService,
    ExtensionsD8Service,
    ExtensionsInspectorService,
    ExtensionsPrestartService,
    ExtensionsStorageProbeService,
    ExtensionsWorkerService,
    ExtensionsEffectService,
  ],
  exports: [ExtensionsEffectService, ExtensionsWorkerService],
});

const defaultRunTarget = async (
  command: Exclude<ExtensionsMaintenanceCommand, ExtensionsMaintenanceDrainCommand>,
  env: ExtensionsMaintenanceEnv,
  options: {
    readonly expectedUid: number;
    readonly euid: number;
    readonly now: () => number;
  },
): Promise<ExtensionsMaintenanceTargetResult> => {
  const client = postgres(env.databaseUrl, {
    max: 2,
    connect_timeout: 5,
    idle_timeout: 5,
    onnotice: () => {},
  });
  try {
    const db = drizzle(client, { schema });
    const configService = new ConfigService();
    const dockerode = new Dockerode({
      socketPath: configService.get<string>('DOCKER_SOCKET') ?? '/var/run/docker.sock',
      timeout: 10_000,
    });
    const docker = new DockerService(dockerode, configService);
    const result = await runExtensionsMaintenance(command, {
      db,
      env,
      probe: dockerServiceContainerProbe(docker),
      expectedUid: options.expectedUid,
      euid: options.euid,
      now: options.now,
    });
    return result;
  } catch (error) {
    if (error instanceof ExtensionsMaintenanceError) throw error;
    return refuseExtensionsMaintenance('DATABASE_UNAVAILABLE');
  } finally {
    await client.end({ timeout: 5 }).catch(() => undefined);
  }
};

export interface ExtensionsDrainRuntimeDependencies {
  readonly db: DrizzleDB;
  readonly worker: Pick<ExtensionsWorkerService, 'runWatchdog'>;
  readonly effect: Pick<ExtensionsEffectService, 'executeOperation'>;
  readonly limit: number;
}

/**
 * Adapts the landed worker/effect services to the durable drain contract so
 * both the one-shot maintenance command and the long-lived worker lane call
 * exactly the same effect path.
 */
export const buildExtensionsDrainDependencies = (
  input: ExtensionsDrainRuntimeDependencies,
): ExtensionsDrainDependencies => ({
  db: input.db,
  worker: {
    runWatchdog: (limit?: number) => input.worker.runWatchdog(limit),
  },
  effect: {
    executeOperation: async (operationId: string) => {
      const outcome = await input.effect.executeOperation(operationId);
      if (outcome.ok) return { ...outcome, state: 'SUCCEEDED' as const };
      return outcome;
    },
  },
  limit: input.limit,
});

const defaultRunDrain = async (
  command: ExtensionsMaintenanceDrainCommand,
  source: ExtensionsMaintenanceEnvSource,
): Promise<ExtensionsMaintenanceDrainResult> => {
  const env = resolveExtensionsMaintenanceEnv(source);
  if (!env.boot.writesEnabled) return refuseExtensionsMaintenance('WRITES_DISABLED');
  process.env.DATABASE_URL = env.databaseUrl;
  const app = await NestFactory.createApplicationContext(
    buildExtensionsMaintenanceModule(env.boot),
    { logger: false },
  );
  try {
    const db = app.get<DrizzleDB>(DRIZZLE);
    const worker = app.get(ExtensionsWorkerService);
    const effect = app.get(ExtensionsEffectService);
    return await runExtensionsDurableDrain(
      buildExtensionsDrainDependencies({ db, worker, effect, limit: command.limit }),
    );
  } finally {
    await app.close().catch(() => undefined);
  }
};

const writeUsageRefusal = (io: ExtensionsMaintenanceCliIo, reason: string): number => {
  io.err(JSON.stringify({ ok: false, refusal: 'USAGE', reason }));
  return 2;
};

/**
 * Operator CLI entrypoint for `extensions-maintenance`. Exit codes: 0 ok,
 * 2 usage, 3 refused (policy/precondition), 4 flag/write-path gate, 5
 * environment/database/custody unavailable. No path, digest, byte count or
 * credential is ever printed: only bounded verb, state and refusal codes.
 */
export const runExtensionsMaintenanceCli = async (
  argv: readonly string[],
  io: ExtensionsMaintenanceCliIo,
  deps: ExtensionsMaintenanceCliDependencies = {},
): Promise<number> => {
  const parsed = parseExtensionsMaintenanceArgs(argv);
  if (parsed.kind === 'help') {
    io.out(extensionsMaintenanceUsage());
    return 0;
  }
  if (parsed.kind === 'usage') {
    return writeUsageRefusal(io, parsed.reason);
  }
  const command = parsed.command;
  const rawEnv = deps.env ?? process.env;
  const source = envSourceOf(rawEnv);
  const resolveBoot = deps.resolveBoot ?? resolveExtensionsMaintenanceBoot;
  const expectedUid = deps.expectedUid ?? 0;
  const euid = deps.euid ?? process.geteuid?.() ?? 0;
  const now = deps.now ?? Date.now;
  try {
    if (command.verb === 'drain') {
      if (!resolveBoot(source).writesEnabled) {
        io.err(JSON.stringify({ ok: false, verb: 'drain', refusal: 'WRITES_DISABLED' }));
        return 4;
      }
      const runDrain = deps.runDrain ?? defaultRunDrain;
      const result = await runDrain(command, source);
      io.out(JSON.stringify(result));
      return 0;
    }
    const env = resolveExtensionsMaintenanceEnv(source);
    const runTarget = deps.runTarget ?? defaultRunTarget;
    const result = await runTarget(command, env, { expectedUid, euid, now });
    io.out(JSON.stringify(result));
    return 0;
  } catch (error) {
    if (error instanceof ExtensionsMaintenanceError) {
      io.err(JSON.stringify({ ok: false, verb: command.verb, refusal: error.refusal }));
      return error.exitCode;
    }
    io.err(JSON.stringify({ ok: false, verb: command.verb, refusal: 'UNKNOWN' }));
    return 5;
  }
};
