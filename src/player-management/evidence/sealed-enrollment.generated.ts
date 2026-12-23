/**
 * Normal CI/release builds MUST keep this module an empty frozen collection.
 *
 * Only a reviewed private canary overlay (see
 * `scripts/generate-sealed-enrollment.mjs` and
 * `docs/player-management-b2.1-evidence.md`) may replace this single tracked
 * module in a second clean export. Environment, DB, runtime mounts, workspace
 * files and reviewed CI inputs never populate it.
 */
export const SEALED_ENROLLMENT_GENERATED_SCHEMA = 'minepanel.sealed-enrollment.generated.v1';

export const SEALED_ENROLLMENT_INPUTS: readonly unknown[] = Object.freeze([]);
