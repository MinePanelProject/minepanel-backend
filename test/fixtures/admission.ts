import type { DrizzleDB } from 'src/db/db.module';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from 'src/servers/rcon-admission.service';

/**
 * Open, boot-passed admission instance for service-level e2e fixtures with no
 * active lane slots. Every shipped constructor now requires a real admission.
 */
export const openTestAdmission = (db: DrizzleDB): RconAdmissionService =>
  new RconAdmissionService(undefined, { now: () => RCON_BOOT_BARRIER_MS, bootStartedAt: 0 }, db);
