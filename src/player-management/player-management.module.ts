import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DbModule, DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { DockerModule } from 'src/docker/docker.module';
import { DockerService } from 'src/docker/docker.service';
import { RconAdmissionService } from 'src/servers/rcon-admission.service';
import { ServersModule } from 'src/servers/servers.module';
import type { ApprovedCapabilityRecord } from './player-management';
import { APPROVED_CAPABILITY_EVIDENCE } from './player-management';
import { PlayerReadController } from './player-read.controller';
import { PlayerReadService } from './player-read.service';
import {
  PLAYER_READ_APPROVED_EVIDENCE,
  PLAYER_READ_PROOF_SOURCE,
  type PlayerReadProofSource,
} from './player-read.types';
import { PlayerReadBudget } from './player-read-budget';
import { DockerPlayerReadProofSource } from './player-read-proof-source';

/**
 * Narrow Player Management read module (B2.2). It wires the shipped
 * Docker-backed proof adapter and frozen approved evidence into the existing
 * B1 PlayerReadService without registering any write, journal, status or
 * mutation route. The controller exists only when the boot snapshot is on.
 */
@Module({})
export class PlayerManagementModule {
  static register(enabled: boolean): DynamicModule {
    return {
      module: PlayerManagementModule,
      imports: [DbModule, DockerModule, ServersModule],
      controllers: enabled ? [PlayerReadController] : [],
      providers: [
        {
          provide: DockerPlayerReadProofSource,
          inject: [DockerService],
          useFactory: (docker: DockerService): DockerPlayerReadProofSource =>
            new DockerPlayerReadProofSource(docker),
        },
        {
          provide: PLAYER_READ_PROOF_SOURCE,
          useExisting: DockerPlayerReadProofSource,
        },
        {
          provide: PLAYER_READ_APPROVED_EVIDENCE,
          useValue: APPROVED_CAPABILITY_EVIDENCE,
        },
        {
          provide: PlayerReadBudget,
          useFactory: (): PlayerReadBudget => new PlayerReadBudget(),
        },
        {
          provide: PlayerReadService,
          inject: [
            ConfigService,
            RconAdmissionService,
            PLAYER_READ_PROOF_SOURCE,
            DockerService,
            DRIZZLE,
            PLAYER_READ_APPROVED_EVIDENCE,
          ],
          useFactory: (
            configService: ConfigService,
            admission: RconAdmissionService,
            proofSource: PlayerReadProofSource,
            docker: DockerService,
            db: DrizzleDB,
            approvedEvidence: readonly ApprovedCapabilityRecord[],
          ): PlayerReadService =>
            new PlayerReadService(
              configService,
              admission,
              proofSource,
              docker,
              db,
              approvedEvidence,
            ),
        },
      ],
      exports: [PlayerReadService],
    };
  }
}
