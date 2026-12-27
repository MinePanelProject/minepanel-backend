/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import { deflateRawSync } from 'node:zlib';
import { SUPPORTED_EXTENSION_PROFILES } from './extensions.profiles';
import { inspectExtensionArtifact, verifyExtensionArtifactApproval } from './extensions-artifact';

const PAPER = SUPPORTED_EXTENSION_PROFILES.paper;
const FABRIC = SUPPORTED_EXTENSION_PROFILES.fabric;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Buffer): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

type ZipEntryInput = {
  readonly name: string | Buffer;
  readonly data: Buffer | string;
  readonly method?: 0 | 8;
  readonly mode?: number;
  readonly flags?: number;
  readonly crcOverride?: number;
  readonly declaredSize?: number;
};

const makeZip = (inputs: readonly ZipEntryInput[]): Buffer => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const input of inputs) {
    const nameBytes = Buffer.isBuffer(input.name) ? input.name : Buffer.from(input.name, 'utf8');
    const data = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data, 'utf8');
    const method = input.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = input.crcOverride ?? crc32(data);
    const declaredSize = input.declaredSize ?? data.length;
    const flags = input.flags ?? 0;
    const mode = input.mode ?? 0o100644;
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(declaredSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    locals.push(local, compressed);
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(declaredSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(((mode & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(inputs.length, 8);
  eocd.writeUInt16LE(inputs.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
};

const PLUGIN_YML = `name: ExamplePlugin
version: 1.0.0
main: com.example.ExamplePlugin
api-version: '1.21'
depend: [BasePlugin]
softdepend:
  - SoftPlugin
`;
const FABRIC_MOD = JSON.stringify({
  schemaVersion: 1,
  id: 'examplemod',
  version: '1.1.0',
  environment: 'server',
  entrypoints: { main: ['com.example.ExampleMod'] },
  depends: { fabricloader: '>=0.20.0', minecraft: '1.21.1', basemod: '1.0.0' },
  breaks: { badmod: '*' },
});

const paperZip = (pluginYml = PLUGIN_YML): Buffer =>
  makeZip([
    { name: 'plugin.yml', data: pluginYml },
    {
      name: 'com/example/ExamplePlugin.class',
      data: Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
      method: 8,
    },
  ]);

const fabricZip = (modJson = FABRIC_MOD): Buffer =>
  makeZip([
    { name: 'fabric.mod.json', data: modJson },
    { name: 'com/example/ExampleMod.class', data: Buffer.from([0xca, 0xfe]), method: 8 },
  ]);

describe('extensions artifact inspection', () => {
  it('accepts valid Paper plugin.yml and Fabric fabric.mod.json archives', () => {
    const paper = inspectExtensionArtifact(paperZip(), PAPER);
    expect(paper.ok).toBe(true);
    if (paper.ok) {
      expect(paper.descriptor).toMatchObject({
        kind: 'paper_plugin_yml',
        version: '1.0.0',
        loaderIds: ['ExamplePlugin'],
        requires: ['BasePlugin'],
        conflicts: [],
        entryClass: 'com.example.ExamplePlugin',
      });
      expect(paper.zipEntries).toBe(2);
      expect(paper.expandedBytes).toBeGreaterThan(0);
    }
    const fabric = inspectExtensionArtifact(fabricZip(), FABRIC);
    expect(fabric.ok).toBe(true);
    if (fabric.ok) {
      expect(fabric.descriptor).toMatchObject({
        kind: 'fabric_mod_json',
        loaderIds: ['examplemod'],
        version: '1.1.0',
        requires: ['basemod'],
        conflicts: ['badmod'],
        entryClass: 'com.example.ExampleMod',
      });
    }
  });

  it('rejects archive structure, caps and hostile entries', () => {
    expect(inspectExtensionArtifact(Buffer.alloc(0), PAPER)).toEqual({
      ok: false,
      reason: 'ARTIFACT_EMPTY',
    });
    expect(inspectExtensionArtifact(paperZip().subarray(0, 10), PAPER)).toEqual({
      ok: false,
      reason: 'ZIP_EOCD_INVALID',
    });
    expect(
      inspectExtensionArtifact(makeZip([{ name: '../escape.txt', data: 'x' }]), PAPER),
    ).toEqual({ ok: false, reason: 'ZIP_NAME_INVALID' });
    expect(
      inspectExtensionArtifact(makeZip([{ name: '/absolute.txt', data: 'x' }]), PAPER),
    ).toEqual({ ok: false, reason: 'ZIP_NAME_INVALID' });
    expect(
      inspectExtensionArtifact(makeZip([{ name: 'dir\\file.txt', data: 'x' }]), PAPER),
    ).toEqual({ ok: false, reason: 'ZIP_NAME_INVALID' });
    expect(
      inspectExtensionArtifact(makeZip([{ name: 'nul\u0000name', data: 'x' }]), PAPER),
    ).toEqual({ ok: false, reason: 'ZIP_NAME_INVALID' });
    expect(
      inspectExtensionArtifact(
        makeZip([{ name: 'plugin.yml', data: PLUGIN_YML, flags: 0x0001 }]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_ENCRYPTED' });
    expect(
      inspectExtensionArtifact(
        makeZip([{ name: 'plugin.yml', data: PLUGIN_YML, method: 8, flags: 0x0001 }]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_ENCRYPTED' });
    expect(
      inspectExtensionArtifact(
        makeZip([{ name: 'plugin.yml', data: PLUGIN_YML, crcOverride: 0 }]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_CRC_MISMATCH' });
    expect(
      inspectExtensionArtifact(
        makeZip([{ name: 'plugin.yml', data: PLUGIN_YML, mode: 0o120777 }]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_SPECIAL_FILE' });
    expect(
      inspectExtensionArtifact(
        makeZip([{ name: 'plugin.yml', data: PLUGIN_YML, mode: 0o100755 }]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_UNSAFE_MODE' });
    expect(
      inspectExtensionArtifact(
        makeZip([
          { name: 'plugin.yml', data: PLUGIN_YML },
          { name: 'plugin.yml', data: PLUGIN_YML },
        ]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_DUPLICATE_NAME' });
    expect(
      inspectExtensionArtifact(
        makeZip([
          { name: 'plugin.yml', data: PLUGIN_YML },
          { name: 'Plugin.yml', data: PLUGIN_YML },
        ]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_CASE_COLLISION' });
    expect(
      inspectExtensionArtifact(
        makeZip([
          { name: 'plugin.yml', data: PLUGIN_YML },
          { name: 'nested/lib.jar', data: 'x' },
        ]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_NESTED_ARCHIVE' });
    expect(
      inspectExtensionArtifact(
        makeZip([{ name: 'plugin.yml', data: PLUGIN_YML, declaredSize: 65 * 1024 * 1024 }]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_ENTRY_TOO_LARGE' });
    const hugeDescriptor = Buffer.alloc(64 * 1024 + 1, 0x61);
    expect(
      inspectExtensionArtifact(makeZip([{ name: 'plugin.yml', data: hugeDescriptor }]), PAPER),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_TOO_LARGE' });
  });

  it('rejects missing, invalid and unsupported descriptors', () => {
    expect(
      inspectExtensionArtifact(makeZip([{ name: 'com/example/Main.class', data: 'x' }]), PAPER),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_MISSING' });
    expect(
      inspectExtensionArtifact(
        makeZip([{ name: 'plugin.yml', data: Buffer.from([0xff, 0xfe, 0xfd]) }]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_INVALID_UTF8' });
    expect(
      inspectExtensionArtifact(paperZip('name: !Custom example\nversion: 1.0\nmain: a.B\n'), PAPER),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_UNSUPPORTED' });
    expect(
      inspectExtensionArtifact(paperZip('name: &anchor example\nversion: 1.0\nmain: a.B\n'), PAPER),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_UNSUPPORTED' });
    expect(
      inspectExtensionArtifact(paperZip('name: *alias\nversion: 1.0\nmain: a.B\n'), PAPER),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_UNSUPPORTED' });
    expect(
      inspectExtensionArtifact(
        paperZip('name: Example\nname: Duplicate\nversion: 1.0\nmain: a.B\n'),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_INVALID' });
    expect(
      inspectExtensionArtifact(
        paperZip('name: Example\nversion: 1.0\nmain: a.B\n\tapi-version: 1.21\n'),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_INVALID' });
    expect(
      inspectExtensionArtifact(
        paperZip('name: Example\nversion: 1.0\nmain: a.B\nlibraries: [g:a:1]\n'),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_UNSUPPORTED' });
    expect(
      inspectExtensionArtifact(
        paperZip("name: Example\nversion: 1.0\nmain: a.B\napi-version: '1.20'\n"),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_MISMATCH' });
    expect(
      inspectExtensionArtifact(
        paperZip('name: Example\nversion: 1.0\nmain: a.B\nunknown-key: x\n'),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_UNSUPPORTED' });
    expect(
      inspectExtensionArtifact(
        fabricZip(JSON.stringify({ schemaVersion: 1, id: 'examplemod', version: '1.0.0' })),
        FABRIC,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_INVALID' });
    expect(
      inspectExtensionArtifact(
        fabricZip(
          JSON.stringify({
            schemaVersion: 1,
            id: 'examplemod',
            version: '1.0.0',
            entrypoints: { main: ['a.B'] },
            jars: [{ file: 'nested.jar' }],
          }),
        ),
        FABRIC,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_UNSUPPORTED' });
    expect(
      inspectExtensionArtifact(
        fabricZip(
          JSON.stringify({
            schemaVersion: 1,
            id: 'examplemod',
            version: '1.0.0',
            environment: 'client',
            entrypoints: { main: ['a.B'] },
          }),
        ),
        FABRIC,
      ),
    ).toEqual({ ok: false, reason: 'DESCRIPTOR_UNSUPPORTED' });
  });

  it('refuses non-ASCII names, file/directory conflicts and duplicate JSON keys', () => {
    const utf8Name = makeZip([
      { name: Buffer.from('caf\u00e9.txt', 'utf8'), data: 'x' },
      { name: 'plugin.yml', data: PLUGIN_YML },
    ]);
    expect(inspectExtensionArtifact(utf8Name, PAPER)).toEqual({
      ok: false,
      reason: 'ZIP_NAME_INVALID',
    });
    expect(
      inspectExtensionArtifact(
        makeZip([
          { name: 'plugin.yml', data: PLUGIN_YML },
          { name: 'plugin.yml/inner', data: 'x' },
        ]),
        PAPER,
      ),
    ).toEqual({ ok: false, reason: 'ZIP_PATH_CONFLICT' });
    const duplicateKeys =
      '{"schemaVersion":1,"id":"examplemod","id":"other","version":"1.0.0","entrypoints":{"main":["a.B"]}}';
    expect(inspectExtensionArtifact(fabricZip(duplicateKeys), FABRIC)).toEqual({
      ok: false,
      reason: 'DESCRIPTOR_INVALID',
    });
  });

  it('validates descriptors against approval/catalog metadata', () => {
    const paper = inspectExtensionArtifact(paperZip(), PAPER);
    const fabric = inspectExtensionArtifact(fabricZip(), FABRIC);
    if (!paper.ok || !fabric.ok) throw new Error('fixture inspection failed');
    const paperApproval = {
      profile: PAPER,
      version: '1.0.0',
      loaderIds: ['ExamplePlugin'],
      requires: ['BasePlugin'],
      conflicts: [],
    };
    expect(verifyExtensionArtifactApproval(paper.descriptor, paperApproval)).toEqual({ ok: true });
    expect(
      verifyExtensionArtifactApproval(paper.descriptor, { ...paperApproval, profile: FABRIC }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_PROFILE_MISMATCH' });
    expect(
      verifyExtensionArtifactApproval(paper.descriptor, { ...paperApproval, version: '1.0.1' }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_VERSION_MISMATCH' });
    expect(
      verifyExtensionArtifactApproval(paper.descriptor, {
        ...paperApproval,
        loaderIds: ['OtherPlugin'],
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_ID_MISMATCH' });
    expect(
      verifyExtensionArtifactApproval(paper.descriptor, { ...paperApproval, requires: [] }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_DEPENDENCY_MISMATCH' });
    expect(
      verifyExtensionArtifactApproval(paper.descriptor, {
        ...paperApproval,
        conflicts: ['ExamplePlugin'],
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_CONFLICT_MISMATCH' });
    expect(
      verifyExtensionArtifactApproval(paper.descriptor, {
        ...paperApproval,
        requires: ['BasePlugin'],
        conflicts: ['BasePlugin'],
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_CONFLICT_MISMATCH' });
    const fabricApproval = {
      profile: FABRIC,
      version: '1.1.0',
      loaderIds: ['examplemod'],
      requires: ['basemod'],
      conflicts: ['badmod'],
    };
    expect(verifyExtensionArtifactApproval(fabric.descriptor, fabricApproval)).toEqual({
      ok: true,
    });
    expect(
      verifyExtensionArtifactApproval(fabric.descriptor, { ...fabricApproval, conflicts: [] }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_CONFLICT_MISMATCH' });
    expect(
      verifyExtensionArtifactApproval(fabric.descriptor, {
        ...fabricApproval,
        loaderIds: ['examplemod', 'ExampleMod'],
      }),
    ).toEqual({ ok: false, reason: 'ARTIFACT_ID_MISMATCH' });
  });
});
