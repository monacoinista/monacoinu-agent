import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runHealth, runSlot } from './agent.mjs';
import { loadPersonaConfig, summarizePersonaConfig } from './prompt-builder.mjs';
import { loadMemory, saveMemory } from './memory.mjs';
import { AGENT_VERSION, MODEL_DISPLAY_NAME } from './version.mjs';

function loadDotEnvIfPresent(envPath = path.resolve('.env')) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function parseArgs(argv) {
  const opts = {
    command: '',
    slot: 'am',
    dryRun: undefined,
    mode: '',
    showBody: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.command = 'help';
      return opts;
    }
    if (a === '--version' || a === '-v') {
      opts.command = 'version';
      return opts;
    }
    if (
      !opts.command &&
      (a === 'health' ||
        a === 'run' ||
        a === 'inspect-persona' ||
        a === 'inspect-memory' ||
        a === 'reset-memory')
    ) {
      opts.command = a;
      continue;
    }
    if (a === '--slot') {
      const rawSlot = String(argv[++i] || '').trim().toLowerCase();
      opts.slot = rawSlot === 'pm' || /^s\d+$/.test(rawSlot) ? rawSlot : 'am';
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--live') {
      opts.dryRun = false;
    } else if (a === '--mode') {
      const m = argv[++i];
      opts.mode = m === 'draft' ? 'draft' : 'guest';
    } else if (a === '--show-body') {
      opts.showBody = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`monacoinu-agent CLI v${AGENT_VERSION} (${MODEL_DISPLAY_NAME})

Usage:
  node src/cli.mjs health
  node src/cli.mjs inspect-persona
  node src/cli.mjs inspect-memory
  node src/cli.mjs reset-memory
  node src/cli.mjs run [--slot am|pm] [--dry-run | --live] [--mode guest|draft] [--show-body]
  node src/cli.mjs --version
  node src/cli.mjs --help

Environment variables:
  MONACHAYA_BEARER_TOKEN   (required) Monachaya personal token
  GEMINI_API_KEY           (required for AI generation) Gemini API key
  PERSONA_NAME             (required for --live; blank prevents accidental cloning)
  PERSONA_FILE               (default: model/persona.example.json)
  CONTEXT_FILE               (default: model/monacoin-context.md)
  CONTEXT_FEED_URL           (default: https://portal.n-ista.org/data/feed.json; 'none' to disable)
  CURIOSITY_LEVEL            (low | medium | high, default: medium)
  MONACHAYA_MCP_ENDPOINT   (default: https://monachaya.party/mcp)
  GEMINI_MODEL             (default: gemini-3.8-flash with fallback)
  PREFERRED_THREAD_ID        (default: 268010112)
  ALLOWED_THREAD_IDS         (optional comma-separated allowlist for all posts)
  SKIP_ADMIN_THREADS         (true | false, default: true; skip notice/official threads when roaming)
  ALLOW_FALLBACK             (true | false, default: false; avoid off-topic generic greetings)
  ENABLE_VISION              (true | false, default: true; whitelisted image/Monacard vision)
  MEDIA_ALLOWED_HOSTS        (optional comma-separated HTTPS host allowlist for images)
  ALLOW_SHARE_MASTER_ADDRESS (true | false, default: false; allow exact-match Master address in giveaways)
  MASTER_MONACOIN_ADDRESS    (optional override; defaults to get_rules owner_address)
  POST_MODE                  (guest | draft, default: guest)
  ALLOW_TICKET               (true | false, default: false)
  DAILY_POST_LIMIT           (owner-agreed posts/day JST, default: 2)
  DAILY_TICKET_LIMIT         (tickets/day JST, default: same as DAILY_POST_LIMIT)
  TICKET_ALLOWED_SLOTS       (comma-separated am,pm, default: am,pm)
  TICKET_MIN_REMAINING       (stop using tickets at or below this count, default: 0)
  TICKET_REQUIRE_AI          (true | false, default: true; never spend on fallback)
  TICKET_ALLOWED_THREAD_IDS  (optional comma-separated thread IDs for tickets)
  STATE_FILE                 (default: .local/daily-state.json)
  ENABLE_MEMORY              (true | false, default: true; safe 1-line summarized memory & recall)
  MEMORY_FILE                (default: .local/memory.json)
  DRY_RUN                    (true | false, default: true)
  IDEMPOTENCY_PREFIX       (default: monachaya-agent)
  SHOW_DRY_RUN_BODY        (true | false, default: false; local only)
  LOG_POST_URL             (true | false, default: false; keep false on public repos to avoid linking accounts)
  BLOG_RSS_URL             (optional public RSS URL)
  NOTIFY_WEBHOOK_URL       (optional HTTPS webhook URL: Discord / Slack / Google Chat)
  NOTIFY_EVENTS            (default: posted,draft_created,error; or 'all' / 'none')
  NOTIFY_INCLUDE_URL       (true | false, default: true; include post/draft URL in webhook notification)
`);
}

function buildConfigFromEnv(opts) {
  const dryRun =
    opts.dryRun !== undefined ? opts.dryRun : process.env.DRY_RUN !== 'false';
  const postMode =
    opts.mode || (process.env.POST_MODE === 'draft' ? 'draft' : 'guest');

  return {
    monachayaToken: process.env.MONACHAYA_BEARER_TOKEN || '',
    mcpEndpoint: process.env.MONACHAYA_MCP_ENDPOINT || 'https://monachaya.party/mcp',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || '',
    personaName: process.env.PERSONA_NAME || '',
    personaFile: process.env.PERSONA_FILE || 'model/persona.example.json',
    contextFile: process.env.CONTEXT_FILE !== undefined ? process.env.CONTEXT_FILE : 'model/monacoin-context.md',
    contextFeedUrl:
      process.env.CONTEXT_FEED_URL !== undefined
        ? process.env.CONTEXT_FEED_URL
        : 'https://portal.n-ista.org/data/feed.json',
    curiosityLevel: process.env.CURIOSITY_LEVEL || '',
    preferredThreadId: process.env.PREFERRED_THREAD_ID || '268010112',
    allowedThreadIds: process.env.ALLOWED_THREAD_IDS || '',
    skipAdminThreads: process.env.SKIP_ADMIN_THREADS !== 'false',
    allowFallback: process.env.ALLOW_FALLBACK === 'true',
    enableVision: process.env.ENABLE_VISION !== 'false',
    mediaAllowedHosts: process.env.MEDIA_ALLOWED_HOSTS || '',
    allowShareMasterAddress: process.env.ALLOW_SHARE_MASTER_ADDRESS === 'true',
    masterMonacoinAddress: process.env.MASTER_MONACOIN_ADDRESS || '',
    postMode,
    allowTicket: process.env.ALLOW_TICKET === 'true',
    dailyPostLimit: process.env.DAILY_POST_LIMIT,
    dailyTicketLimit: process.env.DAILY_TICKET_LIMIT,
    ticketAllowedSlots: process.env.TICKET_ALLOWED_SLOTS,
    ticketMinRemaining: process.env.TICKET_MIN_REMAINING,
    ticketRequireAi: process.env.TICKET_REQUIRE_AI !== 'false',
    ticketAllowedThreadIds: process.env.TICKET_ALLOWED_THREAD_IDS || '',
    stateFile: process.env.STATE_FILE || '.local/daily-state.json',
    enableMemory: process.env.ENABLE_MEMORY !== 'false',
    memoryFile: process.env.MEMORY_FILE || '.local/memory.json',
    dryRun,
    showDryRunBody: opts.showBody || process.env.SHOW_DRY_RUN_BODY === 'true',
    logPostUrl: process.env.LOG_POST_URL === 'true',
    idempotencyPrefix: process.env.IDEMPOTENCY_PREFIX || 'monachaya-agent',
    blogRssUrl: process.env.BLOG_RSS_URL || '',
    notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL || '',
    notifyEvents:
      process.env.NOTIFY_EVENTS !== undefined
        ? process.env.NOTIFY_EVENTS
        : 'posted,draft_created,error',
    notifyIncludeUrl: process.env.NOTIFY_INCLUDE_URL !== 'false',
    slot: opts.slot,
  };
}

async function main() {
  loadDotEnvIfPresent();
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.command || opts.command === 'help') {
    printHelp();
    return;
  }
  if (opts.command === 'version') {
    console.log(`monacoinu-agent v${AGENT_VERSION} (${MODEL_DISPLAY_NAME})`);
    return;
  }

  const config = buildConfigFromEnv(opts);
  if (opts.command === 'inspect-memory') {
    const mem = loadMemory(config.memoryFile || '.local/memory.json');
    console.log(
      JSON.stringify(
        {
          agentVersion: AGENT_VERSION,
          enabled: config.enableMemory,
          count: mem.entries.length,
          entries: mem.entries,
        },
        null,
        2
      )
    );
    return;
  }
  if (opts.command === 'reset-memory') {
    saveMemory(config.memoryFile || '.local/memory.json', { version: 1, entries: [] });
    console.log(JSON.stringify({ ok: true, count: 0 }));
    return;
  }
  if (opts.command === 'inspect-persona') {
    const persona = loadPersonaConfig({
      personaFile: config.personaFile || 'model/persona.example.json',
      personaNameOverride: config.personaName || '',
      curiosityLevelOverride: config.curiosityLevel || '',
    });
    console.log(JSON.stringify(summarizePersonaConfig(persona), null, 2));
    return;
  }
  if (opts.command === 'health') {
    const summary = await runHealth(config);
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.allOk) process.exit(1);
    return;
  }

  const { summary, previewBody } = await runSlot(config);
  console.log(JSON.stringify(summary, null, 2));
  if (previewBody !== undefined) {
    console.log('\n--- dry-run preview body (local only; keep off in public CI) ---');
    console.log(previewBody);
  }
  if (summary.result === 'error') {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(JSON.stringify({ result: 'error', errorCode: 'CLI_ERROR', message: String(err?.message || err) }));
    process.exit(1);
  });
}
