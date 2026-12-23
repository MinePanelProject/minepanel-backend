/* eslint-disable anti-slop/no-chained-type-assertions, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
import { PassThrough } from 'node:stream';
import { StdinStartupEnvelopeKeyProvider } from './startup-envelope-key';

const KEY_HEX = '0123456789abcdef'.repeat(4);
const KEY_BYTES = Buffer.from(KEY_HEX, 'hex');

const streamWith = (text: string): PassThrough => {
  const stream = new PassThrough();
  stream.end(text);
  return stream;
};

describe('one-shot startup envelope key provider', () => {
  it('never reads the bootstrap input for the normal empty build', async () => {
    const stream = new PassThrough();
    stream.write(`${KEY_HEX}\n`);
    const provider = new StdinStartupEnvelopeKeyProvider({ input: stream, isTty: false });
    await provider.bootstrap(false);
    expect(stream.listenerCount('data')).toBe(0);
    expect(stream.readableDidRead).toBe(false);
    expect(provider.currentKey()).toBeNull();
    stream.destroy();
  });

  it('reads exactly one 64-hex key from the bounded non-TTY pipe and discards on dispose', async () => {
    for (const input of [`${KEY_HEX}\n`, KEY_HEX, `${KEY_HEX.toUpperCase()}\r\n`]) {
      const stream = streamWith(input);
      const provider = new StdinStartupEnvelopeKeyProvider({ input: stream, isTty: false });
      await provider.bootstrap(true);
      const key = provider.currentKey();
      expect(key).not.toBeNull();
      expect(key?.length).toBe(32);
      expect(Buffer.from(key ?? []).equals(KEY_BYTES)).toBe(true);
      if (key !== null) key.fill(0);
      expect(provider.currentKey()).toEqual(KEY_BYTES);
      provider.dispose();
      expect(provider.currentKey()).toBeNull();
    }
  });

  it('fails closed on TTY, empty, malformed, oversized and timed-out bootstrap input', async () => {
    const ttyStream = streamWith(`${KEY_HEX}\n`);
    const ttyProvider = new StdinStartupEnvelopeKeyProvider({
      input: ttyStream,
      isTty: true,
    });
    await ttyProvider.bootstrap(true);
    expect(ttyProvider.currentKey()).toBeNull();
    expect(ttyStream.listenerCount('data')).toBe(0);
    ttyStream.destroy();

    const badInputs = [
      '',
      '\n',
      'short\n',
      `${'g'.repeat(64)}\n`,
      `${KEY_HEX} \n`,
      `${KEY_HEX}${KEY_HEX}`,
    ];
    for (const bad of badInputs) {
      const provider = new StdinStartupEnvelopeKeyProvider({
        input: streamWith(bad),
        isTty: false,
      });
      await provider.bootstrap(true);
      expect(provider.currentKey()).toBeNull();
    }

    const oversized = streamWith(`${KEY_HEX}\n${'x'.repeat(200)}`);
    const oversizedProvider = new StdinStartupEnvelopeKeyProvider({
      input: oversized,
      isTty: false,
    });
    await oversizedProvider.bootstrap(true);
    expect(oversizedProvider.currentKey()).toBeNull();

    const stalled = new PassThrough();
    const stalledProvider = new StdinStartupEnvelopeKeyProvider({
      input: stalled,
      isTty: false,
      timeoutMs: 20,
    });
    await stalledProvider.bootstrap(true);
    expect(stalledProvider.currentKey()).toBeNull();
  });

  it('is one-shot: a second bootstrap call never re-reads or changes the key', async () => {
    const stream = streamWith(`${KEY_HEX}\n`);
    const provider = new StdinStartupEnvelopeKeyProvider({ input: stream, isTty: false });
    await provider.bootstrap(true);
    expect(provider.currentKey()).toEqual(KEY_BYTES);
    const replacement = new PassThrough();
    replacement.end(`${'f'.repeat(64)}\n`);
    // Same provider instance ignores any later attempt; the input was destroyed.
    await provider.bootstrap(true);
    expect(provider.currentKey()).toEqual(KEY_BYTES);
    expect(stream.destroyed).toBe(true);
    replacement.destroy();
  });
});
