import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { mockPrismaClient, fakeUsers } from './mockPrisma.js';

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mockPrismaClient),
}));

import app from '../server.js';
import {
  getPublicPlanCatalog,
  getPlanReplyLimit,
  resolvePlanKeyFromProviderPriceId,
} from '../plans.js';

const fakeSubscriptions = [];
const fakeAddOns = [];
const fakeInquiries = [];
const fakeUsage = [];

function tokenFor(user) {
  return jwt.sign({ userId: user.id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

function attachPhase1Mocks() {
  mockPrismaClient.subscription = {
    findMany: vi.fn(async ({ where } = {}) =>
      fakeSubscriptions.filter(row =>
        (!where?.userId || row.userId === where.userId) &&
        (!where?.status?.in || where.status.in.includes(row.status))
      )
    ),
    upsert: vi.fn(async () => null),
    updateMany: vi.fn(async () => ({ count: 0 })),
  };
  mockPrismaClient.addOn = {
    findMany: vi.fn(async ({ where } = {}) =>
      fakeAddOns.filter(row =>
        (!where?.userId || row.userId === where.userId) &&
        (!where?.status || row.status === where.status)
      )
    ),
  };
  mockPrismaClient.inquiry = {
    create: vi.fn(async ({ data }) => {
      const row = { id: `inquiry-${fakeInquiries.length + 1}`, createdAt: new Date(), ...data };
      fakeInquiries.push(row);
      return row;
    }),
  };
  mockPrismaClient.aiUsage = {
    findUnique: vi.fn(async ({ where } = {}) =>
      fakeUsage.find(row =>
        row.userId === where?.userId_month?.userId &&
        row.month === where?.userId_month?.month
      ) || null
    ),
  };
}

describe('Phase 1 plans, billing, channel limits, and contact intake', () => {
  beforeEach(() => {
    fakeUsers.length = 0;
    fakeSubscriptions.length = 0;
    fakeAddOns.length = 0;
    fakeInquiries.length = 0;
    fakeUsage.length = 0;
    vi.clearAllMocks();
    attachPhase1Mocks();
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    vi.stubEnv('CONTACT_FROM_EMAIL', 'CareAgent <test@example.com>');
    vi.stubEnv('CONTACT_NOTIFY_EMAIL', 'notify@example.com');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('publishes identical catalog numbers and 10x annual Edge/Cloud prices', async () => {
    const res = await request(app).get('/api/plans');
    expect(res.status).toBe(200);
    const catalog = getPublicPlanCatalog();
    expect(res.body.plans).toEqual(catalog.plans);
    for (const plan of res.body.plans.filter(p => p.deployment !== 'Private AI')) {
      expect(plan.prices.pkr.annual).toBe(plan.prices.pkr.monthly * 10);
      expect(plan.prices.usd.annual).toBe(plan.prices.usd.monthly * 10);
    }
  });

  it('maps provider price IDs to plan keys and intervals', () => {
    vi.stubEnv('STRIPE_PRICE_CLOUD_STARTER_PKR', 'price-cloud-starter-pkr');
    vi.stubEnv('PADDLE_PRICE_CLOUD_GROWTH_USD_MONTHLY', 'price-cloud-growth-usd');
    expect(resolvePlanKeyFromProviderPriceId('stripe', 'price-cloud-starter-pkr')).toEqual({
      planKey: 'cloud_starter',
      interval: 'monthly',
      currency: 'PKR',
    });
    expect(resolvePlanKeyFromProviderPriceId('paddle', 'price-cloud-growth-usd')).toEqual({
      planKey: 'cloud_growth',
      interval: 'monthly',
      currency: 'USD',
    });
  });

  it('preserves legacy reply limits', () => {
    expect(getPlanReplyLimit('startup')).toBeNull();
    expect(getPlanReplyLimit('starter')).toBe(1500);
    expect(getPlanReplyLimit('growth')).toBe(6000);
    expect(getPlanReplyLimit('managed')).toBeNull();
  });

  it('returns 409 before WhatsApp connection when the plan channel limit is reached', async () => {
    const user = {
      id: 'channel-limit-user',
      email: 'channel-limit@test.com',
      plan: 'cloud_starter',
      facebookConnected: true,
      facebookPageToken: 'fb-token',
      instagramConnected: true,
      livechatEnabled: false,
      livechatToken: null,
      whatsappPhoneNumberId: null,
      whatsappToken: null,
    };
    fakeUsers.push(user);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await request(app)
      .post('/api/whatsapp/connect')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ code: 'code' });
    expect(res.status).toBe(409);
    expect(res.text).toContain('allows 2 connected channels');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('stores a valid inquiry and confirms email delivery before returning success', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }));
    const res = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({
        type: 'general',
        name: 'Test User',
        email: 'test@example.com',
        company: 'Test Co',
        message: 'Please discuss deployment options.',
      });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(fakeInquiries).toHaveLength(1);
  });

  it('rejects invalid contact requests and applies the public rate limit', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }));
    const invalid = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '198.51.100.11')
      .send({ type: 'general', name: 'A', email: 'bad', message: 'short' });
    expect(invalid.status).toBe(400);

    for (let i = 0; i < 5; i += 1) {
      const ok = await request(app)
        .post('/api/contact')
        .set('X-Forwarded-For', '198.51.100.12')
        .send({
          type: 'general',
          name: `User ${i}`,
          email: `user${i}@example.com`,
          message: 'Please discuss deployment options.',
        });
      expect(ok.status).toBe(201);
    }
    const limited = await request(app)
      .post('/api/contact')
      .set('X-Forwarded-For', '198.51.100.12')
      .send({
        type: 'general',
        name: 'Extra User',
        email: 'extra@example.com',
        message: 'Please discuss deployment options.',
      });
    expect(limited.status).toBe(429);
  });

  it('returns tenant-isolated billing summary data', async () => {
    const userA = {
      id: 'tenant-a',
      email: 'tenant-a@test.com',
      plan: 'cloud_starter',
      replyLimitOverride: null,
      aiProvider: 'openai',
      whatsappPhoneNumberId: null,
      whatsappToken: null,
      facebookConnected: false,
      facebookPageToken: null,
      instagramConnected: false,
      livechatEnabled: false,
      livechatToken: null,
    };
    const userB = { ...userA, id: 'tenant-b', email: 'tenant-b@test.com', plan: 'cloud_business' };
    fakeUsers.push(userA, userB);
    fakeSubscriptions.push(
      {
        userId: userA.id,
        planKey: 'cloud_growth',
        interval: 'monthly',
        currency: 'USD',
        status: 'active',
        provider: 'stripe',
        providerSubscriptionId: 'sub-a',
        currentPeriodEnd: null,
        trialEndsAt: null,
        cancelAtPeriodEnd: false,
        createdAt: new Date(),
      },
      {
        userId: userB.id,
        planKey: 'cloud_business',
        interval: 'monthly',
        currency: 'USD',
        status: 'active',
        provider: 'stripe',
        providerSubscriptionId: 'sub-b',
        currentPeriodEnd: null,
        trialEndsAt: null,
        cancelAtPeriodEnd: false,
        createdAt: new Date(),
      }
    );
    fakeAddOns.push(
      { userId: userA.id, key: 'reply_1000', quantity: 1, status: 'active', provider: 'stripe' },
      { userId: userB.id, key: 'reply_5000', quantity: 1, status: 'active', provider: 'stripe' }
    );
    fakeUsage.push(
      { userId: userA.id, month: new Date().toISOString().slice(0, 7), aiReplies: 5 },
      { userId: userB.id, month: new Date().toISOString().slice(0, 7), aiReplies: 9 }
    );

    const res = await request(app)
      .get('/api/billing/summary')
      .set('Authorization', `Bearer ${tokenFor(userA)}`);
    expect(res.status).toBe(200);
    expect(res.body.subscriptions[0].planKey).toBe('cloud_growth');
    expect(res.body.addOns.map(a => a.key)).toEqual(['reply_1000']);
    expect(res.body.usage.replies.used).toBe(5);
    expect(res.body.usage.replies.limit).toBe(12000);
    expect(res.body.channels.limit).toBe(4);
  });
});
