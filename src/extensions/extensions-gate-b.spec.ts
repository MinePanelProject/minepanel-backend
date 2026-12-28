/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SUPPORTED_EXTENSION_PROFILES } from './extensions.profiles';
import { type ExtensionCatalogRelease } from './extensions-control';
import {
  createSealedJournal,
  parseExtensionJournal,
  readExtensionJournalBounded,
  sealExtensionIntakeArtifact,
  verifySealedExtensionArtifact,
  writeExtensionJournalExclusive,
} from './extensions-intake';
import {
  evaluateExtensionOperationTransition,
  hashExtensionOperationIntent,
} from './extensions-operation-state';
import {
  type ExtensionPrestartContext,
  evaluateExtensionPrestart,
  scanStoppedExtensionLoaderTree,
} from './extensions-prestart';
import {
  type ExtensionSlotSnapshot,
  type ExtensionTransitionInput,
  evaluateExtensionTransition,
} from './extensions-transitions';

const PROFILE = SUPPORTED_EXTENSION_PROFILES.paper;
const uuid = (): string => crypto.randomUUID();
const sha = (): string => crypto.createHash('sha256').update(uuid()).digest('hex');

const releaseFor = (
  packageId: string,
  overrides: Partial<ExtensionCatalogRelease> = {},
): ExtensionCatalogRelease => ({
  releaseId: uuid(),
  packageId,
  serverIds: [uuid()],
  loaderIds: [`loader-${packageId.slice(0, 8)}`],
  profile: PROFILE,
  version: '1.0.0',
  bytes: 1024,
  sha256: sha(),
  requires: [],
  conflicts: [],
  provenance: 'operator-vetted',
  license: 'MIT',
  ...overrides,
});

const slotFor = (
  packageId: string,
  releaseId: string,
  overrides: Partial<ExtensionSlotSnapshot> = {},
): ExtensionSlotSnapshot => ({
  packageId,
  releaseId,
  state: 'disabled',
  digest: sha(),
  sizeBytes: 1024,
  predecessorReleaseId: null,
  predecessorEnabled: null,
  predecessorBackupId: null,
  predecessorReceiptSha256: null,
  ...overrides,
});

const slotOf = (
  packageId: string,
  release: ExtensionCatalogRelease,
  overrides: Partial<ExtensionSlotSnapshot> = {},
): ExtensionSlotSnapshot =>
  slotFor(packageId, release.releaseId, {
    digest: release.sha256,
    sizeBytes: release.bytes,
    ...overrides,
  });

const baseInput = (
  overrides: Partial<ExtensionTransitionInput> = {},
): ExtensionTransitionInput => ({
  action: 'install',
  serverId: uuid(),
  profile: PROFILE,
  packageId: uuid(),
  items: [],
  approvedReleases: [],
  ...overrides,
});

describe('Gate B transition and dependency validation', () => {
  it('allows disabled install with missing deps and refuses existing packages', () => {
    const serverId = uuid();
    const packageId = uuid();
    const release = releaseFor(packageId, { serverIds: [serverId], requires: [uuid()] });
    const ok = evaluateExtensionTransition({
      ...baseInput({ serverId, packageId, approvedReleases: [release] }),
      releaseId: release.releaseId,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.nextSlot.state).toBe('disabled');
      expect(ok.proposedEnabled).toEqual([]);
    }
    const exists = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        packageId,
        items: [slotFor(packageId, release.releaseId)],
        approvedReleases: [release],
      }),
      releaseId: release.releaseId,
    });
    expect(exists).toEqual({ ok: false, reasons: ['PACKAGE_EXISTS'] });
    const removedSlot = slotFor(packageId, release.releaseId, {
      state: 'removed',
      predecessorReleaseId: release.releaseId,
      predecessorEnabled: false,
      predecessorBackupId: uuid(),
      predecessorReceiptSha256: sha(),
    });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          packageId,
          items: [removedSlot],
          approvedReleases: [release],
        }),
        releaseId: release.releaseId,
      }),
    ).toEqual({ ok: false, reasons: ['PACKAGE_EXISTS'] });
  });

  it('validates the full proposed enabled set for dependencies, conflicts, owners and cycles', () => {
    const serverId = uuid();
    const pkgA = uuid();
    const pkgB = uuid();
    const relA = releaseFor(pkgA, { serverIds: [serverId], loaderIds: ['alpha'] });
    const relB = releaseFor(pkgB, {
      serverIds: [serverId],
      loaderIds: ['beta'],
      requires: [relA.releaseId],
    });
    const ok = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'enable',
        packageId: pkgB,
        items: [slotOf(pkgA, relA, { state: 'enabled' }), slotOf(pkgB, relB)],
        approvedReleases: [relA, relB],
      }),
    });
    expect(ok.ok).toBe(true);
    const missingDep = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'enable',
        packageId: pkgB,
        items: [slotOf(pkgA, relA), slotOf(pkgB, relB)],
        approvedReleases: [relA, relB],
      }),
    });
    expect(missingDep).toEqual({ ok: false, reasons: ['DEPENDENCY_UNSATISFIED'] });
    const reverseBreak = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'disable',
        packageId: pkgA,
        items: [slotOf(pkgA, relA, { state: 'enabled' }), slotOf(pkgB, relB, { state: 'enabled' })],
        approvedReleases: [relA, relB],
      }),
    });
    expect(reverseBreak).toEqual({ ok: false, reasons: ['DEPENDENCY_UNSATISFIED'] });
    const conflictRel = releaseFor(pkgB, {
      serverIds: [serverId],
      loaderIds: ['beta'],
      conflicts: [relA.releaseId],
    });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'enable',
          packageId: pkgB,
          items: [slotOf(pkgA, relA, { state: 'enabled' }), slotOf(pkgB, conflictRel)],
          approvedReleases: [relA, conflictRel],
        }),
      }),
    ).toEqual({ ok: false, reasons: ['CONFLICT_DETECTED'] });
    const dupLoaderB = releaseFor(pkgB, { serverIds: [serverId], loaderIds: ['ALPHA'] });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'enable',
          packageId: pkgB,
          items: [slotOf(pkgA, relA, { state: 'enabled' }), slotOf(pkgB, dupLoaderB)],
          approvedReleases: [relA, dupLoaderB],
        }),
      }),
    ).toEqual({ ok: false, reasons: ['DUPLICATE_LOADER_ID'] });
    const cycleBBase = releaseFor(pkgB, {
      serverIds: [serverId],
      loaderIds: ['beta'],
    });
    const cycleA = releaseFor(pkgA, {
      serverIds: [serverId],
      loaderIds: ['alpha'],
      requires: [cycleBBase.releaseId],
    });
    const cycleB = { ...cycleBBase, requires: [cycleA.releaseId] };
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'enable',
          packageId: pkgB,
          items: [slotOf(pkgA, cycleA, { state: 'enabled' }), slotOf(pkgB, cycleB)],
          approvedReleases: [cycleA, cycleB],
        }),
      }),
    ).toEqual({ ok: false, reasons: ['DEPENDENCY_CYCLE'] });
    const unapproved = releaseFor(pkgB, { serverIds: [serverId], loaderIds: ['beta'] });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'enable',
          packageId: pkgA,
          items: [slotOf(pkgA, unapproved)],
          approvedReleases: [],
        }),
      }),
    ).toEqual({ ok: false, reasons: ['APPROVAL_REQUIRED'] });
  });

  it('enforces update/remove/rollback backup checkpoints and caps', () => {
    const serverId = uuid();
    const packageId = uuid();
    const rel1 = releaseFor(packageId, { serverIds: [serverId], loaderIds: ['pkg'] });
    const rel2 = releaseFor(packageId, {
      serverIds: [serverId],
      loaderIds: ['pkg'],
      version: '2.0.0',
    });
    const backupId = uuid();
    const receipt = sha();
    const current = slotOf(packageId, rel1, { state: 'enabled' });
    const updateOk = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'update',
        packageId,
        items: [current],
        approvedReleases: [rel1, rel2],
      }),
      releaseId: rel2.releaseId,
      backupId,
      backupReceiptSha256: receipt,
    });
    expect(updateOk.ok).toBe(true);
    if (updateOk.ok) {
      expect(updateOk.nextSlot).toMatchObject({
        releaseId: rel2.releaseId,
        state: 'enabled',
        predecessorReleaseId: rel1.releaseId,
        predecessorEnabled: true,
        predecessorBackupId: backupId,
        predecessorReceiptSha256: receipt,
      });
    }
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'update',
          packageId,
          items: [current],
          approvedReleases: [rel1, rel2],
        }),
        releaseId: rel2.releaseId,
      }),
    ).toEqual({ ok: false, reasons: ['BACKUP_REQUIRED'] });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'update',
          packageId,
          items: [current],
          approvedReleases: [rel1, rel2],
        }),
        releaseId: rel1.releaseId,
        backupId,
        backupReceiptSha256: receipt,
      }),
    ).toEqual({ ok: false, reasons: ['RELEASE_UNCHANGED'] });
    const removeOk = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'remove',
        packageId,
        items: [current],
        approvedReleases: [rel1],
      }),
      backupId,
      backupReceiptSha256: receipt,
    });
    expect(removeOk.ok).toBe(true);
    if (removeOk.ok) {
      expect(removeOk.nextSlot).toMatchObject({
        state: 'removed',
        predecessorReleaseId: rel1.releaseId,
        predecessorEnabled: true,
      });
      const rollbackOk = evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'rollback',
          packageId,
          items: [removeOk.nextSlot],
          approvedReleases: [rel1],
        }),
        releaseId: rel1.releaseId,
        backupId,
      });
      expect(rollbackOk.ok).toBe(true);
      if (rollbackOk.ok) {
        expect(rollbackOk.nextSlot).toMatchObject({
          releaseId: rel1.releaseId,
          state: 'enabled',
          predecessorReleaseId: null,
          predecessorBackupId: null,
        });
      }
      expect(
        evaluateExtensionTransition({
          ...baseInput({
            serverId,
            action: 'rollback',
            packageId,
            items: [removeOk.nextSlot],
            approvedReleases: [rel1],
          }),
          releaseId: rel1.releaseId,
          backupId: uuid(),
        }),
      ).toEqual({ ok: false, reasons: ['BACKUP_MISMATCH'] });
      expect(
        evaluateExtensionTransition({
          ...baseInput({
            serverId,
            action: 'rollback',
            packageId,
            items: [removeOk.nextSlot],
            approvedReleases: [rel1],
          }),
        }),
      ).toEqual({ ok: false, reasons: ['BACKUP_REQUIRED'] });
    }
    const enableBackupRefused = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'enable',
        packageId: rel1.packageId,
        items: [slotOf(packageId, rel1, { state: 'disabled' })],
        approvedReleases: [rel1],
      }),
      backupId: uuid(),
    });
    expect(enableBackupRefused).toEqual({ ok: false, reasons: ['INVALID_INPUT'] });
    const slotCapItems = Array.from({ length: 24 }, () => {
      const item = slotFor(uuid(), uuid());
      return item;
    });
    const extraPackageId = uuid();
    const extraRelease = releaseFor(extraPackageId, {
      serverIds: [serverId],
      loaderIds: ['extra'],
    });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          packageId: extraPackageId,
          items: slotCapItems,
          approvedReleases: [extraRelease],
        }),
        releaseId: extraRelease.releaseId,
      }),
    ).toEqual({ ok: false, reasons: ['SLOT_CAP'] });
  });
  it('lets reduction disable/remove a delisted enabled release while refusing activation', () => {
    const serverId = uuid();
    const packageId = uuid();
    const outgoing = releaseFor(packageId, { serverIds: [serverId], loaderIds: ['pkg'] });
    const enabledB = slotOf(packageId, outgoing, { state: 'enabled' });
    const backupId = uuid();
    const receipt = sha();

    const disable = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'disable',
        packageId,
        items: [enabledB],
        approvedReleases: [],
      }),
    });
    expect(disable.ok).toBe(true);
    if (disable.ok) {
      expect(disable.nextSlot).toMatchObject({
        state: 'disabled',
        digest: enabledB.digest,
        sizeBytes: enabledB.sizeBytes,
      });
    }
    const remove = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'remove',
        packageId,
        items: [enabledB],
        approvedReleases: [],
      }),
      backupId,
      backupReceiptSha256: receipt,
    });
    expect(remove.ok).toBe(true);
    if (remove.ok) {
      expect(remove.nextSlot.state).toBe('removed');
      expect(remove.nextSlot.digest).toBe(enabledB.digest);
    }

    // Reduction stays possible while another delisted enabled item remains.
    const otherPkg = uuid();
    const otherRelease = releaseFor(otherPkg, { serverIds: [serverId], loaderIds: ['other'] });
    const otherEnabled = slotOf(otherPkg, otherRelease, { state: 'enabled' });
    const reduce = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'disable',
        packageId,
        items: [enabledB, otherEnabled],
        approvedReleases: [],
      }),
    });
    expect(reduce.ok).toBe(true);
    if (reduce.ok) {
      expect(reduce.proposedEnabled).toEqual([
        { packageId: otherPkg, releaseId: otherRelease.releaseId },
      ]);
    }

    // Reverse-dependency checks stay: an approved enabled dependent blocks
    // disabling its delisted dependency.
    const dependentPkg = uuid();
    const dependent = releaseFor(dependentPkg, {
      serverIds: [serverId],
      loaderIds: ['dependent'],
      requires: [outgoing.releaseId],
    });
    const reverseBreak = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'disable',
        packageId,
        items: [enabledB, slotOf(dependentPkg, dependent, { state: 'enabled' })],
        approvedReleases: [dependent],
      }),
    });
    expect(reverseBreak).toEqual({ ok: false, reasons: ['DEPENDENCY_UNSATISFIED'] });

    // Rollback to approved A works while the outgoing enabled B is delisted.
    const releaseA = releaseFor(packageId, {
      serverIds: [serverId],
      loaderIds: ['pkg'],
      version: '0.9.0',
    });
    const releaseB = releaseFor(packageId, { serverIds: [serverId], loaderIds: ['pkg'] });
    const predecessorSlot = slotOf(packageId, releaseB, {
      state: 'enabled',
      predecessorReleaseId: releaseA.releaseId,
      predecessorEnabled: true,
      predecessorBackupId: backupId,
      predecessorReceiptSha256: receipt,
      protectedUntilBoot: true,
    });
    const rollback = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'rollback',
        packageId,
        items: [predecessorSlot],
        approvedReleases: [releaseA],
      }),
      releaseId: releaseA.releaseId,
      backupId,
    });
    expect(rollback.ok).toBe(true);
    if (rollback.ok) {
      expect(rollback.nextSlot).toMatchObject({
        releaseId: releaseA.releaseId,
        state: 'enabled',
        digest: releaseA.sha256,
        sizeBytes: releaseA.bytes,
        predecessorReleaseId: null,
      });
    }
    // Rollback to a non-approved predecessor still refuses.
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'rollback',
          packageId,
          items: [predecessorSlot],
          approvedReleases: [],
        }),
        releaseId: releaseA.releaseId,
        backupId,
      }),
    ).toEqual({ ok: false, reasons: ['RELEASE_NOT_APPROVED'] });

    // Introducing or activating a non-approved release still refuses.
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'enable',
          packageId,
          items: [enabledB],
          approvedReleases: [],
        }),
      }),
    ).toEqual({ ok: false, reasons: ['ACTION_NOT_APPLICABLE'] });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'enable',
          packageId,
          items: [slotOf(packageId, outgoing, { state: 'disabled' })],
          approvedReleases: [],
        }),
      }),
    ).toEqual({ ok: false, reasons: ['APPROVAL_REQUIRED'] });
    expect(
      evaluateExtensionTransition({
        ...baseInput({
          serverId,
          action: 'install',
          packageId: uuid(),
          items: [],
          approvedReleases: [],
        }),
        releaseId: uuid(),
      }),
    ).toEqual({ ok: false, reasons: ['RELEASE_NOT_APPROVED'] });
  });
});

describe('Gate B operation state and request hash', () => {
  it('enforces the bounded operation state machine', () => {
    expect(evaluateExtensionOperationTransition('ADMITTED', 'STAGED').ok).toBe(true);
    expect(evaluateExtensionOperationTransition('STAGED', 'PUBLISH_INTENT').ok).toBe(true);
    expect(evaluateExtensionOperationTransition('PUBLISH_INTENT', 'RUNNING').ok).toBe(true);
    expect(evaluateExtensionOperationTransition('RUNNING', 'SUCCEEDED').ok).toBe(true);
    expect(evaluateExtensionOperationTransition('AMBIGUOUS', 'RESOLVED').ok).toBe(true);
    expect(evaluateExtensionOperationTransition('ADMITTED', 'PUBLISH_INTENT')).toEqual({
      ok: false,
      reason: 'INVALID_TRANSITION',
    });
    expect(evaluateExtensionOperationTransition('SUCCEEDED', 'FAILED')).toEqual({
      ok: false,
      reason: 'TERMINAL_STATE',
    });
    expect(evaluateExtensionOperationTransition('RESOLVED', 'AMBIGUOUS')).toEqual({
      ok: false,
      reason: 'TERMINAL_STATE',
    });
    expect(evaluateExtensionOperationTransition('admitted', 'STAGED')).toEqual({
      ok: false,
      reason: 'INVALID_STATE',
    });
  });

  it('hashes canonical intents and rejects changed scope', () => {
    const base = {
      serverId: uuid(),
      actorId: uuid(),
      idempotencyKey: uuid(),
      action: 'install',
      packageId: uuid(),
      releaseId: uuid(),
      confirm: true as const,
      inventoryRevision: sha(),
    };
    const hash = hashExtensionOperationIntent(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(hashExtensionOperationIntent({ ...base })).toBe(hash);
    expect(hashExtensionOperationIntent({ ...base, inventoryRevision: sha() })).not.toBe(hash);
    expect(hashExtensionOperationIntent({ ...base, actorId: uuid() })).not.toBe(hash);
    expect(
      hashExtensionOperationIntent({
        ...base,
        action: 'update',
        backupId: uuid(),
      }),
    ).not.toBe(hash);
    expect(hashExtensionOperationIntent({ ...base, releaseId: undefined })).toBeNull();
    expect(
      hashExtensionOperationIntent({ ...base, action: 'enable', releaseId: undefined }),
    ).not.toBeNull();
    expect(
      hashExtensionOperationIntent({
        ...base,
        action: 'enable',
        releaseId: undefined,
        backupId: uuid(),
      }),
    ).toBeNull();
    expect(
      hashExtensionOperationIntent({
        ...base,
        action: 'rollback',
        releaseId: uuid(),
        backupId: uuid(),
      }),
    ).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      hashExtensionOperationIntent({
        ...base,
        action: 'rollback',
        releaseId: undefined,
        backupId: uuid(),
      }),
    ).toBeNull();
    expect(
      hashExtensionOperationIntent({
        ...base,
        action: 'rollback',
        releaseId: uuid(),
        backupId: undefined,
      }),
    ).toBeNull();
    expect(
      hashExtensionOperationIntent({
        ...base,
        action: 'update',
        backupId: undefined,
      }),
    ).toBeNull();
    expect(
      hashExtensionOperationIntent({
        ...base,
        action: 'rollback',
        releaseId: undefined,
      }),
    ).toBeNull();
  });
});

describe('Gate B intake, journal and prestart preflight', () => {
  it('seals approved bytes exclusively and verifies reuse', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ext-intake-'));
    try {
      const source = path.join(root, 'source.jar');
      const destination = path.join(root, 'store.jar');
      const data = Buffer.from('bounded-artifact-bytes');
      const approval = { bytes: data.length, sha256: sha() };
      await fs.writeFile(source, data, { mode: 0o644 });
      await fs.chmod(source, 0o644);
      const goodApproval = {
        bytes: data.length,
        sha256: crypto.createHash('sha256').update(data).digest('hex'),
      };
      expect(await verifySealedExtensionArtifact(source, approval)).toEqual({
        ok: false,
        reason: 'SOURCE_HASH_MISMATCH',
      });
      const sealed = await sealExtensionIntakeArtifact(source, destination, goodApproval);
      expect(sealed.ok).toBe(true);
      if (sealed.ok) {
        expect(sealed.receipt.bytes).toBe(data.length);
        expect(sealed.receipt.sha256).toBe(goodApproval.sha256);
        expect(sealed.receipt.inode).toMatch(/^[0-9]+$/u);
      }
      const stat = await fs.stat(destination);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(await verifySealedExtensionArtifact(destination, goodApproval)).toMatchObject({
        ok: true,
      });
      expect(await sealExtensionIntakeArtifact(source, destination, goodApproval)).toEqual({
        ok: false,
        reason: 'DESTINATION_EXISTS',
      });
      expect(
        await sealExtensionIntakeArtifact(source, path.join(root, 'wrong-size.jar'), {
          ...goodApproval,
          bytes: data.length + 1,
        }),
      ).toEqual({ ok: false, reason: 'SOURCE_SIZE_MISMATCH' });
      const link = path.join(root, 'link.jar');
      await fs.symlink(source, link);
      const symlinkResult = await sealExtensionIntakeArtifact(
        link,
        path.join(root, 'from-link.jar'),
        goodApproval,
      );
      expect(symlinkResult.ok).toBe(false);
      const badApproval = await sealExtensionIntakeArtifact(
        source,
        path.join(root, 'bad-approval.jar'),
        { ...goodApproval, bytes: 0 },
      );
      expect(badApproval).toEqual({ ok: false, reason: 'INVALID_APPROVAL' });
      await fs.writeFile(destination, Buffer.from('tampered-bytes'), { mode: 0o600 });
      await fs.chmod(destination, 0o600);
      expect(await verifySealedExtensionArtifact(destination, goodApproval)).toMatchObject({
        ok: false,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('round-trips sealed v1 journals and refuses tampered or oversized files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ext-journal-'));
    try {
      const packageId = uuid();
      const journal = createSealedJournal({
        serverId: uuid(),
        enrollmentId: uuid(),
        operationId: uuid(),
        phase: 'STAGED',
        orientation: {
          expected: {
            leaf: `mp-${packageId}.jar`,
            inode: '1',
            device: '2',
            bytes: 1024,
            sha256: sha(),
          },
          actual: null,
        },
        sealed: false,
      });
      const text = JSON.stringify(journal);
      expect(parseExtensionJournal(text)).toMatchObject({ ok: true });
      expect(parseExtensionJournal('{not-json')).toEqual({
        ok: false,
        reason: 'JOURNAL_PARSE',
      });
      const tampered = JSON.stringify({ ...journal, phase: 'SUCCEEDED' });
      expect(parseExtensionJournal(tampered)).toEqual({ ok: false, reason: 'JOURNAL_SEAL' });
      expect(parseExtensionJournal(JSON.stringify({ ...journal, version: 2 }))).toEqual({
        ok: false,
        reason: 'JOURNAL_SCHEMA',
      });
      const journalPath = path.join(root, 'journal.json');
      expect(await writeExtensionJournalExclusive(journalPath, journal)).toEqual({ ok: true });
      expect(await writeExtensionJournalExclusive(journalPath, journal)).toEqual({
        ok: false,
        reason: 'DESTINATION_WRITE',
      });
      expect(await readExtensionJournalBounded(journalPath)).toEqual({ ok: true, journal });
      const oversizePath = path.join(root, 'oversize.json');
      await fs.writeFile(oversizePath, 'x'.repeat(4_097), { mode: 0o600 });
      await fs.chmod(oversizePath, 0o600);
      expect((await readExtensionJournalBounded(oversizePath)).ok).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('evaluates the stopped-tree prestart layout against expected digests and governance', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ext-prestart-'));
    try {
      const packageId = uuid();
      const releaseId = uuid();
      const bytes = Buffer.from('plugin-bytes');
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      const leaf = `mp-${packageId}.jar`;
      await fs.writeFile(path.join(root, leaf), bytes, { mode: 0o644 });
      await fs.chmod(path.join(root, leaf), 0o644);
      const scan = await scanStoppedExtensionLoaderTree(root);
      expect(scan.directoryAvailable).toBe(true);
      expect(scan.overflow).toBe(false);
      expect(scan.entries).toHaveLength(1);
      const expected = [{ packageId, releaseId, digest, approved: true }];
      const context: ExtensionPrestartContext = {
        custody: 'ok',
        hold: false,
        targetMatches: true,
        catalog: 'stable',
        scratchPresent: false,
      };
      expect(evaluateExtensionPrestart({ context, expected, scan })).toEqual({ ok: true });
      const refuse = (
        overrides: Partial<ExtensionPrestartContext> = {},
        expectedOverride = expected,
      ) =>
        evaluateExtensionPrestart({
          context: { ...context, ...overrides },
          expected: expectedOverride,
          scan,
        });
      expect(refuse({ hold: true })).toMatchObject({ ok: false });
      expect(refuse({ custody: 'mismatch' })).toMatchObject({ ok: false });
      expect(refuse({ custody: 'unavailable' })).toMatchObject({ ok: false });
      expect(refuse({ scratchPresent: true })).toMatchObject({ ok: false });
      expect(refuse({ catalog: 'drifted' })).toMatchObject({ ok: false });
      expect(refuse({ catalog: 'unavailable' })).toMatchObject({ ok: false });
      expect(refuse({ targetMatches: false })).toMatchObject({ ok: false });
      expect(refuse({}, [{ ...expected[0], approved: false }])).toMatchObject({ ok: false });
      await fs.rm(path.join(root, leaf));
      const missingScan = await scanStoppedExtensionLoaderTree(root);
      expect(evaluateExtensionPrestart({ context, expected, scan: missingScan })).toMatchObject({
        ok: false,
      });
      const unexpectedLeaf = `mp-${uuid()}.jar`;
      await fs.writeFile(path.join(root, leaf), bytes, { mode: 0o644 });
      await fs.chmod(path.join(root, leaf), 0o644);
      await fs.writeFile(path.join(root, unexpectedLeaf), bytes, { mode: 0o644 });
      await fs.chmod(path.join(root, unexpectedLeaf), 0o644);
      const unexpectedScan = await scanStoppedExtensionLoaderTree(root);
      expect(evaluateExtensionPrestart({ context, expected, scan: unexpectedScan })).toMatchObject({
        ok: false,
      });
      await fs.rm(path.join(root, unexpectedLeaf));
      await fs.chmod(path.join(root, leaf), 0o755);
      const execScan = await scanStoppedExtensionLoaderTree(root);
      expect(evaluateExtensionPrestart({ context, expected, scan: execScan })).toMatchObject({
        ok: false,
      });
      await fs.chmod(path.join(root, leaf), 0o644);
      await fs.rm(path.join(root, leaf));
      await fs.symlink(path.join(root, 'missing-target'), path.join(root, leaf));
      const linkScan = await scanStoppedExtensionLoaderTree(root);
      expect(linkScan.entries[0]?.type).toBe('symlink');
      expect(evaluateExtensionPrestart({ context, expected, scan: linkScan })).toMatchObject({
        ok: false,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('Gate B predecessor protection and checkpoint inheritance', () => {
  it('protects predecessor checkpoints until verified boot and lets rollback consume them', () => {
    const serverId = uuid();
    const packageId = uuid();
    const currentRelease = releaseFor(packageId, { serverIds: [serverId] });
    const nextRelease = releaseFor(packageId, { serverIds: [serverId] });
    const backupId = uuid();
    const receipt = sha();
    const protectedSlot = slotFor(packageId, currentRelease.releaseId, {
      state: 'disabled',
      predecessorReleaseId: currentRelease.releaseId,
      predecessorEnabled: false,
      predecessorBackupId: backupId,
      predecessorReceiptSha256: receipt,
      protectedUntilBoot: true,
    });
    for (const action of ['update', 'remove'] as const) {
      const mutableInput = {
        ...baseInput({
          serverId,
          action,
          packageId,
          items: [protectedSlot],
          approvedReleases: [currentRelease, nextRelease],
        }),
        backupId,
        backupReceiptSha256: sha(),
      };
      if (action === 'update') {
        Object.assign(mutableInput, { releaseId: nextRelease.releaseId });
      }
      const input: ExtensionTransitionInput = mutableInput;
      expect(evaluateExtensionTransition(input)).toEqual({
        ok: false,
        reasons: ['PREDECESSOR_PROTECTED'],
      });
    }
    const updateOk = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'update',
        packageId,
        items: [slotOf(packageId, currentRelease)],
        approvedReleases: [currentRelease, nextRelease],
      }),
      releaseId: nextRelease.releaseId,
      backupId,
      backupReceiptSha256: receipt,
    });
    expect(updateOk.ok).toBe(true);
    if (updateOk.ok) {
      expect(updateOk.nextSlot).toMatchObject({
        predecessorReleaseId: currentRelease.releaseId,
        predecessorBackupId: backupId,
        predecessorReceiptSha256: receipt,
        protectedUntilBoot: true,
      });
    }
    // Rollback is the explicit exception: it consumes the protected checkpoint.
    const rollback = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'rollback',
        packageId,
        items: [protectedSlot],
        approvedReleases: [currentRelease, nextRelease],
      }),
      releaseId: currentRelease.releaseId,
      backupId,
    });
    expect(rollback.ok).toBe(true);
    if (rollback.ok) {
      expect(rollback.nextSlot).toMatchObject({
        releaseId: currentRelease.releaseId,
        predecessorReleaseId: null,
        protectedUntilBoot: false,
      });
    }
    // enable/disable inherit the protection flag unchanged.
    const enabledSlot = slotOf(packageId, currentRelease, {
      state: 'enabled',
      protectedUntilBoot: true,
    });
    const disable = evaluateExtensionTransition({
      ...baseInput({
        serverId,
        action: 'disable',
        packageId,
        items: [enabledSlot],
        approvedReleases: [currentRelease],
      }),
    });
    expect(disable.ok).toBe(true);
    if (disable.ok) expect(disable.nextSlot.protectedUntilBoot).toBe(true);
  });
});
