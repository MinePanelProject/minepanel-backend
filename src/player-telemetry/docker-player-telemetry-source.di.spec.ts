import { Test } from '@nestjs/testing';
import { DRIZZLE } from 'src/db/db.module';
import { DockerService } from 'src/docker/docker.service';
import { PROCESS_OWNERSHIP } from 'src/servers/process-ownership';
import { RconAdmissionService } from 'src/servers/rcon-admission.service';
import { DockerPlayerTelemetrySource } from './docker-player-telemetry-source';
import { PlayerCollectorLeaseService } from './player-collector-lease.service';

describe('DockerPlayerTelemetrySource DI', () => {
  it('resolves the DockerService, admission and collector lease tokens at module compile', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        DockerPlayerTelemetrySource,
        RconAdmissionService,
        { provide: PROCESS_OWNERSHIP, useValue: { canAdmit: () => true, ownerEpoch: 1 } },
        { provide: DRIZZLE, useValue: { select: jest.fn(), transaction: jest.fn() } },
        {
          provide: PlayerCollectorLeaseService,
          useValue: { isCurrent: jest.fn().mockResolvedValue(true) },
        },
        { provide: DockerService, useValue: { listContainers: async () => [] } },
      ],
    }).compile();
    expect(moduleRef.get(DockerPlayerTelemetrySource)).toBeInstanceOf(DockerPlayerTelemetrySource);
  });
});
