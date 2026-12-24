/* eslint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
/**
 * Test-only sealed enrollment registry minting helper. Production
 * `sealed-enrollment.ts` exports no registry factory; under Jest this helper
 * reloads that module in isolation with a mocked generated input module. The
 * production module shares only its per-registry state lookup in test mode, so
 * fixtures still resolve exclusively through the registry that minted them.
 */
import path from 'node:path';
import type { SealedEnrollmentRegistry } from 'src/player-management/evidence/sealed-enrollment';

const GENERATED_MODULE_PATH = path.resolve(
  __dirname,
  '../../src/player-management/evidence/sealed-enrollment.generated.ts',
);
const REGISTRY_MODULE_PATH = path.resolve(
  __dirname,
  '../../src/player-management/evidence/sealed-enrollment.ts',
);
const GENERATED_SCHEMA_TAG = 'minepanel.sealed-enrollment.generated.v1';

const freezeInputs = (inputs: unknown): readonly unknown[] =>
  Object.freeze(Array.isArray(inputs) ? [...inputs] : []);

export const createSealedEnrollmentRegistryForTests = (
  inputs: unknown,
): SealedEnrollmentRegistry => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Sealed enrollment registry factory is test-only');
  }
  let loaded: typeof import('src/player-management/evidence/sealed-enrollment') | undefined;
  jest.isolateModules(() => {
    // oxlint-disable-next-line anti-slop/no-module-mocking -- test-only reload of the mint-free production loader with generated fixture input
    jest.doMock(GENERATED_MODULE_PATH, () => ({
      SEALED_ENROLLMENT_GENERATED_SCHEMA: GENERATED_SCHEMA_TAG,
      SEALED_ENROLLMENT_INPUTS: freezeInputs(inputs),
    }));
    try {
      loaded = require(
        REGISTRY_MODULE_PATH,
      ) as typeof import('src/player-management/evidence/sealed-enrollment');
    } finally {
      jest.dontMock(GENERATED_MODULE_PATH);
    }
  });
  if (loaded === undefined) {
    throw new Error('Sealed enrollment registry fixture module did not load');
  }
  return loaded.SEALED_ENROLLMENT_REGISTRY;
};
