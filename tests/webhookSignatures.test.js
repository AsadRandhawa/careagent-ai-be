import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import request from 'supertest';
import { fakeUsers, mockPrismaClient } from './mockPrisma.js';

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mockPrismaClient),
}));

const {
  default: app,
  isValidMetaSignature,
  isValidPaddleSignature,
  resolvePaddleUser,
  applyPaddleBillingEvent,
  processPaddleWebhookEvent,
} = await import('../server.js');

beforeEach(() => {
  fakeUsers.length = 0;
  mockPrismaClient._paddleWebhookEvents = [];
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isValidMetaSignature (Facebook/Instagram webhooks)', () => {
  const secret = 'test-meta-app-secret';
  const payload = Buffer.from(JSON.stringify({ entry: [{ id: 'page123' }] }));

  function sign(body, withSecret = secret) {
    return 'sha256=' + crypto.createHmac('sha256', withSecret).update(body).digest('hex');
  }

  it('accepts a correctly signed request', () => {
    vi.stubEnv('META_APP_SECRET', secret);
    const req = { headers: { 'x-hub-signature-256': sign(payload) }, rawBody: payload };
    expect(isValidMetaSignature(req)).toBe(true);
  });

  it('rejects a request signed with the wrong secret', () => {
    vi.stubEnv('META_APP_SECRET', secret);
    const req = { headers: { 'x-hub-signature-256': sign(payload, 'wrong-secret') }, rawBody: payload };
    expect(isValidMetaSignature(req)).toBe(false);
  });

  it('rejects a request whose body does not match the signature (tampering)', () => {
    vi.stubEnv('META_APP_SECRET', secret);
    const tamperedBody = Buffer.from(JSON.stringify({ entry: [{ id: 'attacker-controlled' }] }));
    const req = { headers: { 'x-hub-signature-256': sign(payload) }, rawBody: tamperedBody };
    expect(isValidMetaSignature(req)).toBe(false);
  });

  it('FAILS CLOSED when the signature header is missing entirely (regression guard)', () => {
    // This is the exact bug that shipped originally: a missing header used
    // to fall through to "skip the check and process the event anyway."
    // It must now return false, not true, so the caller drops the event.
    vi.stubEnv('META_APP_SECRET', secret);
    const req = { headers: {}, rawBody: payload };
    expect(isValidMetaSignature(req)).toBe(false);
  });

  it('FAILS CLOSED when META_APP_SECRET is not configured (regression guard)', () => {
    vi.stubEnv('META_APP_SECRET', '');
    const req = { headers: { 'x-hub-signature-256': sign(payload) }, rawBody: payload };
    expect(isValidMetaSignature(req)).toBe(false);
  });

  it('FAILS CLOSED when rawBody was never captured', () => {
    vi.stubEnv('META_APP_SECRET', secret);
    const req = { headers: { 'x-hub-signature-256': sign(payload) }, rawBody: undefined };
    expect(isValidMetaSignature(req)).toBe(false);
  });
});

describe('isValidPaddleSignature (billing webhook)', () => {
  const secret = 'test-paddle-webhook-secret';
  const body = Buffer.from(JSON.stringify({ event_type: 'transaction.completed', data: {} }));

  function signedHeader(ts, rawBody = body, withSecret = secret) {
    const h1 = crypto.createHmac('sha256', withSecret).update(`${ts}:${rawBody.toString()}`).digest('hex');
    return `ts=${ts};h1=${h1}`;
  }

  it('accepts a correctly signed, fresh request', async () => {
    vi.stubEnv('PADDLE_WEBHOOK_SECRET', secret);
    const ts = Math.floor(Date.now() / 1000);
    const req = { headers: { 'paddle-signature': signedHeader(ts) }, rawBody: body };
    await expect(isValidPaddleSignature(req)).resolves.toBe(true);
  });

  it('rejects a signature computed with the wrong secret', async () => {
    vi.stubEnv('PADDLE_WEBHOOK_SECRET', secret);
    const ts = Math.floor(Date.now() / 1000);
    const req = { headers: { 'paddle-signature': signedHeader(ts, body, 'wrong-secret') }, rawBody: body };
    await expect(isValidPaddleSignature(req)).resolves.toBe(false);
  });

  it('rejects a stale signature outside the official five-second tolerance', async () => {
    vi.stubEnv('PADDLE_WEBHOOK_SECRET', secret);
    const staleTs = Math.floor(Date.now() / 1000) - 6;
    const req = { headers: { 'paddle-signature': signedHeader(staleTs) }, rawBody: body };
    await expect(isValidPaddleSignature(req)).resolves.toBe(false);
  });

  it('rejects a malformed signature header', async () => {
    vi.stubEnv('PADDLE_WEBHOOK_SECRET', secret);
    const req = { headers: { 'paddle-signature': 'not-the-right-format' }, rawBody: body };
    await expect(isValidPaddleSignature(req)).resolves.toBe(false);
  });

  it('FAILS CLOSED when PADDLE_WEBHOOK_SECRET is not configured (regression guard for the original unsigned-webhook bug)', async () => {
    // Original bug: this webhook had no verification at all, meaning
    // anyone who found the URL could POST a fake transaction.completed
    // event and grant a free plan upgrade. Must reject, not process.
    vi.stubEnv('PADDLE_WEBHOOK_SECRET', '');
    const ts = Math.floor(Date.now() / 1000);
    const req = { headers: { 'paddle-signature': signedHeader(ts) }, rawBody: body };
    await expect(isValidPaddleSignature(req)).resolves.toBe(false);
  });

  it('FAILS CLOSED when rawBody is missing (regression guard for the raw-body/express.json ordering bug)', async () => {
    // Original bug: this route relied on req.body after the global
    // express.json() parser had already consumed it, so signature checks
    // (and JSON.parse) were silently comparing against the wrong data.
    vi.stubEnv('PADDLE_WEBHOOK_SECRET', secret);
    const ts = Math.floor(Date.now() / 1000);
    const req = { headers: { 'paddle-signature': signedHeader(ts) }, rawBody: undefined };
    await expect(isValidPaddleSignature(req)).resolves.toBe(false);
  });
});

describe('Paddle webhook user matching and event ordering', () => {
  it('matches custom_data.userId before stored Paddle IDs', async () => {
    fakeUsers.push(
      { id: 'custom-user', email: 'custom@example.com' },
      { id: 'stored-user', email: 'stored@example.com', paddleCustomerId: 'ctm_stored' },
    );

    const user = await resolvePaddleUser({
      customData: { userId: 'custom-user' },
      customerId: 'ctm_stored',
      subscriptionId: null,
    });

    expect(user?.id).toBe('custom-user');
  });

  it('falls back to stored Paddle IDs without email-only matching', async () => {
    fakeUsers.push({
      id: 'stored-user',
      email: 'email-only@example.com',
      paddleSubscriptionId: 'sub_stored',
    });

    const byStoredId = await resolvePaddleUser({
      customData: null,
      customerId: null,
      subscriptionId: 'sub_stored',
    });
    const emailOnly = await resolvePaddleUser({
      customData: null,
      customerId: null,
      subscriptionId: null,
    });

    expect(byStoredId?.id).toBe('stored-user');
    expect(emailOnly).toBeNull();
  });

  it('ignores duplicate event IDs', async () => {
    const event = {
      eventId: 'evt_duplicate',
      occurredAt: '2026-12-28T17:00:00.000Z',
      subscriptionId: 'sub_1',
      userId: 'user_1',
    };

    await expect(processPaddleWebhookEvent({ ...event, apply: vi.fn() })).resolves.toBe(true);
    await expect(processPaddleWebhookEvent({ ...event, apply: vi.fn() })).resolves.toBe(false);
  });

  it('ignores an older event for the same subscription', async () => {
    const olderApply = vi.fn();
    await expect(processPaddleWebhookEvent({
      eventId: 'evt_new',
      occurredAt: '2026-12-28T17:05:00.000Z',
      subscriptionId: 'sub_1',
      userId: 'user_1',
      apply: vi.fn(),
    })).resolves.toBe(true);

    await expect(processPaddleWebhookEvent({
      eventId: 'evt_old',
      occurredAt: '2026-12-28T17:04:00.000Z',
      subscriptionId: 'sub_1',
      userId: 'user_1',
      apply: olderApply,
    })).resolves.toBe(false);
    expect(olderApply).not.toHaveBeenCalled();
  });

  it('rolls back event marking when the database update fails and returns 500', async () => {
    const secret = 'test-paddle-webhook-secret';
    fakeUsers.push({ id: 'user-1', email: 'test@example.com' });
    vi.stubEnv('PADDLE_WEBHOOK_SECRET', secret);
    vi.stubEnv('PADDLE_PRICE_CLOUD_STARTER_USD_MONTHLY', 'pri_test');
    mockPrismaClient.user.update.mockRejectedValueOnce(new Error('database update failed'));

    const payload = {
      event_id: 'evt_failed',
      notification_id: 'ntf_failed',
      event_type: 'transaction.completed',
      occurred_at: new Date().toISOString(),
      data: {
        id: 'txn_failed',
        status: 'completed',
        customer_id: 'ctm_test',
        address_id: null,
        business_id: null,
        custom_data: { userId: 'user-1' },
        currency_code: 'USD',
        origin: 'api',
        subscription_id: 'sub_test',
        invoice_id: null,
        invoice_number: null,
        collection_mode: 'automatic',
        discount_id: null,
        billing_details: null,
        billing_period: null,
        items: [{
          price: {
            id: 'pri_test',
            product_id: 'pro_test',
            description: 'Monthly',
            name: 'Cloud Starter',
            type: 'standard',
            billing_cycle: { interval: 'month', frequency: 1 },
            trial_period: null,
            tax_mode: 'account_setting',
            unit_price: { amount: '4900', currency_code: 'USD' },
            unit_price_overrides: [],
            quantity: { minimum: 1, maximum: 1 },
            status: 'active',
            created_at: null,
            updated_at: null,
            custom_data: null,
            import_meta: null,
          },
          quantity: 1,
          proration: null,
        }],
        details: null,
        payments: [],
        checkout: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        billed_at: null,
        revised_at: null,
      },
    };
    const body = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const h1 = crypto.createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex');

    const response = await request(app)
      .post('/api/paddle/webhook')
      .set('Paddle-Signature', `ts=${ts};h1=${h1}`)
      .set('Content-Type', 'application/json')
      .send(body);

    expect(response.status).toBe(500);
    expect(mockPrismaClient._paddleWebhookEvents).toEqual([]);
  });
});

describe('Paddle subscription lifecycle events', () => {
  const user = { id: 'user-1', plan: 'startup' };
  const baseData = {
    id: 'sub_1',
    subscriptionId: 'sub_1',
    customerId: 'ctm_1',
    status: 'active',
    items: [{ price: { id: 'pri_cloud_starter_monthly' } }],
    currentBillingPeriod: { endsAt: '2027-01-01T00:00:00.000Z' },
  };

  beforeEach(() => {
    vi.stubEnv('PADDLE_PRICE_CLOUD_STARTER_USD_MONTHLY', 'pri_cloud_starter_monthly');
    mockPrismaClient.user.update.mockReset();
    mockPrismaClient.subscription = {
      upsert: vi.fn(),
      updateMany: vi.fn(),
    };
  });

  it.each([
    ['transaction.completed', { status: 'completed' }, 'active'],
    ['subscription.created', { status: 'trialing' }, 'trialing'],
    ['subscription.activated', { status: 'active' }, 'active'],
    ['subscription.updated', { status: 'active' }, 'active'],
  ])('%s grants access only when Paddle reports %s', async (eventType, overrides, expectedStatus) => {
    await applyPaddleBillingEvent(mockPrismaClient, {
      eventType,
      data: { ...baseData, ...overrides },
      user,
    });

    expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
      where: { id: user.id },
      data: { paddleCustomerId: 'ctm_1', paddleSubscriptionId: 'sub_1', plan: 'cloud_starter' },
    });
    expect(mockPrismaClient.subscription.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ status: expectedStatus, planKey: 'cloud_starter' }),
      update: expect.objectContaining({ status: expectedStatus, planKey: 'cloud_starter' }),
    }));
  });

  it('records payment failure without changing plan access', async () => {
    await applyPaddleBillingEvent(mockPrismaClient, {
      eventType: 'transaction.payment_failed',
      data: baseData,
      user,
    });

    expect(mockPrismaClient.user.update).not.toHaveBeenCalled();
    expect(mockPrismaClient.subscription.upsert).not.toHaveBeenCalled();
  });

  it('keeps existing access when a subscription becomes past_due', async () => {
    await applyPaddleBillingEvent(mockPrismaClient, {
      eventType: 'subscription.past_due',
      data: { ...baseData, status: 'past_due' },
      user,
    });

    expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
      where: { id: user.id },
      data: { paddleCustomerId: 'ctm_1', paddleSubscriptionId: 'sub_1' },
    });
    expect(mockPrismaClient.subscription.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ status: 'past_due' }),
    }));
  });

  it('keeps access through a scheduled cancellation until Paddle cancels the subscription', async () => {
    await applyPaddleBillingEvent(mockPrismaClient, {
      eventType: 'subscription.updated',
      data: { ...baseData, scheduledChange: { action: 'cancel', effectiveAt: '2027-01-01T00:00:00.000Z' } },
      user,
    });

    expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
      where: { id: user.id },
      data: { paddleCustomerId: 'ctm_1', paddleSubscriptionId: 'sub_1', plan: 'cloud_starter' },
    });
    expect(mockPrismaClient.subscription.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ cancelAtPeriodEnd: true, status: 'active' }),
    }));
  });

  it('removes access when Paddle reports an effective cancellation', async () => {
    await applyPaddleBillingEvent(mockPrismaClient, {
      eventType: 'subscription.canceled',
      data: { ...baseData, status: 'canceled' },
      user,
    });

    expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
      where: { id: user.id },
      data: { plan: 'startup', paddleCustomerId: 'ctm_1', paddleSubscriptionId: 'sub_1' },
    });
    expect(mockPrismaClient.subscription.updateMany).toHaveBeenCalledWith({
      where: { userId: user.id, provider: 'paddle', providerSubscriptionId: 'sub_1' },
      data: { status: 'canceled', cancelAtPeriodEnd: false },
    });
  });
});
