/**
 * Tests for mediaDownloadService — streaming download, two-pass streaming
 * decrypt, containment on failure, abort handling, and cleanup (#578).
 *
 * `../crypto/attachmentCrypto` is deliberately NOT mocked: the real wrapper
 * runs against the phase-enforcing AttachmentDecryptor stub in
 * __mocks__/orbital-signal.ts, so "decrypt before verify" is a real failure
 * here rather than a vacuous pass.
 *
 * RNFS is backed by a byte-accurate in-memory filesystem so the size asserts
 * and the containment claims (".tmp unlinked", "final never written") are
 * checked against actual file state, not just call spies.
 */

jest.mock('@dr.pogodin/react-native-fs');

const mockDownloadMediaToFile = jest.fn();

// `ciphertextByteCeiling` is NOT stubbed here: it lives in the never-mocked
// `media/mediaLimits` policy module, so the service's per-row size bound is
// checked against the real formula rather than a re-implementation that can
// drift away from it.
jest.mock('../api/media', () => ({
  downloadMediaToFile: (...args: unknown[]) => mockDownloadMediaToFile(...args),
}));

const mockGetMedia = jest.fn();
const mockUpdateDownloadState = jest.fn();
/**
 * The single-id teardown's row delete. The #724c reaper no longer reaches it —
 * it goes through the batched `teardownMediaIds` — so the reaper tests assert
 * it is NOT called, which is what keeps a silent regression to the per-id loop
 * from passing.
 */
const mockDeleteMedia = jest.fn();
/** The batched teardown's row delete and path read (#923). */
const mockDeleteMediaByIds = jest.fn(
  (_ids: readonly string[]): void => undefined,
);
const mockGetMediaTeardownRowsByIds = jest.fn(
  (_ids: readonly string[]): unknown[] => [],
);

jest.mock('../../database/repositories/mediaRepository', () => ({
  getMedia: (...args: unknown[]) => mockGetMedia(...args),
  updateDownloadState: (...args: unknown[]) => mockUpdateDownloadState(...args),
  deleteMedia: (...args: unknown[]) => mockDeleteMedia(...args),
  deleteMediaByIds: (ids: readonly string[]) => mockDeleteMediaByIds(ids),
  getMediaTeardownRowsByIds: (ids: readonly string[]) =>
    mockGetMediaTeardownRowsByIds(ids),
}));

// mediaTeardown's DB guard. Defaults to "initialized" so the reaper's row
// deletes actually run; a test that needs the opposite overrides it.
jest.mock('../../database/connection', () => ({
  isDatabaseInitialized: () => true,
}));

const mockUpdateMediaDownloadState = jest.fn();
const mockRemoveMedia = jest.fn();
const mockRemoveMediaBatch = jest.fn(
  (_ids: readonly string[]): void => undefined,
);

jest.mock('../../stores/useAppStore', () => ({
  useAppStore: {
    getState: jest.fn(() => ({
      updateMediaDownloadState: mockUpdateMediaDownloadState,
      removeMedia: mockRemoveMedia,
      removeMediaBatch: (ids: readonly string[]) => mockRemoveMediaBatch(ids),
    })),
  },
}));

const mockQueryMany = jest.fn((..._args: unknown[]): unknown[] => []);

jest.mock('../../database/queryHelpers', () => ({
  queryMany: (...args: unknown[]) => mockQueryMany(...args),
}));

const mockConfirmArchived = jest.fn().mockResolvedValue('confirmed');

jest.mock('../mediaArchiveConfirmService', () => ({
  confirmArchived: (...args: unknown[]) => mockConfirmArchived(...args),
}));

import {
  downloadAndDecryptMedia,
  retryDownload,
  isMediaCached,
  cleanupOrphanedMedia,
  DOWNLOAD_ABORTED_MESSAGE,
} from '../mediaDownloadService';
import { VIDEO_MIME_EXT } from '../media/videoProcessing';
import { base64DecodedLength } from '../crypto/utils';
import { NotFoundError } from '../api/errors';
import type { MediaRow } from '../../database/repositories/mediaRepository';

const { AttachmentDecryptor } = require('orbital-signal');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const fakeKeys = new Uint8Array(64).fill(0xEE);
const fakeDigest = new Uint8Array(32).fill(0xDD);

const FAKE_MEDIA_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const MEDIA_DIR = '/tmp/test-docs/media';
const FINAL_PATH = `${MEDIA_DIR}/${FAKE_MEDIA_ID}.jpg`;
const TMP_PATH = `${FINAL_PATH}.tmp`;
const STAGING_PATH = `/tmp/test-cache/${FAKE_MEDIA_ID}-dl-cipher.bin`;

/** Ciphertext length: 2 whole 1MB reads plus a short tail read. */
const CT_LEN = 2 * 1024 * 1024 + 517;
/** Plaintext bytes the stub emits from decryptFinalize(). */
const TAIL_BYTES = 7;
const READ_SIZE = 1024 * 1024;

function b64Zeros(n: number): string {
  return Buffer.alloc(n).toString('base64');
}

function makeMediaRow(overrides: Partial<MediaRow> = {}): MediaRow {
  return {
    id: FAKE_MEDIA_ID,
    thread_id: 'thread-1',
    reply_id: null,
    message_id: null,
    content_type: 'image/jpeg',
    file_name: 'photo.jpg',
    file_size: CT_LEN,
    width: 640,
    height: 480,
    duration: null,
    attachment_key: fakeKeys,
    attachment_digest: fakeDigest,
    cdn_number: null,
    cdn_key: null,
    local_path: null,
    thumbnail_path: null,
    blur_hash: null,
    expires_at: null,
    download_state: 'pending',
    upload_state: 'done',
    created_at: Date.now(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Byte-accurate in-memory filesystem
// ---------------------------------------------------------------------------

/** path -> byte length */
const fsFiles = new Map<string, number>();

function statLike(size: number) {
  return {
    size,
    mtime: new Date(),
    ctime: new Date(),
    isFile: () => true,
    isDirectory: () => false,
  };
}

function installFakeFs(): void {
  const rnfs = require('@dr.pogodin/react-native-fs');

  rnfs.exists.mockImplementation((p: string) => Promise.resolve(fsFiles.has(p)));
  rnfs.mkdir.mockImplementation((p: string) => {
    fsFiles.set(p, 0);
    return Promise.resolve();
  });
  rnfs.unlink.mockImplementation((p: string) => {
    if (!fsFiles.has(p)) return Promise.reject(new Error(`ENOENT: ${p}`));
    fsFiles.delete(p);
    return Promise.resolve();
  });
  rnfs.writeFile.mockImplementation((p: string, content: string) => {
    fsFiles.set(p, base64DecodedLength(content));
    return Promise.resolve();
  });
  rnfs.appendFile.mockImplementation((p: string, content: string) => {
    fsFiles.set(p, (fsFiles.get(p) ?? 0) + base64DecodedLength(content));
    return Promise.resolve();
  });
  rnfs.stat.mockImplementation((p: string) =>
    fsFiles.has(p)
      ? Promise.resolve(statLike(fsFiles.get(p)!))
      : Promise.reject(new Error(`ENOENT: ${p}`)),
  );
  rnfs.moveFile.mockImplementation((from: string, to: string) => {
    fsFiles.set(to, fsFiles.get(from) ?? 0);
    fsFiles.delete(from);
    return Promise.resolve();
  });
  rnfs.read.mockImplementation((p: string, len: number, pos: number) => {
    const size = fsFiles.get(p) ?? 0;
    return Promise.resolve(b64Zeros(Math.max(0, Math.min(len, size - pos))));
  });
  rnfs.readDir.mockResolvedValue([]);
  rnfs.getFSInfo.mockResolvedValue({
    totalSpace: 64 * 1024 * 1024 * 1024,
    totalSpaceEx: 64 * 1024 * 1024 * 1024,
    freeSpace: 32 * 1024 * 1024 * 1024,
    freeSpaceEx: 32 * 1024 * 1024 * 1024,
  });
}

/** The default happy-path transport: writes CT_LEN bytes to the staging path. */
function transportWritesCiphertext(bytes = CT_LEN): void {
  mockDownloadMediaToFile.mockImplementation(
    async ({ toFile }: { toFile: string }) => {
      fsFiles.set(toFile, bytes);
      return { bytesWritten: bytes };
    },
  );
}

/** Decryptor stub emits one plaintext byte per ciphertext byte, plus a tail. */
function decryptorEmitsPlaintext(): void {
  AttachmentDecryptor.decryptPushOutput = (chunkB64: string) =>
    b64Zeros(base64DecodedLength(chunkB64));
  AttachmentDecryptor.decryptFinalizeOutput = () => b64Zeros(TAIL_BYTES);
}

const EXPECTED_PLAINTEXT_BYTES = CT_LEN + TAIL_BYTES;

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  AttachmentDecryptor.reset();
  fsFiles.clear();
  installFakeFs();
  mockGetMedia.mockReturnValue(makeMediaRow());
  transportWritesCiphertext();
  decryptorEmitsPlaintext();
});

// ---------------------------------------------------------------------------
// Streaming happy path
// ---------------------------------------------------------------------------

describe('downloadAndDecryptMedia — streaming happy path', () => {
  it('streams to staging, verifies before decrypting, and promotes atomically', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const destroySpy = jest.spyOn(AttachmentDecryptor.prototype, 'uniffiDestroy');

    const result = await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    expect(result).toBe(FINAL_PATH);

    // Transport wrote ciphertext to the Caches staging path, not to MEDIA_DIR.
    expect(mockDownloadMediaToFile).toHaveBeenCalledWith({
      mediaId: FAKE_MEDIA_ID,
      toFile: STAGING_PATH,
      expectedBytes: CT_LEN,
      signal: undefined,
    });

    // Two passes over the same blob: 3 reads each (1MB, 1MB, 517B).
    const reads = (rnfs.read as jest.Mock).mock.calls.filter(
      (c: unknown[]) => c[0] === STAGING_PATH,
    );
    expect(reads).toHaveLength(6);
    expect(reads.slice(0, 3).map((c: unknown[]) => [c[1], c[2]])).toEqual([
      [READ_SIZE, 0],
      [READ_SIZE, READ_SIZE],
      [CT_LEN - 2 * READ_SIZE, 2 * READ_SIZE],
    ]);
    // Pass 2 restarts at offset 0 over the same blob.
    expect(reads[3][2]).toBe(0);

    // Plaintext landed at the final path with exactly the emitted byte count.
    expect(fsFiles.get(FINAL_PATH)).toBe(EXPECTED_PLAINTEXT_BYTES);
    expect(fsFiles.has(TMP_PATH)).toBe(false);
    // Staging ciphertext is gone.
    expect(fsFiles.has(STAGING_PATH)).toBe(false);

    expect(rnfs.moveFile).toHaveBeenCalledWith(TMP_PATH, FINAL_PATH);
    expect(destroySpy).toHaveBeenCalled();

    // DB relative, store absolute.
    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'downloading');
    expect(mockUpdateDownloadState).toHaveBeenCalledWith(
      FAKE_MEDIA_ID,
      'downloaded',
      `media/${FAKE_MEDIA_ID}.jpg`,
    );
    expect(mockUpdateMediaDownloadState).toHaveBeenCalledWith(
      FAKE_MEDIA_ID,
      'downloaded',
      FINAL_PATH,
    );
  });

  it('unlinks the ciphertext staging file BEFORE promoting the plaintext', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');

    await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    const stagingUnlinkOrder = (rnfs.unlink as jest.Mock).mock.calls
      .map((c: unknown[], i: number) => ({ path: c[0], order: (rnfs.unlink as jest.Mock).mock.invocationCallOrder[i] }))
      .filter((e: { path: unknown }) => e.path === STAGING_PATH)
      .map((e: { order: number }) => e.order);
    const moveOrder = (rnfs.moveFile as jest.Mock).mock.invocationCallOrder[0];

    expect(stagingUnlinkOrder.some((o: number) => o < moveOrder)).toBe(true);
  });

  it('unlinks a stale .tmp and a stale staging file before the download begins', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    fsFiles.set(TMP_PATH, 999);
    fsFiles.set(STAGING_PATH, 12345);

    await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    const downloadOrder = mockDownloadMediaToFile.mock.invocationCallOrder[0];
    const unlinkCalls = (rnfs.unlink as jest.Mock).mock.calls.map(
      (c: unknown[], i: number) => ({
        path: c[0],
        order: (rnfs.unlink as jest.Mock).mock.invocationCallOrder[i],
      }),
    );
    expect(
      unlinkCalls.some((e: { path: unknown; order: number }) => e.path === TMP_PATH && e.order < downloadOrder),
    ).toBe(true);
    expect(
      unlinkCalls.some((e: { path: unknown; order: number }) => e.path === STAGING_PATH && e.order < downloadOrder),
    ).toBe(true);
  });

  // A crashed prior attempt leaves a deterministic .tmp path populated. Neither
  // HMAC nor digest can catch a stale prefix, so the length must come out right.
  it('pre-existing non-empty .tmp does not lengthen the output', async () => {
    fsFiles.set(TMP_PATH, 4096);

    await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    expect(fsFiles.get(FINAL_PATH)).toBe(EXPECTED_PLAINTEXT_BYTES);
  });

  // RNFS read() returns *up to* n bytes on Android; the loop must advance by
  // the DECODED length or it silently skips or re-reads ciphertext.
  it('advances the read position by the decoded length when read() short-reads', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const SHORT = 64 * 1024;
    rnfs.read.mockImplementation((p: string, len: number, pos: number) => {
      const size = fsFiles.get(p) ?? 0;
      const n = Math.max(0, Math.min(len, SHORT, size - pos));
      return Promise.resolve(b64Zeros(n));
    });

    const result = await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    expect(result).toBe(FINAL_PATH);
    // Every ciphertext byte was covered exactly once per pass.
    const passReads = (rnfs.read as jest.Mock).mock.calls.filter(
      (c: unknown[]) => c[0] === STAGING_PATH,
    );
    const perPass = passReads.length / 2;
    expect(Number.isInteger(perPass)).toBe(true);
    expect(perPass).toBe(Math.ceil(CT_LEN / SHORT));
    expect(fsFiles.get(FINAL_PATH)).toBe(EXPECTED_PLAINTEXT_BYTES);
  });

  it('fails when a zero-length read arrives before the expected end', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.read.mockResolvedValue('');

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(/no bytes/);
    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');
  });

  it('fails when the plaintext size does not match the emitted byte count', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const realAppend = (rnfs.appendFile as jest.Mock).getMockImplementation()!;
    let calls = 0;
    rnfs.appendFile.mockImplementation((p: string, content: string) => {
      calls += 1;
      // Silently drop the last append — the failure mode the size assert exists for.
      if (calls === 4) return Promise.resolve();
      return realAppend(p, content);
    });

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(
      /Plaintext size mismatch/,
    );
    expect(rnfs.moveFile).not.toHaveBeenCalled();
    expect(fsFiles.has(TMP_PATH)).toBe(false);
    expect(fsFiles.has(FINAL_PATH)).toBe(false);
  });

  // A zero-byte emit is the one mismatch the tmpSize comparison cannot catch
  // (0 === 0), and promotion would cache an empty file AND confirm the archive,
  // letting the server evict the only real copy.
  it('refuses to promote when the decrypt emits no plaintext at all', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    AttachmentDecryptor.decryptPushOutput = () => '';
    AttachmentDecryptor.decryptFinalizeOutput = () => '';

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(
      /no plaintext/,
    );

    expect(rnfs.moveFile).not.toHaveBeenCalled();
    expect(fsFiles.has(FINAL_PATH)).toBe(false);
    expect(fsFiles.has(TMP_PATH)).toBe(false);
    expect(mockUpdateDownloadState).not.toHaveBeenCalledWith(
      FAKE_MEDIA_ID,
      'downloaded',
      expect.anything(),
    );

    await new Promise((r) => setImmediate(r));
    expect(mockConfirmArchived).not.toHaveBeenCalled();
  });

  // Without a per-row bound, a 1KB row could stage 50MB of attacker bytes and
  // be fed through two full Rust passes before the HMAC rejected it.
  it('rejects a staged blob over THIS row\'s ceiling even when under the global cap', async () => {
    const SMALL_ROW_BYTES = 1000;
    mockGetMedia.mockReturnValue(makeMediaRow({ file_size: SMALL_ROW_BYTES }));
    // Way over 1000 + 64, but far below MAX_CIPHERTEXT_BYTES.
    transportWritesCiphertext(4 * 1024 * 1024);

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(
      /longer than the expected length/,
    );
    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');
  });

  it('accepts a staged blob exactly at this row\'s ceiling', async () => {
    const ROW_BYTES = 4096;
    mockGetMedia.mockReturnValue(makeMediaRow({ file_size: ROW_BYTES }));
    transportWritesCiphertext(ROW_BYTES + 64);

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);
  });

  it('rejects a staged blob shorter than the expected ciphertext length', async () => {
    transportWritesCiphertext(CT_LEN - 100);

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(
      /shorter than the expected length/,
    );
    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');
  });

  // The uploader's own row records the PLAINTEXT length, so a re-download of
  // one's own media is legitimately LONGER than expectedBytes.
  it('accepts a staged blob longer than expectedBytes (uploader-basis row)', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ file_size: CT_LEN - 48 }));

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);
  });

  it('fires confirmArchived after a successful download (fire-and-forget)', async () => {
    await downloadAndDecryptMedia(FAKE_MEDIA_ID);
    await new Promise((r) => setImmediate(r));

    expect(mockConfirmArchived).toHaveBeenCalledWith(FAKE_MEDIA_ID);
  });

  it('does NOT fire confirmArchived on download failure', async () => {
    mockDownloadMediaToFile.mockRejectedValue(new Error('Network error'));

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow('Network error');
    await new Promise((r) => setImmediate(r));

    expect(mockConfirmArchived).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent downloads for the same media ID', async () => {
    const [r1, r2] = await Promise.all([
      downloadAndDecryptMedia(FAKE_MEDIA_ID),
      downloadAndDecryptMedia(FAKE_MEDIA_ID),
    ]);

    expect(r1).toBe(r2);
    expect(mockDownloadMediaToFile).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Containment — MERGE GATE (PR #668 review)
// ---------------------------------------------------------------------------

describe('downloadAndDecryptMedia — containment on crypto failure', () => {
  /** Nothing may be promoted, cached, or left behind. */
  function expectContained(rnfs: { moveFile: jest.Mock }): void {
    expect(fsFiles.has(TMP_PATH)).toBe(false);
    expect(fsFiles.has(FINAL_PATH)).toBe(false);
    expect(fsFiles.has(STAGING_PATH)).toBe(false);
    expect(rnfs.moveFile).not.toHaveBeenCalled();
    expect(mockUpdateDownloadState).not.toHaveBeenCalledWith(
      FAKE_MEDIA_ID,
      'downloaded',
      expect.anything(),
    );
    expect(mockUpdateMediaDownloadState).not.toHaveBeenCalledWith(
      FAKE_MEDIA_ID,
      'downloaded',
      expect.anything(),
    );
    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');
    expect(mockUpdateMediaDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');
  }

  it('pass-1 verifyFinalize failure: no plaintext file is ever created', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const destroySpy = jest.spyOn(AttachmentDecryptor.prototype, 'uniffiDestroy');
    AttachmentDecryptor.failVerifyFinalize = true;

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow();

    expectContained(rnfs);
    // Verification failed, so pass 2 never started — no plaintext ever existed.
    expect(rnfs.appendFile).not.toHaveBeenCalled();
    expect(destroySpy).toHaveBeenCalled();
  });

  it('pass-2 decryptPush failure: partial plaintext .tmp is unlinked', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const destroySpy = jest.spyOn(AttachmentDecryptor.prototype, 'uniffiDestroy');
    AttachmentDecryptor.failDecryptPush = true;

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow();

    expectContained(rnfs);
    expect(destroySpy).toHaveBeenCalled();
  });

  // TOCTOU: a blob modified between the two passes emits attacker-influenced
  // plaintext into .tmp before decryptFinalize detects the divergence. Safety
  // is procedural — the .tmp must never be promoted and never survive.
  it('decryptFinalize failure (TOCTOU): emitted plaintext never reaches the final path', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const destroySpy = jest.spyOn(AttachmentDecryptor.prototype, 'uniffiDestroy');
    AttachmentDecryptor.failDecryptFinalize = true;

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow();

    // Plaintext WAS written during pass 2 before finalize rejected...
    expect(rnfs.appendFile).toHaveBeenCalled();
    // ...and none of it survived.
    expectContained(rnfs);
    expect(destroySpy).toHaveBeenCalled();
  });

  it('pass-1 verifyPush failure is contained too', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    AttachmentDecryptor.failVerifyPush = true;

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow();

    expectContained(rnfs);
  });

  // Against the phase-enforcing stub this is a real ordering proof: a
  // decryptPush before verifyFinalize would throw "no longer usable".
  it('never calls decryptPush before verifyFinalize', async () => {
    const verifyFinalizeSpy = jest.spyOn(AttachmentDecryptor.prototype, 'verifyFinalize');
    const decryptPushSpy = jest.spyOn(AttachmentDecryptor.prototype, 'decryptPush');

    await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    expect(verifyFinalizeSpy).toHaveBeenCalledTimes(1);
    expect(decryptPushSpy).toHaveBeenCalled();
    expect(verifyFinalizeSpy.mock.invocationCallOrder[0]).toBeLessThan(
      decryptPushSpy.mock.invocationCallOrder[0],
    );
  });

  it('throws before any download when the attachment digest is missing', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ attachment_digest: null }));

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(/digest/);
    expect(mockDownloadMediaToFile).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Disk preflight + reservation
// ---------------------------------------------------------------------------

describe('downloadAndDecryptMedia — disk preflight', () => {
  it('refuses to start when free space is below 2x the payload plus headroom', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.getFSInfo.mockResolvedValue({
      totalSpace: 0,
      totalSpaceEx: 0,
      freeSpace: 1024,
      freeSpaceEx: 1024,
    });

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(/free space/);
    expect(mockDownloadMediaToFile).not.toHaveBeenCalled();
  });

  // Without a reservation counter, N concurrent preflights all see the same
  // free space, all pass, and collectively overrun it.
  it('two concurrent downloads cannot both claim one download worth of space', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    // Enough for exactly one 2x CT_LEN download plus the 64MB headroom.
    rnfs.getFSInfo.mockResolvedValue({
      totalSpace: 0,
      totalSpaceEx: 0,
      freeSpace: 64 * 1024 * 1024 + 5 * 1024 * 1024,
      freeSpaceEx: 0,
    });

    const MEDIA_ID_2 = 'b2c3d4e5-f6a7-8901-bcde-f12345678901';
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      mockDownloadMediaToFile.mockImplementationOnce(
        async ({ toFile }: { toFile: string }) => {
          resolve();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
          fsFiles.set(toFile, CT_LEN);
          return { bytesWritten: CT_LEN };
        },
      );
    });

    mockGetMedia.mockImplementation((id: string) =>
      makeMediaRow({ id, file_name: 'photo.jpg' }),
    );

    const first = downloadAndDecryptMedia(FAKE_MEDIA_ID);
    await firstStarted;

    // The first download holds its reservation, so the second must not fit.
    await expect(downloadAndDecryptMedia(MEDIA_ID_2)).rejects.toThrow(/free space/);

    releaseFirst();
    await expect(first).resolves.toBe(FINAL_PATH);
  });

  // Reserving the global 50MB cap for a row with no usable size made a small
  // download fail on a device with ample room for it. The real size stays
  // bounded by the transport ceiling and the staged-size assert.
  it('reserves a modest floor, not the global cap, when the row size is unknown', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    // Comfortably above 2 x 8MB + 64MB headroom, far below 2 x 50MB + 64MB.
    rnfs.getFSInfo.mockResolvedValue({
      totalSpace: 0,
      totalSpaceEx: 0,
      freeSpace: 64 * 1024 * 1024 + 24 * 1024 * 1024,
      freeSpaceEx: 0,
    });
    // 0 is the "unknown size" value on MediaRow (file_size is non-nullable).
    mockGetMedia.mockReturnValue(makeMediaRow({ file_size: 0 }));

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);
  });

  // Out of disk is a property of the device right now, not of the media.
  // 'failed' would strand the item behind a manual retry after cleanup.
  it('maps an out-of-space failure to pending, not failed', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.getFSInfo.mockResolvedValue({
      totalSpace: 0,
      totalSpaceEx: 0,
      freeSpace: 1024,
      freeSpaceEx: 1024,
    });

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(/free space/);

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(mockUpdateMediaDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(mockUpdateDownloadState).not.toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');
  });

  it('releases the reservation so a later download fits again', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.getFSInfo.mockResolvedValue({
      totalSpace: 0,
      totalSpaceEx: 0,
      freeSpace: 64 * 1024 * 1024 + 5 * 1024 * 1024,
      freeSpaceEx: 0,
    });

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);

    fsFiles.delete(FINAL_PATH);
    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);
  });
});

// ---------------------------------------------------------------------------
// Cache, keys, extensions
// ---------------------------------------------------------------------------

describe('downloadAndDecryptMedia — cache and metadata', () => {
  it('returns cached path when file exists on disk', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ local_path: FINAL_PATH }));
    fsFiles.set(FINAL_PATH, 100);

    expect(await downloadAndDecryptMedia(FAKE_MEDIA_ID)).toBe(FINAL_PATH);
    expect(mockDownloadMediaToFile).not.toHaveBeenCalled();
  });

  it('does NOT fire confirmArchived on cache-hit early return', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ local_path: FINAL_PATH }));
    fsFiles.set(FINAL_PATH, 100);

    await downloadAndDecryptMedia(FAKE_MEDIA_ID);
    await new Promise((r) => setImmediate(r));

    expect(mockConfirmArchived).not.toHaveBeenCalled();
  });

  it('throws when no attachment keys available', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ attachment_key: null }));

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow(
      'No attachment keys available',
    );
    expect(mockDownloadMediaToFile).not.toHaveBeenCalled();
  });

  it('creates the media directory if it does not exist', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');

    await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    expect(rnfs.mkdir).toHaveBeenCalledWith(MEDIA_DIR, {
      NSURLIsExcludedFromBackupKey: true,
    });
  });

  it.each([
    ['image/png', 'png'],
    ['video/quicktime', 'mov'],
    ['video/x-m4v', 'm4v'],
    // `image/jpg` is what every iOS-posted photo carries. It landed on `.dat`
    // before #880; the alias map in media/contentType.ts now canonicalizes it
    // here as it does everywhere else.
    ['image/jpg', 'jpg'],
    ['IMAGE/JPG; q=1', 'jpg'],
  ])('derives the extension from content type %s', async (mime, ext) => {
    mockGetMedia.mockReturnValue(
      makeMediaRow({ file_name: null, content_type: mime }),
    );

    expect(await downloadAndDecryptMedia(FAKE_MEDIA_ID)).toBe(
      `${MEDIA_DIR}/${FAKE_MEDIA_ID}.${ext}`,
    );
  });

  // SECURITY: `.tmp` is the reaper's predicate and the in-flight plaintext
  // suffix. A peer-chosen `x.tmp` file name must never produce a promoted file
  // that cleanupOrphanedMedia would delete an hour later.
  it('never derives a .tmp extension from a peer-supplied file name', async () => {
    mockGetMedia.mockReturnValue(
      makeMediaRow({ file_name: 'x.tmp', content_type: 'image/jpeg' }),
    );

    const result = await downloadAndDecryptMedia(FAKE_MEDIA_ID);

    expect(result).toBe(FINAL_PATH);
    expect(result.endsWith('.tmp')).toBe(false);
  });

  it('refuses an uppercase .TMP file name too', async () => {
    mockGetMedia.mockReturnValue(
      makeMediaRow({ file_name: 'x.TMP', content_type: 'image/png' }),
    );

    expect(await downloadAndDecryptMedia(FAKE_MEDIA_ID)).toBe(
      `${MEDIA_DIR}/${FAKE_MEDIA_ID}.png`,
    );
  });

  // Structural sync guard (#881 review): every IMAGE type the export path can
  // write must resolve to the SAME extension here, or a dot-less row caches as
  // `{id}.dat` (or worse, `{id}.heic` over JPEG bytes) while the exported copy
  // is named something else.
  it.each(
    Object.entries(
      require('../media/exportFileName').PHOTO_LIBRARY_EXTENSIONS as Record<string, string>,
    ).filter(([mime]) => mime.startsWith('image/')),
  )('getExtension matches the export extension for %s -> .%s', async (mime, ext) => {
    mockGetMedia.mockReturnValue(makeMediaRow({ file_name: null, content_type: mime }));

    expect(await downloadAndDecryptMedia(FAKE_MEDIA_ID)).toBe(
      `${MEDIA_DIR}/${FAKE_MEDIA_ID}.${ext}`,
    );
  });

  // Structural sync guard: every upload-side pass-through MIME must resolve to
  // its extension here too, or it would fall back to '.dat'.
  it.each(Object.entries(VIDEO_MIME_EXT))(
    'getExtension stays in sync with VIDEO_MIME_EXT: %s -> .%s',
    async (mime, ext) => {
      mockGetMedia.mockReturnValue(
        makeMediaRow({ file_name: null, content_type: mime }),
      );

      expect(await downloadAndDecryptMedia(FAKE_MEDIA_ID)).toBe(
        `${MEDIA_DIR}/${FAKE_MEDIA_ID}.${ext}`,
      );
    },
  );
});

// ---------------------------------------------------------------------------
// Abort-aware cancellation
// ---------------------------------------------------------------------------

describe('downloadAndDecryptMedia — abort handling', () => {
  it('restores to pending when the signal is pre-aborted (sentinel message)', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      downloadAndDecryptMedia(FAKE_MEDIA_ID, controller.signal),
    ).rejects.toThrow(DOWNLOAD_ABORTED_MESSAGE);

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(mockUpdateMediaDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(mockUpdateDownloadState).not.toHaveBeenCalledWith(FAKE_MEDIA_ID, 'downloading');
  });

  it('releases the semaphore slot after a pre-aborted download', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      downloadAndDecryptMedia(FAKE_MEDIA_ID, controller.signal),
    ).rejects.toThrow(DOWNLOAD_ABORTED_MESSAGE);

    // If the slot leaked this would eventually hang at MAX_CONCURRENT.
    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);
  });

  // The transport's deadline arm rejects when the native promise never settles.
  // The service must treat that like any other rejection and free its slot.
  it('releases the semaphore slot when the transport rejects (never-settling native promise)', async () => {
    mockDownloadMediaToFile.mockRejectedValueOnce(
      new Error('Media download exceeded the maximum transfer time'),
    );

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow();
    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');

    transportWritesCiphertext();
    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);
  });

  it('normalizes a mid-transfer abort to the sentinel and restores pending', async () => {
    const controller = new AbortController();
    mockDownloadMediaToFile.mockImplementation(() => {
      controller.abort();
      return Promise.reject(new Error('NetworkError: transfer aborted'));
    });

    await expect(
      downloadAndDecryptMedia(FAKE_MEDIA_ID, controller.signal),
    ).rejects.toThrow(DOWNLOAD_ABORTED_MESSAGE);

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
  });

  it('aborts mid-pass-1 and leaves nothing behind', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const controller = new AbortController();
    let reads = 0;
    const realRead = (rnfs.read as jest.Mock).getMockImplementation()!;
    rnfs.read.mockImplementation((p: string, len: number, pos: number) => {
      reads += 1;
      if (reads === 2) controller.abort();
      return realRead(p, len, pos);
    });

    await expect(
      downloadAndDecryptMedia(FAKE_MEDIA_ID, controller.signal),
    ).rejects.toThrow(DOWNLOAD_ABORTED_MESSAGE);

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(fsFiles.has(STAGING_PATH)).toBe(false);
    expect(fsFiles.has(TMP_PATH)).toBe(false);
    expect(rnfs.moveFile).not.toHaveBeenCalled();
  });

  it('aborts mid-pass-2 and unlinks the partial plaintext', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    const controller = new AbortController();
    let appends = 0;
    const realAppend = (rnfs.appendFile as jest.Mock).getMockImplementation()!;
    rnfs.appendFile.mockImplementation((p: string, content: string) => {
      appends += 1;
      if (appends === 1) controller.abort();
      return realAppend(p, content);
    });

    await expect(
      downloadAndDecryptMedia(FAKE_MEDIA_ID, controller.signal),
    ).rejects.toThrow(DOWNLOAD_ABORTED_MESSAGE);

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(fsFiles.has(TMP_PATH)).toBe(false);
    expect(fsFiles.has(FINAL_PATH)).toBe(false);
    expect(rnfs.moveFile).not.toHaveBeenCalled();
  });

  it('sets failed on a non-abort error when no signal is supplied', async () => {
    mockDownloadMediaToFile.mockRejectedValue(new Error('Server 500'));

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow('Server 500');

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'failed');
  });

  it('sets unavailable on NotFoundError', async () => {
    mockDownloadMediaToFile.mockRejectedValue(new NotFoundError('gone'));

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).rejects.toThrow();

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'unavailable');
  });

  it('clears the inflight entry after an abort-then-rejoin', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      downloadAndDecryptMedia(FAKE_MEDIA_ID, controller.signal),
    ).rejects.toThrow(DOWNLOAD_ABORTED_MESSAGE);

    await expect(downloadAndDecryptMedia(FAKE_MEDIA_ID)).resolves.toBe(FINAL_PATH);
    expect(mockDownloadMediaToFile).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// retryDownload / isMediaCached
// ---------------------------------------------------------------------------

describe('retryDownload', () => {
  it('resets state to pending before re-triggering the download', async () => {
    const result = await retryDownload(FAKE_MEDIA_ID);

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(mockUpdateMediaDownloadState).toHaveBeenCalledWith(FAKE_MEDIA_ID, 'pending');
    expect(mockDownloadMediaToFile).toHaveBeenCalledTimes(1);
    expect(result).toBe(FINAL_PATH);
  });
});

describe('isMediaCached', () => {
  it('returns true when the file exists on disk', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ local_path: FINAL_PATH }));
    fsFiles.set(FINAL_PATH, 10);

    expect(await isMediaCached(FAKE_MEDIA_ID)).toBe(true);
  });

  it('returns false when there is no local path', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ local_path: null }));

    expect(await isMediaCached(FAKE_MEDIA_ID)).toBe(false);
  });

  it('returns false when the file does not exist', async () => {
    mockGetMedia.mockReturnValue(makeMediaRow({ local_path: FINAL_PATH }));

    expect(await isMediaCached(FAKE_MEDIA_ID)).toBe(false);
  });

  it('returns false when the DB throws', async () => {
    mockGetMedia.mockImplementation(() => {
      throw new Error('DB not initialized');
    });

    expect(await isMediaCached(FAKE_MEDIA_ID)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// cleanupOrphanedMedia
// ---------------------------------------------------------------------------

describe('cleanupOrphanedMedia', () => {
  beforeEach(() => {
    fsFiles.set(MEDIA_DIR, 0);
  });

  it('deletes .tmp files older than 1 hour', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.readDir.mockResolvedValue([
      {
        name: 'media-1.jpg.tmp',
        path: `${MEDIA_DIR}/${FAKE_MEDIA_ID}.jpg.tmp`,
        mtime: new Date(Date.now() - 7200_000),
        isDirectory: () => false,
      },
      {
        name: 'media-2.png.tmp',
        path: `${MEDIA_DIR}/media-2.png.tmp`,
        mtime: new Date(),
        isDirectory: () => false,
      },
    ]);

    await cleanupOrphanedMedia();

    expect(rnfs.unlink).toHaveBeenCalledWith(`${MEDIA_DIR}/${FAKE_MEDIA_ID}.jpg.tmp`);
    expect(rnfs.unlink).not.toHaveBeenCalledWith(`${MEDIA_DIR}/media-2.png.tmp`);
  });

  it('deletes files with no matching DB row', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.readDir.mockResolvedValue([
      {
        name: 'orphan-id.jpg',
        path: `${MEDIA_DIR}/orphan-id.jpg`,
        mtime: new Date(),
        isDirectory: () => false,
      },
    ]);
    mockGetMedia.mockReturnValue(null);

    await cleanupOrphanedMedia();

    expect(rnfs.unlink).toHaveBeenCalledWith(`${MEDIA_DIR}/orphan-id.jpg`);
  });

  it('does not throw on errors', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.exists.mockRejectedValue(new Error('Permission denied'));

    await expect(cleanupOrphanedMedia()).resolves.toBeUndefined();
  });

  it('auto-promotes an unavailable row with a file on disk to downloaded (D10)', async () => {
    const rnfs = require('@dr.pogodin/react-native-fs');
    rnfs.readDir.mockResolvedValue([
      {
        name: `${FAKE_MEDIA_ID}.jpg`,
        path: FINAL_PATH,
        mtime: new Date(),
        isDirectory: () => false,
      },
    ]);
    mockGetMedia.mockReturnValue(makeMediaRow({ download_state: 'unavailable' }));

    await cleanupOrphanedMedia();

    expect(mockUpdateDownloadState).toHaveBeenCalledWith(
      FAKE_MEDIA_ID,
      'downloaded',
      `media/${FAKE_MEDIA_ID}.jpg`,
    );
    expect(mockUpdateMediaDownloadState).toHaveBeenCalledWith(
      FAKE_MEDIA_ID,
      'downloaded',
      FINAL_PATH,
    );
  });

  // -------------------------------------------------------------------------
  // Historical thumbnail orphan reaper (#724c)
  // -------------------------------------------------------------------------

  describe('thumbnail orphan reaper', () => {
    const OLD_CHILD_PATH = `${MEDIA_DIR}/old-child.jpg`;

    type ReaperRow = {
      id: string;
      local_path: string | null;
      thumbnail_media_id?: string | null;
    };

    /**
     * Arm the reaper's query with rows, and leave every OTHER queryMany call
     * (pass 2's downloaded-row sweep) returning nothing.
     *
     * queryMany is mocked, so the WHERE clause is not executed here — the SQL
     * itself is asserted as text below, and the age/reference/LIMIT semantics
     * it encodes are SQLite's.
     *
     * The same fixture rows also back `getMediaTeardownRowsByIds`, which is
     * how the batched teardown re-reads the paths for the ids it was handed.
     * It is a FILTER over the fixture, not a fixed answer: the teardown asks
     * only about the ids it is given, so a reaper that passed the wrong set
     * would resolve the wrong paths here instead of silently getting all of
     * them back.
     */
    function armReaperRows(rows: ReaperRow[]): void {
      mockQueryMany.mockImplementation((...args: unknown[]) => {
        const sql = args[0] as string;
        // The reaper's own projection is two columns; the third lives on the
        // teardown read below.
        return sql.includes('is_thumbnail = 1')
          ? rows.map((row) => ({ id: row.id, local_path: row.local_path }))
          : [];
      });
      mockGetMediaTeardownRowsByIds.mockImplementation(
        (ids: readonly string[]) => {
          const wanted = new Set(ids);
          return rows
            .filter((row) => wanted.has(row.id))
            .map((row) => ({
              id: row.id,
              local_path: row.local_path,
              thumbnail_media_id: row.thumbnail_media_id ?? null,
            }));
        },
      );
    }

    beforeEach(() => {
      const rnfs = require('@dr.pogodin/react-native-fs');
      rnfs.readDir.mockResolvedValue([]);
    });

    it('deletes the unreferenced child rows BEFORE unlinking their files', async () => {
      fsFiles.set(OLD_CHILD_PATH, 1234);
      armReaperRows([{ id: 'old-child', local_path: 'media/old-child.jpg' }]);

      const rnfs = require('@dr.pogodin/react-native-fs');
      await cleanupOrphanedMedia();

      // ONE batched row delete and ONE store write for the whole sweep — the
      // per-id forms must not be reached at all (#923).
      expect(mockDeleteMediaByIds).toHaveBeenCalledTimes(1);
      expect(mockDeleteMediaByIds).toHaveBeenCalledWith(['old-child']);
      expect(mockRemoveMediaBatch).toHaveBeenCalledTimes(1);
      expect(mockRemoveMediaBatch).toHaveBeenCalledWith(['old-child']);
      expect(mockDeleteMedia).not.toHaveBeenCalled();
      expect(mockRemoveMedia).not.toHaveBeenCalled();
      // The relative column went through resolveMediaPath: the raw value would
      // have been a silent unlink no-op, leaving the plaintext frame on disk.
      expect(rnfs.unlink).toHaveBeenCalledWith(OLD_CHILD_PATH);
      expect(fsFiles.has(OLD_CHILD_PATH)).toBe(false);

      // Order is load-bearing: unlink first would let pass 2 re-arm the
      // surviving row as 'pending' and re-download the frame.
      const unlinkIndex = (rnfs.unlink as jest.Mock).mock.calls.findIndex(
        (c: unknown[]) => c[0] === OLD_CHILD_PATH,
      );
      expect(mockDeleteMediaByIds.mock.invocationCallOrder[0]).toBeLessThan(
        (rnfs.unlink as jest.Mock).mock.invocationCallOrder[unlinkIndex],
      );
    });

    it('binds an age cut-off one hour in the past, in milliseconds', async () => {
      armReaperRows([]);
      const before = Date.now();

      await cleanupOrphanedMedia();

      const call = mockQueryMany.mock.calls.find((c) =>
        (c[0] as string).includes('is_thumbnail = 1'),
      );
      expect(call).toBeDefined();
      // The whole statement, whitespace-normalized: queryMany is mocked here,
      // so the text IS the contract — every guard the reaper's safety rests on
      // (the is_thumbnail filter, the age cut-off, the NOT IN with its
      // IS NOT NULL, the LIMIT) has to be asserted together, or a rewrite could
      // drop one and still satisfy a fragment check.
      const sql = (call![0] as string).replace(/\s+/g, ' ').trim();
      expect(sql).toBe(
        'SELECT id, local_path FROM orbital_media'
        + ' WHERE is_thumbnail = 1 AND created_at < ?'
        + ' AND id NOT IN (SELECT thumbnail_media_id FROM orbital_media WHERE thumbnail_media_id IS NOT NULL)'
        + ' LIMIT 200',
      );

      const [cutoff] = call![1] as number[];
      // created_at is epoch MILLISECONDS (every writer stamps Date.now()).
      expect(cutoff).toBeGreaterThanOrEqual(before - 3600_000 - 1000);
      expect(cutoff).toBeLessThanOrEqual(Date.now() - 3600_000);
    });

    it('deletes the row and attempts no unlink when local_path is NULL', async () => {
      armReaperRows([{ id: 'pathless-child', local_path: null }]);

      const rnfs = require('@dr.pogodin/react-native-fs');
      await cleanupOrphanedMedia();

      expect(mockDeleteMediaByIds).toHaveBeenCalledWith(['pathless-child']);
      expect(mockRemoveMediaBatch).toHaveBeenCalledWith(['pathless-child']);
      expect(rnfs.unlink).not.toHaveBeenCalled();
    });

    it('still runs when the media directory does not exist', async () => {
      // The reaper is pure DB work: it sits ahead of the MEDIA_DIR early
      // return precisely so a device with no media dir still gets swept.
      fsFiles.delete(MEDIA_DIR);
      armReaperRows([{ id: 'old-child', local_path: null }]);

      await cleanupOrphanedMedia();

      expect(mockDeleteMediaByIds).toHaveBeenCalledWith(['old-child']);
    });

    it('still deletes the rows and unlinks when the store write blows up', async () => {
      const BAD_CHILD_PATH = `${MEDIA_DIR}/bad-child.jpg`;
      const GOOD_CHILD_PATH = `${MEDIA_DIR}/good-child.jpg`;
      fsFiles.set(BAD_CHILD_PATH, 11);
      fsFiles.set(GOOD_CHILD_PATH, 22);
      armReaperRows([
        { id: 'bad-child', local_path: 'media/bad-child.jpg' },
        { id: 'good-child', local_path: 'media/good-child.jpg' },
      ]);
      // The batched teardown's ONE store write is also its one chance to
      // throw: it is the last phase, so a throwing store must cost neither
      // the row delete nor either unlink, and must not reach the caller.
      mockRemoveMediaBatch.mockImplementationOnce(() => {
        throw new Error('store exploded');
      });

      const rnfs = require('@dr.pogodin/react-native-fs');
      await expect(cleanupOrphanedMedia()).resolves.toBeUndefined();

      // The throwing implementation was actually consumed -- without this the
      // rest of the case would pass against a reaper that never wrote to the
      // store at all.
      expect(mockRemoveMediaBatch).toHaveBeenCalledTimes(1);
      expect(mockDeleteMediaByIds).toHaveBeenCalledTimes(1);
      expect(mockDeleteMediaByIds.mock.calls[0][0]).toEqual(
        expect.arrayContaining(['bad-child', 'good-child']),
      );
      expect(rnfs.unlink).toHaveBeenCalledWith(BAD_CHILD_PATH);
      expect(rnfs.unlink).toHaveBeenCalledWith(GOOD_CHILD_PATH);
      expect(fsFiles.has(BAD_CHILD_PATH)).toBe(false);
      expect(fsFiles.has(GOOD_CHILD_PATH)).toBe(false);
    });

    it('never throws when the query itself fails', async () => {
      mockQueryMany.mockImplementation(() => {
        throw new Error('database not initialized');
      });

      await expect(cleanupOrphanedMedia()).resolves.toBeUndefined();
    });
  });
});
