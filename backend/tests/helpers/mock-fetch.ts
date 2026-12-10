export type FetchHandler = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response> | Response;

export interface CapturedFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  aborted: boolean;
}

export class MockFetchController {
  readonly calls: CapturedFetchCall[] = [];
  private handlers: FetchHandler[] = [];
  private defaultHandler: FetchHandler | null = null;
  private readonly originalFetch = globalThis.fetch;

  install(): void {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      }
      const body = typeof init?.body === 'string' ? init.body : null;
      const record: CapturedFetchCall = { url, method, headers, body, aborted: false };
      this.calls.push(record);

      if (init?.signal) {
        if (init.signal.aborted) {
          record.aborted = true;
          throw new DOMException('The operation was aborted', 'AbortError');
        }
        init.signal.addEventListener('abort', () => {
          record.aborted = true;
        });
      }

      const handler = this.handlers.shift() ?? this.defaultHandler;
      if (!handler) {
        throw new Error(`Unexpected unmocked fetch call to ${method} ${url}`);
      }
      return handler(input, init);
    }) as typeof fetch;
  }

  restore(): void {
    globalThis.fetch = this.originalFetch;
  }

  enqueue(handler: FetchHandler): void {
    this.handlers.push(handler);
  }

  setDefault(handler: FetchHandler): void {
    this.defaultHandler = handler;
  }

  reset(): void {
    this.calls.length = 0;
    this.handlers = [];
    this.defaultHandler = null;
  }
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function sseResponse(chunks: string[], status = 200, delayMs = 0): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}
