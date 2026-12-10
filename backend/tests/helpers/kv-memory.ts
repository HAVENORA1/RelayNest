export class MemoryKVNamespace implements KVNamespace {
  private readonly store = new Map<string, { value: string; expiresAt: number | null; metadata?: unknown }>();
  unavailable = false;
  writesCount = 0;
  readsCount = 0;

  private checkAvailable(): void {
    if (this.unavailable) {
      throw new Error('Simulated KV unavailable');
    }
  }

  get(key: string, options?: Partial<KVNamespaceGetOptions<undefined>>): Promise<string | null>;
  get(key: string, type: 'text'): Promise<string | null>;
  get<ExpectedValue = unknown>(key: string, type: 'json'): Promise<ExpectedValue | null>;
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  get(key: string, type: 'stream'): Promise<ReadableStream | null>;
  get(key: string, options?: KVNamespaceGetOptions<'text'>): Promise<string | null>;
  get<ExpectedValue = unknown>(key: string, options?: KVNamespaceGetOptions<'json'>): Promise<ExpectedValue | null>;
  get(key: string, options?: KVNamespaceGetOptions<'arrayBuffer'>): Promise<ArrayBuffer | null>;
  get(key: string, options?: KVNamespaceGetOptions<'stream'>): Promise<ReadableStream | null>;
  get(key: string[], type: 'text'): Promise<Map<string, string | null>>;
  get<ExpectedValue = unknown>(key: string[], type: 'json'): Promise<Map<string, ExpectedValue | null>>;
  get(key: string[], options?: Partial<KVNamespaceGetOptions<undefined>>): Promise<Map<string, string | null>>;
  get(key: string[], options?: KVNamespaceGetOptions<'text'>): Promise<Map<string, string | null>>;
  get<ExpectedValue = unknown>(key: string[], options?: KVNamespaceGetOptions<'json'>): Promise<Map<string, ExpectedValue | null>>;
  async get(key: string | string[], typeOrOpts?: unknown): Promise<unknown> {
    this.checkAvailable();
    this.readsCount += 1;
    const type =
      typeof typeOrOpts === 'string'
        ? typeOrOpts
        : (typeOrOpts as { type?: string } | undefined)?.type ?? 'text';
    if (Array.isArray(key)) {
      const out = new Map<string, unknown>();
      for (const k of key) {
        const entry = this.store.get(k);
        if (!entry || (entry.expiresAt !== null && Date.now() >= entry.expiresAt)) {
          if (entry) this.store.delete(k);
          out.set(k, null);
        } else {
          out.set(k, type === 'json' ? JSON.parse(entry.value) : entry.value);
        }
      }
      return out;
    }
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    if (type === 'json') {
      return JSON.parse(entry.value);
    }
    return entry.value;
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: KVNamespacePutOptions,
  ): Promise<void> {
    this.checkAvailable();
    this.writesCount += 1;
    const str = typeof value === 'string' ? value : new TextDecoder().decode(value as ArrayBuffer);
    let expiresAt: number | null = null;
    if (options?.expirationTtl) {
      expiresAt = Date.now() + options.expirationTtl * 1000;
    } else if (options?.expiration) {
      expiresAt = options.expiration * 1000;
    }
    this.store.set(key, { value: str, expiresAt, metadata: options?.metadata });
  }

  async delete(key: string): Promise<void> {
    this.checkAvailable();
    this.writesCount += 1;
    this.store.delete(key);
  }

  async list<Metadata = unknown>(): Promise<KVNamespaceListResult<Metadata, string>> {
    this.checkAvailable();
    const now = Date.now();
    const keys: Array<{ name: string; expiration?: number; metadata?: Metadata }> = [];
    for (const [k, v] of this.store.entries()) {
      if (v.expiresAt !== null && now >= v.expiresAt) {
        this.store.delete(k);
        continue;
      }
      keys.push({
        name: k,
        expiration: v.expiresAt ? Math.floor(v.expiresAt / 1000) : undefined,
        metadata: v.metadata as Metadata,
      });
    }
    return { keys, list_complete: true, cacheStatus: null };
  }

  getWithMetadata(): Promise<never> {
    throw new Error('getWithMetadata not implemented');
  }
}
