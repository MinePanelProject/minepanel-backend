import { Injectable } from '@nestjs/common';
import type {
  ConsoleCommand,
  ConsoleTarget,
  ConsoleTransport,
  ConsoleTransportOptions,
  TransportResult,
} from 'src/console/console.types';
import { DockerService } from './docker.service';

@Injectable()
export class DockerConsoleTransport implements ConsoleTransport {
  constructor(private readonly dockerService: DockerService) {}

  execute(
    target: ConsoleTarget,
    command: ConsoleCommand,
    options: ConsoleTransportOptions,
  ): Promise<TransportResult> {
    return this.dockerService.executeConsoleTransport(target, command, options);
  }
}
