import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Dockerode from 'dockerode';
import { CONSOLE_TRANSPORT } from 'src/console/console.types';
import { DOCKER_REQUEST_TIMEOUT_MS, DOCKERODE } from './docker.constants';
import { DockerService } from './docker.service';
import { DockerConsoleTransport } from './docker-console.transport';

export type DockerClientOptions = { socketPath: string; timeout: number };
export type DockerClient = Pick<Dockerode, 'ping'>;
export type DockerClientFactory = (options: DockerClientOptions) => DockerClient;
export const DOCKER_CLIENT_FACTORY = Symbol('DOCKER_CLIENT_FACTORY');

const defaultDockerClientFactory: DockerClientFactory = (options) => new Dockerode(options);

@Module({
  providers: [
    DockerService,
    DockerConsoleTransport,
    {
      provide: CONSOLE_TRANSPORT,
      useExisting: DockerConsoleTransport,
    },
    {
      provide: DOCKER_CLIENT_FACTORY,
      useValue: defaultDockerClientFactory,
    },
    {
      provide: DOCKERODE,
      inject: [ConfigService, DOCKER_CLIENT_FACTORY],
      useFactory: async (configService: ConfigService, createDockerClient: DockerClientFactory) => {
        const socketPath = configService.get('DOCKER_SOCKET', '/var/run/docker.sock');

        // docker-modem prefers the ambient DOCKER_HOST env var over socketPath and throws on
        // malformed values during construction — both break the local-socket/same-filesystem
        // storage contract. The variable is suppressed only for the synchronous constructor
        // call and restored immediately after, even when construction throws.
        const ambientDockerHost = process.env.DOCKER_HOST;
        if (ambientDockerHost !== undefined) {
          Logger.warn(
            'Ambient DOCKER_HOST is unsupported; forcing the configured local Docker socket',
            'DockerModule',
          );
          delete process.env.DOCKER_HOST;
        }

        let docker: DockerClient;
        try {
          docker = createDockerClient({ socketPath, timeout: DOCKER_REQUEST_TIMEOUT_MS });
        } finally {
          if (ambientDockerHost !== undefined) {
            process.env.DOCKER_HOST = ambientDockerHost;
          } else {
            delete process.env.DOCKER_HOST;
          }
        }

        try {
          await docker.ping();
          Logger.log('Docker connected', 'DockerModule');
        } catch {
          Logger.warn(
            'Docker daemon unreachable at startup — continuing without Docker',
            'DockerModule',
          );
        }

        return docker;
      },
    },
  ],
  exports: [DockerService, DOCKERODE, CONSOLE_TRANSPORT],
})
export class DockerModule {}
