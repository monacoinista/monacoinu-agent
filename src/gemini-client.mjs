import { scrubSecrets } from './safety.mjs';

export const DEFAULT_GEMINI_MODELS = Object.freeze([
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
]);

const SAFETY_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'RECITATION',
  'BLOCKLIST',
  'SPII',
]);

export function resolveModelCandidates(preferredModel = '') {
  const ordered = [];
  const seen = new Set();
  const add = (m) => {
    const clean = String(m || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      ordered.push(clean);
    }
  };
  add(preferredModel);
  for (const m of DEFAULT_GEMINI_MODELS) add(m);
  return ordered;
}

export function createGeminiClient({
  apiKey = '',
  model = '',
  fetchImpl = fetch,
  timeoutMs = 25000,
  baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
} = {}) {
  const candidates = resolveModelCandidates(model);
  const cleanBase = String(baseUrl).replace(/\/+$/, '');

  async function generateText({
    systemInstruction,
    userPrompt,
    images = [],
    temperature = 0.7,
    jsonMode = false,
  } = {}) {
    if (!apiKey) {
      return { ok: false, errorCode: 'NO_GEMINI_KEY', text: null, model: null };
    }

    const generationConfig = { temperature };
    if (jsonMode) {
      generationConfig.responseMimeType = 'application/json';
    }

    const userParts = [{ text: String(userPrompt || '') }];
    for (const img of Array.isArray(images) ? images : []) {
      if (img?.mimeType && img?.dataBase64) {
        userParts.push({
          inlineData: {
            mimeType: String(img.mimeType),
            data: String(img.dataBase64),
          },
        });
      }
    }

    const payload = JSON.stringify({
      systemInstruction: {
        parts: [{ text: String(systemInstruction || '') }],
      },
      contents: [
        {
          role: 'user',
          parts: userParts,
        },
      ],
      generationConfig,
    });

    let lastCode = 'GEMINI_UNAVAILABLE';
    for (const candidate of candidates) {
      const url = `${cleanBase}/models/${encodeURIComponent(candidate)}:generateContent`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: payload,
          signal: ctrl.signal,
        });
      } catch (err) {
        lastCode = 'GEMINI_NETWORK';
        return {
          ok: false,
          errorCode: lastCode,
          errorHint: scrubSecrets(err?.message || err).slice(0, 120),
          text: null,
          model: candidate,
        };
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 200) {
        try {
          const json = await res.json();
          const blockReason = json?.promptFeedback?.blockReason;
          const finishReason = json?.candidates?.[0]?.finishReason;
          if (
            (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') ||
            SAFETY_FINISH_REASONS.has(finishReason)
          ) {
            return {
              ok: false,
              safetyBlocked: true,
              errorCode: 'GEMINI_SAFETY_BLOCKED',
              text: null,
              model: candidate,
            };
          }
          const text = json?.candidates?.[0]?.content?.parts
            ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
            .join('')
            .trim();
          if (text) {
            return { ok: true, text, model: candidate, errorCode: null };
          }
          return { ok: false, errorCode: 'GEMINI_EMPTY', text: null, model: candidate };
        } catch {
          return { ok: false, errorCode: 'GEMINI_PARSE', text: null, model: candidate };
        }
      }

      const errText = await res.text();
      if (res.status === 404) {
        lastCode = 'GEMINI_MODEL_404';
        continue;
      }
      if (res.status === 400 && /model|not found|not supported|deprecated|invalid/i.test(errText)) {
        lastCode = 'GEMINI_MODEL_400';
        continue;
      }

      return {
        ok: false,
        errorCode: `GEMINI_HTTP_${res.status}`,
        errorHint: scrubSecrets(errText).slice(0, 120),
        text: null,
        model: candidate,
      };
    }

    return { ok: false, errorCode: lastCode, text: null, model: null };
  }

  return { generateText, candidates };
}
