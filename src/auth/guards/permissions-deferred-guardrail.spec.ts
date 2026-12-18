import 'reflect-metadata';
import { AppModule } from 'src/app.module';
import {
  DeferPermissionCheck,
  PERMISSION_DEFERRED_KEY,
} from 'src/common/decorators/permissions.decorator';
import { ServerConsoleController } from 'src/console/server-console.controller';
import { RealtimeController } from 'src/realtime/realtime.controller';

type ClassCandidate = {
  name: string;
  prototype: object;
};
type HandlerCandidate = {
  name: string;
};
type DeferredHandler = {
  controller: string;
  handler: string;
};

const parseClassCandidate = (value: unknown): ClassCandidate | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'function') return null;
  // SAFETY: Nest module and controller tokens are class constructors exposing a prototype object.
  const candidate = value as ClassCandidate;
  if (typeof candidate.prototype !== 'object' || candidate.prototype === null) return null;
  return candidate;
};

const parseHandlerCandidate = (value: unknown): HandlerCandidate | null => {
  if (typeof value !== 'function') return null;
  // SAFETY: Nest method metadata is stored on the descriptor.value callable function.
  return value as HandlerCandidate;
};

const parseDynamicModule = (value: unknown): ClassCandidate | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(value, 'module');
  return parseClassCandidate(descriptor?.value);
};

const collectControllers = (rootModule: ClassCandidate): ClassCandidate[] => {
  const controllers = new Set<ClassCandidate>();
  const visited = new Set<ClassCandidate>();

  const walk = (moduleClass: ClassCandidate): void => {
    if (visited.has(moduleClass)) return;
    visited.add(moduleClass);

    const rawControllers: unknown = Reflect.getMetadata('controllers', moduleClass);
    if (Array.isArray(rawControllers)) {
      for (const rawController of rawControllers) {
        const controller = parseClassCandidate(rawController);
        if (controller !== null) controllers.add(controller);
      }
    }

    const rawImports: unknown = Reflect.getMetadata('imports', moduleClass);
    if (Array.isArray(rawImports)) {
      for (const rawImport of rawImports) {
        const importedModule = parseClassCandidate(rawImport) ?? parseDynamicModule(rawImport);
        if (importedModule !== null) walk(importedModule);
      }
    }
  };

  walk(rootModule);
  return [...controllers];
};

const collectDeferredHandlers = (controllers: ClassCandidate[]): DeferredHandler[] => {
  const deferred: DeferredHandler[] = [];

  for (const controller of controllers) {
    if (Reflect.getMetadata(PERMISSION_DEFERRED_KEY, controller) === true) {
      deferred.push({ controller: controller.name, handler: '<class>' });
    }

    let owner: object | null = controller.prototype;
    while (owner !== null && owner !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(owner)) {
        if (name === 'constructor') continue;
        const descriptor = Object.getOwnPropertyDescriptor(owner, name);
        const handler = parseHandlerCandidate(descriptor?.value);
        if (handler === null) continue;
        if (Reflect.getMetadata(PERMISSION_DEFERRED_KEY, handler) === true) {
          deferred.push({ controller: controller.name, handler: name });
        }
      }
      owner = Object.getPrototypeOf(owner);
    }
  }

  return deferred;
};

class SyntheticDeferredController {
  @DeferPermissionCheck()
  unexpected(): void {}
}

describe('DeferPermissionCheck guardrail', () => {
  it('discovers the expected application controllers from Nest module metadata', () => {
    const controllers = collectControllers(AppModule);
    const names = controllers.map((controller) => controller.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'AppController',
        'AdminController',
        'AuthController',
        'ServersController',
        'ServerAccessController',
        'ServerConsoleController',
        'RealtimeController',
      ]),
    );
  });

  it('allows the deferred permission bypass only on the console command and console-stream ticket handlers', () => {
    const controllers = collectControllers(AppModule);
    const deferred = collectDeferredHandlers(controllers);
    expect(deferred).toHaveLength(2);
    expect(deferred).toEqual(
      expect.arrayContaining([
        {
          controller: ServerConsoleController.name,
          handler: 'execute',
        },
        {
          controller: RealtimeController.name,
          handler: 'mintTicket',
        },
      ]),
    );
  });

  it('detects a synthetic controller that applies DeferPermissionCheck elsewhere', () => {
    expect(collectDeferredHandlers([SyntheticDeferredController])).toEqual([
      {
        controller: 'SyntheticDeferredController',
        handler: 'unexpected',
      },
    ]);
  });
});
