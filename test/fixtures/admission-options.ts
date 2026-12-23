import { Global, Module } from '@nestjs/common';
import { RCON_ADMISSION_OPTIONS } from 'src/servers/rcon-admission.service';

/**
 * Explicit test-only opt-in to the legacy unordered reserveSlot fixture API.
 * The shipped composition (AppModule.forRoot) never passes this flag and the
 * service defaults it to false when the token is absent.
 */
@Global()
@Module({
  providers: [
    {
      provide: RCON_ADMISSION_OPTIONS,
      useValue: { allowLegacyUnorderedReserve: true },
    },
  ],
  exports: [RCON_ADMISSION_OPTIONS],
})
export class TestAdmissionOptionsModule {}
