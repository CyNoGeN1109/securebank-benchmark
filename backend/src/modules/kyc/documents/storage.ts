import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../../../core/config.js';
import { LIMITS } from '../shared/limits.js';

/**
 * On-disk storage for KYC documents.
 *
 * Layout:  <UPLOAD_DIR>/<user uuid>/<random uuid v4>.bin
 *
 * - Every path component is server-generated: the directory from the authenticated user's id
 *   (validated as a UUID), the file name from crypto.randomUUID(). No client input ever
 *   reaches a path.
 * - Writes are atomic: data goes to a 0600 temp file opened with O_EXCL, is fsync'd, then
 *   renamed into place, so readers never observe partial files.
 * - Every resolved path is checked to lie strictly inside the real (symlink-resolved) upload
 *   root, and files are opened with O_NOFOLLOW so a planted symlink cannot redirect I/O.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const STORAGE_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.bin$/;

export class StoragePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoragePathError';
  }
}

/** Resolve `segments` under `root` and prove the result is strictly inside it. */
export function resolveInside(root: string, ...segments: string[]): string {
  const resolved = path.resolve(root, ...segments);
  const rel = path.relative(root, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).includes('..')) {
    throw new StoragePathError('Resolved path escapes storage root');
  }
  return resolved;
}

function assertUserId(userId: string): string {
  const v = userId.toLowerCase();
  if (!UUID_RE.test(v)) throw new StoragePathError('Invalid owner id for storage');
  return v;
}

function assertStorageName(name: string): string {
  if (!STORAGE_NAME_RE.test(name)) throw new StoragePathError('Invalid storage name');
  return name;
}

export class DocumentStorage {
  private rootPromise: Promise<string> | undefined;

  constructor(private readonly configuredRoot: string) {}

  /** Create (0700) and canonicalize the root once; all containment checks use the real path. */
  private root(): Promise<string> {
    this.rootPromise ??= (async () => {
      const abs = path.resolve(this.configuredRoot);
      await fs.mkdir(abs, { recursive: true, mode: 0o700 });
      return fs.realpath(abs);
    })().catch((e: unknown) => {
      this.rootPromise = undefined;
      throw e;
    });
    return this.rootPromise;
  }

  /** Per-user directory, created on demand. Refuses to operate through a symlink. */
  private async userDir(userId: string, create: boolean): Promise<string> {
    const root = await this.root();
    const dir = resolveInside(root, assertUserId(userId));
    if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new StoragePathError('Owner directory is not a plain directory');
    const real = await fs.realpath(dir);
    if (real !== dir) throw new StoragePathError('Owner directory resolves outside storage root');
    return dir;
  }

  /** Path of a stored object, without touching the filesystem beyond the owner dir checks. */
  private async objectPath(userId: string, storageName: string, create = false): Promise<string> {
    // Validate every input before touching the filesystem.
    const name = assertStorageName(storageName);
    const dir = await this.userDir(userId, create);
    return resolveInside(dir, name);
  }

  /** Atomically persist `data` and return its server-generated storage name. */
  async put(userId: string, data: Buffer): Promise<string> {
    if (data.length === 0 || data.length > LIMITS.documents.maxBytes) throw new StoragePathError('Refusing to store object of invalid size');
    const storageName = `${crypto.randomUUID()}.bin`;
    const finalPath = await this.objectPath(userId, storageName, true);
    const dir = path.dirname(finalPath);
    const tmpPath = resolveInside(dir, `.${crypto.randomUUID()}.tmp`);

    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
    const fh = await fs.open(tmpPath, flags, 0o600);
    try {
      await fh.writeFile(data);
      await fh.chmod(0o600);
      await fh.sync();
    } catch (e) {
      await fh.close().catch(() => undefined);
      await fs.unlink(tmpPath).catch(() => undefined);
      throw e;
    }
    await fh.close();
    try {
      await fs.rename(tmpPath, finalPath);
    } catch (e) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw e;
    }
    return storageName;
  }

  /** Read a stored object; refuses symlinks, non-regular files and oversized files. */
  async read(userId: string, storageName: string): Promise<Buffer> {
    const p = await this.objectPath(userId, storageName);
    const fh = await fs.open(p, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > LIMITS.documents.maxBytes) throw new StoragePathError('Stored object is not a valid file');
      return await fh.readFile();
    } finally {
      await fh.close();
    }
  }

  /** Remove a stored object. Missing files are not an error (idempotent delete). */
  async remove(userId: string, storageName: string): Promise<void> {
    let p: string;
    try {
      p = await this.objectPath(userId, storageName);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    await fs.unlink(p).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
  }

  /** Test/ops helper: absolute path for an object (after all containment checks). */
  async pathFor(userId: string, storageName: string): Promise<string> {
    return this.objectPath(userId, storageName);
  }
}

let instance: DocumentStorage | undefined;

/** Process-wide storage rooted at config().UPLOAD_DIR. */
export function documentStorage(): DocumentStorage {
  instance ??= new DocumentStorage(config().UPLOAD_DIR);
  return instance;
}
