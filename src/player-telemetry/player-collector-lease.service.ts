import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, gt } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { playerCollectorLease } from 'src/db/schema';

export const COLLECTOR_LEASE_TTL_MS = 15_000;
export const COLLECTOR_LEASE_RENEW_MS = 5_000;
export const PLAYER_COLLECTOR_CLOCK = Symbol('PLAYER_COLLECTOR_CLOCK');

export type CollectorLease = Readonly<{
  ownerId: string;
  bootId: string;
  generation: number;
  expiresAt: Date;
}>;

@Injectable()
export class PlayerCollectorLeaseService {
  private readonly ownerId = randomUUID();
  private readonly bootId = randomUUID();

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Optional()
    @Inject(PLAYER_COLLECTOR_CLOCK)
    private readonly now: () => number = () => Date.now(),
  ) {}

  get identity() {
    return { ownerId: this.ownerId, bootId: this.bootId };
  }

  async acquire(ttlMs = COLLECTOR_LEASE_TTL_MS): Promise<CollectorLease | null> {
    const now = this.now();
    const expiresAt = new Date(now + ttlMs);
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(playerCollectorLease)
        .where(eq(playerCollectorLease.id, 'singleton'))
        .for('update');
      if (existing === undefined) {
        const [created] = await tx
          .insert(playerCollectorLease)
          .values({
            id: 'singleton',
            ownerId: this.ownerId,
            bootId: this.bootId,
            generation: 1,
            expiresAt,
            heartbeatAt: new Date(now),
          })
          .returning();
        return { ...this.toLease(created) };
      }
      if (existing.expiresAt.getTime() > now && existing.ownerId !== this.ownerId) return null;
      const [updated] = await tx
        .update(playerCollectorLease)
        .set({
          ownerId: this.ownerId,
          bootId: this.bootId,
          generation: existing.generation + 1,
          expiresAt,
          heartbeatAt: new Date(now),
          updatedAt: new Date(now),
        })
        .where(eq(playerCollectorLease.id, 'singleton'))
        .returning();
      return { ...this.toLease(updated) };
    });
  }

  async renew(
    lease: CollectorLease,
    ttlMs = COLLECTOR_LEASE_TTL_MS,
  ): Promise<CollectorLease | null> {
    const now = this.now();
    const [updated] = await this.db
      .update(playerCollectorLease)
      .set({
        expiresAt: new Date(now + ttlMs),
        heartbeatAt: new Date(now),
        updatedAt: new Date(now),
      })
      .where(
        and(
          eq(playerCollectorLease.id, 'singleton'),
          eq(playerCollectorLease.ownerId, lease.ownerId),
          eq(playerCollectorLease.generation, lease.generation),
          gt(playerCollectorLease.expiresAt, new Date(now)),
        ),
      )
      .returning();
    return updated === undefined ? null : { ...this.toLease(updated) };
  }

  async release(lease: CollectorLease): Promise<void> {
    const now = this.now();
    await this.db
      .update(playerCollectorLease)
      .set({
        expiresAt: new Date(now),
        heartbeatAt: new Date(now - 1000),
        updatedAt: new Date(now),
      })
      .where(
        and(
          eq(playerCollectorLease.id, 'singleton'),
          eq(playerCollectorLease.ownerId, lease.ownerId),
          eq(playerCollectorLease.generation, lease.generation),
        ),
      );
  }

  async isCurrent(lease: CollectorLease, executor: Pick<DrizzleDB, 'select'>): Promise<boolean> {
    const [row] = await executor
      .select({
        ownerId: playerCollectorLease.ownerId,
        generation: playerCollectorLease.generation,
        expiresAt: playerCollectorLease.expiresAt,
      })
      .from(playerCollectorLease)
      .where(eq(playerCollectorLease.id, 'singleton'))
      .limit(1);
    return (
      row !== undefined &&
      row.ownerId === lease.ownerId &&
      row.generation === lease.generation &&
      row.expiresAt.getTime() > this.now()
    );
  }

  private toLease(row: typeof playerCollectorLease.$inferSelect): CollectorLease {
    return {
      ownerId: row.ownerId,
      bootId: row.bootId,
      generation: row.generation,
      expiresAt: row.expiresAt,
    };
  }
}
