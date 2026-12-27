import { SchedulerModule } from './scheduler.module';
import {
  SCHEDULER_PLANNER_OPTIONS,
  type SchedulerPlannerOptions,
  SchedulerPlannerService,
} from './scheduler.planner.service';

describe('SchedulerModule planner auto-start seam', () => {
  it('defaults autoStart to true for production register()', () => {
    expect(SchedulerModule.register(true).providers ?? []).toContainEqual({
      provide: SCHEDULER_PLANNER_OPTIONS,
      useValue: { autoStart: true },
    });
  });

  it('propagates autoStart false for test boots', () => {
    expect(SchedulerModule.register(true, { autoStart: false }).providers ?? []).toContainEqual({
      provide: SCHEDULER_PLANNER_OPTIONS,
      useValue: { autoStart: false },
    });
  });

  it('does not register the planner or its options when the scheduler is disabled', () => {
    const providers = SchedulerModule.register(false, { autoStart: false }).providers ?? [];
    expect(providers).not.toContainEqual({
      provide: SCHEDULER_PLANNER_OPTIONS,
      useValue: { autoStart: false },
    });
    expect(providers.some((provider) => provider === SchedulerPlannerService)).toBe(false);
  });
});

describe('SchedulerPlannerService bootstrap auto-start', () => {
  const createPlanner = (options?: SchedulerPlannerOptions): SchedulerPlannerService => {
    // SAFETY: this spec only exercises timer bootstrap; tick() is stubbed and no dependency is read.
    const unused = undefined as never;
    return new SchedulerPlannerService(unused, unused, unused, unused, undefined, options);
  };

  it('starts the interval timer and one immediate tick by default', async () => {
    const planner = createPlanner();
    const tick = jest.spyOn(planner, 'tick').mockResolvedValue(undefined);
    const intervalSpy = jest.spyOn(global, 'setInterval');
    try {
      await planner.onApplicationBootstrap();
      expect(intervalSpy).toHaveBeenCalledTimes(1);
      expect(tick).not.toHaveBeenCalled();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tick).toHaveBeenCalledTimes(1);
    } finally {
      intervalSpy.mockRestore();
      tick.mockRestore();
      await planner.drain();
    }
  });

  it('schedules no timer and no tick when autoStart is false', async () => {
    const planner = createPlanner({ autoStart: false });
    const tick = jest.spyOn(planner, 'tick').mockResolvedValue(undefined);
    const intervalSpy = jest.spyOn(global, 'setInterval');
    const immediateSpy = jest.spyOn(global, 'setImmediate');
    try {
      await planner.onApplicationBootstrap();
      expect(intervalSpy).not.toHaveBeenCalled();
      expect(immediateSpy).not.toHaveBeenCalled();
      immediateSpy.mockRestore();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tick).not.toHaveBeenCalled();
    } finally {
      intervalSpy.mockRestore();
      tick.mockRestore();
      await planner.drain();
    }
  });
});
