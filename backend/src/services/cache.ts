import { safeLog } from '../utils/redact';

export const MODELS_PUBLIC_CACHE_KEY = 'models:public:v1';
export const MODELS_PUBLIC_TTL_SECONDS = 300;

export async function invalidatePublicModelsCache(kv?: KVNamespace): Promise<void> {
  if (!kv) return;
  try {
    await kv.delete(MODELS_PUBLIC_CACHE_KEY);
  } catch (err) {
    safeLog('warn', 'kv_invalidation_failed', {
      key: MODELS_PUBLIC_CACHE_KEY,
      error: err instanceof Error ? err.message : 'unknown',
    });
  }
}

export async function readPublicModelsCache(kv?: KVNamespace): Promise<unknown | null> {
  if (!kv) return null;
  try {
    return await kv.get(MODELS_PUBLIC_CACHE_KEY, 'json');
  } catch (err) {
    safeLog('warn', 'kv_read_failed', {
      key: MODELS_PUBLIC_CACHE_KEY,
      error: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  }
}

export async function writePublicModelsCache(kv: KVNamespace | undefined, payload: unknown): Promise<void> {
  if (!kv) return;
  try {
    await kv.put(MODELS_PUBLIC_CACHE_KEY, JSON.stringify(payload), {
      expirationTtl: MODELS_PUBLIC_TTL_SECONDS,
    });
  } catch (err) {
    safeLog('warn', 'kv_write_failed', {
      key: MODELS_PUBLIC_CACHE_KEY,
      error: err instanceof Error ? err.message : 'unknown',
    });
  }
}
