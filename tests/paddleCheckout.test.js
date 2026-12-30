import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { fakeUsers, mockPrismaClient } from './mockPrisma.js';

const { mockPaddle } = vi.hoisted(() => ({
  mockPaddle: {
    customers: {
      create: vi.fn(),
    },
    transactions: {
      create: vi.fn(),
    },
    webhooks: {
      isSignatureValid: vi.fn(),
      unmarshal: vi.fn(),
    },
  },
}));

vi.mock('@paddle/paddle-node-sdk', () => ({
  Environment: { sandbox: 'sandbox' },
  Paddle: vi.fn(() => mockPaddle),
}));

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mockPrismaClient),
}));

const app = (await import('../server.js')).default;

function tokenFor(user) {
  return jwt.sign(
    { userId: user.id, email: user.email },
    process.env.JWT_SECRET,
    { expiresIn: '1h' },
  );
}

describe('Paddle server-side checkout transaction', () => {
  beforeEach(() => {
    fakeUsers.length = 0;
    vi.clearAllMocks();
    vi.stubEnv('PADDLE_ENVIRONMENT', 'sandbox');
    vi.stubEnv('PADDLE_API_KEY', 'test-paddle-api-key');
    vi.stubEnv('PADDLE_PRICE_CLOUD_STARTER_USD', 'pri_cloud_starter_monthly');
    mockPrismaClient.subscription = {
      findFirst: vi.fn(async () => null),
    };
    mockPrismaClient.user.update = vi.fn(async ({ where, data }) => {
      const user = fakeUsers.find(candidate => candidate.id === where.id);
      Object.assign(user, data);
      return user;
    });
    mockPaddle.customers.create.mockResolvedValue({ id: 'ctm_test' });
    mockPaddle.transactions.create.mockResolvedValue({ id: 'txn_test' });
  });

  it('creates a transaction using the logged-in user and server-owned price ID', async () => {
    const user = { id: 'user-1', email: 'test@example.com' };
    fakeUsers.push(user);
    vi.stubEnv('PADDLE_PRICE_CLOUD_STARTER_USD_MONTHLY', 'pri_cloud_starter_monthly');

    const response = await request(app)
      .post('/api/paddle/create-transaction')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({
        planKey: 'cloud_starter',
        interval: 'monthly',
        userId: 'attacker-user',
        priceId: 'pri_attacker',
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ transactionId: 'txn_test' });
    expect(mockPaddle.customers.create).toHaveBeenCalledWith({
      email: 'test@example.com',
      customData: { userId: 'user-1' },
    });
    expect(mockPrismaClient.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { paddleCustomerId: 'ctm_test' },
    });
    expect(mockPaddle.transactions.create).toHaveBeenCalledWith({
      items: [{ priceId: 'pri_cloud_starter_monthly', quantity: 1 }],
      customData: { userId: 'user-1' },
      collectionMode: 'automatic',
      currencyCode: 'USD',
      customerId: 'ctm_test',
    });
  });

  it('uses the annual price and an existing Paddle customer', async () => {
    const user = { id: 'user-1', email: 'test@example.com', paddleCustomerId: 'ctm_existing' };
    fakeUsers.push(user);
    vi.stubEnv('PADDLE_PRICE_CLOUD_STARTER_USD_ANNUAL', 'pri_cloud_starter_annual');

    const response = await request(app)
      .post('/api/paddle/create-transaction')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ planKey: 'cloud_starter', interval: 'annual' });

    expect(response.status).toBe(201);
    expect(mockPaddle.customers.create).not.toHaveBeenCalled();
    expect(mockPaddle.transactions.create).toHaveBeenCalledWith({
      items: [{ priceId: 'pri_cloud_starter_annual', quantity: 1 }],
      customData: { userId: 'user-1' },
      collectionMode: 'automatic',
      currencyCode: 'USD',
      customerId: 'ctm_existing',
    });
  });

  it.each(['active', 'trialing', 'past_due'])(
    'blocks checkout when a Paddle subscription is %s',
    async status => {
      const user = { id: 'user-1', email: 'test@example.com' };
      fakeUsers.push(user);
      mockPrismaClient.subscription.findFirst.mockResolvedValueOnce({
        id: 'subscription-1',
        status,
      });

      const response = await request(app)
        .post('/api/paddle/create-transaction')
        .set('Authorization', `Bearer ${tokenFor(user)}`)
        .send({ planKey: 'cloud_starter', interval: 'monthly' });

      expect(response.status).toBe(409);
      expect(mockPaddle.transactions.create).not.toHaveBeenCalled();
    },
  );

  it('rejects unsupported private AI plans', async () => {
    const user = { id: 'user-1', email: 'test@example.com' };
    fakeUsers.push(user);

    const response = await request(app)
      .post('/api/paddle/create-transaction')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ planKey: 'private_shared', interval: 'monthly' });

    expect(response.status).toBe(400);
    expect(mockPaddle.transactions.create).not.toHaveBeenCalled();
  });

  it('rejects unsupported billing intervals instead of silently charging monthly', async () => {
    const user = { id: 'user-1', email: 'test@example.com' };
    fakeUsers.push(user);

    const response = await request(app)
      .post('/api/paddle/create-transaction')
      .set('Authorization', `Bearer ${tokenFor(user)}`)
      .send({ planKey: 'cloud_starter', interval: 'weekly' });

    expect(response.status).toBe(400);
    expect(mockPaddle.transactions.create).not.toHaveBeenCalled();
  });
});
