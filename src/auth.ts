import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";

interface PersistedAuthFile {
  deviceId?: string;
  credentials?: Record<string, Credential>;
}

/**
 * Atomic, 0600 file-backed CredentialStore for pi-ai OAuth tokens.
 * Serializes read-modify-write per provider so rotated refresh tokens never race.
 */
export class FileCredentialStore implements CredentialStore {
  readonly #path: string;
  readonly #chains = new Map<string, Promise<unknown>>();

  constructor(path: string) {
    this.#path = path;
  }

  getDeviceId(): string {
    const data = this.#readFile();
    if (typeof data.deviceId === "string" && data.deviceId.length > 0) {
      return data.deviceId;
    }
    const id = randomUUID();
    this.#writeFile({ ...data, deviceId: id });
    return id;
  }

  #readFile(): PersistedAuthFile {
    if (!existsSync(this.#path)) return {};
    try {
      const raw = readFileSync(this.#path, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as PersistedAuthFile;
      }
      return {};
    } catch {
      return {};
    }
  }

  #writeFile(data: PersistedAuthFile): void {
    const dir = dirname(this.#path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.#path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.#path);
    chmodSync(this.#path, 0o600);
  }

  #enqueue<T>(providerId: string, task: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    options?.signal?.throwIfAborted();
    const prev = this.#chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await prev.catch(() => {});
      options?.signal?.throwIfAborted();
      return task();
    })();
    const tail = queued.catch(() => {});
    this.#chains.set(providerId, tail);
    void tail.then(() => {
      if (this.#chains.get(providerId) === tail) this.#chains.delete(providerId);
    });
    return queued;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const data = this.#readFile();
    return data.credentials?.[providerId];
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const data = this.#readFile();
    const entries = Object.entries(data.credentials ?? {});
    return entries.map(([providerId, cred]) => ({ providerId, type: cred.type }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.#enqueue(
      providerId,
      async () => {
        const data = this.#readFile();
        const current = data.credentials?.[providerId];
        const next = await fn(current);
        options?.signal?.throwIfAborted();
        if (next !== undefined) {
          this.#writeFile({
            ...data,
            credentials: { ...(data.credentials ?? {}), [providerId]: next },
          });
        }
        return next ?? current;
      },
      options,
    );
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.#enqueue(
      providerId,
      async () => {
        const data = this.#readFile();
        if (!data.credentials || !(providerId in data.credentials)) return;
        const rest = { ...data.credentials };
        delete rest[providerId];
        this.#writeFile({ ...data, credentials: rest });
      },
      options,
    );
  }
}
