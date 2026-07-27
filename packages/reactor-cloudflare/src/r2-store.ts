/**
 * R2-backed package store for the Cloudflare Workers reactor.
 *
 * Alternative to CachePackageStore: persists the unzipped package
 * files + manifest in an R2 bucket binding (env.CAPSIMUM_R2) so
 * writes survive isolate restarts permanently (no eviction, unlike
 * the Cache API). The store mirrors CachePackageStore's shape
 * exactly — `install`, `restore`, `clear`, `current` — so the
 * reactor doesn't know which backend it's talking to.
 *
 * Configure in wrangler.toml:
 *   [[r2_buckets]]
 *   binding = "CAPSIUM_R2"
 *   bucket_name = "capsium-packages"
 */
import {
  parsePackage,
  verifyIntegrity,
  isPackageSigned,
  assertPackageSignature,
  MissingPackageFileError,
  PackageConfigError,
  SignatureError,
  type CapsiumPackage,
  type HashProvider,
  type IntegrityReport,
  type SignatureProvider,
} from '@capsium/core';
import { unzipSync } from 'fflate';
import { InstallRejection } from './errors.js';
import type { InstalledPackage } from './store.js';

/** Minimal structural type for the R2 bucket binding (avoids
 * requiring @cloudflare/workers-types as a dependency). Exported so
 * create-worker.ts can use it in the env interface. */
export interface R2ObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  put(key: string, value: ReadableStream | ArrayBuffer | string | null): Promise<void>;
  delete(key: string): Promise<void>;
}

interface StoredManifest {
  readonly name: string;
  readonly version: string;
  readonly contentHash: string;
  readonly validity: IntegrityReport;
  readonly files: readonly string[];
}

const MANIFEST_KEY = 'capsium:manifest';
function fileKey(name: string, path: string): string {
  return `capsium:${name}:${path}`;
}

function unpackCap(capBytes: Uint8Array): Map<string, Uint8Array> {
  const unzipped = unzipSync(capBytes);
  const files = new Map<string, Uint8Array>();
  for (const [path, data] of Object.entries(unzipped)) {
    if (!path.endsWith('/')) {
      files.set(path, data);
    }
  }
  return files;
}

export class R2PackageStore {
  private installed: InstalledPackage | undefined;

  constructor(
    private readonly bucket: R2Bucket,
    private readonly hashProvider: HashProvider,
    private readonly signatureProvider: SignatureProvider,
  ) {}

  get current(): InstalledPackage | undefined {
    return this.installed;
  }

  async install(capBytes: Uint8Array): Promise<InstalledPackage> {
    let model: CapsiumPackage;
    try {
      model = parsePackage(unpackCap(capBytes));
    } catch (error) {
      if (error instanceof MissingPackageFileError || error instanceof PackageConfigError) {
        throw InstallRejection.badRequest(`invalid package: ${error.message}`);
      }
      throw error;
    }

    const contentHash = await this.hashProvider.digestHex(capBytes);
    const validity = await this.verifyModel(model);

    if (!validity.valid) {
      throw InstallRejection.integrityIssues(validity.issues);
    }

    await this.clearStored();
    const name = model.metadata.name;
    for (const [path, bytes] of model.files) {
      await this.bucket.put(fileKey(name, path), bytes.buffer as ArrayBuffer);
    }
    const manifest: StoredManifest = {
      name,
      version: model.metadata.version,
      contentHash,
      validity,
      files: [...model.files.keys()],
    };
    await this.bucket.put(MANIFEST_KEY, JSON.stringify(manifest));

    this.installed = { model, contentHash, validity, dependencies: new Map() };
    return this.installed;
  }

  async restore(): Promise<InstalledPackage | undefined> {
    const manifestObj = await this.bucket.get(MANIFEST_KEY);
    if (manifestObj === null) return undefined;

    const stored = (await manifestObj.json()) as StoredManifest;
    const files = new Map<string, Uint8Array>();
    for (const path of stored.files) {
      const obj = await this.bucket.get(fileKey(stored.name, path));
      if (obj === null) {
        await this.clearStored();
        return undefined;
      }
      files.set(path, new Uint8Array(await obj.arrayBuffer()));
    }

    let model: CapsiumPackage;
    try {
      model = parsePackage(files);
    } catch {
      await this.clearStored();
      return undefined;
    }

    const validity = await this.verifyModel(model);
    if (!validity.valid) {
      await this.clearStored();
      return undefined;
    }

    this.installed = {
      model,
      contentHash: stored.contentHash,
      validity,
      dependencies: new Map(),
    };
    return this.installed;
  }

  async clear(): Promise<void> {
    this.installed = undefined;
    await this.clearStored();
  }

  private async clearStored(): Promise<void> {
    const manifestObj = await this.bucket.get(MANIFEST_KEY);
    if (manifestObj !== null) {
      const stored = (await manifestObj.json()) as StoredManifest;
      for (const path of stored.files) {
        await this.bucket.delete(fileKey(stored.name, path));
      }
    }
    await this.bucket.delete(MANIFEST_KEY);
  }

  private async verifyModel(model: CapsiumPackage): Promise<IntegrityReport> {
    if (model.security !== undefined && isPackageSigned(model.security)) {
      try {
        await assertPackageSignature(model.files, model.security, this.signatureProvider);
      } catch (error) {
        if (error instanceof SignatureError) {
          throw InstallRejection.verificationFailed(
            `package signature verification failed: ${error.message}`,
          );
        }
        throw error;
      }
    }
    return model.security !== undefined
      ? await verifyIntegrity(model.files, model.security, this.hashProvider)
      : { valid: true, checkedAt: new Date().toISOString(), issues: [] };
  }
}
