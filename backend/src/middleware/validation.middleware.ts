import { RelayNestError } from '../utils/errors';

/**
 * Reads a JSON request body bounded strictly by byte length BEFORE calling JSON.parse().
 * Prevents oversized payloads from consuming Worker memory/CPU and enforces 413 vs 400.
 */
export async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
  options?: { allowEmpty?: boolean },
): Promise<unknown> {
  const allowEmpty = options?.allowEmpty ?? false;
  const contentType = request.headers.get('content-type');
  if (contentType !== null) {
    const mediaType = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'Content-Type must be application/json.',
        type: 'invalid_request_error',
        retryable: false,
      });
    }
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new RelayNestError({
        httpStatus: 413,
        code: 'payload_too_large',
        message: `Request body exceeds maximum allowed size (${maxBytes} bytes).`,
        type: 'invalid_request_error',
        retryable: false,
      });
    }
  }

  if (!request.body) {
    if (allowEmpty) return {};
    throw new RelayNestError({
      httpStatus: 400,
      code: 'invalid_request',
      message: 'Request body is required and must be valid JSON.',
      type: 'invalid_request_error',
      retryable: false,
    });
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new RelayNestError({
            httpStatus: 413,
            code: 'payload_too_large',
            message: `Request body exceeds maximum allowed size (${maxBytes} bytes).`,
            type: 'invalid_request_error',
            retryable: false,
          });
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    if (err instanceof RelayNestError) throw err;
    throw new RelayNestError({
      httpStatus: 400,
      code: 'invalid_request',
      message: 'Failed to read request body.',
      type: 'invalid_request_error',
      retryable: false,
    });
  }

  if (totalBytes === 0) {
    if (allowEmpty) return {};
    throw new RelayNestError({
      httpStatus: 400,
      code: 'invalid_request',
      message: 'Request body must not be empty.',
      type: 'invalid_request_error',
      retryable: false,
    });
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder().decode(combined);
  if (allowEmpty && text.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RelayNestError({
      httpStatus: 400,
      code: 'invalid_request',
      message: 'Malformed JSON in request body.',
      type: 'invalid_request_error',
      retryable: false,
    });
  }
}

export async function readOptionalBoundedJsonBody(
  request: Request,
  maxBytes: number,
): Promise<unknown> {
  return readBoundedJsonBody(request, maxBytes, { allowEmpty: true });
}

export interface PaginationCursor {
  createdAt: number;
  id?: string;
}

export function normalizeCursorInput(
  cursor?: PaginationCursor | number,
): PaginationCursor | undefined {
  if (cursor === undefined) return undefined;
  return typeof cursor === 'number' ? { createdAt: cursor } : cursor;
}

export function buildCompositeCursorClause(
  cursor?: PaginationCursor | number,
): { sql: string | null; params: unknown[] } {
  const normalized = normalizeCursorInput(cursor);
  if (!normalized) return { sql: null, params: [] };
  if (normalized.id !== undefined) {
    return {
      sql: '(created_at < ? OR (created_at = ? AND id < ?))',
      params: [normalized.createdAt, normalized.createdAt, normalized.id],
    };
  }
  return {
    sql: 'created_at < ?',
    params: [normalized.createdAt],
  };
}

export function sliceCompositeCursorPage<T extends { created_at: number; id: string }>(
  rowsPlusOne: T[],
  limit: number,
): { items: T[]; next_cursor: string | null } {
  const hasMore = rowsPlusOne.length > limit;
  const items = hasMore ? rowsPlusOne.slice(0, limit) : rowsPlusOne;
  const last = items[items.length - 1];
  return {
    items,
    next_cursor: hasMore && last ? `${last.created_at}:${last.id}` : null,
  };
}

function parseCursorValue(rawCursor: string): PaginationCursor {
  const sepIdx = rawCursor.indexOf(':');
  if (sepIdx === -1) {
    const n = Number(rawCursor);
    if (!Number.isFinite(n) || n < 0) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Query parameter "cursor" must be a valid pagination cursor.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'cursor',
      });
    }
    return { createdAt: n };
  }

  const tsRaw = rawCursor.slice(0, sepIdx);
  const id = rawCursor.slice(sepIdx + 1);
  const ts = tsRaw.trim() === '' ? Number.NaN : Number(tsRaw);
  if (!Number.isFinite(ts) || ts < 0 || id.length === 0 || id.length > 256) {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Query parameter "cursor" must be a valid composite pagination cursor.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'cursor',
    });
  }
  return { createdAt: ts, id };
}

export function parsePaginationQuery(url: string): { limit: number; cursor?: PaginationCursor } {
  const parsed = new URL(url);
  const rawLimit = parsed.searchParams.get('limit');
  let limit = 50;
  if (rawLimit !== null && rawLimit !== '') {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new RelayNestError({
        httpStatus: 422,
        code: 'validation_failed',
        message: 'Query parameter "limit" must be an integer between 1 and 200.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'limit',
      });
    }
    limit = n;
  }

  const rawCursor = parsed.searchParams.get('cursor');
  const cursor =
    rawCursor !== null && rawCursor !== '' ? parseCursorValue(rawCursor) : undefined;

  return { limit, cursor };
}
