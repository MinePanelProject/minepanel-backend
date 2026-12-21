import { Test } from '@nestjs/testing';
import { DockerService } from 'src/docker/docker.service';
import { DockerPlayerTelemetrySource } from './docker-player-telemetry-source';

describe('DockerPlayerTelemetrySource DI', () => {
  it('resolves the DockerService token at module compile', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        DockerPlayerTelemetrySource,
        { provide: DockerService, useValue: { listContainers: async () => [] } },
      ],
    }).compile();
    expect(moduleRef.get(DockerPlayerTelemetrySource)).toBeInstanceOf(DockerPlayerTelemetrySource);
  });
});
