import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { hasModPermission } from 'src/auth/mod-permission-policy';
import {
  PERMISSION_DEFERRED_KEY,
  REQUIRES_PERMISSION_KEY,
} from 'src/common/decorators/permissions.decorator';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { type ModPermission } from 'src/db/schema';

const isNonEmptyString = (value: string | string[] | undefined): value is string =>
  typeof value === 'string' && value.length > 0;

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    @Inject(DRIZZLE) private readonly db: Pick<DrizzleDB, 'select'>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const permission = this.reflector.getAllAndOverride<ModPermission>(REQUIRES_PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!permission) return true;

    const deferred = this.reflector.getAllAndOverride<boolean>(PERMISSION_DEFERRED_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (deferred) return true;

    const request = context.switchToHttp().getRequest<Request>();
    if (!request.user) {
      throw new ForbiddenException();
    }

    const role = request.user.role;
    if (role === 'ADMIN') return true;

    const routeId = request.params?.id;
    const serverId = isNonEmptyString(routeId) ? routeId : undefined;

    if (role !== 'MOD') {
      throw new ForbiddenException();
    }

    try {
      const granted = await hasModPermission(this.db, {
        userId: request.user.id,
        permission,
        serverId,
      });

      if (!granted) {
        throw new ForbiddenException();
      }

      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw new ServiceUnavailableException('Permission check unavailable');
    }
  }
}
