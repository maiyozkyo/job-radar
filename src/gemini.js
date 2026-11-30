// Gemini runner for job scoring: plain fetch to generateContent, no SDK.
// Free-tier calls may be used by Google to improve its products, so the prompt
// (job text plus profile) is the only thing sent; no keys or contact details.

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const TIMEOUT_MS = 90_000;

export class GeminiError extends Error {}

/** Options scoreJobs needs, from config.json. */
export const scoringOpts = (config) => ({ provider: config.scoringProvider ?? 'claude', geminiModel: config.geminiModel });

/**
 * Sends the prompt, asks for JSON, returns the reply text (parseArray accepts it).
 * Throws GeminiError on HTTP errors (429, 5xx), timeouts, blocked or empty replies.
 */
export async function runGemini(prompt, { apiKey, model, fetchFn = fetch, timeoutMs = TIMEOUT_MS }) {
  if (!apiKey) throw new GeminiError('no GEMINI_API_KEY');
  if (!model) throw new GeminiError('no geminiModel in config');
  let res;
  try {
    res = await fetchFn(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.3 },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new GeminiError(`gemini request failed: ${err.name === 'TimeoutError' ? 'timeout' : String(err.message).slice(0, 120)}`);
  }
  if (!res.ok) throw new GeminiError(`gemini HTTP ${res.status}`);
  let body;
  try { body = await res.json(); } catch { throw new GeminiError('gemini returned non-JSON'); }
  const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  if (!text.trim()) throw new GeminiError(`gemini empty reply${body?.promptFeedback?.blockReason ? ` (${body.promptFeedback.blockReason})` : ''}`);
  return text;
}
