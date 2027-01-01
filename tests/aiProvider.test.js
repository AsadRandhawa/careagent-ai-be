import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import {
  mockPrismaClient,
  fakeUsers,
  fakeTickets,
  fakeLeads,
  fakeMessages,
} from './mockPrisma.js';

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mockPrismaClient),
}));

import app, {
  generateNativeDraft,
  extractLeadSignals,
  tryAutoReplyFacebookNative,
  processMessagesBySender,
  resolveMetaCustomerName,
} from '../server.js';
import {
  encryptLocalAiSecret,
  decryptLocalAiSecret,
  validateInferenceUrlSync,
  budgetPromptForProvider,
  extractJsonObject,
  stripThinkingTags,
  sanitizeAiConfig,
  LocalAiError,
} from '../aiProvider.js';

// Add mock delegates that aiProvider / generateNativeDraft / extractLeadSignals need
mockPrismaClient.aiUsage = mockPrismaClient.aiUsage || {
  findUnique: vi.fn(async () => ({ aiReplies: 0 })),
  upsert: vi.fn(async () => ({ aiReplies: 1 })),
};
mockPrismaClient.$queryRaw = mockPrismaClient.$queryRaw || vi.fn(async () => []);

function makeToken(userId, email = 'tenant@test.com') {
  return jwt.sign({ userId, email }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

function seedUser(overrides = {}) {
  const user = {
    id: `user-${fakeUsers.length + 1}`,
    email: `user${fakeUsers.length + 1}@test.com`,
    password: 'hashed-password',
    plan: 'growth',
    suspended: false,
    replyLimitOverride: null,
    documents: [{ name: 'faq.txt', size: '1 KB', chunks: 2, status: 'Active', date: '2026-12-22', type: 'txt' }],
    businessIdentity: 'Test University Admissions',
    brandVoice: 'Helpful and concise',
    nativeRagPromptAddendum: 'Always quote exact fees.',
    aiProvider: 'openai',
    localAiBaseUrl: null,
    localAiModel: null,
    localAiApiKeyEncrypted: null,
    localAiTemperature: 0.3,
    localAiMaxTokens: 256,
    localAiTimeoutMs: 180000,
    localAiContextWindow: 4096,
    localAiLastTestedAt: null,
    localAiLastStatus: null,
    localAiLastError: null,
    localAiLastLatencyMs: null,
    aiProviderUpdatedAt: null,
    ...overrides,
  };
  fakeUsers.push(user);
  return user;
}

describe('Multi-AI Provider System', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    fakeUsers.length = 0;
    fakeTickets.length = 0;
    fakeLeads.length = 0;
    fakeMessages.length = 0;
    vi.clearAllMocks();
    mockPrismaClient.aiUsage.findUnique = vi.fn(async () => ({ aiReplies: 0 }));
    mockPrismaClient.aiUsage.upsert = vi.fn(async () => ({ aiReplies: 1 }));
    mockPrismaClient.$queryRaw = vi.fn(async () => []);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  describe('WhatsApp batch scheduling', () => {
    it('keeps messages from one sender ordered while processing different senders concurrently', async () => {
      const messages = [
        { sender: 'customer-a', id: 'a1' },
        { sender: 'customer-a', id: 'a2' },
        { sender: 'customer-b', id: 'b1' },
        { sender: 'customer-c', id: 'c1' },
      ];
      const started = [];
      const completed = [];
      let active = 0;
      let peakActive = 0;

      await processMessagesBySender(messages, message => message.sender, async message => {
        started.push(message.id);
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        completed.push(message.id);
        active -= 1;
      });

      expect(peakActive).toBe(2);
      expect(started.indexOf('a2')).toBeGreaterThan(started.indexOf('a1'));
      expect(completed.indexOf('a2')).toBeGreaterThan(completed.indexOf('a1'));
    });
  });

  describe('Defaults, Persistence & Secret Protection', () => {
    it('defaults existing users to OpenAI without fallback configuration', async () => {
      const user = seedUser();
      const token = makeToken(user.id, user.email);

      const res = await request(app)
        .get('/api/user/ai-provider')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.aiProvider).toBe('openai');
      expect(res.body.aiFallbackEnabled).toBeUndefined();
      expect(res.body.localAiTemperature).toBe(0.3);
      expect(res.body.localAiMaxTokens).toBe(256);
      expect(res.body.localAiTimeoutMs).toBe(180000);
      expect(res.body.localAiContextWindow).toBe(4096);
    });

    it('includes sanitized aiConfig in GET /api/user/me and never exposes encrypted/plain secrets', async () => {
      const encrypted = encryptLocalAiSecret('super-secret-local-key-123');
      expect(encrypted).toBeTruthy();
      expect(encrypted).not.toContain('super-secret-local-key-123');
      expect(decryptLocalAiSecret(encrypted)).toBe('super-secret-local-key-123');

      const user = seedUser({
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'Qwen3-4B-Q4_K_M',
        localAiApiKeyEncrypted: encrypted,
      });
      const token = makeToken(user.id, user.email);

      const res = await request(app)
        .get('/api/user/me')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.aiConfig).toBeDefined();
      expect(res.body.aiConfig.aiProvider).toBe('local');
      expect(res.body.aiConfig.hasLocalAiApiKey).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain('super-secret-local-key-123');
      expect(res.body.aiConfig.localAiApiKeyEncrypted).toBeUndefined();
    });

    it('persists local provider activation and rejects activation without URL/model', async () => {
      const user = seedUser();
      const token = makeToken(user.id, user.email);

      const failRes = await request(app)
        .patch('/api/user/ai-provider')
        .set('Authorization', `Bearer ${token}`)
        .send({ aiProvider: 'local' });
      expect(failRes.status).toBe(400);

      const okRes = await request(app)
        .patch('/api/user/ai-provider')
        .set('Authorization', `Bearer ${token}`)
        .send({
          aiProvider: 'local',
          localAiBaseUrl: 'http://127.0.0.1:8080/v1',
          localAiModel: 'Qwen3-4B-Q4_K_M',
          localAiApiKey: 'my-local-secret',
          localAiTemperature: 0.2,
          localAiMaxTokens: 320,
        });

      expect(okRes.status).toBe(200);
      expect(okRes.body.aiProvider).toBe('local');
      expect(okRes.body.localAiModel).toBe('Qwen3-4B-Q4_K_M');
      expect(okRes.body.hasLocalAiApiKey).toBe(true);
      expect(JSON.stringify(okRes.body)).not.toContain('my-local-secret');

      // Does not trigger KB re-indexing when switching providers
      expect(user.documents).toHaveLength(1);
    });

    it('rejects attempts to enable automatic provider fallback', async () => {
      const user = seedUser();
      const token = makeToken(user.id, user.email);

      const res = await request(app)
        .patch('/api/user/ai-provider')
        .set('Authorization', `Bearer ${token}`)
        .send({ aiFallbackEnabled: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Automatic AI provider fallback is disabled.');
    });

    it('resolves Facebook and Instagram profile names from channel-specific fields', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const value = String(url);
        if (value.includes('fields=first_name')) {
          return new Response(JSON.stringify({
            first_name: 'Asad Ullah',
            last_name: 'Randhawa',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (value.includes('fields=name')) {
          return new Response(JSON.stringify({
            name: 'Instagram Customer',
            username: 'instagram_customer',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      });

      const facebookName = await resolveMetaCustomerName({
        senderId: '27585331884490708',
        pageToken: 'page-token',
        channel: 'facebook',
      });
      const instagramName = await resolveMetaCustomerName({
        senderId: '17841400000000000',
        pageToken: 'page-token',
        channel: 'instagram',
      });

      expect(facebookName).toBe('Asad Ullah Randhawa');
      expect(instagramName).toBe('Instagram Customer');
      expect(String(fetchSpy.mock.calls[0][0])).toContain('fields=first_name');
      expect(String(fetchSpy.mock.calls[0][0])).not.toContain('fields=first_name%2Clast_name%2Cname');
      expect(String(fetchSpy.mock.calls[1][0])).toContain('fields=name');
      fetchSpy.mockRestore();
    });

    it('falls back to the Meta name field when first_name and last_name are unavailable', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const value = String(url);
        if (value.includes('fields=first_name')) {
          return new Response(JSON.stringify({
            error: { code: 100, type: 'OAuthException', message: 'Unsupported field' },
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        if (value.includes('fields=name')) {
          return new Response(JSON.stringify({ name: 'Facebook Customer' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      });

      const facebookName = await resolveMetaCustomerName({
        senderId: '27585331884490708',
        pageToken: 'page-token',
        channel: 'facebook',
      });

      expect(facebookName).toBe('Facebook Customer');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      fetchSpy.mockRestore();
    });

    it('isolates configurations strictly per tenant', async () => {
      const userA = seedUser({
        id: 'tenant-a',
        email: 'a@test.com',
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen-a',
        localAiApiKeyEncrypted: encryptLocalAiSecret('secret-a'),
      });
      const userB = seedUser({ id: 'tenant-b', email: 'b@test.com', aiProvider: 'openai' });

      const resB = await request(app)
        .get('/api/user/ai-provider')
        .set('Authorization', `Bearer ${makeToken(userB.id, userB.email)}`);

      expect(resB.status).toBe(200);
      expect(resB.body.aiProvider).toBe('openai');
      expect(resB.body.localAiModel).toBe('');
      expect(resB.body.hasLocalAiApiKey).toBe(false);
    });
  });

  describe('SSRF & Endpoint Security Validation', () => {
    it('blocks cloud metadata, private IPs, credentials in URL, and non-HTTP schemes', () => {
      expect(() => validateInferenceUrlSync('http://169.254.169.254/latest/meta-data')).toThrow(LocalAiError);
      expect(() => validateInferenceUrlSync('http://metadata.google.internal/computeMetadata/v1')).toThrow(LocalAiError);
      expect(() => validateInferenceUrlSync('http://10.0.0.5:8080/v1')).toThrow(LocalAiError);
      expect(() => validateInferenceUrlSync('http://192.168.1.50:8080/v1')).toThrow(LocalAiError);
      expect(() => validateInferenceUrlSync('http://172.16.0.10:8080/v1')).toThrow(LocalAiError);
      expect(() => validateInferenceUrlSync('http://user:pass@127.0.0.1:8080/v1')).toThrow(LocalAiError);
      expect(() => validateInferenceUrlSync('file:///etc/passwd')).toThrow(LocalAiError);
    });

    it('blocks loopback in production unless explicitly allowed', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_LOCAL_AI_LOOPBACK;
      delete process.env.APPROVED_LOCAL_AI_URLS;

      expect(() => validateInferenceUrlSync('http://127.0.0.1:8080/v1')).toThrow(LocalAiError);
      expect(() => validateInferenceUrlSync('http://my-tunnel.example.com/v1')).toThrow(LocalAiError); // requires HTTPS in prod
      expect(validateInferenceUrlSync('https://my-tunnel.example.com/v1')).toBe('https://my-tunnel.example.com/v1');
    });

    it('rejects SSRF URLs at PATCH /api/user/ai-provider', async () => {
      const user = seedUser();
      const res = await request(app)
        .patch('/api/user/ai-provider')
        .set('Authorization', `Bearer ${makeToken(user.id, user.email)}`)
        .send({ localAiBaseUrl: 'http://169.254.169.254/v1' });

      expect(res.status).toBe(400);
      expect(res.body.category).toBe('ssrf_blocked');
    });
  });

  describe('Connection Testing & Model Discovery', () => {
    it('discovers models and tests connection against llama.cpp /v1/models', async () => {
      const user = seedUser({
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
      });
      const token = makeToken(user.id, user.email);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const u = String(url);
        if (u.endsWith('/health')) {
          return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
        }
        if (u.endsWith('/v1/models')) {
          return new Response(
            JSON.stringify({ data: [{ id: 'qwen3-4b-instruct', owned_by: 'llamacpp' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('Not found', { status: 404 });
      });

      const discRes = await request(app)
        .post('/api/user/ai-provider/discover-models')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(discRes.status).toBe(200);
      expect(discRes.body.models[0].id).toBe('qwen3-4b-instruct');

      const testRes = await request(app)
        .post('/api/user/ai-provider/test-connection')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(testRes.status).toBe(200);
      expect(testRes.body.status).toBe('connected');
      expect(user.localAiLastStatus).toBe('connected');
      fetchSpy.mockRestore();
    });

    it('records failed connection status when server is unreachable', async () => {
      const user = seedUser({
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
      });
      const token = makeToken(user.id, user.email);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:8080'));

      const testRes = await request(app)
        .post('/api/user/ai-provider/test-connection')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(testRes.status).toBe(502);
      expect(testRes.body.status).toBe('failed');
      expect(user.localAiLastStatus).toBe('failed');
      fetchSpy.mockRestore();
    });
  });

  describe('Prompt Budgeting & Thinking-Tag Sanitization', () => {
    it('strips <think> blocks and parses fenced JSON cleanly', () => {
      const raw = '<think>internal reasoning about fees</think>\n```json\n{"status":"draft","draft":"Tuition is 95,000 PKR.","category":"General","sentiment":"Neutral","urgency":1}\n```';
      expect(stripThinkingTags(raw)).toContain('"status":"draft"');
      const parsed = extractJsonObject(raw);
      expect(parsed.status).toBe('draft');
      expect(parsed.draft).toBe('Tuition is 95,000 PKR.');
    });

    it('budgets local context window while preserving priority facts and newest history', () => {
      const longHistory = Array.from({ length: 20 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ` + 'x'.repeat(600),
      }));
      const budgeted = budgetPromptForProvider({
        provider: 'local',
        contextWindow: 4096,
        maxOutputTokens: 256,
        baseSystemPrompt: 'System rules and brand voice.',
        priorityChunks: [{ docName: '[Curated Fact] Address', content: 'Main campus is on Raiwind Road.', similarity: 1 }],
        semanticChunks: [{ docName: 'catalog.pdf', content: 'Program details...', similarity: 0.85 }],
        history: longHistory,
        userPrompt: 'What is the campus address?',
      });

      expect(budgeted.kbSnippets).toContain('Main campus is on Raiwind Road.');
      expect(budgeted.truncatedHistoryCount).toBeGreaterThan(0);
      expect(budgeted.history[budgeted.history.length - 1].content).toContain('Turn 19:');
      expect(budgeted.estimatedTokens).toBeLessThanOrEqual(4096);
    });
  });

  describe('RAG Integration, Restrictions, Fallback & Side-Effect Guards', () => {
    it('routes generateNativeDraft to Local AI endpoint, shares KB/priority facts, and enforces suspension/limits', async () => {
      const user = seedUser({
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
      });

      // Mock $queryRaw to return 1 chunk count and matching KB chunk
      mockPrismaClient.$queryRaw = vi.fn()
        .mockResolvedValueOnce([{ cnt: 1 }])
        .mockResolvedValueOnce([{ content: 'BSCS Tuition Fee (per semester): 120,000 PKR', docName: 'fees.pdf', similarity: 0.92 }])
        .mockResolvedValueOnce([{ content: 'Campus address: Lahore', docName: '[Curated Fact] Address', triggerPattern: '\\baddress\\b' }]);

      let localMessages;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
        const u = String(url);
        if (u.includes('127.0.0.1:8080/v1/chat/completions')) {
          localMessages = JSON.parse(options.body).messages;
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-local-1',
              choices: [{
                message: {
                  content: '<think>checking fee</think>{"status":"draft","draft":"BSCS Tuition Fee (per semester): 120,000 PKR. Campus is in Lahore.","category":"General","sentiment":"Positive","urgency":2}',
                },
              }],
              usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        // Embeddings call to OpenAI
        return new Response(
          JSON.stringify({ data: [{ embedding: Array(1536).fill(0.01) }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const res = await generateNativeDraft(user.id, {
        customerName: 'Ali',
        messageText: 'What is the BSCS fee and address?',
        channel: 'whatsapp',
        allowSideEffects: false,
      });

      expect(res.providerUsed).toBe('local');
      expect(res.modelUsed).toBe('qwen3-4b-instruct');
      expect(res.fallbackUsed).toBe(false);
      expect(res.status).toBe('draft');
      expect(res.draft).toContain('120,000 PKR');
      expect(res.draft).not.toContain('<think>');
      expect(localMessages[0].content).toContain('Relevant knowledge base content');
      expect(localMessages[0].content).toContain('BSCS Tuition Fee (per semester): 120,000 PKR');
      expect(localMessages[0].content).toContain('Campus address: Lahore');
      expect(localMessages[0].content).toContain('answer directly in 1–3 short sentences');

      // Suspended user is still blocked
      user.suspended = true;
      await expect(
        generateNativeDraft(user.id, { customerName: 'Ali', messageText: 'Hi', channel: 'whatsapp' })
      ).rejects.toThrow(/suspended/i);

      // Usage limit is bypassed for Local AI (unlimited local generations),
      // while OpenAI still enforces reply limits
      user.suspended = false;
      user.replyLimitOverride = 5;
      mockPrismaClient.aiUsage.findUnique = vi.fn(async () => ({ aiReplies: 5 }));
      mockPrismaClient.$queryRaw = vi.fn(async () => [{ cnt: 0 }]);
      const unlimitedLocalRes = await generateNativeDraft(user.id, {
        customerName: 'Ali',
        messageText: 'Hi again',
        channel: 'whatsapp',
      });
      expect(unlimitedLocalRes.providerUsed).toBe('local');

      user.aiProvider = 'openai';
      await expect(
        generateNativeDraft(user.id, { customerName: 'Ali', messageText: 'Hi', channel: 'whatsapp' })
      ).rejects.toThrow(/used all 5 AI replies/i);

      fetchSpy.mockRestore();
    });

    it('does not generate a reply without KB context when indexed knowledge cannot be searched', async () => {
      const user = seedUser({
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
      });
      mockPrismaClient.$queryRaw = vi.fn()
        .mockResolvedValueOnce([{ cnt: 1 }])
        .mockRejectedValueOnce(new Error('vector search unavailable'));

      let localGenerationCalled = false;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (String(url).includes('127.0.0.1:8080/v1/chat/completions')) {
          localGenerationCalled = true;
          return new Response('{}', { status: 200 });
        }
        return new Response(
          JSON.stringify({ data: [{ embedding: Array(1536).fill(0.01) }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      try {
        await expect(
          generateNativeDraft(user.id, {
            customerName: 'Ali',
            messageText: 'What are your fees?',
            channel: 'whatsapp',
          })
        ).rejects.toThrow(/knowledge base search failed/i);
        expect(localGenerationCalled).toBe(false);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('injects after-hours lead capture instructions outside 9am-5pm and omits them during office hours', async () => {
      const user = seedUser({
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
      });

      const capturedPrompts = [];
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (String(url).includes('127.0.0.1:8080/v1/chat/completions')) {
          const parsedBody = JSON.parse(init.body);
          capturedPrompts.push(parsedBody.messages[0].content);
          return new Response(
            JSON.stringify({
              choices: [{
                message: {
                  content: JSON.stringify({
                    status: 'draft',
                    draft: 'We are currently outside university timing (9 AM - 5 PM). Could you share your name, city, and program of interest? We will get back to you within university timing.',
                    category: 'General',
                    sentiment: 'Neutral',
                    urgency: 1,
                  }),
                },
              }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: [{ embedding: Array(1536).fill(0) }] }), { status: 200 });
      });

      // 8:30 PM PKT (15:30 UTC) -> off-timing
      await generateNativeDraft(user.id, {
        customerName: 'Zain',
        messageText: 'Hi, I want admission info',
        channel: 'whatsapp',
        now: new Date('2026-12-22T15:30:00Z'),
      });
      expect(capturedPrompts[0]).toContain('AFTER-HOURS / OFF-TIMING LEAD CAPTURE');
      expect(capturedPrompts[0]).toContain('Name, City, and which program');

      // 11:00 AM PKT (06:00 UTC) -> within 9am-5pm office hours
      await generateNativeDraft(user.id, {
        customerName: 'Zain',
        messageText: 'Hi, I want admission info',
        channel: 'whatsapp',
        now: new Date('2026-12-22T06:00:00Z'),
      });
      expect(capturedPrompts[1]).not.toContain('AFTER-HOURS / OFF-TIMING LEAD CAPTURE');

      fetchSpy.mockRestore();
    });

    it('fails closed without calling OpenAI when Local AI is unavailable', async () => {
      const user = seedUser({
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const u = String(url);
        if (u.includes('127.0.0.1:8080')) {
          throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
        }
        if (u.includes('api.openai.com/v1/chat/completions')) {
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-oa-fb',
              choices: [{
                message: {
                  content: JSON.stringify({
                    status: 'draft',
                    draft: 'Fallback OpenAI reply.',
                    category: 'General',
                    sentiment: 'Neutral',
                    urgency: 1,
                  }),
                },
              }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: [{ embedding: Array(1536).fill(0) }] }), { status: 200 });
      });

      // Local AI failure must not invoke OpenAI generation.
      await expect(
        generateNativeDraft(user.id, { customerName: 'Sara', messageText: 'Hello', channel: 'website' })
      ).rejects.toThrow(LocalAiError);
      const oaCallsBefore = fetchSpy.mock.calls.filter(c => String(c[0]).includes('api.openai.com/v1/chat/completions'));
      expect(oaCallsBefore).toHaveLength(0);

      fetchSpy.mockRestore();
    });

    it('lead extraction uses local AI when configured and preserves human-edited CRM fields', async () => {
      const user = seedUser({
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
      });
      const ticket = { id: 'ticket-lead-1', userId: user.id, customerName: 'Hamza', phoneNumber: '923001112233' };
      fakeMessages.push({ id: 'm1', ticketId: ticket.id, direction: 'inbound', content: 'I want admission in BSCS, my email is hamza@example.com', createdAt: new Date() });

      const upsertSpy = vi.fn(async ({ update }) => update);
      mockPrismaClient.lead = { upsert: upsertSpy };
      mockPrismaClient.message = { findMany: vi.fn(async () => fakeMessages) };

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{
              message: {
                content: '<think>extracting</think>{"has_qualifying_info":true,"email":"hamza@example.com","interest_level":"Hot","admission_eligibility":"Eligible","budget":"Full Payment","program_interest":"BSCS","key_concerns":["Fee"]}',
              },
            }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      await extractLeadSignals(user, ticket);
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      const updatePayload = upsertSpy.mock.calls[0][0].update;
      expect(updatePayload.email).toBe('hamza@example.com');
      expect(updatePayload.interestLevel).toBe('Hot');
      // Human-edited fields must never be overwritten by AI extraction
      expect(updatePayload.callStatus).toBeUndefined();
      expect(updatePayload.leadStatus).toBeUndefined();
      expect(updatePayload.handledBy).toBeUndefined();
      expect(updatePayload.otherNotes).toBeUndefined();

      fetchSpy.mockRestore();
    });

    it('manual draft endpoint does not execute complaint side effects', async () => {
      const user = seedUser({
        aiProvider: 'local',
        localAiBaseUrl: 'http://127.0.0.1:8080/v1',
        localAiModel: 'qwen3-4b-instruct',
        complaintDeskEnabled: false,
      });
      const token = makeToken(user.id, user.email);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (String(url).includes('127.0.0.1:8080/v1/chat/completions')) {
          return new Response(
            JSON.stringify({
              choices: [{
                message: {
                  content: JSON.stringify({
                    status: 'draft',
                    draft: 'We have noted your complaint.',
                    category: 'Complaint',
                    sentiment: 'Frustrated',
                    urgency: 3,
                    complaintAction: { type: 'register', ready: true, fields: { studentName: 'Ali' } },
                  }),
                },
              }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: [{ embedding: Array(1536).fill(0) }] }), { status: 200 });
      });

      const res = await request(app)
        .post('/api/ai/draft')
        .set('Authorization', `Bearer ${token}`)
        .send({ customerName: 'Ali', customerMessage: 'File a complaint', channel: 'inbox' });

      expect(res.status).toBe(200);
      expect(res.body.providerUsed).toBe('local');
      expect(res.body.draft).toBe('We have noted your complaint.');
      fetchSpy.mockRestore();
    });
  });
});
