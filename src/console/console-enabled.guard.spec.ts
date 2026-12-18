import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConsoleEnabledGuard } from './console-enabled.guard';

describe('ConsoleEnabledGuard', () => {
  const makeGuard = async (value: string | undefined): Promise<ConsoleEnabledGuard> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ConsoleEnabledGuard, { provide: ConfigService, useValue: { get: () => value } }],
    }).compile();
    return module.get<ConsoleEnabledGuard>(ConsoleEnabledGuard);
  };

  it('allows only the exact true flag', async () => {
    const guard = await makeGuard('true');
    expect(guard.canActivate()).toBe(true);
  });

  it.each([
    undefined,
    'false',
    '',
    'TRUE',
    '1',
  ])('returns NOT_FOUND for flag value %p', async (value) => {
    const guard = await makeGuard(value);
    expect(() => guard.canActivate()).toThrow(NotFoundException);
  });
});
