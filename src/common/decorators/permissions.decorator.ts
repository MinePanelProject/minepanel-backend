import { SetMetadata } from '@nestjs/common';
import { type ModPermission } from 'src/db/schema';

export const REQUIRES_PERMISSION_KEY = 'requiresPermission';
export const PERMISSION_DEFERRED_KEY = 'permissionDeferredToBroker';

export const RequiresPermission = (permission: ModPermission) =>
  SetMetadata(REQUIRES_PERMISSION_KEY, permission);

/**
 * Marks a route whose permission check is performed by its service/broker
 * after target visibility, so the global PermissionsGuard does not pre-empt
 * the non-disclosure ordering (hidden target -> 404, visible without grant -> 403).
 * The bypass is intentionally constrained to a SINGLE handler in the app,
 * `ServerConsoleController.execute`; `permissions-deferred-guardrail.spec.ts`
 * fails if it is applied to any other handler or controller.
 */
export const DeferPermissionCheck = () => SetMetadata(PERMISSION_DEFERRED_KEY, true);
