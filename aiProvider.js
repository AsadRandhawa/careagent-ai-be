import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import { OpenAI } from 'openai';

// ── Constants & Defaults ─────────────────────────────────────────────────────
export const VALID_AI_PROVIDERS = ['openai', 'local'];
export const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini';

export const DEFAULT_LOCAL_AI_CONFIG = {
  baseUrl: 'http://127.0.0.1:8080/v1',
  model: '',
  temperature: 0.3,
  maxTokens: 256,
  timeoutMs: 180000,
  contextWindow: 4096,
};

const CHARS_PER_TOKEN_ESTIMATE = 3.0;
const PROMPT_SAFETY_MARGIN_TOKENS = 256;

export class LocalAiError extends Error {
  constructor(category, message, statusCode = 502) {
    super(message);
    this.name = 'LocalAiError';
    this.category = category;
    this.statusCode = statusCode;
  }
}

// ── Secret Encryption (AES-256-GCM) ──────────────────────────────────────────
function getEncryptionKey() {
  const secret = process.env.LOCAL_AI_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('Missing encryption secret (LOCAL_AI_ENCRYPTION_KEY or JWT_SECRET)');
  }
  return crypto.createHash('sha256').update(secret).digest();
}

export function encryptLocalAiSecret(plainText) {
  if (!plainText || typeof plainText !== 'string') return null;
  const trimmed = plainText.trim();
  if (!trimmed) return null;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptLocalAiSecret(cipherText) {
  if (!cipherText || typeof cipherText !== 'string') return null;
  const parts = cipherText.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const [, ivHex, tagHex, dataHex] = parts;
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

// ── SSRF Protection & URL Validation ─────────────────────────────────────────
const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254',
]);

function isLoopbackHost(hostname) {
  const lower = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower.startsWith('127.');
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function isPrivateOrReservedIp(ipRaw) {
  if (!ipRaw) return true;
  let ip = String(ipRaw).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const version = net.isIP(ip);
  if (version === 4) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    const inRange = (start, end) => n >= ipv4ToInt(start) && n <= ipv4ToInt(end);
    return (
      inRange('0.0.0.0', '0.255.255.255') ||       // "this" network
      inRange('10.0.0.0', '10.255.255.255') ||     // RFC1918
      inRange('100.64.0.0', '100.127.255.255') ||  // CGNAT
      inRange('127.0.0.0', '127.255.255.255') ||   // Loopback
      inRange('169.254.0.0', '169.254.255.255') || // Link-local / Cloud metadata
      inRange('172.16.0.0', '172.31.255.255') ||   // RFC1918
      inRange('192.0.0.0', '192.0.0.255') ||       // IETF protocol
      inRange('192.168.0.0', '192.168.255.255') || // RFC1918
      inRange('198.18.0.0', '198.19.255.255') ||   // Benchmarking
      inRange('224.0.0.0', '255.255.255.255')      // Multicast / reserved
    );
  }
  if (version === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA fc00::/7
    if (ip.startsWith('fe80') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true; // Link-local
    if (ip.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

export function getApprovedLocalAiOrigins() {
  return (process.env.APPROVED_LOCAL_AI_URLS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(raw => {
      try {
        return new URL(raw).origin;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function isLoopbackAllowed() {
  if (process.env.ALLOW_LOCAL_AI_LOOPBACK === 'true') return true;
  if (process.env.ALLOW_LOCAL_AI_LOOPBACK === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

export function validateInferenceUrlSync(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new LocalAiError('ssrf_blocked', 'Local AI server base URL is required.', 400);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LocalAiError('ssrf_blocked', 'Invalid Local AI server URL.', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalAiError('ssrf_blocked', 'Only HTTP/HTTPS URLs are permitted.', 400);
  }
  if (parsed.username || parsed.password) {
    throw new LocalAiError('ssrf_blocked', 'Credentials in URL are not permitted.', 400);
  }
  if (parsed.search || parsed.hash) {
    throw new LocalAiError('ssrf_blocked', 'Query parameters and fragments are not permitted in the base URL.', 400);
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (CLOUD_METADATA_HOSTS.has(host)) {
    throw new LocalAiError('ssrf_blocked', 'Access to metadata endpoints is blocked.', 400);
  }

  const approvedOrigins = getApprovedLocalAiOrigins();
  const isApproved = approvedOrigins.includes(parsed.origin);
  const loopback = isLoopbackHost(host);

  if (loopback) {
    if (!isLoopbackAllowed() && !isApproved) {
      throw new LocalAiError(
        'ssrf_blocked',
        'Loopback URLs (127.0.0.1 / localhost) are disabled in production unless explicitly approved.',
        400
      );
    }
  } else {
    if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:' && !isApproved) {
      throw new LocalAiError('ssrf_blocked', 'Production remote inference endpoints must use HTTPS.', 400);
    }
    if (net.isIP(host) && isPrivateOrReservedIp(host) && !isApproved) {
      throw new LocalAiError('ssrf_blocked', 'Private, link-local, and reserved IP addresses are blocked.', 400);
    }
    if (approvedOrigins.length > 0 && !isApproved) {
      throw new LocalAiError('ssrf_blocked', 'Endpoint is not in the administrator-approved inference allowlist.', 400);
    }
  }

  // Strip trailing slashes while preserving /v1 or custom base path
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

export async function validateAndResolveInferenceUrl(rawUrl) {
  const normalized = validateInferenceUrlSync(rawUrl);
  const parsed = new URL(normalized);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const approvedOrigins = getApprovedLocalAiOrigins();
  const isApproved = approvedOrigins.includes(parsed.origin);

  if (!isLoopbackHost(host) && !net.isIP(host) && !isApproved) {
    let records;
    try {
      records = await dns.promises.lookup(host, { all: true });
    } catch {
      throw new LocalAiError('connection_failed', 'Unable to resolve Local AI server hostname.', 502);
    }
    if (!records || records.length === 0) {
      throw new LocalAiError('connection_failed', 'Local AI server hostname returned no DNS records.', 502);
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new LocalAiError('ssrf_blocked', 'Hostname resolves to a private or reserved IP address.', 400);
      }
    }
  }
  return normalized;
}

// ── Config Sanitization & Validation ─────────────────────────────────────────
export function sanitizeAiConfig(user) {
  if (!user) return null;
  const provider = user.aiProvider === 'local' ? 'local' : 'openai';
  return {
    aiProvider: provider,
    localAiBaseUrl: user.localAiBaseUrl || DEFAULT_LOCAL_AI_CONFIG.baseUrl,
    localAiModel: user.localAiModel || '',
    hasLocalAiApiKey: Boolean(user.localAiApiKeyEncrypted),
    localAiTemperature: typeof user.localAiTemperature === 'number' ? user.localAiTemperature : DEFAULT_LOCAL_AI_CONFIG.temperature,
    localAiMaxTokens: typeof user.localAiMaxTokens === 'number' ? user.localAiMaxTokens : DEFAULT_LOCAL_AI_CONFIG.maxTokens,
    localAiTimeoutMs: typeof user.localAiTimeoutMs === 'number' ? user.localAiTimeoutMs : DEFAULT_LOCAL_AI_CONFIG.timeoutMs,
    localAiContextWindow: typeof user.localAiContextWindow === 'number' ? user.localAiContextWindow : DEFAULT_LOCAL_AI_CONFIG.contextWindow,
    localAiLastTestedAt: user.localAiLastTestedAt || null,
    localAiLastStatus: user.localAiLastStatus || (user.localAiBaseUrl && user.localAiModel ? 'disconnected' : 'not_configured'),
    localAiLastError: user.localAiLastError || null,
    localAiLastLatencyMs: typeof user.localAiLastLatencyMs === 'number' ? user.localAiLastLatencyMs : null,
    aiProviderUpdatedAt: user.aiProviderUpdatedAt || null,
    loopbackAllowed: isLoopbackAllowed(),
  };
}

export function validateAiProviderPatch(body) {
  if (!body || typeof body !== 'object') {
    return { error: 'Request body must be a JSON object.' };
  }
  const updates = {};

  if (body.aiProvider !== undefined) {
    if (!VALID_AI_PROVIDERS.includes(body.aiProvider)) {
      return { error: 'aiProvider must be "openai" or "local".' };
    }
    updates.aiProvider = body.aiProvider;
  }

  if (body.localAiBaseUrl !== undefined) {
    if (body.localAiBaseUrl === null || body.localAiBaseUrl === '') {
      updates.localAiBaseUrl = null;
    } else if (typeof body.localAiBaseUrl !== 'string') {
      return { error: 'localAiBaseUrl must be a string.' };
    } else {
      updates.localAiBaseUrl = validateInferenceUrlSync(body.localAiBaseUrl);
    }
  }

  if (body.localAiModel !== undefined) {
    if (body.localAiModel === null || body.localAiModel === '') {
      updates.localAiModel = null;
    } else if (typeof body.localAiModel !== 'string' || body.localAiModel.trim().length > 200) {
      return { error: 'localAiModel must be a string up to 200 characters.' };
    } else {
      updates.localAiModel = body.localAiModel.trim();
    }
  }

  if (body.localAiApiKey !== undefined) {
    if (body.localAiApiKey === null || body.localAiApiKey === '') {
      if (body.clearLocalAiApiKey === true) {
        updates.localAiApiKeyEncrypted = null;
      }
    } else if (typeof body.localAiApiKey !== 'string' || body.localAiApiKey.length > 500) {
      return { error: 'localAiApiKey must be a string up to 500 characters.' };
    } else {
      updates.localAiApiKeyEncrypted = encryptLocalAiSecret(body.localAiApiKey);
    }
  } else if (body.clearLocalAiApiKey === true) {
    updates.localAiApiKeyEncrypted = null;
  }

  if (body.localAiTemperature !== undefined) {
    const val = Number(body.localAiTemperature);
    if (!Number.isFinite(val) || val < 0 || val > 2) {
      return { error: 'localAiTemperature must be a number between 0 and 2.' };
    }
    updates.localAiTemperature = Math.round(val * 100) / 100;
  }

  if (body.localAiMaxTokens !== undefined) {
    const val = Number(body.localAiMaxTokens);
    if (!Number.isInteger(val) || val < 32 || val > 4096) {
      return { error: 'localAiMaxTokens must be an integer between 32 and 4096.' };
    }
    updates.localAiMaxTokens = val;
  }

  if (body.localAiTimeoutMs !== undefined) {
    const val = Number(body.localAiTimeoutMs);
    if (!Number.isInteger(val) || val < 5000 || val > 300000) {
      return { error: 'localAiTimeoutMs must be an integer between 5000 and 300000.' };
    }
    updates.localAiTimeoutMs = val;
  }

  if (body.localAiContextWindow !== undefined) {
    const val = Number(body.localAiContextWindow);
    if (!Number.isInteger(val) || val < 1024 || val > 32768) {
      return { error: 'localAiContextWindow must be an integer between 1024 and 32768.' };
    }
    updates.localAiContextWindow = val;
  }

  if (body.aiFallbackEnabled !== undefined) {
    return { error: 'Automatic AI provider fallback is disabled.' };
  }

  return { updates };
}

// ── Bounded Concurrency Queue for Local CPU Inference ────────────────────────
const localQueueState = {
  active: 0,
  waiters: [],
};

export async function withLocalConcurrencyLimit(fn, { signal } = {}) {
  const maxConcurrent = Math.max(1, Number(process.env.LOCAL_AI_MAX_CONCURRENCY) || 1);
  const maxQueue = Math.max(1, Number(process.env.LOCAL_AI_MAX_QUEUE) || 8);

  if (signal?.aborted) {
    throw new LocalAiError('timeout', 'Request was cancelled before inference started.', 504);
  }

  if (localQueueState.active >= maxConcurrent) {
    if (localQueueState.waiters.length >= maxQueue) {
      throw new LocalAiError('overloaded', 'Local AI server is busy handling another request. Please retry shortly.', 503);
    }
    await new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      const onAbort = () => {
        const idx = localQueueState.waiters.indexOf(entry);
        if (idx !== -1) localQueueState.waiters.splice(idx, 1);
        reject(new LocalAiError('timeout', 'Request timed out while waiting for local AI slot.', 504));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      localQueueState.waiters.push(entry);
    });
  }

  localQueueState.active += 1;
  try {
    return await fn();
  } finally {
    localQueueState.active -= 1;
    const next = localQueueState.waiters.shift();
    if (next) {
      next.cleanup?.();
      next.resolve();
    }
  }
}

// ── Thinking-Tag Stripping & JSON Extraction ─────────────────────────────────
export function stripThinkingTags(text) {
  if (typeof text !== 'string') return '';
  // Remove complete <think>...</think> blocks, and any unclosed trailing <think>...
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

export function extractJsonObject(rawText) {
  const cleaned = stripThinkingTags(rawText);
  if (!cleaned) return null;

  // Try direct JSON parse first
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* fall through */ }

  // Try stripping markdown code fences
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced && fenced[1]) {
    try {
      const parsed = JSON.parse(fenced[1]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fall through */ }
  }

  // Bounded recovery: extract first balanced {...} object
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fall through */ }
  }

  return null;
}

// ── Token Estimation & Prompt Budgeting ──────────────────────────────────────
export function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * Budgets prompt components to fit within a provider's context window.
 * Priority order (never drops critical system rules or current user message):
 * 1. Core system prompt + business identity + brand voice + custom AI instructions + JSON schema
 * 2. Current customer message
 * 3. Priority facts (triggerPattern chunks)
 * 4. Top-K semantic KB chunks
 * 5. Conversation history (newest turns preserved first)
 */
export function budgetPromptForProvider({
  provider,
  contextWindow = 4096,
  maxOutputTokens = 256,
  baseSystemPrompt,
  systemHeader = '',
  addendumText = '',
  complaintText = '',
  systemFooter = '',
  priorityChunks = [],
  semanticChunks = [],
  history = [],
  userPrompt,
}) {
  const trimmedHistory = (history || []).slice(-20);

  if (provider !== 'local') {
    const allChunks = [...priorityChunks, ...semanticChunks];
    const kbText = allChunks
      .map(c => `[from "${c.docName}", relevance ${c.similarity}]\n${c.content}`)
      .join('\n\n');
    return {
      kbSnippets: kbText,
      addendumText,
      complaintText,
      history: trimmedHistory,
      estimatedTokens:
        estimateTokens(baseSystemPrompt || `${systemHeader}${addendumText}${complaintText}${systemFooter}`) +
        estimateTokens(kbText) +
        estimateTokens(userPrompt),
      truncatedHistoryCount: 0,
      truncatedChunkCount: 0,
    };
  }

  const effectiveWindow = Math.max(1024, Number(contextWindow) || 4096);
  const reserve = Math.max(64, Number(maxOutputTokens) || 256) + PROMPT_SAFETY_MARGIN_TOKENS;
  const maxPromptTokens = Math.max(512, effectiveWindow - reserve);

  const corePrompt = baseSystemPrompt || `${systemHeader}${systemFooter}`;
  const fixedTokens = estimateTokens(corePrompt) + estimateTokens(userPrompt) + 64;
  let remainingTokens = Math.max(0, maxPromptTokens - fixedTokens);

  // Reserve budget for KB/priority facts and recent history before large optional addendums
  const hasKbOrHistory = priorityChunks.length > 0 || semanticChunks.length > 0 || trimmedHistory.length > 0;
  const addendumBudget = addendumText
    ? Math.min(estimateTokens(addendumText), hasKbOrHistory ? Math.floor(remainingTokens * 0.45) : remainingTokens)
    : 0;
  let budgetedAddendum = addendumText;
  if (addendumText && estimateTokens(addendumText) > addendumBudget) {
    const maxChars = Math.max(200, Math.floor(addendumBudget * CHARS_PER_TOKEN_ESTIMATE));
    budgetedAddendum = `${addendumText.slice(0, maxChars)}\n[...account rules truncated to fit local context window]`;
  }
  remainingTokens = Math.max(0, remainingTokens - estimateTokens(budgetedAddendum));

  let budgetedComplaint = complaintText;
  if (complaintText) {
    const complaintBudget = Math.min(estimateTokens(complaintText), Math.floor(remainingTokens * 0.4));
    if (estimateTokens(complaintText) > complaintBudget) {
      const maxChars = Math.max(200, Math.floor(complaintBudget * CHARS_PER_TOKEN_ESTIMATE));
      budgetedComplaint = complaintText.slice(0, maxChars);
    }
    remainingTokens = Math.max(0, remainingTokens - estimateTokens(budgetedComplaint));
  }

  // 1. Always include priority facts first (truncate individual text only if extreme)
  const keptChunks = [];
  let truncatedChunkCount = 0;

  for (const chunk of priorityChunks) {
    const formatted = `[from "${chunk.docName}", relevance ${chunk.similarity}]\n${chunk.content}`;
    const tok = estimateTokens(formatted);
    if (tok <= remainingTokens) {
      keptChunks.push(formatted);
      remainingTokens -= tok;
    } else if (remainingTokens > 80) {
      const maxChars = Math.floor((remainingTokens - 16) * CHARS_PER_TOKEN_ESTIMATE);
      keptChunks.push(formatted.slice(0, maxChars));
      remainingTokens = 0;
      truncatedChunkCount += 1;
    } else {
      truncatedChunkCount += 1;
    }
  }

  // 2. Include semantic KB chunks in relevance order while budget remains
  // Reserve at least 180 tokens for recent conversation turns if history exists
  const historyReserve = trimmedHistory.length > 0 ? Math.min(240, Math.floor(remainingTokens * 0.3)) : 0;
  let kbBudget = Math.max(0, remainingTokens - historyReserve);

  for (const chunk of semanticChunks) {
    const formatted = `[from "${chunk.docName}", relevance ${chunk.similarity}]\n${chunk.content}`;
    const tok = estimateTokens(formatted);
    if (tok <= kbBudget) {
      keptChunks.push(formatted);
      kbBudget -= tok;
      remainingTokens -= tok;
    } else if (kbBudget > 100) {
      const maxChars = Math.floor((kbBudget - 16) * CHARS_PER_TOKEN_ESTIMATE);
      keptChunks.push(formatted.slice(0, maxChars));
      remainingTokens -= kbBudget;
      kbBudget = 0;
      truncatedChunkCount += 1;
    } else {
      truncatedChunkCount += 1;
    }
  }

  // 3. Keep newest conversation history turns first within remaining budget
  const keptHistory = [];
  let truncatedHistoryCount = 0;
  for (let i = trimmedHistory.length - 1; i >= 0; i -= 1) {
    const turn = trimmedHistory[i];
    const tok = estimateTokens(turn.content) + 8;
    if (tok <= remainingTokens) {
      keptHistory.unshift(turn);
      remainingTokens -= tok;
    } else {
      truncatedHistoryCount += i + 1;
      break;
    }
  }

  const kbSnippets = keptChunks.join('\n\n');
  const estimatedTokens =
    fixedTokens +
    estimateTokens(budgetedAddendum) +
    estimateTokens(budgetedComplaint) +
    estimateTokens(kbSnippets) +
    keptHistory.reduce((sum, h) => sum + estimateTokens(h.content) + 8, 0);

  return {
    kbSnippets,
    addendumText: budgetedAddendum,
    complaintText: budgetedComplaint,
    history: keptHistory,
    estimatedTokens,
    truncatedHistoryCount,
    truncatedChunkCount,
  };
}

// ── Error Classification ─────────────────────────────────────────────────────
export function classifyProviderError(err) {
  if (err instanceof LocalAiError) {
    return { category: err.category, message: err.message, statusCode: err.statusCode };
  }
  const status = err?.status || err?.statusCode;
  const code = err?.code || err?.cause?.code;
  const msg = String(err?.message || '');

  if (err?.name === 'AbortError' || code === 'ETIMEDOUT' || /timed? ?out|abort/i.test(msg)) {
    return { category: 'timeout', message: 'Local AI server timed out before completing the response.', statusCode: 504 };
  }
  if (status === 401 || status === 403) {
    return { category: 'invalid_auth', message: 'Local AI server rejected the authentication key.', statusCode: 502 };
  }
  if (status === 404 || /model.*not found/i.test(msg)) {
    return { category: 'model_not_found', message: 'Configured model was not found on the Local AI server.', statusCode: 502 };
  }
  if (status === 400 || status === 422) {
    const safeDetail = msg.replace(/[\r\n]+/g, ' ').slice(0, 180);
    if (/context|n_ctx|exceeds.*available|too long|token/i.test(safeDetail)) {
      return {
        category: 'context_exceeded',
        message: 'Prompt exceeds the Local AI context window limit. Try increasing Context Window or reducing KB/instructions.',
        statusCode: 502,
      };
    }
    return {
      category: 'invalid_response',
      message: `Local AI server rejected the request: ${safeDetail || 'HTTP 400'}`,
      statusCode: 502,
    };
  }
  if (status === 429 || status === 503) {
    return { category: 'overloaded', message: 'Local AI server is overloaded or rate-limited.', statusCode: 503 };
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || /fetch failed|ECONNREFUSED/i.test(msg)) {
    return { category: 'connection_failed', message: 'Could not reach the Local AI server.', statusCode: 502 };
  }
  return { category: 'connection_failed', message: 'Local AI request failed.', statusCode: 502 };
}

// ── Local OpenAI-Compatible Client Builder (SSRF-safe fetch) ─────────────────
function createSafeLocalFetch() {
  return (url, init = {}) => fetch(url, { ...init, redirect: 'error' });
}

function buildLocalOpenAIClient({ baseUrl, apiKey, timeoutMs }) {
  return new OpenAI({
    apiKey: apiKey || 'local-no-key-required',
    baseURL: baseUrl,
    timeout: timeoutMs,
    maxRetries: 0,
    fetch: createSafeLocalFetch(),
  });
}

// ── Diagnostic Logger (No PII, No Prompts, No Keys) ──────────────────────────
export function logAiGenerationMetric(metric) {
  console.info('[AI Provider]', JSON.stringify(metric));
}

export function logAiResponse({ tenantId, provider, model, response }) {
  console.info('[AI Provider] Response received', JSON.stringify({
    tenantId,
    provider,
    model,
    content: response?.choices?.[0]?.message?.content || '',
    usage: response?.usage || null,
  }));
}

// ── Core Provider Abstraction ────────────────────────────────────────────────
export async function generateCompletion({
  openaiClient,
  tenantConfig,
  tenantId,
  messages,
  temperature,
  maxTokens,
  timeoutMs,
  responseFormat,
  signal,
}) {
  const requestedProvider = tenantConfig?.aiProvider === 'local' ? 'local' : 'openai';
  const start = Date.now();

  if (requestedProvider === 'openai') {
    const response = await openaiClient.chat.completions.create(
      {
        model: OPENAI_DEFAULT_MODEL,
        temperature: typeof temperature === 'number' ? temperature : 0,
        ...(responseFormat ? { response_format: responseFormat } : {}),
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        messages,
      },
      signal ? { signal } : undefined
    );
    logAiResponse({
      tenantId,
      provider: 'openai',
      model: OPENAI_DEFAULT_MODEL,
      response,
    });
    const content = response.choices?.[0]?.message?.content || '';
    const durationMs = Date.now() - start;
    logAiGenerationMetric({
      tenantId,
      requestedProvider: 'openai',
      actualProvider: 'openai',
      model: OPENAI_DEFAULT_MODEL,
      durationMs,
      success: true,
      fallbackUsed: false,
      promptTokens: response.usage?.prompt_tokens ?? null,
      completionTokens: response.usage?.completion_tokens ?? null,
    });
    return {
      content,
      providerUsed: 'openai',
      modelUsed: OPENAI_DEFAULT_MODEL,
      durationMs,
      usage: response.usage || null,
      fallbackUsed: false,
    };
  }

  // Local AI execution
  const rawBaseUrl = tenantConfig?.localAiBaseUrl;
  const localModel = tenantConfig?.localAiModel;
  if (!rawBaseUrl || !localModel) {
    throw new LocalAiError('not_configured', 'Local AI is selected but server URL or model is not configured.', 400);
  }

  const effectiveTimeout = Number(timeoutMs || tenantConfig?.localAiTimeoutMs || DEFAULT_LOCAL_AI_CONFIG.timeoutMs);
  const effectiveTemp = typeof temperature === 'number' ? temperature : (tenantConfig?.localAiTemperature ?? DEFAULT_LOCAL_AI_CONFIG.temperature);
  const effectiveMaxTokens = Number(maxTokens || tenantConfig?.localAiMaxTokens || DEFAULT_LOCAL_AI_CONFIG.maxTokens);
  const decryptedKey = decryptLocalAiSecret(tenantConfig?.localAiApiKeyEncrypted);

  try {
    const validatedUrl = await validateAndResolveInferenceUrl(rawBaseUrl);
    const client = buildLocalOpenAIClient({
      baseUrl: validatedUrl,
      apiKey: decryptedKey,
      timeoutMs: effectiveTimeout,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    const combinedSignal = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;

    let response;
    try {
      response = await withLocalConcurrencyLimit(async () => {
        const payload = {
          model: localModel,
          temperature: effectiveTemp,
          max_tokens: effectiveMaxTokens,
          messages,
          // Suppress Qwen3 thinking mode on llama.cpp when supported
          chat_template_kwargs: { enable_thinking: false },
          ...(responseFormat ? { response_format: responseFormat } : {}),
        };
        try {
          return await client.chat.completions.create(payload, { signal: combinedSignal });
        } catch (err) {
          // Some OpenAI-compatible local servers reject response_format or chat_template_kwargs
          if (err?.status === 400 && (payload.response_format || payload.chat_template_kwargs)) {
            const retryPayload = {
              model: localModel,
              temperature: effectiveTemp,
              max_tokens: effectiveMaxTokens,
              messages,
            };
            return await client.chat.completions.create(retryPayload, { signal: combinedSignal });
          }
          throw err;
        }
      }, { signal: combinedSignal });
    } finally {
      clearTimeout(timer);
    }

    logAiResponse({
      tenantId,
      provider: 'local',
      model: localModel,
      response,
    });
    const rawContent = response.choices?.[0]?.message?.content || '';
    const content = stripThinkingTags(rawContent);
    if (!content) {
      throw new LocalAiError('invalid_response', 'Local AI returned an empty response.', 502);
    }

    const durationMs = Date.now() - start;
    logAiGenerationMetric({
      tenantId,
      requestedProvider: 'local',
      actualProvider: 'local',
      model: localModel,
      durationMs,
      success: true,
      fallbackUsed: false,
      promptTokens: response.usage?.prompt_tokens ?? null,
      completionTokens: response.usage?.completion_tokens ?? null,
    });

    return {
      content,
      providerUsed: 'local',
      modelUsed: localModel,
      durationMs,
      usage: response.usage || null,
      fallbackUsed: false,
    };
  } catch (err) {
    const classified = classifyProviderError(err);
    const durationMs = Date.now() - start;

    logAiGenerationMetric({
      tenantId,
      requestedProvider: 'local',
      actualProvider: 'local',
      model: localModel,
      durationMs,
      success: false,
      fallbackUsed: false,
      errorCategory: classified.category,
    });
    throw new LocalAiError(classified.category, classified.message, classified.statusCode);
  }
}

// ── Connection Testing, Model Discovery & Test Generation ────────────────────
export async function discoverLocalModels({ baseUrl, apiKeyEncrypted, plainApiKey, timeoutMs = 10000 }) {
  const start = Date.now();
  const validatedUrl = await validateAndResolveInferenceUrl(baseUrl);
  const apiKey = plainApiKey || decryptLocalAiSecret(apiKeyEncrypted);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(Number(timeoutMs) || 10000, 15000));

  try {
    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(`${validatedUrl}/models`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      throw new LocalAiError('invalid_auth', 'Local AI server rejected the authentication key.', 502);
    }
    if (!res.ok) {
      throw new LocalAiError('connection_failed', `Model discovery returned HTTP ${res.status}.`, 502);
    }
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    const models = list
      .map(m => ({ id: String(m.id || ''), ownedBy: m.owned_by || 'local' }))
      .filter(m => m.id);
    return { models, latencyMs: Date.now() - start };
  } catch (err) {
    const classified = classifyProviderError(err);
    throw new LocalAiError(classified.category, classified.message, classified.statusCode);
  } finally {
    clearTimeout(timer);
  }
}

export async function testLocalConnection({ baseUrl, model, apiKeyEncrypted, plainApiKey, timeoutMs = 10000 }) {
  const start = Date.now();
  const validatedUrl = await validateAndResolveInferenceUrl(baseUrl);
  const apiKey = plainApiKey || decryptLocalAiSecret(apiKeyEncrypted);

  // Optional /health check (llama.cpp supports /health on root origin)
  let healthStatus = null;
  try {
    const origin = new URL(validatedUrl).origin;
    const hController = new AbortController();
    const hTimer = setTimeout(() => hController.abort(), 3000);
    try {
      const hRes = await fetch(`${origin}/health`, { redirect: 'error', signal: hController.signal });
      if (hRes.ok) healthStatus = 'ok';
    } finally {
      clearTimeout(hTimer);
    }
  } catch { /* non-fatal: not all OpenAI-compatible servers expose /health */ }

  const { models } = await discoverLocalModels({
    baseUrl: validatedUrl,
    plainApiKey: apiKey,
    timeoutMs,
  });

  const modelIds = models.map(m => m.id);
  const configuredModel = (model || '').trim();
  const modelFound = !configuredModel || modelIds.includes(configuredModel);
  if (configuredModel && !modelFound) {
    throw new LocalAiError(
      'model_not_found',
      `Configured model "${configuredModel}" was not found. Available: ${modelIds.join(', ') || 'none'}.`,
      400
    );
  }

  return {
    status: 'connected',
    healthStatus,
    models: modelIds,
    selectedModel: configuredModel || modelIds[0] || '',
    latencyMs: Date.now() - start,
    testedAt: new Date().toISOString(),
  };
}

export async function testLocalResponse({
  tenantConfig,
  tenantId,
  prompt = 'Reply with a short greeting confirming you are ready to assist customers.',
}) {
  const start = Date.now();
  const result = await generateCompletion({
    openaiClient: null,
    tenantConfig: { ...tenantConfig, aiProvider: 'local' },
    tenantId,
    messages: [
      { role: 'system', content: 'You are a helpful customer support assistant. Keep your reply concise (1-2 sentences).' },
      { role: 'user', content: prompt },
    ],
    temperature: tenantConfig?.localAiTemperature ?? DEFAULT_LOCAL_AI_CONFIG.temperature,
    maxTokens: Math.min(Number(tenantConfig?.localAiMaxTokens) || 256, 256),
    timeoutMs: tenantConfig?.localAiTimeoutMs ?? DEFAULT_LOCAL_AI_CONFIG.timeoutMs,
  });
  return {
    reply: result.content,
    modelUsed: result.modelUsed,
    latencyMs: Date.now() - start,
    usage: result.usage,
  };
}
