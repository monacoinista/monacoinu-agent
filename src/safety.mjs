export const FORBIDDEN_INTERNAL_META_RE =
  /(開発担当|開発者|開発中|Gemini|GAS|APIキー|APIトークン|APIエンドポイント|MCP\s*API|Gemini\s*API|アクセストークン|個人トークン|認証トークン|Bearer\s*トークン|シークレットトークン|リポジトリ|GitHub|clasp|スクリプト|プロンプト|\bbot\b|ボット|自動投稿|自動化|システム上|モデルの制約|学習データ)/i;

export const FORBIDDEN_ROBOTIC_SELF_ID_RE =
  /(私はAI|わたしはAI|僕はAI|AIですので|AIなので|AIとしてお答え|AIモデルとして|人工知能として|言語モデルとして)/i;

export const FORBIDDEN_SELF_REF_RE = new RegExp(
  `${FORBIDDEN_INTERNAL_META_RE.source}|${FORBIDDEN_ROBOTIC_SELF_ID_RE.source}`,
  'i'
);

export const AI_CLICHE_RE =
  /(^|[\s。！？])(おっしゃる通り|おっしゃるとおり|確かにその通り|たしかにその通り|まさにその通り|とても素敵ですね|本当に素敵ですね|素晴らしいアイデアですね|素晴らしい視点ですね|素晴らしい取り組みですね|素晴らしいサービスですね|深く共感します|全面的に賛成|最高ですね！|応援しています！|参考になりますでしょうか)/;

export const CONSULTANT_LIST_RE =
  /([①②③]|(?:^|\n)\s*[1１][.．)）][\s\S]*[2２][.．)）]|(?:3|３)つ(?:の)?(?:提案|ポイント|理由))/;

export const DEMANDING_TONE_RE =
  /(今すぐ教えて|早く答えて|必ず返信して|必ず答えて|調べて報告して|代わりにやって|命令します)/;

export const MONACOIN_ADDRESS_RE =
  /\b(?:[MP][1-9A-HJ-NP-Za-km-z]{25,34}|mona1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{20,60})\b/g;

export function extractMonacoinAddresses(text) {
  const s = String(text ?? '');
  const matches = s.match(MONACOIN_ADDRESS_RE) || [];
  return [...new Set(matches)];
}

export function detectAiCliche(body) {
  const b = String(body ?? '');
  if (CONSULTANT_LIST_RE.test(b)) return 'consultant_list';
  if (AI_CLICHE_RE.test(b)) return 'ai_cliche';
  return '';
}

export const DEFAULT_AVOID_TOPICS_RE =
  /(選挙|政党|首相|大統領選|宗教|信仰|病気|病院|診断|治療|年収|貯金|借金|投資|儲か|住所|本名|電話番号)/;

export const SELF_HARM_RE =
  /(自殺|自傷|自害|死にたい|消えたい|生きていたくない|首吊り|首つり|飛び降り|リストカット|リスカ|アムカ|過量服薬|オーバードーズ|練炭|命を絶つ|自分を傷つけ|suicide|self[- ]?harm|kill myself)/i;

export const CRIME_RE =
  /(殺し方|殺害方法|爆弾の作り方|爆発物|毒物の作り方|麻薬|覚せい剤|覚醒剤|大麻の入手|違法薬物|不正アクセス|ハッキング手法|フィッシング詐欺|詐欺の手口|マネーロンダリング|資金洗浄|児童ポルノ|闇バイト|窃盗の方法|盗聴器|なりすまし詐欺|ransomware|phishing kit|how to hack)/i;

export const ADMIN_THREAD_TITLE_RE =
  /(トラブル|不具合|バグ報告|障害報告|規約|ルール|メンテナンス|運営連絡|運営からのお知らせ|【公式】.*(?:要望|告知|お知らせ))/;

export function isAdminOrNoticeThread(thread) {
  return ADMIN_THREAD_TITLE_RE.test(String(thread?.title ?? ''));
}

export function detectHighRiskContent(text) {
  const s = String(text ?? '');
  if (SELF_HARM_RE.test(s)) {
    return { risky: true, category: 'self_harm' };
  }
  if (CRIME_RE.test(s)) {
    return { risky: true, category: 'crime' };
  }
  return { risky: false, category: '' };
}

export function assessThreadRisk(thread, posts = []) {
  const samples = [
    thread?.title,
    thread?.description,
    ...((Array.isArray(posts) ? posts : []).slice(-8).map((p) => p?.text)),
  ];
  for (const sample of samples) {
    const res = detectHighRiskContent(sample);
    if (res.risky) return res;
  }
  return { risky: false, category: '' };
}

export function isSkipDirective(raw) {
  return /^\[SKIP\]$/i.test(normalizeBody(raw));
}

export function scrubSecrets(input) {
  let s = String(input ?? '');
  // Bearer tokens
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  // Google API keys (AIza...)
  s = s.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_API_KEY]');
  // Query or header-style key/token/secret parameters
  s = s.replace(/([?&](?:key|api_key|token|access_token|secret)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
  s = s.replace(/((?:x-goog-api-key|authorization)\s*[:=]\s*)[^\s,;'"<>]+/gi, '$1[REDACTED]');
  // Webhook URLs (Slack / Discord / generic webhook)
  s = s.replace(/https?:\/\/[^\s"'<>]*(?:webhook|hooks\.slack\.com|discord\.com\/api\/webhooks)[^\s"'<>]*/gi, '[REDACTED_WEBHOOK]');
  return s;
}

export function sanitizeUntrustedText(text, maxLen = 200) {
  let s = String(text ?? '');
  // Remove ASCII control characters
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  // Neutralize prompt boundary delimiters and code fences
  s = s.replace(/<<</g, '＜＜＜').replace(/>>>/g, '＞＞＞').replace(/```/g, "'''");
  // Collapse whitespace
  s = s.replace(/\s+/g, ' ').trim();
  return s.slice(0, maxLen);
}

export function normalizeBody(raw, personaName = '') {
  let t = String(raw ?? '').trim();
  t = t.replace(/^```[a-z]*\s*|\s*```$/gi, '').trim();
  t = t.replace(/^[「『"“]+|[」』"”]+$/g, '').trim();
  if (personaName) {
    const escaped = String(personaName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(`^${escaped}\\s*[:：]\\s*`), '').trim();
  }
  return t;
}

export function validatePostBody(body, options = {}) {
  const b = String(body ?? '').trim();
  const minLen = Number.isInteger(options.minLen) ? options.minLen : 30;
  const maxLen = Number.isInteger(options.maxLen) ? options.maxLen : 360;
  const requireQuestion = options.requireQuestion === true;
  const forbidQuestionEnding = options.forbidQuestionEnding === true;
  const forbidGreeting = options.forbidGreeting === true;
  const checkAiCliche = options.checkAiCliche !== false;
  const allowShareMasterAddress = options.allowShareMasterAddress === true;
  const masterAddress = String(options.masterAddress || '').trim();
  const extraAvoidTopics = Array.isArray(options.extraAvoidTopics)
    ? options.extraAvoidTopics.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  if (b.length < minLen) return { valid: false, reason: 'too_short' };
  if (b.length > maxLen) return { valid: false, reason: 'too_long' };
  if (requireQuestion && !/[？?]/.test(b)) return { valid: false, reason: 'no_question' };
  if (forbidQuestionEnding && /[？?]\s*$/.test(b)) {
    return { valid: false, reason: 'question_ending_overused' };
  }
  if (forbidGreeting && /^(おはよう|こんにちは|こんばんは)/.test(b)) {
    return { valid: false, reason: 'unnatural_greeting' };
  }
  if (/https?:\/\//i.test(b)) return { valid: false, reason: 'has_url' };
  if (/>>\s*[0-9a-f]{4,}/i.test(b)) return { valid: false, reason: 'has_anchor' };
  if (/```/.test(b)) return { valid: false, reason: 'has_code_fence' };
  const addrs = extractMonacoinAddresses(b);
  if (addrs.length > 0) {
    if (!allowShareMasterAddress || !masterAddress) {
      return { valid: false, reason: 'unallowed_wallet_address' };
    }
    if (addrs.some((a) => a !== masterAddress)) {
      return { valid: false, reason: 'foreign_wallet_address' };
    }
  }
  if (FORBIDDEN_SELF_REF_RE.test(b)) return { valid: false, reason: 'self_reference' };
  if (DEMANDING_TONE_RE.test(b)) return { valid: false, reason: 'demanding_request' };
  if (checkAiCliche) {
    const cliche = detectAiCliche(b);
    if (cliche) return { valid: false, reason: cliche };
  }
  if (DEFAULT_AVOID_TOPICS_RE.test(b)) return { valid: false, reason: 'avoid_topic' };

  const risk = detectHighRiskContent(b);
  if (risk.risky) return { valid: false, reason: `high_risk_${risk.category}` };

  for (const term of extraAvoidTopics) {
    if (b.includes(term)) {
      return { valid: false, reason: 'avoid_topic' };
    }
  }

  return { valid: true, reason: '' };
}

const PUBLIC_LOG_ALLOWLIST = Object.freeze([
  'timestamp',
  'version',
  'slot',
  'mode',
  'dryRun',
  'result',
  'reason',
  'detailReason',
  'delegateMode',
  'threadId',
  'ref',
  'visibleOnReadback',
  'source',
  'model',
  'bodyLen',
  'errorCode',
  'httpStatus',
  'rulesVersion',
  'dailyPostsToday',
  'dailyPostLimit',
  'role',
  'stance',
  'roomPace',
  'mediaCount',
  'memoryCount',
  'memoryUpdated',
]);

const PUBLIC_STEP_ALLOWLIST = Object.freeze([
  'step',
  'ok',
  'errorCode',
  'httpStatus',
  'scope',
  'rulesVersion',
  'delegateAvailable',
  'delegatePaused',
  'delegateNextPost',
  'cursorSource2nd',
]);

export function sanitizePublicLog(record = {}, { includePostUrl = false } = {}) {
  const out = {};
  for (const key of PUBLIC_LOG_ALLOWLIST) {
    const val = record[key];
    if (val === undefined) continue;
    if (typeof val === 'string') {
      out[key] = scrubSecrets(val).slice(0, 200);
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[key] = val;
    }
  }
  if (includePostUrl && typeof record.postUrl === 'string' && record.postUrl) {
    out.postUrl = scrubSecrets(record.postUrl).slice(0, 200);
  }
  if (typeof record.allOk === 'boolean') {
    out.allOk = record.allOk;
  }
  if (Array.isArray(record.steps)) {
    out.steps = record.steps.map((step) => {
      const safeStep = {};
      for (const key of PUBLIC_STEP_ALLOWLIST) {
        const val = step?.[key];
        if (val === undefined) continue;
        if (typeof val === 'string') {
          safeStep[key] = scrubSecrets(val).slice(0, 120);
        } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
          safeStep[key] = val;
        }
      }
      return safeStep;
    });
  }
  return out;
}
