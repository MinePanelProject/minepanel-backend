/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { inflateRawSync } from 'node:zlib';
import { isSupportedExtensionProfile } from './extensions.profiles';
import {
  EXTENSIONS_MAX_DESCRIPTOR_BYTES,
  EXTENSIONS_MAX_ENTRY_BYTES,
  EXTENSIONS_MAX_EXPANDED_BYTES,
  EXTENSIONS_MAX_JAR_BYTES,
  EXTENSIONS_MAX_ZIP_ENTRIES,
} from './extensions.resources';
import type { ExtensionProfilePin, ExtensionProfileProvider } from './extensions-control';
import { parseExtensionStrictJson } from './extensions-strict-json';

const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/u;
const LOADER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
const FABRIC_ID_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/u;
const JAVA_CLASS_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/u;
const API_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?$/u;

/** Inspection limits shared with the networkless helper inspector (design §2/§4). */
export const EXTENSIONS_ARTIFACT_LIMITS = Object.freeze({
  maxJarBytes: EXTENSIONS_MAX_JAR_BYTES,
  maxExpandedBytes: EXTENSIONS_MAX_EXPANDED_BYTES,
  maxEntryBytes: EXTENSIONS_MAX_ENTRY_BYTES,
  maxZipEntries: EXTENSIONS_MAX_ZIP_ENTRIES,
  maxDescriptorBytes: EXTENSIONS_MAX_DESCRIPTOR_BYTES,
  maxNameBytes: 255,
  maxYamlKeyLength: 64,
  eocdMinBytes: 22,
  eocdCommentMaxBytes: 0xffff,
  centralHeaderBytes: 46,
  localHeaderBytes: 30,
});

/** Entry names are ASCII-only in both the panel library and the helper inspector. */
const MAX_ENTRY_NAME_BYTES = EXTENSIONS_ARTIFACT_LIMITS.maxNameBytes;
const MAX_YAML_KEY_LENGTH = EXTENSIONS_ARTIFACT_LIMITS.maxYamlKeyLength;
const EOCD_MIN_BYTES = EXTENSIONS_ARTIFACT_LIMITS.eocdMinBytes;
const EOCD_COMMENT_MAX_BYTES = EXTENSIONS_ARTIFACT_LIMITS.eocdCommentMaxBytes;
const CENTRAL_HEADER_BYTES = EXTENSIONS_ARTIFACT_LIMITS.centralHeaderBytes;
const LOCAL_HEADER_BYTES = EXTENSIONS_ARTIFACT_LIMITS.localHeaderBytes;
const DESCRIPTOR_ENTRY_NAMES: ReadonlySet<string> = new Set(['plugin.yml', 'fabric.mod.json']);
const MANIFEST_ENTRY_NAME = 'META-INF/MANIFEST.MF';
const NESTED_ARCHIVE_SUFFIXES = ['.jar', '.zip'] as const;
const hasControlCharacter = (text: string): boolean => {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
};

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_FILE_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_DEFLATE_OPTION = 0x0002;
const FLAG_DEFLATE_OPTION_MAX = 0x0004;
const FLAG_UTF8 = 0x0800;
const LOCAL_ALLOWED_FLAGS = FLAG_DEFLATE_OPTION | FLAG_DEFLATE_OPTION_MAX | FLAG_UTF8;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_DIRECTORY_MODE = 0o040000;
const UNIX_REGULAR_MODE = 0o100000;
const UNIX_MODE_MASK = 0o170000;

export type ExtensionArtifactRejection =
  | 'ARTIFACT_TOO_LARGE'
  | 'ARTIFACT_EMPTY'
  | 'ZIP_EOCD_INVALID'
  | 'ZIP64_UNSUPPORTED'
  | 'ZIP_MULTIDISK'
  | 'ZIP_ENTRY_CAP'
  | 'ZIP_TRUNCATED'
  | 'ZIP_SIGNATURE_INVALID'
  | 'ZIP_ENCRYPTED'
  | 'ZIP_COMPRESSION_UNSUPPORTED'
  | 'ZIP_NAME_INVALID'
  | 'ZIP_DUPLICATE_NAME'
  | 'ZIP_CASE_COLLISION'
  | 'ZIP_PATH_CONFLICT'
  | 'ZIP_UNSAFE_MODE'
  | 'ZIP_SPECIAL_FILE'
  | 'ZIP_CRC_MISMATCH'
  | 'ZIP_SIZE_MISMATCH'
  | 'ZIP_INFLATE_BUDGET'
  | 'ZIP_ENTRY_TOO_LARGE'
  | 'ZIP_NESTED_ARCHIVE'
  | 'DESCRIPTOR_MISSING'
  | 'DESCRIPTOR_DUPLICATE'
  | 'DESCRIPTOR_TOO_LARGE'
  | 'DESCRIPTOR_INVALID_UTF8'
  | 'DESCRIPTOR_INVALID'
  | 'DESCRIPTOR_UNSUPPORTED'
  | 'DESCRIPTOR_MISMATCH'
  | 'ARTIFACT_PROFILE_MISMATCH'
  | 'ARTIFACT_ID_MISMATCH'
  | 'ARTIFACT_VERSION_MISMATCH'
  | 'ARTIFACT_DEPENDENCY_MISMATCH'
  | 'ARTIFACT_CONFLICT_MISMATCH';

export interface ExtensionArtifactDescriptor {
  readonly kind: 'paper_plugin_yml' | 'fabric_mod_json';
  readonly profile: ExtensionProfileProvider;
  readonly loaderIds: readonly string[];
  readonly version: string;
  readonly requires: readonly string[];
  readonly conflicts: readonly string[];
  readonly entryClass: string;
}

/**
 * Approval/catalog metadata the inspected descriptor must agree with (design
 * §2: "Check descriptor kind/IDs, required and incompatible dependencies
 * against the approval"). `requires`/`conflicts` carry the loader-native IDs
 * provided/conflicted by the approved release pins.
 */
export interface ExtensionArtifactApproval {
  readonly profile: ExtensionProfilePin;
  readonly version: string;
  readonly loaderIds: readonly string[];
  readonly requires: readonly string[];
  readonly conflicts: readonly string[];
}

export type ExtensionArtifactApprovalResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ExtensionArtifactRejection };

export type ExtensionArtifactInspection =
  | {
      readonly ok: true;
      readonly descriptor: ExtensionArtifactDescriptor;
      readonly zipEntries: number;
      readonly expandedBytes: number;
    }
  | { readonly ok: false; readonly reason: ExtensionArtifactRejection };

type YamlValue = string | readonly YamlValue[] | YamlMap;
type YamlMap = ReadonlyMap<string, YamlValue>;

class InspectFailure extends Error {
  constructor(readonly reason: ExtensionArtifactRejection) {
    super(reason);
  }
}

const fail = (reason: ExtensionArtifactRejection): never => {
  throw new InspectFailure(reason);
};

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

interface CentralEntry {
  readonly name: string;
  readonly nameBytes: Buffer;
  readonly flags: number;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly externalAttributes: number;
  readonly localHeaderOffset: number;
}

/**
 * Entry names are ASCII-only (0x20..0x7e): NUL, control, DEL and non-ASCII
 * bytes are refused so no Unicode normalization/case-fold ambiguity can hide a
 * duplicate or a path separator lookalike. Matches the helper inspector.
 */
const decodeEntryName = (nameBytes: Buffer): string => {
  if (nameBytes.length === 0 || nameBytes.length > MAX_ENTRY_NAME_BYTES) {
    fail('ZIP_NAME_INVALID');
  }
  if (nameBytes.some((byte) => byte < 0x20 || byte > 0x7e)) fail('ZIP_NAME_INVALID');
  const name = nameBytes.toString('latin1');
  if (name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    fail('ZIP_NAME_INVALID');
  }
  if (/^[A-Za-z]:/u.test(name)) fail('ZIP_NAME_INVALID');
  const segments = name.split('/');
  for (const segment of segments) {
    if (segment === '..' || segment === '.') fail('ZIP_NAME_INVALID');
    if (segment.length === 0 && segment !== segments[segments.length - 1]) fail('ZIP_NAME_INVALID');
  }
  return name;
};

const isDirectoryName = (name: string): boolean => name.endsWith('/');

const validateEntryModes = (entry: CentralEntry): 'file' | 'directory' => {
  const upperMode = (entry.externalAttributes >>> 16) & 0xffff;
  const fileType = upperMode & UNIX_MODE_MASK;
  const permissions = upperMode & 0o7777;
  const directory = isDirectoryName(entry.name);
  if (fileType === UNIX_SYMLINK_MODE) return fail('ZIP_SPECIAL_FILE');
  if (fileType !== 0 && fileType !== UNIX_REGULAR_MODE && fileType !== UNIX_DIRECTORY_MODE) {
    fail('ZIP_SPECIAL_FILE');
  }
  if (directory) {
    if (fileType !== 0 && fileType !== UNIX_DIRECTORY_MODE) fail('ZIP_PATH_CONFLICT');
    if ((permissions & 0o7022) !== 0) fail('ZIP_UNSAFE_MODE');
    if (entry.uncompressedSize !== 0 || entry.compressedSize !== 0) fail('ZIP_PATH_CONFLICT');
    return 'directory';
  }
  if (fileType === UNIX_DIRECTORY_MODE) fail('ZIP_PATH_CONFLICT');
  if ((permissions & 0o7022) !== 0 || (permissions & 0o111) !== 0) fail('ZIP_UNSAFE_MODE');
  return 'file';
};

const parseCentralDirectory = (buffer: Buffer): readonly CentralEntry[] => {
  if (buffer.length < EOCD_MIN_BYTES) return fail('ZIP_EOCD_INVALID');
  const minimumEocdOffset = Math.max(0, buffer.length - EOCD_MIN_BYTES - EOCD_COMMENT_MAX_BYTES);
  let eocdOffset = -1;
  for (let offset = buffer.length - EOCD_MIN_BYTES; offset >= minimumEocdOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) return fail('ZIP_EOCD_INVALID');
  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    fail('ZIP_MULTIDISK');
  }
  if (totalEntries === MAX_UINT16 || centralSize === MAX_UINT32 || centralOffset === MAX_UINT32) {
    fail('ZIP64_UNSUPPORTED');
  }
  if (totalEntries > EXTENSIONS_MAX_ZIP_ENTRIES) fail('ZIP_ENTRY_CAP');
  if (centralOffset + centralSize > eocdOffset || centralOffset + centralSize > buffer.length) {
    fail('ZIP_TRUNCATED');
  }
  const commentLength = buffer.readUInt16LE(eocdOffset + 20);
  if (eocdOffset + EOCD_MIN_BYTES + commentLength !== buffer.length) fail('ZIP_EOCD_INVALID');
  const entries: CentralEntry[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + CENTRAL_HEADER_BYTES > buffer.length || cursor >= centralOffset + centralSize) {
      fail('ZIP_TRUNCATED');
    }
    if (buffer.readUInt32LE(cursor) === ZIP64_END_OF_CENTRAL_DIRECTORY) fail('ZIP64_UNSUPPORTED');
    if (buffer.readUInt32LE(cursor) !== CENTRAL_FILE_HEADER) fail('ZIP_SIGNATURE_INVALID');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const nameStart = cursor + CENTRAL_HEADER_BYTES;
    const entryEnd = nameStart + nameLength + extraLength + commentLength;
    if (entryEnd > buffer.length || entryEnd > centralOffset + centralSize) {
      fail('ZIP_TRUNCATED');
    }
    if ((flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) !== 0) fail('ZIP_ENCRYPTED');
    if (method !== 0 && method !== 8) fail('ZIP_COMPRESSION_UNSUPPORTED');
    if (
      compressedSize === MAX_UINT32 ||
      uncompressedSize === MAX_UINT32 ||
      localHeaderOffset === MAX_UINT32
    ) {
      fail('ZIP64_UNSUPPORTED');
    }
    if (localHeaderOffset + LOCAL_HEADER_BYTES > buffer.length) fail('ZIP_TRUNCATED');
    const nameBytes = buffer.subarray(nameStart, nameStart + nameLength);
    const name = decodeEntryName(nameBytes);
    entries.push({
      name,
      nameBytes,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      externalAttributes,
      localHeaderOffset,
    });
    cursor = entryEnd;
  }
  if (cursor !== centralOffset + centralSize) fail('ZIP_TRUNCATED');
  return entries;
};

const validateNameSet = (entries: readonly CentralEntry[]): void => {
  const exact = new Set<string>();
  const folded = new Set<string>();
  const files = new Set<string>();
  const directories = new Set<string>();
  for (const entry of entries) {
    if (exact.has(entry.name)) fail('ZIP_DUPLICATE_NAME');
    exact.add(entry.name);
    const key = entry.name.normalize('NFKC').toLowerCase();
    if (folded.has(key)) fail('ZIP_CASE_COLLISION');
    folded.add(key);
    const lowered = entry.name.toLowerCase();
    if (NESTED_ARCHIVE_SUFFIXES.some((suffix) => lowered.endsWith(suffix))) {
      fail('ZIP_NESTED_ARCHIVE');
    }
    if (isDirectoryName(entry.name)) directories.add(entry.name);
    else files.add(entry.name);
  }
  for (const file of files) {
    if (directories.has(`${file}/`)) fail('ZIP_PATH_CONFLICT');
    const segments = file.split('/');
    let prefix = '';
    for (let index = 0; index < segments.length - 1; index += 1) {
      prefix += `${segments[index] ?? ''}/`;
      if (files.has(prefix.slice(0, -1))) fail('ZIP_PATH_CONFLICT');
      if (!directories.has(prefix) && index < segments.length - 2) {
        // Missing intermediate directories are legal in ZIP archives; only
        // explicit file/directory conflicts are rejected above.
      }
    }
  }
  for (const directory of directories) {
    if (files.has(directory.slice(0, -1))) fail('ZIP_PATH_CONFLICT');
  }
};

interface ExtractedEntries {
  readonly descriptors: Map<string, Buffer>;
  readonly expandedBytes: number;
}

const extractValidateEntries = (
  buffer: Buffer,
  entries: readonly CentralEntry[],
): ExtractedEntries => {
  const descriptors = new Map<string, Buffer>();
  let expandedBytes = 0;
  let descriptorPresence = 0;
  const seenLocalOffsets = new Set<number>();
  for (const entry of entries) {
    const kind = validateEntryModes(entry);
    if (seenLocalOffsets.has(entry.localHeaderOffset)) fail('ZIP_PATH_CONFLICT');
    seenLocalOffsets.add(entry.localHeaderOffset);
    const local = entry.localHeaderOffset;
    if (buffer.readUInt32LE(local) !== LOCAL_FILE_HEADER) fail('ZIP_SIGNATURE_INVALID');
    const localFlags = buffer.readUInt16LE(local + 6);
    const localMethod = buffer.readUInt16LE(local + 8);
    const localCrc = buffer.readUInt32LE(local + 14);
    const localCompressedSize = buffer.readUInt32LE(local + 18);
    const localUncompressedSize = buffer.readUInt32LE(local + 22);
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtraLength = buffer.readUInt16LE(local + 28);
    if (localMethod !== entry.method) fail('ZIP_SIGNATURE_INVALID');
    if ((localFlags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) !== 0) fail('ZIP_ENCRYPTED');
    if (localFlags !== (localFlags & (entry.flags | LOCAL_ALLOWED_FLAGS))) {
      fail('ZIP_SIGNATURE_INVALID');
    }
    const localNameStart = local + LOCAL_HEADER_BYTES;
    const dataStart = localNameStart + localNameLength + localExtraLength;
    if (dataStart > buffer.length) fail('ZIP_TRUNCATED');
    const localName = buffer.subarray(localNameStart, localNameStart + localNameLength);
    if (!localName.equals(entry.nameBytes)) fail('ZIP_SIGNATURE_INVALID');
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buffer.length) fail('ZIP_TRUNCATED');
    if ((entry.flags & FLAG_DATA_DESCRIPTOR) === 0) {
      if (
        localCrc !== entry.crc ||
        localCompressedSize !== entry.compressedSize ||
        localUncompressedSize !== entry.uncompressedSize
      ) {
        fail('ZIP_SIZE_MISMATCH');
      }
    } else if (localCrc !== 0 || localCompressedSize !== 0 || localUncompressedSize !== 0) {
      fail('ZIP_SIZE_MISMATCH');
    }
    if (kind === 'directory') continue;
    if (entry.uncompressedSize > EXTENSIONS_MAX_ENTRY_BYTES) fail('ZIP_ENTRY_TOO_LARGE');
    if (expandedBytes + entry.uncompressedSize > EXTENSIONS_MAX_EXPANDED_BYTES) {
      fail('ZIP_INFLATE_BUDGET');
    }
    const compressed = buffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (entry.method === 0) {
      if (compressed.length !== entry.uncompressedSize) fail('ZIP_SIZE_MISMATCH');
      content = Buffer.from(compressed);
    } else {
      try {
        content = inflateRawSync(compressed, {
          maxOutputLength: Math.min(EXTENSIONS_MAX_ENTRY_BYTES, entry.uncompressedSize + 1),
        });
      } catch {
        return fail('ZIP_INFLATE_BUDGET');
      }
    }
    if (content.length !== entry.uncompressedSize) fail('ZIP_SIZE_MISMATCH');
    if (crc32(content) !== entry.crc) fail('ZIP_CRC_MISMATCH');
    expandedBytes += content.length;
    const isDescriptorEntry = DESCRIPTOR_ENTRY_NAMES.has(entry.name);
    if (isDescriptorEntry || entry.name === MANIFEST_ENTRY_NAME) {
      if (isDescriptorEntry) descriptorPresence += 1;
      if (descriptors.has(entry.name)) fail('DESCRIPTOR_DUPLICATE');
      if (content.length > EXTENSIONS_MAX_DESCRIPTOR_BYTES) fail('DESCRIPTOR_TOO_LARGE');
      descriptors.set(entry.name, content);
    }
  }
  if (descriptorPresence > 2) fail('DESCRIPTOR_DUPLICATE');
  return { descriptors, expandedBytes };
};

class StrictYamlParser {
  private readonly lines: Array<{ indent: number; text: string; line: number }>;
  private cursor = 0;

  constructor(text: string) {
    if (text.length > EXTENSIONS_MAX_DESCRIPTOR_BYTES) fail('DESCRIPTOR_TOO_LARGE');
    if (hasControlCharacter(text) || text.includes('\t')) fail('DESCRIPTOR_INVALID');
    if (text.includes('\r')) fail('DESCRIPTOR_INVALID');
    if (text.startsWith('---') || text.includes('\n---') || text.includes('\n...')) {
      fail('DESCRIPTOR_UNSUPPORTED');
    }
    const lines: Array<{ indent: number; text: string; line: number }> = [];
    const rawLines = text.split('\n');
    for (let lineNumber = 0; lineNumber < rawLines.length; lineNumber += 1) {
      const raw = rawLines[lineNumber] ?? '';
      let indent = 0;
      while (raw[indent] === ' ') indent += 1;
      const trimmed = raw.slice(indent);
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('%')) fail('DESCRIPTOR_UNSUPPORTED');
      if (/^[&*!]|^<<?\s*:/u.test(trimmed) || trimmed.startsWith('- ')) {
        if (trimmed.startsWith('&') || trimmed.startsWith('*') || trimmed.startsWith('!')) {
          fail('DESCRIPTOR_UNSUPPORTED');
        }
        if (trimmed === '<<') fail('DESCRIPTOR_UNSUPPORTED');
      }
      lines.push({ indent, text: trimmed, line: lineNumber + 1 });
    }
    if (lines.length === 0) fail('DESCRIPTOR_INVALID');
    this.lines = lines;
  }

  parse(): YamlMap {
    const value = this.parseBlock(this.lines[0]?.indent ?? 0);
    if (this.cursor !== this.lines.length) return fail('DESCRIPTOR_INVALID');
    if (!(value instanceof Map)) return fail('DESCRIPTOR_INVALID');
    // SAFETY: parseMapping only constructs Map<string, YamlValue> instances.
    return value as YamlMap;
  }

  private parseBlock(indent: number): YamlValue {
    const current = this.lines[this.cursor];
    if (current === undefined || current.indent < indent) fail('DESCRIPTOR_INVALID');
    if (current.indent !== indent) fail('DESCRIPTOR_INVALID');
    if (current.text.startsWith('- ')) return this.parseSequence(indent);
    return this.parseMapping(indent);
  }

  private parseSequence(indent: number): readonly YamlValue[] {
    const values: YamlValue[] = [];
    while (this.cursor < this.lines.length) {
      const line = this.lines[this.cursor];
      if (line === undefined || line.indent < indent) break;
      if (line.indent > indent) fail('DESCRIPTOR_INVALID');
      if (!line.text.startsWith('- ')) break;
      const remainder = line.text.slice(2).trim();
      if (remainder.length === 0) fail('DESCRIPTOR_INVALID');
      if (remainder.startsWith('[')) {
        values.push(this.parseFlowSequence(remainder));
        this.cursor += 1;
        continue;
      }
      if (remainder.includes(': ')) fail('DESCRIPTOR_UNSUPPORTED');
      values.push(this.parseScalar(remainder));
      this.cursor += 1;
    }
    return values;
  }

  private parseMapping(indent: number): YamlMap {
    const map = new Map<string, YamlValue>();
    while (this.cursor < this.lines.length) {
      const line = this.lines[this.cursor];
      if (line === undefined || line.indent < indent) break;
      if (line.indent > indent) fail('DESCRIPTOR_INVALID');
      if (line.text.startsWith('- ')) break;
      if (line.text.startsWith('? ')) fail('DESCRIPTOR_UNSUPPORTED');
      const separator = this.findMappingSeparator(line.text);
      if (separator < 0) fail('DESCRIPTOR_INVALID');
      const key = line.text.slice(0, separator).trim();
      if (key.length === 0 || key.length > MAX_YAML_KEY_LENGTH) fail('DESCRIPTOR_INVALID');
      if (!/^[A-Za-z0-9_.-]+$/u.test(key)) fail('DESCRIPTOR_INVALID');
      if (key.startsWith('&') || key.startsWith('*') || key.startsWith('!')) {
        fail('DESCRIPTOR_UNSUPPORTED');
      }
      if (map.has(key)) fail('DESCRIPTOR_INVALID');
      const remainder = line.text.slice(separator + 1).trim();
      this.cursor += 1;
      if (remainder.length === 0) {
        const next = this.lines[this.cursor];
        if (next === undefined || next.indent <= indent) fail('DESCRIPTOR_INVALID');
        map.set(key, this.parseBlock(next.indent));
      } else if (remainder.startsWith('[')) {
        map.set(key, this.parseFlowSequence(remainder));
      } else if (remainder.startsWith('{')) {
        fail('DESCRIPTOR_UNSUPPORTED');
      } else if (remainder.startsWith('|') || remainder.startsWith('>')) {
        fail('DESCRIPTOR_UNSUPPORTED');
      } else if (/^[&*!]/u.test(remainder)) {
        fail('DESCRIPTOR_UNSUPPORTED');
      } else {
        map.set(key, this.parseScalar(remainder));
      }
    }
    return map;
  }

  private findMappingSeparator(text: string): number {
    let quote: string | null = null;
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index] ?? '';
      if (quote !== null) {
        if (character === quote) quote = null;
        continue;
      }
      if (character === "'" || character === '"') {
        quote = character;
        continue;
      }
      if (character === '#') {
        if (index === 0 || text[index - 1] === ' ') return -1;
      }
      if (character === ':' && (index + 1 === text.length || text[index + 1] === ' ')) {
        return index;
      }
    }
    return -1;
  }

  private parseFlowSequence(text: string): readonly YamlValue[] {
    const inner = text.endsWith(']') ? text.slice(1, -1).trim() : fail('DESCRIPTOR_INVALID');
    if (inner.length === 0) return [];
    const values: YamlValue[] = [];
    for (const part of inner.split(',')) {
      const token = part.trim();
      if (token.length === 0) fail('DESCRIPTOR_INVALID');
      if (token.startsWith('[') || token.startsWith('{') || /^[&*!]/u.test(token)) {
        fail('DESCRIPTOR_UNSUPPORTED');
      }
      values.push(this.parseScalar(token));
    }
    return values;
  }

  private parseScalar(raw: string): string {
    const value = raw.trim();
    if (value.length === 0) fail('DESCRIPTOR_INVALID');
    if (value.startsWith("'")) {
      if (!value.endsWith("'") || value.length < 2) fail('DESCRIPTOR_INVALID');
      const inner = value.slice(1, -1);
      if (inner.includes("'")) fail('DESCRIPTOR_INVALID');
      return inner;
    }
    if (value.startsWith('"')) {
      if (!value.endsWith('"') || value.length < 2) fail('DESCRIPTOR_INVALID');
      const inner = value.slice(1, -1);
      if (inner.includes('"') || inner.includes('\\')) fail('DESCRIPTOR_UNSUPPORTED');
      return inner;
    }
    const comment = value.indexOf(' #');
    const withoutComment = comment >= 0 ? value.slice(0, comment).trimEnd() : value;
    if (withoutComment.length === 0) fail('DESCRIPTOR_INVALID');
    if (/^[&*!%@`]/u.test(withoutComment)) fail('DESCRIPTOR_UNSUPPORTED');
    return withoutComment;
  }
}

const mapKeys = (map: YamlMap): readonly string[] => [...map.keys()].sort();

const hasOnlyKeys = (map: YamlMap, allowed: readonly string[]): boolean =>
  mapKeys(map).every((key) => allowed.includes(key));

const stringValue = (map: YamlMap, key: string): string => {
  const value = map.get(key);
  return typeof value === 'string' ? value : fail('DESCRIPTOR_INVALID');
};

const stringList = (map: YamlMap, key: string): readonly string[] => {
  const value = map.get(key);
  if (value === undefined) return [];
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return fail('DESCRIPTOR_INVALID');
  const result: string[] = [];
  for (const item of value) {
    result.push(typeof item === 'string' ? item : fail('DESCRIPTOR_INVALID'));
  }
  return result;
};

const parsePaperPluginYml = (
  text: string,
  profile: ExtensionProfilePin,
): ExtensionArtifactDescriptor => {
  const parsed = new StrictYamlParser(text).parse();
  for (const key of ['libraries', 'boot', 'download', 'repositories']) {
    if (parsed.has(key)) fail('DESCRIPTOR_UNSUPPORTED');
  }
  const allowedKeys = [
    'name',
    'version',
    'main',
    'api-version',
    'depend',
    'softdepend',
    'loadbefore',
    'provides',
    'description',
    'author',
    'authors',
    'website',
    'prefix',
    'commands',
    'permissions',
    'folia-supported',
    'default-permission',
  ];
  if (!hasOnlyKeys(parsed, allowedKeys)) fail('DESCRIPTOR_UNSUPPORTED');
  const name = stringValue(parsed, 'name');
  const version = stringValue(parsed, 'version');
  const main = stringValue(parsed, 'main');
  if (!LOADER_ID_PATTERN.test(name)) fail('DESCRIPTOR_INVALID');
  if (!VERSION_PATTERN.test(version)) fail('DESCRIPTOR_INVALID');
  if (!JAVA_CLASS_PATTERN.test(main)) fail('DESCRIPTOR_INVALID');
  const apiVersion = parsed.get('api-version');
  if (apiVersion !== undefined) {
    if (typeof apiVersion !== 'string' || !API_VERSION_PATTERN.test(apiVersion)) {
      fail('DESCRIPTOR_INVALID');
    }
    const minecraft = profile.minecraftVersion;
    if (minecraft !== apiVersion && !minecraft.startsWith(`${apiVersion}.`)) {
      fail('DESCRIPTOR_MISMATCH');
    }
  }
  const depends = stringList(parsed, 'depend');
  const provides = stringList(parsed, 'provides');
  for (const id of [...depends, ...provides]) {
    if (!LOADER_ID_PATTERN.test(id)) fail('DESCRIPTOR_INVALID');
  }
  const loaderIds = [name, ...provides];
  if (new Set(loaderIds.map((id) => id.toLowerCase())).size !== loaderIds.length) {
    fail('DESCRIPTOR_INVALID');
  }
  const requires = depends.filter((id) => id.toLowerCase() !== name.toLowerCase());
  return {
    kind: 'paper_plugin_yml',
    profile: 'paper',
    loaderIds,
    version,
    requires,
    conflicts: [],
    entryClass: main,
  };
};

const fabricClassList = (value: unknown): readonly string[] => {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    return value.map((entry) => (typeof entry === 'string' ? entry : fail('DESCRIPTOR_INVALID')));
  }
  return fail('DESCRIPTOR_INVALID');
};

interface FabricModJsonRecord {
  readonly schemaVersion?: unknown;
  readonly id?: unknown;
  readonly version?: unknown;
  readonly environment?: unknown;
  readonly entrypoints?: unknown;
  readonly depends?: unknown;
  readonly breaks?: unknown;
  readonly provides?: unknown;
  readonly jars?: unknown;
}

const parseFabricModJson = (
  text: string,
  profile: ExtensionProfilePin,
): ExtensionArtifactDescriptor => {
  let parsed: unknown;
  try {
    parsed = parseExtensionStrictJson(text);
  } catch {
    return fail('DESCRIPTOR_INVALID');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    fail('DESCRIPTOR_INVALID');
  }
  // SAFETY: parsed is a strict bounded JSON object; the allowlist below only
  // reads known keys and every field is validated before use.
  const record = parsed as FabricModJsonRecord;
  const allowedKeys = [
    'schemaVersion',
    'id',
    'version',
    'name',
    'description',
    'environment',
    'entrypoints',
    'depends',
    'breaks',
    'recommends',
    'suggests',
    'provides',
    'mixins',
    'accessWidener',
    'icon',
    'contact',
    'license',
    'authors',
    'contributors',
    'custom',
  ];
  if (Object.keys(record).some((key) => !allowedKeys.includes(key))) {
    fail('DESCRIPTOR_UNSUPPORTED');
  }
  if (record.jars !== undefined) fail('DESCRIPTOR_UNSUPPORTED');
  if (record.schemaVersion !== 1) fail('DESCRIPTOR_INVALID');
  const modId =
    typeof record.id === 'string' && FABRIC_ID_PATTERN.test(record.id)
      ? record.id
      : fail('DESCRIPTOR_INVALID');
  const modVersion =
    typeof record.version === 'string' && VERSION_PATTERN.test(record.version)
      ? record.version
      : fail('DESCRIPTOR_INVALID');
  if (record.environment !== undefined) {
    const environment =
      typeof record.environment === 'string' ? record.environment : fail('DESCRIPTOR_INVALID');
    if (environment !== '*' && environment !== 'server') {
      fail('DESCRIPTOR_UNSUPPORTED');
    }
  }
  const entrypoints = record.entrypoints;
  if (typeof entrypoints !== 'object' || entrypoints === null || Array.isArray(entrypoints)) {
    fail('DESCRIPTOR_INVALID');
  }
  // SAFETY: entrypoints was checked to be a non-array plain JSON object.
  const entryMap = entrypoints as { readonly server?: unknown; readonly main?: unknown };
  const serverEntries = entryMap.server ?? entryMap.main;
  if (serverEntries === undefined) fail('DESCRIPTOR_INVALID');
  const classes = fabricClassList(serverEntries);
  if (classes.length === 0 || classes.some((value) => !JAVA_CLASS_PATTERN.test(value))) {
    fail('DESCRIPTOR_INVALID');
  }
  const dependencyIds = (value: unknown): readonly string[] => {
    if (value === undefined) return [];
    if (Array.isArray(value)) {
      return value.map((entry) => {
        if (typeof entry !== 'string' || !FABRIC_ID_PATTERN.test(entry)) {
          return fail('DESCRIPTOR_INVALID');
        }
        return entry;
      });
    }
    if (typeof value === 'object' && value !== null) {
      return Object.keys(value);
    }
    return fail('DESCRIPTOR_INVALID');
  };
  const depends = dependencyIds(record.depends).filter(
    (id) => !['minecraft', 'java', 'fabricloader', 'fabric'].includes(id),
  );
  const breaks = dependencyIds(record.breaks);
  const baseIds = ['minecraft', 'java', 'fabricloader', 'fabric'];
  for (const id of [...depends, ...breaks]) {
    if (baseIds.includes(id) || !FABRIC_ID_PATTERN.test(id)) fail('DESCRIPTOR_INVALID');
  }
  const loaderIds = [modId];
  const provides = record.provides;
  if (provides !== undefined) {
    if (Array.isArray(provides)) {
      for (const item of provides) {
        const id = typeof item === 'string' ? item : fail('DESCRIPTOR_INVALID');
        if (!FABRIC_ID_PATTERN.test(id)) fail('DESCRIPTOR_INVALID');
        loaderIds.push(id);
      }
    } else if (typeof provides === 'object' && provides !== null) {
      for (const item of Object.keys(provides)) {
        if (!FABRIC_ID_PATTERN.test(item)) fail('DESCRIPTOR_INVALID');
        loaderIds.push(item);
      }
    } else {
      fail('DESCRIPTOR_INVALID');
    }
  }
  if (new Set(loaderIds).size !== loaderIds.length) fail('DESCRIPTOR_INVALID');
  const minecraft = profile.minecraftVersion;
  const entryClass = classes[0] ?? fail('DESCRIPTOR_INVALID');
  void minecraft;
  return {
    kind: 'fabric_mod_json',
    profile: 'fabric',
    loaderIds,
    version: modVersion,
    requires: depends,
    conflicts: breaks,
    entryClass,
  };
};

const foldedIdSet = (ids: readonly string[]): Set<string> =>
  new Set(ids.map((id) => id.toLowerCase()));

const isFoldedIdList = (ids: readonly string[], pattern: RegExp): boolean =>
  ids.every((id) => pattern.test(id)) && foldedIdSet(ids).size === ids.length;

const namedProfileMatches = (
  profile: ExtensionProfilePin,
  provider: ExtensionProfileProvider,
): boolean => profile.provider === provider && isSupportedExtensionProfile(profile);

/**
 * Descriptor/approval cross-check (design §2 dependency policy). The approval
 * carries the loader-native IDs it provides, the loader-native IDs supplied by
 * its exact pinned dependencies (`requires`) and the IDs its explicit
 * conflicts name (`conflicts`). Every mismatch is a refusal; nothing falls
 * back to another profile, package or version.
 */
export const verifyExtensionArtifactApproval = (
  descriptor: ExtensionArtifactDescriptor,
  approval: ExtensionArtifactApproval,
): ExtensionArtifactApprovalResult => {
  if (!namedProfileMatches(approval.profile, descriptor.profile)) {
    return { ok: false, reason: 'ARTIFACT_PROFILE_MISMATCH' };
  }
  if (
    !VERSION_PATTERN.test(approval.version) ||
    !isFoldedIdList(approval.loaderIds, LOADER_ID_PATTERN) ||
    !isFoldedIdList(approval.requires, LOADER_ID_PATTERN) ||
    !isFoldedIdList(approval.conflicts, LOADER_ID_PATTERN)
  ) {
    return { ok: false, reason: 'ARTIFACT_ID_MISMATCH' };
  }
  if (descriptor.version !== approval.version) {
    return { ok: false, reason: 'ARTIFACT_VERSION_MISMATCH' };
  }
  const descriptorIds = foldedIdSet(descriptor.loaderIds);
  const approvalIds = foldedIdSet(approval.loaderIds);
  if (
    descriptorIds.size !== approvalIds.size ||
    [...descriptorIds].some((id) => !approvalIds.has(id))
  ) {
    return { ok: false, reason: 'ARTIFACT_ID_MISMATCH' };
  }
  const approvalRequires = foldedIdSet(approval.requires);
  const approvalConflicts = foldedIdSet(approval.conflicts);
  const descriptorRequires = foldedIdSet(descriptor.requires);
  const descriptorConflicts = foldedIdSet(descriptor.conflicts);
  for (const id of descriptorRequires) {
    if (!approvalRequires.has(id)) return { ok: false, reason: 'ARTIFACT_DEPENDENCY_MISMATCH' };
    if (approvalConflicts.has(id)) return { ok: false, reason: 'ARTIFACT_CONFLICT_MISMATCH' };
  }
  for (const id of descriptorConflicts) {
    if (!approvalConflicts.has(id)) return { ok: false, reason: 'ARTIFACT_CONFLICT_MISMATCH' };
  }
  for (const id of approvalConflicts) {
    if (approvalIds.has(id)) return { ok: false, reason: 'ARTIFACT_CONFLICT_MISMATCH' };
  }
  return { ok: true };
};

export const inspectExtensionArtifact = (
  input: Buffer,
  profile: ExtensionProfilePin,
): ExtensionArtifactInspection => {
  try {
    if (!Buffer.isBuffer(input)) return { ok: false, reason: 'ARTIFACT_EMPTY' };
    if (input.length === 0) return { ok: false, reason: 'ARTIFACT_EMPTY' };
    if (input.length > EXTENSIONS_MAX_JAR_BYTES) {
      return { ok: false, reason: 'ARTIFACT_TOO_LARGE' };
    }
    const entries = parseCentralDirectory(input);
    validateNameSet(entries);
    const extracted = extractValidateEntries(input, entries);
    const descriptorName = profile.provider === 'paper' ? 'plugin.yml' : 'fabric.mod.json';
    const descriptorBytes = extracted.descriptors.get(descriptorName);
    if (descriptorBytes === undefined) return { ok: false, reason: 'DESCRIPTOR_MISSING' };
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(descriptorBytes);
    } catch {
      return { ok: false, reason: 'DESCRIPTOR_INVALID_UTF8' };
    }
    if (hasControlCharacter(text) && profile.provider === 'paper') {
      return { ok: false, reason: 'DESCRIPTOR_INVALID' };
    }
    const descriptor =
      profile.provider === 'paper'
        ? parsePaperPluginYml(text, profile)
        : parseFabricModJson(text, profile);
    return {
      ok: true,
      descriptor,
      zipEntries: entries.length,
      expandedBytes: extracted.expandedBytes,
    };
  } catch (error) {
    if (error instanceof InspectFailure) return { ok: false, reason: error.reason };
    return { ok: false, reason: 'DESCRIPTOR_INVALID' };
  }
};
