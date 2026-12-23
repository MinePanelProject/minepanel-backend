import { parseStreamPollMs } from './file-create.service';

describe('parseStreamPollMs', () => {
  it('falls back to 4500 for invalid values and clamps valid test seams', () => {
    for (const raw of [undefined, '', 'abc', 'NaN', '-5', '0', 'Infinity']) {
      expect(parseStreamPollMs(raw)).toBe(4500);
    }
    expect(parseStreamPollMs('250')).toBe(250);
    expect(parseStreamPollMs('1')).toBe(50);
    expect(parseStreamPollMs('99999')).toBe(5000);
  });
});
