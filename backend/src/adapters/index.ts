import type { AdapterType } from '../types';
import type { ProviderAdapter } from './adapter.interface';
import { OpenAICompatibleAdapter } from './openai-compatible.adapter';
import { OpenRouterAdapter } from './openrouter.adapter';
import { GroqAdapter } from './groq.adapter';
import { CerebrasAdapter } from './cerebras.adapter';
import { GeminiAdapter } from './gemini.adapter';
import { GenericHttpAdapter } from './generic-http.adapter';

const openAiGeneric = new OpenAICompatibleAdapter();
const openRouter = new OpenRouterAdapter();
const groq = new GroqAdapter();
const cerebras = new CerebrasAdapter();
const gemini = new GeminiAdapter();
const genericHttp = new GenericHttpAdapter();

export function resolveAdapter(
  adapterType: AdapterType,
  baseUrl?: string,
  providerName?: string,
): ProviderAdapter {
  if (adapterType === 'gemini') return gemini;
  if (adapterType === 'generic_http') return genericHttp;

  const lowerUrl = (baseUrl ?? '').toLowerCase();
  const lowerName = (providerName ?? '').toLowerCase();

  if (lowerUrl.includes('openrouter.ai') || lowerName.includes('openrouter')) {
    return openRouter;
  }
  if (lowerUrl.includes('api.groq.com') || lowerName.includes('groq')) {
    return groq;
  }
  if (lowerUrl.includes('api.cerebras.ai') || lowerName.includes('cerebras')) {
    return cerebras;
  }
  return openAiGeneric;
}
