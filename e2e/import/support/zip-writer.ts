import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';

export type ZipMethod = 'store' | 'deflate';

export interface ZipEntryInput {
  /** Entry name with forward slashes. A trailing '/' makes a directory entry (no data). */
  name: string;
  /** In-memory content. Exactly one of `data` / `file` for non-directory entries. */
  data?: Uint8Array;
  /** Path of a file on disk to stream in as the entry's content (for nesting large archives). */
  file?: string;
  /** Overrides the writer's default method. */
  method?: ZipMethod;
  /**
   * General-purpose bit 3: CRC and sizes are ZERO in the local header and follow the data in a
   * data descriptor (WITH the optional 0x08074b50 signature). The central directory still has
   * the real values.
   */
  dataDescriptor?: boolean;
  /** Raw extra-field bytes written in the LOCAL header only (after any zip64 extra the writer adds). */
  localExtra?: Uint8Array;
  /** Raw extra-field bytes written in the CENTRAL header only (after any zip64 extra the writer adds). */
  centralExtra?: Uint8Array;
  /** General-purpose bit 11 (UTF-8 names). Default true. When false the name must be ASCII. */
  utf8?: boolean;
  /** DOS timestamp source. Default 2020-01-01T00:00:00 local time. */
  mtime?: Date;
}

export interface ZipWriterOptions {
  /** Default method for entries. Default 'store'. */
  method?: ZipMethod;
  /** zlib level for 'deflate'. Default 6. */
  deflateLevel?: number;
  /**
   * 'auto' (default): zip64 structures only where the format requires them (a size or offset
   * >= 0xFFFFFFFF, or more than 65535 entries). 'always': every entry carries a zip64 extra field
   * in both headers with 0xFFFFFFFF placeholders in the 32-bit fields, and the zip64 end of
   * central directory record + locator are always written.
   */
  zip64?: 'auto' | 'always';
  /** Archive comment (UTF-8 bytes) in the end-of-central-directory record. */
  comment?: string;
  /**
   * This many bytes of junk are written BEFORE the first local header (like a self-extractor
   * stub). All offsets stored in the archive are absolute file offsets, i.e. they include it.
   */
  prefixBytes?: number;
}

export interface WrittenEntry {
  name: string;
  directory: boolean;
  method: ZipMethod;
  /** Uncompressed size in bytes. */
  size: number;
  compressedSize: number;
  /** CRC-32 of the uncompressed data, unsigned. */
  crc32: number;
  /** Lowercase hex SHA-256 of the uncompressed data ('' for directories). */
  sha256: string;
  /** Absolute file offset of the local file header signature. */
  localHeaderOffset: number;
  /** Absolute file offset of the first byte of the entry's (possibly compressed) data. */
  dataOffset: number;
  zip64: boolean;
  dataDescriptor: boolean;
}

export interface WrittenArchive {
  path: string;
  /** Final file size in bytes. */
  size: number;
  entries: WrittenEntry[];
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const DATA_DESCRIPTOR_SIG = 0x08074b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const EOCD_SIG = 0x06054b50;

const ZIP64_EXTRA_ID = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const ZIP64_FILE_SIZE_THRESHOLD = 0xffff0000;
const STREAM_CHUNK_SIZE = 1024 * 1024; // 1 MiB
const CD_FLUSH_THRESHOLD = 1024 * 1024; // 1 MiB
const INLINE_DATA_THRESHOLD = 64 * 1024; // 64 KiB

const EXTERNAL_ATTR_DIR = 0x10;
const DEFAULT_MTIME = new Date(2020, 0, 1, 0, 0, 0);

interface InternalEntryRecord {
  written: WrittenEntry;
  nameBuf: Buffer;
  flags: number;
  methodCode: number;
  dosTime: number;
  dosDate: number;
  centralExtra?: Buffer;
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = date.getSeconds();

  const dosTime = (hours << 11) | (minutes << 5) | (seconds >>> 1);
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function assertAscii(name: string): void {
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) > 0x7f) {
      throw new Error(`Entry name "${name}" contains non-ASCII characters with utf8: false`);
    }
  }
}

function writeAllSync(fd: number, buf: Uint8Array, position: number): void {
  let written = 0;
  let pos = position;
  while (written < buf.byteLength) {
    const n = fs.writeSync(fd, buf, written, buf.byteLength - written, pos);
    if (n === 0) {
      throw new Error('Unexpected short write (0 bytes written)');
    }
    written += n;
    pos += n;
  }
}

function buildLocalHeader(params: {
  versionNeeded: number;
  flags: number;
  methodCode: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  nameBuf: Buffer;
  localZip64: boolean;
  dataDescriptor: boolean;
  localExtra?: Uint8Array;
}): Buffer {
  const {
    versionNeeded,
    flags,
    methodCode,
    dosTime,
    dosDate,
    crc32,
    compressedSize,
    uncompressedSize,
    nameBuf,
    localZip64,
    dataDescriptor,
    localExtra
  } = params;

  const zip64ExtraLen = localZip64 ? 20 : 0;
  const userExtraLen = localExtra ? localExtra.byteLength : 0;
  const totalExtraLen = zip64ExtraLen + userExtraLen;
  if (totalExtraLen > UINT16_MAX) {
    throw new Error(`Local extra field length ${totalExtraLen} exceeds 65535 bytes`);
  }

  const header = Buffer.allocUnsafe(30 + nameBuf.length + totalExtraLen);
  header.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
  header.writeUInt16LE(versionNeeded, 4);
  header.writeUInt16LE(flags, 6);
  header.writeUInt16LE(methodCode, 8);
  header.writeUInt16LE(dosTime, 10);
  header.writeUInt16LE(dosDate, 12);

  if (dataDescriptor) {
    header.writeUInt32LE(0, 14);
    header.writeUInt32LE(localZip64 ? UINT32_MAX : 0, 18);
    header.writeUInt32LE(localZip64 ? UINT32_MAX : 0, 22);
  } else {
    header.writeUInt32LE(crc32 >>> 0, 14);
    header.writeUInt32LE(localZip64 ? UINT32_MAX : compressedSize, 18);
    header.writeUInt32LE(localZip64 ? UINT32_MAX : uncompressedSize, 22);
  }

  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(totalExtraLen, 28);
  nameBuf.copy(header, 30);

  let extraOffset = 30 + nameBuf.length;
  if (localZip64) {
    header.writeUInt16LE(ZIP64_EXTRA_ID, extraOffset);
    header.writeUInt16LE(16, extraOffset + 2);
    header.writeBigUInt64LE(BigInt(dataDescriptor ? 0 : uncompressedSize), extraOffset + 4);
    header.writeBigUInt64LE(BigInt(dataDescriptor ? 0 : compressedSize), extraOffset + 12);
    extraOffset += 20;
  }

  if (localExtra && userExtraLen > 0) {
    header.set(localExtra, extraOffset);
  }

  return header;
}

function buildDataDescriptor(
  crc32: number,
  compressedSize: number,
  uncompressedSize: number,
  zip64: boolean
): Buffer {
  if (zip64) {
    const buf = Buffer.allocUnsafe(24);
    buf.writeUInt32LE(DATA_DESCRIPTOR_SIG, 0);
    buf.writeUInt32LE(crc32 >>> 0, 4);
    buf.writeBigUInt64LE(BigInt(compressedSize), 8);
    buf.writeBigUInt64LE(BigInt(uncompressedSize), 16);
    return buf;
  }
  const buf = Buffer.allocUnsafe(16);
  buf.writeUInt32LE(DATA_DESCRIPTOR_SIG, 0);
  buf.writeUInt32LE(crc32 >>> 0, 4);
  buf.writeUInt32LE(compressedSize, 8);
  buf.writeUInt32LE(uncompressedSize, 12);
  return buf;
}

function buildCentralHeader(record: InternalEntryRecord, zip64Always: boolean): Buffer {
  const { written, nameBuf, flags, methodCode, dosTime, dosDate, centralExtra } = record;
  const needUsize = zip64Always || written.size >= UINT32_MAX;
  const needCsize = zip64Always || written.compressedSize >= UINT32_MAX;
  const needOffset = zip64Always || written.localHeaderOffset >= UINT32_MAX;
  const hasZip64Extra = needUsize || needCsize || needOffset;

  const zip64PayloadLen = (needUsize ? 8 : 0) + (needCsize ? 8 : 0) + (needOffset ? 8 : 0);
  const zip64ExtraLen = hasZip64Extra ? 4 + zip64PayloadLen : 0;
  const userExtraLen = centralExtra ? centralExtra.byteLength : 0;
  const totalExtraLen = zip64ExtraLen + userExtraLen;
  if (totalExtraLen > UINT16_MAX) {
    throw new Error(`Central extra field length ${totalExtraLen} exceeds 65535 bytes`);
  }

  const version = written.zip64 || hasZip64Extra ? VERSION_ZIP64 : VERSION_DEFAULT;
  const header = Buffer.allocUnsafe(46 + nameBuf.length + totalExtraLen);
  header.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
  header.writeUInt16LE(version, 4); // version made by (upper byte 0 = MS-DOS/FAT)
  header.writeUInt16LE(version, 6); // version needed to extract
  header.writeUInt16LE(flags, 8);
  header.writeUInt16LE(methodCode, 10);
  header.writeUInt16LE(dosTime, 12);
  header.writeUInt16LE(dosDate, 14);
  header.writeUInt32LE(written.crc32 >>> 0, 16);
  header.writeUInt32LE(needCsize ? UINT32_MAX : written.compressedSize, 20);
  header.writeUInt32LE(needUsize ? UINT32_MAX : written.size, 24);
  header.writeUInt16LE(nameBuf.length, 28);
  header.writeUInt16LE(totalExtraLen, 30);
  header.writeUInt16LE(0, 32); // file comment length
  header.writeUInt16LE(0, 34); // disk number start
  header.writeUInt16LE(0, 36); // internal file attributes
  header.writeUInt32LE(written.directory ? EXTERNAL_ATTR_DIR : 0, 38);
  header.writeUInt32LE(needOffset ? UINT32_MAX : written.localHeaderOffset, 42);
  nameBuf.copy(header, 46);

  let extraOffset = 46 + nameBuf.length;
  if (hasZip64Extra) {
    header.writeUInt16LE(ZIP64_EXTRA_ID, extraOffset);
    header.writeUInt16LE(zip64PayloadLen, extraOffset + 2);
    extraOffset += 4;
    if (needUsize) {
      header.writeBigUInt64LE(BigInt(written.size), extraOffset);
      extraOffset += 8;
    }
    if (needCsize) {
      header.writeBigUInt64LE(BigInt(written.compressedSize), extraOffset);
      extraOffset += 8;
    }
    if (needOffset) {
      header.writeBigUInt64LE(BigInt(written.localHeaderOffset), extraOffset);
      extraOffset += 8;
    }
  }

  if (centralExtra && userExtraLen > 0) {
    centralExtra.copy(header, extraOffset);
  }

  return header;
}

const abortHandlers = new WeakMap<ZipFileWriter, () => void>();

export class ZipFileWriter {
  private readonly filePath: string;
  private readonly defaultMethod: ZipMethod;
  private readonly deflateLevel: number;
  private readonly zip64Always: boolean;
  private readonly commentBuf: Buffer;
  private readonly records: InternalEntryRecord[] = [];
  private readonly seenNames = new Set<string>();

  private fd: number | null;
  private offset = 0;
  private closed = false;
  private busy = false;

  constructor(path: string, options: ZipWriterOptions = {}) {
    const method = options.method ?? 'store';
    if (method !== 'store' && method !== 'deflate') {
      throw new Error(`Unsupported zip method: ${String(method)}`);
    }
    const zip64 = options.zip64 ?? 'auto';
    if (zip64 !== 'auto' && zip64 !== 'always') {
      throw new Error(`Unsupported zip64 mode: ${String(zip64)}`);
    }
    const deflateLevel = options.deflateLevel ?? 6;
    const commentBuf = options.comment ? Buffer.from(options.comment, 'utf8') : Buffer.alloc(0);
    if (commentBuf.length > UINT16_MAX) {
      throw new Error(`Archive comment length ${commentBuf.length} exceeds 65535 bytes`);
    }
    const prefixBytes = options.prefixBytes ?? 0;
    if (!Number.isInteger(prefixBytes) || prefixBytes < 0) {
      throw new Error(`prefixBytes must be a non-negative integer, got ${prefixBytes}`);
    }

    this.filePath = path;
    this.defaultMethod = method;
    this.deflateLevel = deflateLevel;
    this.zip64Always = zip64 === 'always';
    this.commentBuf = commentBuf;

    const fd = fs.openSync(path, 'w');
    this.fd = fd;

    abortHandlers.set(this, () => {
      if (this.fd !== null) {
        try {
          fs.closeSync(this.fd);
        } catch {
          // ignore close errors during abort
        }
        this.fd = null;
      }
      this.closed = true;
    });

    if (prefixBytes > 0) {
      try {
        // Fill with non-PK bytes ('J' = 0x4a) so no false ZIP signatures appear in the stub.
        const chunkLen = Math.min(prefixBytes, STREAM_CHUNK_SIZE);
        const stub = Buffer.alloc(chunkLen, 0x4a);
        let remaining = prefixBytes;
        while (remaining > 0) {
          const toWrite = Math.min(remaining, chunkLen);
          const slice = toWrite === chunkLen ? stub : stub.subarray(0, toWrite);
          writeAllSync(fd, slice, this.offset);
          this.offset += toWrite;
          remaining -= toWrite;
        }
      } catch (err) {
        fs.closeSync(fd);
        this.fd = null;
        this.closed = true;
        throw err;
      }
    }
  }

  async add(entry: ZipEntryInput): Promise<WrittenEntry> {
    if (this.closed || this.fd === null) {
      throw new Error('Cannot call add() after ZipFileWriter has been closed');
    }
    if (this.busy) {
      throw new Error('Concurrent add() calls are not supported; await each add()');
    }

    const name = entry.name;
    if (!name) {
      throw new Error('Entry name must not be empty');
    }
    if (this.seenNames.has(name)) {
      throw new Error(`Duplicate entry name: "${name}"`);
    }

    const utf8 = entry.utf8 ?? true;
    if (!utf8) {
      assertAscii(name);
    }
    const nameBuf = Buffer.from(name, 'utf8');
    if (nameBuf.length > UINT16_MAX) {
      throw new Error(`Entry name "${name}" byte length ${nameBuf.length} exceeds 65535 bytes`);
    }

    const directory = name.endsWith('/');
    if (directory) {
      if (entry.data !== undefined || entry.file !== undefined) {
        throw new Error(`Directory entry "${name}" must not specify data or file`);
      }
    } else {
      const hasData = entry.data !== undefined;
      const hasFile = entry.file !== undefined;
      if (!hasData && !hasFile) {
        throw new Error(`Entry "${name}" must specify either data or file`);
      }
      if (hasData && hasFile) {
        throw new Error(`Entry "${name}" must not specify both data and file`);
      }
    }

    const method: ZipMethod = directory ? 'store' : (entry.method ?? this.defaultMethod);
    if (method !== 'store' && method !== 'deflate') {
      throw new Error(`Unsupported zip method: ${String(method)}`);
    }
    const methodCode = method === 'deflate' ? METHOD_DEFLATE : METHOD_STORE;
    const dataDescriptor = Boolean(entry.dataDescriptor);
    const flags = (dataDescriptor ? FLAG_DATA_DESCRIPTOR : 0) | (utf8 ? FLAG_UTF8 : 0);
    const { dosTime, dosDate } = encodeDosDateTime(entry.mtime ?? DEFAULT_MTIME);

    this.busy = true;
    try {
      const fd = this.fd;
      const localHeaderOffset = this.offset;
      const offsetNeedsZip64 = localHeaderOffset >= UINT32_MAX;

      let written: WrittenEntry;
      if (directory) {
        written = this.writeMemoryEntry(fd, {
          name,
          nameBuf,
          directory: true,
          method,
          methodCode,
          flags,
          dosTime,
          dosDate,
          data: Buffer.alloc(0),
          dataDescriptor,
          localHeaderOffset,
          offsetNeedsZip64,
          localExtra: entry.localExtra
        });
      } else if (entry.data !== undefined) {
        written = this.writeMemoryEntry(fd, {
          name,
          nameBuf,
          directory: false,
          method,
          methodCode,
          flags,
          dosTime,
          dosDate,
          data: entry.data,
          dataDescriptor,
          localHeaderOffset,
          offsetNeedsZip64,
          localExtra: entry.localExtra
        });
      } else {
        written = await this.writeFileEntry(fd, {
          name,
          nameBuf,
          filePath: entry.file!,
          method,
          methodCode,
          flags,
          dosTime,
          dosDate,
          dataDescriptor,
          localHeaderOffset,
          offsetNeedsZip64,
          localExtra: entry.localExtra
        });
      }

      this.seenNames.add(name);
      this.records.push({
        written,
        nameBuf,
        flags,
        methodCode,
        dosTime,
        dosDate,
        centralExtra: entry.centralExtra ? Buffer.from(entry.centralExtra) : undefined
      });
      return written;
    } finally {
      this.busy = false;
    }
  }

  async close(): Promise<WrittenArchive> {
    if (this.closed || this.fd === null) {
      throw new Error('ZipFileWriter is already closed');
    }
    if (this.busy) {
      throw new Error('Cannot call close() while an add() operation is in progress');
    }

    const fd = this.fd;
    this.closed = true;
    this.fd = null;

    try {
      const cdOffset = this.offset;
      let cdSize = 0;

      // Batch central directory writes to avoid per-entry syscall overhead on large archives.
      const pendingChunks: Buffer[] = [];
      let pendingBytes = 0;
      const flushPending = () => {
        if (pendingBytes === 0) return;
        const combined =
          pendingChunks.length === 1
            ? pendingChunks[0]
            : Buffer.concat(pendingChunks, pendingBytes);
        writeAllSync(fd, combined, this.offset);
        this.offset += combined.length;
        pendingChunks.length = 0;
        pendingBytes = 0;
      };

      for (const record of this.records) {
        const cdHeader = buildCentralHeader(record, this.zip64Always);
        cdSize += cdHeader.length;
        pendingChunks.push(cdHeader);
        pendingBytes += cdHeader.length;
        if (pendingBytes >= CD_FLUSH_THRESHOLD) {
          flushPending();
        }
      }
      flushPending();

      const entryCount = this.records.length;
      const needZip64Eocd =
        this.zip64Always ||
        entryCount >= UINT16_MAX ||
        cdSize >= UINT32_MAX ||
        cdOffset >= UINT32_MAX;

      if (needZip64Eocd) {
        const zip64EocdOffset = this.offset;
        const zip64Eocd = Buffer.allocUnsafe(56);
        zip64Eocd.writeUInt32LE(ZIP64_EOCD_SIG, 0);
        zip64Eocd.writeBigUInt64LE(44n, 4); // remaining size after first 12 bytes
        zip64Eocd.writeUInt16LE(VERSION_ZIP64, 12); // version made by
        zip64Eocd.writeUInt16LE(VERSION_ZIP64, 14); // version needed to extract
        zip64Eocd.writeUInt32LE(0, 16); // disk number
        zip64Eocd.writeUInt32LE(0, 20); // disk with start of CD
        zip64Eocd.writeBigUInt64LE(BigInt(entryCount), 24);
        zip64Eocd.writeBigUInt64LE(BigInt(entryCount), 32);
        zip64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
        zip64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

        const locator = Buffer.allocUnsafe(20);
        locator.writeUInt32LE(ZIP64_EOCD_LOCATOR_SIG, 0);
        locator.writeUInt32LE(0, 4); // disk with start of zip64 EOCD
        locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
        locator.writeUInt32LE(1, 16); // total number of disks

        writeAllSync(fd, zip64Eocd, this.offset);
        this.offset += zip64Eocd.length;
        writeAllSync(fd, locator, this.offset);
        this.offset += locator.length;
      }

      const eocd = Buffer.allocUnsafe(22 + this.commentBuf.length);
      eocd.writeUInt32LE(EOCD_SIG, 0);
      eocd.writeUInt16LE(0, 4); // disk number
      eocd.writeUInt16LE(0, 6); // disk with start of CD
      const eocdCount = this.zip64Always || entryCount >= UINT16_MAX ? UINT16_MAX : entryCount;
      eocd.writeUInt16LE(eocdCount, 8);
      eocd.writeUInt16LE(eocdCount, 10);
      eocd.writeUInt32LE(this.zip64Always || cdSize >= UINT32_MAX ? UINT32_MAX : cdSize, 12);
      eocd.writeUInt32LE(this.zip64Always || cdOffset >= UINT32_MAX ? UINT32_MAX : cdOffset, 16);
      eocd.writeUInt16LE(this.commentBuf.length, 20);
      if (this.commentBuf.length > 0) {
        this.commentBuf.copy(eocd, 22);
      }

      writeAllSync(fd, eocd, this.offset);
      this.offset += eocd.length;

      return {
        path: this.filePath,
        size: this.offset,
        entries: this.records.map((r) => r.written)
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  private writeMemoryEntry(
    fd: number,
    params: {
      name: string;
      nameBuf: Buffer;
      directory: boolean;
      method: ZipMethod;
      methodCode: number;
      flags: number;
      dosTime: number;
      dosDate: number;
      data: Uint8Array;
      dataDescriptor: boolean;
      localHeaderOffset: number;
      offsetNeedsZip64: boolean;
      localExtra?: Uint8Array;
    }
  ): WrittenEntry {
    const {
      name,
      nameBuf,
      directory,
      method,
      methodCode,
      flags,
      dosTime,
      dosDate,
      data,
      dataDescriptor,
      localHeaderOffset,
      offsetNeedsZip64,
      localExtra
    } = params;

    const uncompressedSize = directory ? 0 : data.byteLength;
    const crc32 = directory ? 0 : zlib.crc32(data) >>> 0;
    const sha256 = directory ? '' : crypto.createHash('sha256').update(data).digest('hex');

    const payload: Uint8Array = directory
      ? Buffer.alloc(0)
      : method === 'deflate'
        ? zlib.deflateRawSync(data, { level: this.deflateLevel })
        : data;
    const compressedSize = payload.byteLength;

    const localZip64 =
      this.zip64Always || uncompressedSize >= UINT32_MAX || compressedSize >= UINT32_MAX;
    const entryZip64 = localZip64 || offsetNeedsZip64;
    const versionNeeded =
      localZip64 || (dataDescriptor && entryZip64) ? VERSION_ZIP64 : VERSION_DEFAULT;

    const localHeader = buildLocalHeader({
      versionNeeded,
      flags,
      methodCode,
      dosTime,
      dosDate,
      crc32,
      compressedSize,
      uncompressedSize,
      nameBuf,
      localZip64,
      dataDescriptor,
      localExtra
    });

    const dataOffset = localHeaderOffset + localHeader.length;
    const descriptor = dataDescriptor
      ? buildDataDescriptor(crc32, compressedSize, uncompressedSize, entryZip64)
      : null;

    if (compressedSize <= INLINE_DATA_THRESHOLD) {
      const totalLen = localHeader.length + compressedSize + (descriptor ? descriptor.length : 0);
      const combined = Buffer.allocUnsafe(totalLen);
      localHeader.copy(combined, 0);
      if (compressedSize > 0) {
        combined.set(payload, localHeader.length);
      }
      if (descriptor) {
        descriptor.copy(combined, localHeader.length + compressedSize);
      }
      writeAllSync(fd, combined, this.offset);
      this.offset += combined.length;
    } else {
      writeAllSync(fd, localHeader, this.offset);
      this.offset += localHeader.length;
      if (compressedSize > 0) {
        writeAllSync(fd, payload, this.offset);
        this.offset += compressedSize;
      }
      if (descriptor) {
        writeAllSync(fd, descriptor, this.offset);
        this.offset += descriptor.length;
      }
    }

    return {
      name,
      directory,
      method,
      size: uncompressedSize,
      compressedSize,
      crc32,
      sha256,
      localHeaderOffset,
      dataOffset,
      zip64: entryZip64,
      dataDescriptor
    };
  }

  private async writeFileEntry(
    fd: number,
    params: {
      name: string;
      nameBuf: Buffer;
      filePath: string;
      method: ZipMethod;
      methodCode: number;
      flags: number;
      dosTime: number;
      dosDate: number;
      dataDescriptor: boolean;
      localHeaderOffset: number;
      offsetNeedsZip64: boolean;
      localExtra?: Uint8Array;
    }
  ): Promise<WrittenEntry> {
    const {
      name,
      nameBuf,
      filePath,
      method,
      methodCode,
      flags,
      dosTime,
      dosDate,
      dataDescriptor,
      localHeaderOffset,
      offsetNeedsZip64,
      localExtra
    } = params;

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`Entry "${name}" file path "${filePath}" is not a regular file`);
    }
    const expectedSize = stat.size;
    const localZip64 = this.zip64Always || expectedSize >= ZIP64_FILE_SIZE_THRESHOLD;
    const entryZip64 = localZip64 || offsetNeedsZip64;
    const versionNeeded =
      localZip64 || (dataDescriptor && entryZip64) ? VERSION_ZIP64 : VERSION_DEFAULT;

    const localHeader = buildLocalHeader({
      versionNeeded,
      flags,
      methodCode,
      dosTime,
      dosDate,
      crc32: 0,
      compressedSize: 0,
      uncompressedSize: 0,
      nameBuf,
      localZip64,
      dataDescriptor,
      localExtra
    });

    const dataOffset = localHeaderOffset + localHeader.length;
    writeAllSync(fd, localHeader, this.offset);
    this.offset += localHeader.length;

    const hash = crypto.createHash('sha256');
    let crc = 0;
    let bytesReadTotal = 0;
    let compressedSize = 0;

    const srcFd = fs.openSync(filePath, 'r');
    try {
      const readBuf = Buffer.allocUnsafe(Math.min(Math.max(expectedSize, 1), STREAM_CHUNK_SIZE));
      if (method === 'store') {
        while (true) {
          const bytesRead = fs.readSync(srcFd, readBuf, 0, readBuf.length, null);
          if (bytesRead === 0) break;
          const slice = bytesRead === readBuf.length ? readBuf : readBuf.subarray(0, bytesRead);
          crc = zlib.crc32(slice, crc);
          hash.update(slice);
          writeAllSync(fd, slice, this.offset);
          this.offset += bytesRead;
          bytesReadTotal += bytesRead;
        }
        compressedSize = bytesReadTotal;
      } else {
        const deflater = zlib.createDeflateRaw({ level: this.deflateLevel });
        let streamError: Error | null = null;
        const finished = new Promise<void>((resolve, reject) => {
          deflater.on('error', (err: Error) => {
            streamError = err;
            reject(err);
          });
          deflater.on('data', (chunk: Buffer) => {
            try {
              writeAllSync(fd, chunk, this.offset);
              this.offset += chunk.length;
              compressedSize += chunk.length;
            } catch (err) {
              streamError = err as Error;
              deflater.destroy(err as Error);
            }
          });
          deflater.on('end', () => resolve());
        });
        // Prevent unhandled rejection if write() rejects before we await finished.
        finished.catch(() => {});

        while (true) {
          const bytesRead = fs.readSync(srcFd, readBuf, 0, readBuf.length, null);
          if (bytesRead === 0) break;
          const slice = bytesRead === readBuf.length ? readBuf : readBuf.subarray(0, bytesRead);
          crc = zlib.crc32(slice, crc);
          hash.update(slice);
          bytesReadTotal += bytesRead;
          await new Promise<void>((resolve, reject) => {
            if (streamError) {
              reject(streamError);
              return;
            }
            deflater.write(slice, (err?: Error | null) => {
              if (err) reject(err);
              else resolve();
            });
          });
        }
        deflater.end();
        await finished;
      }
    } finally {
      fs.closeSync(srcFd);
    }

    if (bytesReadTotal !== expectedSize) {
      throw new Error(
        `Source file "${filePath}" changed size during read (expected ${expectedSize}, read ${bytesReadTotal})`
      );
    }

    const crc32 = crc >>> 0;
    const sha256 = hash.digest('hex');
    const uncompressedSize = bytesReadTotal;

    if (!localZip64 && (uncompressedSize >= UINT32_MAX || compressedSize >= UINT32_MAX)) {
      throw new Error(
        `Entry "${name}" exceeded 32-bit size limit without zip64 header (uncompressed=${uncompressedSize}, compressed=${compressedSize})`
      );
    }

    if (dataDescriptor) {
      const descriptor = buildDataDescriptor(crc32, compressedSize, uncompressedSize, entryZip64);
      writeAllSync(fd, descriptor, this.offset);
      this.offset += descriptor.length;
    } else {
      // Patch CRC-32, compressed size, and uncompressed size in the local file header.
      const patch = Buffer.allocUnsafe(12);
      patch.writeUInt32LE(crc32, 0);
      patch.writeUInt32LE(localZip64 ? UINT32_MAX : compressedSize, 4);
      patch.writeUInt32LE(localZip64 ? UINT32_MAX : uncompressedSize, 8);
      writeAllSync(fd, patch, localHeaderOffset + 14);

      if (localZip64) {
        const zip64Patch = Buffer.allocUnsafe(16);
        zip64Patch.writeBigUInt64LE(BigInt(uncompressedSize), 0);
        zip64Patch.writeBigUInt64LE(BigInt(compressedSize), 8);
        writeAllSync(fd, zip64Patch, localHeaderOffset + 30 + nameBuf.length + 4);
      }
    }

    return {
      name,
      directory: false,
      method,
      size: uncompressedSize,
      compressedSize,
      crc32,
      sha256,
      localHeaderOffset,
      dataOffset,
      zip64: entryZip64,
      dataDescriptor
    };
  }
}

/** Convenience: write all entries and close. `entries` may be any (async) iterable. */
export async function writeZip(
  path: string,
  entries: Iterable<ZipEntryInput> | AsyncIterable<ZipEntryInput>,
  options?: ZipWriterOptions
): Promise<WrittenArchive> {
  const writer = new ZipFileWriter(path, options);
  try {
    for await (const entry of entries) {
      await writer.add(entry);
    }
    return await writer.close();
  } catch (err) {
    abortHandlers.get(writer)?.();
    throw err;
  }
}
