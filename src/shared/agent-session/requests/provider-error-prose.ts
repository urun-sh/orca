// A provider's error body that the agent CLI wrote into the chat as its own answer (omp sends a failed
// request's `errorMessage` as assistant text). It is not the agent's answer: nothing that reads a
// turn's answer (a Slack or GitHub reply, a run result, a preview) may take it as one, so the turn
// reads as having said nothing and ends through its failure, in Orca's words.

// The status line the CLI writes: an HTTP 4xx/5xx status, then the provider's body, all on one line.
const STATUS_LINE = /^[45]\d\d\s+\S/

// What only a provider's error body says: a JSON error envelope (Anthropic, OpenAI, OpenRouter), a
// retry hint omp appends, or the providers' own fixed wording.
const PROVIDER_BODY =
  /^[45]\d\d\s+\{\s*"(?:type"\s*:\s*"error"|error"\s*:)|\bretry-after-ms=\d+|\bKey limit exceeded\b|\bProvider returned error\b|\bIncorrect API key provided\b|\bThis request would exceed your account's rate limit\b|\bOverloaded\b/

/** True when the whole message is one line of a provider's error body, never an answer that quotes
 *  one: a second line, or words before the status code, make it the agent's own text. */
export function isProviderErrorProse(prose: string): boolean {
  const text = prose.trim()
  return !text.includes('\n') && STATUS_LINE.test(text) && PROVIDER_BODY.test(text)
}
