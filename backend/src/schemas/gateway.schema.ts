import { z } from 'zod';
import { RelayNestError } from '../utils/errors';

const ALLOWED_TOP_LEVEL_FIELDS = new Set([
  'model',
  'messages',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'stream',
  'stream_options',
  'user',
  'n',
]);

const ALLOWED_MESSAGE_FIELDS = new Set(['role', 'content']);
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);

const ChatCompletionBaseSchema = z.object({
  model: z.string().trim().min(1).max(200),
  messages: z
    .array(
      z.object({
        role: z.string(),
        content: z.unknown(),
      }),
    )
    .min(1)
    .max(200),
  temperature: z.number().finite().min(0).max(2).optional(),
  top_p: z.number().finite().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().max(1_000_000).optional(),
  max_completion_tokens: z.number().int().positive().max(1_000_000).optional(),
  stop: z.union([z.string().min(1).max(512), z.array(z.string().min(1).max(512)).min(1).max(4)]).optional(),
  presence_penalty: z.number().finite().min(-2).max(2).optional(),
  frequency_penalty: z.number().finite().min(-2).max(2).optional(),
  seed: z.number().int().optional(),
  stream: z.boolean().optional(),
  stream_options: z.record(z.string(), z.unknown()).optional(),
  user: z.string().min(1).max(256).optional(),
  n: z.number().int().optional(),
});

export interface ValidatedChatRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string[];
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stream: boolean;
  includeUsage: boolean;
  user?: string;
}

export function validateChatCompletionBody(
  raw: unknown,
  maxTotalTextChars = 100_000,
): ValidatedChatRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RelayNestError({
      httpStatus: 400,
      code: 'invalid_request',
      message: 'Request body must be a JSON object.',
      type: 'invalid_request_error',
      retryable: false,
    });
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TOP_LEVEL_FIELDS.has(key)) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'unsupported_parameter',
        message: `Parameter "${key}" is not supported in RelayNest v1.`,
        type: 'invalid_request_error',
        retryable: false,
        param: key,
      });
    }
  }

  if (obj.n !== undefined && obj.n !== 1) {
    throw new RelayNestError({
      httpStatus: 400,
      code: 'unsupported_parameter',
      message: 'Parameter "n" > 1 is not supported in RelayNest v1.',
      type: 'invalid_request_error',
      retryable: false,
      param: 'n',
    });
  }

  const parsed = ChatCompletionBaseSchema.safeParse(obj);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new RelayNestError({
      httpStatus: 400,
      code: 'invalid_request',
      message: first ? `${first.path.join('.') || 'body'}: ${first.message}` : 'Invalid request payload.',
      type: 'invalid_request_error',
      retryable: false,
      param: first && first.path[0] ? String(first.path[0]) : null,
    });
  }

  const data = parsed.data;
  const rawMessages = obj.messages as Array<Record<string, unknown>>;
  let totalChars = 0;
  const normalizedMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i]!;
    for (const mKey of Object.keys(msg)) {
      if (!ALLOWED_MESSAGE_FIELDS.has(mKey)) {
        throw new RelayNestError({
          httpStatus: 400,
          code: mKey === 'tool_calls' || mKey === 'function_call' ? 'content_not_supported' : 'unsupported_parameter',
          message: `Message field "${mKey}" is not supported in RelayNest v1.`,
          type: 'invalid_request_error',
          retryable: false,
          param: `messages[${i}].${mKey}`,
        });
      }
    }

    const role = String(msg.role);
    if (!ALLOWED_ROLES.has(role)) {
      throw new RelayNestError({
        httpStatus: 400,
        code: role === 'tool' || role === 'function' ? 'content_not_supported' : 'invalid_request',
        message: `Message role "${role}" is not supported in RelayNest v1.`,
        type: 'invalid_request_error',
        retryable: false,
        param: `messages[${i}].role`,
      });
    }

    if (typeof msg.content !== 'string') {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'content_not_supported',
        message: 'Only plain text string message content is supported in RelayNest v1.',
        type: 'invalid_request_error',
        retryable: false,
        param: `messages[${i}].content`,
      });
    }

    totalChars += msg.content.length;
    if (totalChars > maxTotalTextChars) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: `Total message text length exceeds configured limit (${maxTotalTextChars} chars).`,
        type: 'invalid_request_error',
        retryable: false,
        param: 'messages',
      });
    }

    normalizedMessages.push({
      role: role as 'system' | 'user' | 'assistant',
      content: msg.content,
    });
  }

  let maxTokens: number | undefined;
  if (data.max_tokens !== undefined && data.max_completion_tokens !== undefined) {
    if (data.max_tokens !== data.max_completion_tokens) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'Conflicting max_tokens and max_completion_tokens values are not allowed.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'max_completion_tokens',
      });
    }
    maxTokens = data.max_tokens;
  } else {
    maxTokens = data.max_tokens ?? data.max_completion_tokens;
  }

  const stream = data.stream ?? false;
  let includeUsage = false;
  if (data.stream_options !== undefined) {
    if (!stream) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'stream_options is only allowed when stream is true.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'stream_options',
      });
    }
    for (const sKey of Object.keys(data.stream_options)) {
      if (sKey !== 'include_usage') {
        throw new RelayNestError({
          httpStatus: 400,
          code: 'unsupported_parameter',
          message: `stream_options.${sKey} is not supported in RelayNest v1.`,
          type: 'invalid_request_error',
          retryable: false,
          param: `stream_options.${sKey}`,
        });
      }
    }
    if (
      data.stream_options.include_usage !== undefined &&
      typeof data.stream_options.include_usage !== 'boolean'
    ) {
      throw new RelayNestError({
        httpStatus: 400,
        code: 'invalid_request',
        message: 'stream_options.include_usage must be a boolean.',
        type: 'invalid_request_error',
        retryable: false,
        param: 'stream_options.include_usage',
      });
    }
    includeUsage = data.stream_options.include_usage ?? false;
  }

  const stop =
    data.stop === undefined ? undefined : Array.isArray(data.stop) ? data.stop : [data.stop];

  return {
    model: data.model,
    messages: normalizedMessages,
    temperature: data.temperature,
    topP: data.top_p,
    maxTokens,
    stop,
    presencePenalty: data.presence_penalty,
    frequencyPenalty: data.frequency_penalty,
    seed: data.seed,
    stream,
    includeUsage,
    user: data.user,
  };
}
