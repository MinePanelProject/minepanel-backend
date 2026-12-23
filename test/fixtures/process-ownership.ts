import { Global, Module } from '@nestjs/common';
import { PROCESS_OWNERSHIP } from '../../src/servers/process-ownership';

const TEST_OWNERSHIP = {
  canAdmit: () => true,
  ownerEpoch: 1,
};

/**
 * Global process-ownership provider for feature-module e2e fixtures: the
 * admission service is provided inside ServersModule, which only sees global
 * providers (production wiring comes from `AppModule.forRoot`).
 */
@Global()
@Module({
  providers: [{ provide: PROCESS_OWNERSHIP, useValue: TEST_OWNERSHIP }],
  exports: [PROCESS_OWNERSHIP],
})
export class TestOwnershipModule {}
