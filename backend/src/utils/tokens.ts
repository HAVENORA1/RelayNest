/**
 * Conservative heuristic token estimator (UTF-8 character count / 4).
 * Always stored separately and labelled "estimated" — never treated as provider-reported.
 */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateInputTokens(messages: Array<{ role: string; content: string }>): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.role.length + m.content.length + 4;
  }
  return chars === 0 ? 0 : Math.max(1, Math.ceil(chars / 4));
}
