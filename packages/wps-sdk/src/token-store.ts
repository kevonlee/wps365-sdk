import fs from 'node:fs';
import path from 'node:path';

/** Persisted token shape. Times are epoch milliseconds. */
export interface StoredToken {
  accessToken: string;
  tokenType?: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  scope?: string;
  raw?: Record<string, unknown>;
}

export interface TokenStore {
  get(key: string): Promise<StoredToken | undefined>;
  set(key: string, token: StoredToken): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  private readonly tokens = new Map<string, StoredToken>();
  async get(key: string): Promise<StoredToken | undefined> {
    const t = this.tokens.get(key);
    return t ? { ...t } : undefined;
  }
  async set(key: string, token: StoredToken): Promise<void> {
    this.tokens.set(key, { ...token });
  }
  async delete(key: string): Promise<void> {
    this.tokens.delete(key);
  }
}

/** JSON file store with 0600 permissions and atomic replace. */
export class FileTokenStore implements TokenStore {
  constructor(readonly filePath: string) {}

  private load(): Record<string, StoredToken> {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, StoredToken>) : {};
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
  }

  private save(all: Record<string, StoredToken>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch { /* best effort */ }
  }

  async get(key: string): Promise<StoredToken | undefined> {
    const t = this.load()[key];
    return t ? { ...t } : undefined;
  }
  async set(key: string, token: StoredToken): Promise<void> {
    const all = this.load();
    all[key] = { ...token };
    this.save(all);
  }
  async delete(key: string): Promise<void> {
    const all = this.load();
    if (key in all) {
      delete all[key];
      this.save(all);
    }
  }
}
