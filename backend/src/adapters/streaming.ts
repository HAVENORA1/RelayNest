import type { StreamTranslationHooks, UsageReport } from './adapter.interface';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeSseData(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

export function encodeSseDone(): Uint8Array {
  return encoder.encode('data: [DONE]\n\n');
}

export function encodeSseErrorEvent(messageSafe: string, requestId: string): Uint8Array {
  return encodeSseData({
    error: {
      code: 'provider_error',
      message: messageSafe,
      type: 'api_error',
      retryable: false,
      request_id: requestId,
    },
  });
}

function parseSseDataLines(
  buffer: string,
  onEventData: (dataStr: string) => void,
): string {
  const lines = buffer.split(/\r?\n/);
  const remainder = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data.length > 0) {
      onEventData(data);
    }
  }
  return remainder;
}

/**
 * Translates an OpenAI-compatible SSE stream, rewriting `id` and `model` to RelayNest's public values.
 * Never fabricates usage if the upstream provider omits it.
 */
export function createOpenAISseTranslator(
  requestedPublicModel: string,
  completionId: string,
  includeUsage: boolean,
  hooks?: StreamTranslationHooks,
): TransformStream<Uint8Array, Uint8Array> {
  let buffer = '';
  let sentDone = false;
  const created = Math.floor(Date.now() / 1000);

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (sentDone) return;
      buffer += decoder.decode(chunk, { stream: true });
      try {
        buffer = parseSseDataLines(buffer, (dataStr) => {
        if (dataStr === '[DONE]') {
          if (!sentDone) {
            controller.enqueue(encodeSseDone());
            sentDone = true;
          }
          return;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(dataStr) as Record<string, unknown>;
        } catch {
          throw new Error('Malformed JSON in upstream OpenAI SSE chunk');
        }
        if (parsed.error && typeof parsed.error === 'object') {
          throw new Error('Upstream SSE emitted error object');
        }

        const rawChoices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const choices = rawChoices.map((c, idx) => {
          const item = (c ?? {}) as Record<string, unknown>;
          const delta = (item.delta ?? {}) as Record<string, unknown>;
          const content = typeof delta.content === 'string' ? delta.content : undefined;
          if (content) {
            hooks?.onTextChunk?.(content);
          }
          return {
            index: typeof item.index === 'number' ? item.index : idx,
            delta: {
              ...(typeof delta.role === 'string' ? { role: delta.role } : {}),
              ...(content !== undefined ? { content } : {}),
            },
            finish_reason: typeof item.finish_reason === 'string' ? item.finish_reason : null,
          };
        });

        let usageOut: Record<string, number> | undefined;
        if (parsed.usage && typeof parsed.usage === 'object') {
          const u = parsed.usage as Record<string, unknown>;
          const inputTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : null;
          const outputTokens = typeof u.completion_tokens === 'number' ? u.completion_tokens : null;
          const totalTokens =
            typeof u.total_tokens === 'number'
              ? u.total_tokens
              : inputTokens !== null && outputTokens !== null
                ? inputTokens + outputTokens
                : null;
          if (inputTokens !== null || outputTokens !== null || totalTokens !== null) {
            const report: UsageReport = {
              inputTokens,
              outputTokens,
              totalTokens,
              source: 'provider_reported',
            };
            hooks?.onUsage?.(report);
            if (includeUsage) {
              usageOut = {
                ...(inputTokens !== null ? { prompt_tokens: inputTokens } : {}),
                ...(outputTokens !== null ? { completion_tokens: outputTokens } : {}),
                ...(totalTokens !== null ? { total_tokens: totalTokens } : {}),
              };
            }
          }
        }

        const outChunk: Record<string, unknown> = {
          id: completionId,
          object: 'chat.completion.chunk',
          created: typeof parsed.created === 'number' ? parsed.created : created,
          model: requestedPublicModel,
          choices,
        };
        if (usageOut) {
          outChunk.usage = usageOut;
        }
        controller.enqueue(encodeSseData(outChunk));
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Upstream stream failed mid-response.';
        if (hooks?.onError) {
          const errBytes = hooks.onError(msg);
          if (errBytes instanceof Uint8Array) {
            controller.enqueue(errBytes);
          }
          sentDone = true;
          controller.terminate();
          return;
        }
        throw err;
      }
    },
    flush(controller) {
      if (buffer.trim().length > 0) {
        parseSseDataLines(`${buffer}\n`, (dataStr) => {
          if (dataStr === '[DONE]' && !sentDone) {
            controller.enqueue(encodeSseDone());
            sentDone = true;
          }
        });
      }
      if (!sentDone) {
        controller.enqueue(encodeSseDone());
        sentDone = true;
      }
    },
  });
}

function mapGeminiFinishReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  switch (reason) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/**
 * Translates Gemini `:streamGenerateContent?alt=sse` chunks into OpenAI SSE chunks.
 */
export function createGeminiSseTranslator(
  requestedPublicModel: string,
  completionId: string,
  includeUsage: boolean,
  hooks?: StreamTranslationHooks,
): TransformStream<Uint8Array, Uint8Array> {
  let buffer = '';
  let sentRole = false;
  let terminated = false;
  let cumulativeText = '';
  let pendingUsage: UsageReport | null = null;
  const created = Math.floor(Date.now() / 1000);

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (terminated) return;
      buffer += decoder.decode(chunk, { stream: true });
      try {
        buffer = parseSseDataLines(buffer, (dataStr) => {
        if (dataStr === '[DONE]') return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(dataStr) as Record<string, unknown>;
        } catch {
          throw new Error('Malformed JSON in upstream Gemini SSE chunk');
        }

        if (parsed.error && typeof parsed.error === 'object') {
          throw new Error('Upstream Gemini SSE emitted error object');
        }

        const promptFeedback = parsed.promptFeedback as Record<string, unknown> | undefined;
        if (promptFeedback?.blockReason) {
          throw new Error('Prompt blocked by upstream safety policy');
        }

        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
        const cand = (candidates[0] ?? {}) as Record<string, unknown>;
        const content = (cand.content ?? {}) as Record<string, unknown>;
        const parts = Array.isArray(content.parts) ? content.parts : [];
        const chunkText = parts
          .map((p) => (p && typeof (p as Record<string, unknown>).text === 'string' ? (p as Record<string, unknown>).text : ''))
          .join('');

        let deltaText = '';
        if (chunkText.length > 0) {
          if (cumulativeText.length > 0 && chunkText.startsWith(cumulativeText)) {
            deltaText = chunkText.slice(cumulativeText.length);
            cumulativeText = chunkText;
          } else {
            deltaText = chunkText;
            cumulativeText += chunkText;
          }
        }

        const finishReason = mapGeminiFinishReason(cand.finishReason);

        if (deltaText.length > 0 || !sentRole || finishReason !== null) {
          const delta: Record<string, unknown> = {};
          if (!sentRole) {
            delta.role = 'assistant';
            sentRole = true;
          }
          if (deltaText.length > 0) {
            delta.content = deltaText;
            hooks?.onTextChunk?.(deltaText);
          }
          controller.enqueue(
            encodeSseData({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: requestedPublicModel,
              choices: [
                {
                  index: 0,
                  delta,
                  finish_reason: finishReason,
                },
              ],
            }),
          );
        }

        const um = parsed.usageMetadata as Record<string, unknown> | undefined;
        if (um && typeof um === 'object') {
          const inputTokens = typeof um.promptTokenCount === 'number' ? um.promptTokenCount : null;
          const outputTokens = typeof um.candidatesTokenCount === 'number' ? um.candidatesTokenCount : null;
          const totalTokens =
            typeof um.totalTokenCount === 'number'
              ? um.totalTokenCount
              : inputTokens !== null && outputTokens !== null
                ? inputTokens + outputTokens
                : null;
          if (inputTokens !== null || outputTokens !== null || totalTokens !== null) {
            pendingUsage = {
              inputTokens,
              outputTokens,
              totalTokens,
              source: 'provider_reported',
            };
            hooks?.onUsage?.(pendingUsage);
          }
        }
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Upstream Gemini stream failed mid-response.';
        if (hooks?.onError) {
          const errBytes = hooks.onError(msg);
          if (errBytes instanceof Uint8Array) {
            controller.enqueue(errBytes);
          }
          terminated = true;
          controller.terminate();
          return;
        }
        throw err;
      }
    },
    flush(controller) {
      if (terminated) return;
      if (includeUsage && pendingUsage) {
        controller.enqueue(
          encodeSseData({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: requestedPublicModel,
            choices: [],
            usage: {
              ...(pendingUsage.inputTokens !== null ? { prompt_tokens: pendingUsage.inputTokens } : {}),
              ...(pendingUsage.outputTokens !== null ? { completion_tokens: pendingUsage.outputTokens } : {}),
              ...(pendingUsage.totalTokens !== null ? { total_tokens: pendingUsage.totalTokens } : {}),
            },
          }),
        );
      }
      controller.enqueue(encodeSseDone());
    },
  });
}
