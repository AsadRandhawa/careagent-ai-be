import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { mockPrismaClient, fakeUsers, fakeLeads } from './mockPrisma.js';

vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn(() => mockPrismaClient),
}));

import app from '../server.js';
import {
  DEFAULT_LEAD_AUTOMATION_CONFIG,
  validateLeadAutomationPatch,
  handleCustomerReplyLifecycle,
  scheduleFollowUpCycleIfEligible,
  processDueFollowUpJobs,
  checkChannelCompliance,
  analyzeLeadQualification,
} from '../leadAutomation.js';

const fakeCycles = [];
const fakeJobs = [];
const fakeAuditLogs = [];
let seq = 1;

function attachLeadMocks() {
  mockPrismaClient.followUpCycle = {
    findFirst: vi.fn(async ({ where } = {}) =>
      fakeCycles.find(c =>
        (!where?.leadId || c.leadId === where.leadId) &&
        (!where?.status || c.status === where.status)
      ) || null
    ),
    findUnique: vi.fn(async ({ where }) => fakeCycles.find(c => c.id === where.id) || null),
    findMany: vi.fn(async ({ where } = {}) =>
      fakeCycles.filter(c => {
        if (where?.leadId && c.leadId !== where.leadId) return false;
        if (where?.status) {
          if (typeof where.status === 'string' && c.status !== where.status) return false;
          if (Array.isArray(where.status?.in) && !where.status.in.includes(c.status)) return false;
        }
        if (where?.finalResponseDeadline?.lte && !(new Date(c.finalResponseDeadline) <= where.finalResponseDeadline.lte)) {
          return false;
        }
        return true;
      })
    ),
    count: vi.fn(async ({ where } = {}) =>
      fakeCycles.filter(c => (!where?.leadId || c.leadId === where.leadId)).length
    ),
    create: vi.fn(async ({ data }) => {
      const row = { id: `cycle-${seq++}`, createdAt: new Date(), updatedAt: new Date(), ...data };
      fakeCycles.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }) => {
      const row = fakeCycles.find(c => c.id === where.id);
      if (!row) return null;
      const next = { ...data };
      if (next.version?.increment) next.version = (row.version || 1) + next.version.increment;
      Object.assign(row, next);
      return row;
    }),
    updateMany: vi.fn(async ({ where, data }) => {
      let count = 0;
      for (const c of fakeCycles) {
        if ((!where?.leadId || c.leadId === where.leadId) && (!where?.status || c.status === where.status)) {
          Object.assign(c, data);
          count++;
        }
      }
      return { count };
    }),
  };

  mockPrismaClient.followUpJob = {
    findMany: vi.fn(async ({ where } = {}) =>
      fakeJobs.filter(j => {
        if (where?.cycleId && j.cycleId !== where.cycleId) return false;
        if (where?.userId && j.userId !== where.userId) return false;
        if (where?.status && j.status !== where.status) return false;
        if (where?.scheduledAt?.lte && !(new Date(j.scheduledAt) <= where.scheduledAt.lte)) return false;
        return true;
      })
    ),
    create: vi.fn(async ({ data }) => {
      const row = { id: `job-${seq++}`, retryCount: 0, createdAt: new Date(), updatedAt: new Date(), ...data };
      fakeJobs.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }) => {
      const row = fakeJobs.find(j => j.id === where.id);
      if (!row) return null;
      const next = { ...data };
      if (next.retryCount?.increment) next.retryCount = (row.retryCount || 0) + next.retryCount.increment;
      Object.assign(row, next);
      return row;
    }),
    updateMany: vi.fn(async ({ where, data }) => {
      let count = 0;
      for (const j of fakeJobs) {
        const matchId = !where?.id || j.id === where.id;
        const matchCycle = !where?.cycleId || j.cycleId === where.cycleId;
        const matchStatus = !where?.status
          ? true
          : typeof where.status === 'string'
          ? j.status === where.status
          : Array.isArray(where.status?.in)
          ? where.status.in.includes(j.status)
          : true;
        if (matchId && matchCycle && matchStatus) {
          Object.assign(j, data);
          count++;
        }
      }
      return { count };
    }),
  };

  mockPrismaClient.leadAuditLog = {
    create: vi.fn(async ({ data }) => {
      const row = { id: `audit-${seq++}`, createdAt: new Date(), ...data };
      fakeAuditLogs.push(row);
      return row;
    }),
    findMany: vi.fn(async () => fakeAuditLogs),
  };

  mockPrismaClient.lead = {
    findUnique: vi.fn(async ({ where }) =>
      fakeLeads.find(l => l.id === where.id || (where.ticketId && l.ticketId === where.ticketId) || (where.chatSessionId && l.chatSessionId === where.chatSessionId)) || null
    ),
    findFirst: vi.fn(async ({ where }) =>
      fakeLeads.find(l => (!where.id || l.id === where.id) && (!where.userId || l.userId === where.userId)) || null
    ),
    findMany: vi.fn(async ({ where, skip = 0, take } = {}) => {
      const matches = fakeLeads.filter(l => {
        if (where?.userId && l.userId !== where.userId) return false;
        if (where?.qualificationStatus && l.qualificationStatus !== where.qualificationStatus) return false;
        if (where?.engagementStatus && l.engagementStatus !== where.engagementStatus) return false;
        if (where?.leadStatus && l.leadStatus !== where.leadStatus) return false;
        if (where?.channel && l.channel !== where.channel) return false;
        if (where?.interestLevel && l.interestLevel !== where.interestLevel) return false;
        if (where?.createdAt?.gte && new Date(l.createdAt) < where.createdAt.gte) return false;
        if (where?.createdAt?.lte && new Date(l.createdAt) > where.createdAt.lte) return false;
        if (where?.OR) {
          const q = where.OR[0]?.name?.contains?.toLowerCase();
          if (!q) return false;
          if (!String(l.name || '').toLowerCase().includes(q) &&
              !String(l.email || '').toLowerCase().includes(q) &&
              !String(l.phone || '').toLowerCase().includes(q) &&
              !String(l.programInterest || '').toLowerCase().includes(q)) return false;
        }
        return true;
      });
      return take === undefined ? matches.slice(skip) : matches.slice(skip, skip + take);
    }),
    count: vi.fn(async ({ where } = {}) =>
      fakeLeads.filter(l => {
        if (where?.userId && l.userId !== where.userId) return false;
        if (where?.qualificationStatus && l.qualificationStatus !== where.qualificationStatus) return false;
        if (where?.engagementStatus && l.engagementStatus !== where.engagementStatus) return false;
        if (where?.leadStatus && l.leadStatus !== where.leadStatus) return false;
        if (where?.channel && l.channel !== where.channel) return false;
        if (where?.interestLevel && l.interestLevel !== where.interestLevel) return false;
        if (where?.createdAt?.gte && new Date(l.createdAt) < where.createdAt.gte) return false;
        if (where?.createdAt?.lte && new Date(l.createdAt) > where.createdAt.lte) return false;
        return true;
      }).length
    ),
    update: vi.fn(async ({ where, data }) => {
      const row = fakeLeads.find(l => l.id === where.id);
      if (row) Object.assign(row, data);
      return row;
    }),
  };
}

function makeToken(userId, email = 'lead-test@test.com') {
  return jwt.sign({ userId, email }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

describe('Intelligent Lead Qualification & Automated Follow-up System', () => {
  beforeEach(() => {
    fakeUsers.length = 0;
    fakeLeads.length = 0;
    fakeCycles.length = 0;
    fakeJobs.length = 0;
    fakeAuditLogs.length = 0;
    vi.clearAllMocks();
    attachLeadMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('validates follow-up schedule sequence (2 within 24h, 3rd after 24h, lost after 3rd)', () => {
    const bad = validateLeadAutomationPatch({
      firstDelayHours: 10,
      secondDelayHours: 30,
      thirdDelayHours: 42,
      lostAfterHours: 66,
    });
    expect(bad.error).toBeTruthy();

    const good = validateLeadAutomationPatch({
      followUpsEnabled: true,
      channels: { whatsapp: true },
      firstDelayHours: 6,
      secondDelayHours: 18,
      thirdDelayHours: 42,
      lostAfterHours: 66,
    });
    expect(good.error).toBeUndefined();
    expect(good.config.followUpsEnabled).toBe(true);
    expect(good.config.channels.whatsapp).toBe(true);
  });

  it('executes 6h -> 18h -> 42h follow-up schedule and marks Lost at 66h with no 4th attempt', async () => {
    const t0 = new Date('2026-12-23T10:00:00Z');
    const user = {
      id: 'u-1',
      email: 'u1@test.com',
      aiProvider: 'local',
      localAiBaseUrl: 'http://127.0.0.1:8080/v1',
      localAiModel: 'qwen3-4b',
      whatsappToken: 'wa-tok',
      whatsappPhoneNumberId: 'wa-num',
      leadAutomationConfig: {
        ...DEFAULT_LEAD_AUTOMATION_CONFIG,
        followUpsEnabled: true,
        channels: { whatsapp: true },
        whatsappTemplateName: 'followup_template',
      },
    };
    fakeUsers.push(user);

    const lead = {
      id: 'lead-1',
      userId: user.id,
      ticketId: 't-1',
      channel: 'whatsapp',
      name: 'Ahmed',
      phone: '923001234567',
      qualificationStatus: 'QUALIFIED',
      engagementStatus: 'ACTIVE',
      followUpEligible: true,
      followUpOptOut: false,
      humanTakeover: false,
      lastCustomerReplyAt: new Date(t0.getTime() - 1000),
    };
    fakeLeads.push(lead);

    const cycle = await scheduleFollowUpCycleIfEligible({
      prisma: mockPrismaClient,
      user,
      lead,
      ticketId: 't-1',
      channel: 'whatsapp',
      requiresCustomerReply: true,
      now: t0,
    });
    expect(cycle).toBeTruthy();
    expect(fakeJobs).toHaveLength(1);
    expect(new Date(fakeJobs[0].scheduledAt).toISOString()).toBe('2026-12-23T16:00:00.000Z');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: '{"message":"Hi Ahmed, checking in on your BSCS inquiry!"}' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const sendMock = vi.fn(async () => ({ externalMessageId: 'ext-1' }));

    // Hour 6 -> Attempt 1
    await processDueFollowUpJobs({
      prisma: mockPrismaClient,
      openaiClient: null,
      sendChannelMessage: sendMock,
      now: new Date(t0.getTime() + 6 * 3600 * 1000),
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(lead.engagementStatus).toBe('NOT_REPLYING');
    expect(fakeJobs).toHaveLength(2);

    // Hour 18 -> Attempt 2
    await processDueFollowUpJobs({
      prisma: mockPrismaClient,
      openaiClient: null,
      sendChannelMessage: sendMock,
      now: new Date(t0.getTime() + 18 * 3600 * 1000),
    });
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(fakeJobs).toHaveLength(3);

    // Hour 42 -> Attempt 3
    await processDueFollowUpJobs({
      prisma: mockPrismaClient,
      openaiClient: null,
      sendChannelMessage: sendMock,
      now: new Date(t0.getTime() + 42 * 3600 * 1000),
    });
    expect(sendMock).toHaveBeenCalledTimes(3);
    expect(fakeJobs).toHaveLength(3); // No 4th attempt

    // Hour 66 -> Marked LOST
    await processDueFollowUpJobs({
      prisma: mockPrismaClient,
      openaiClient: null,
      sendChannelMessage: sendMock,
      now: new Date(t0.getTime() + 66 * 3600 * 1000),
    });
    expect(lead.engagementStatus).toBe('LOST');
    expect(cycle.status).toBe('LOST');
    fetchSpy.mockRestore();
  });

  it('cancels pending follow-ups immediately when customer replies and recovers Lost leads', async () => {
    const t0 = new Date('2026-12-23T10:00:00Z');
    const lead = {
      id: 'lead-reply',
      userId: 'u-1',
      ticketId: 't-reply',
      qualificationStatus: 'QUALIFIED',
      engagementStatus: 'LOST',
    };
    fakeLeads.push(lead);
    fakeCycles.push({ id: 'c-reply', userId: 'u-1', leadId: lead.id, status: 'ACTIVE', startedAt: t0, version: 1 });
    fakeJobs.push({ id: 'j-reply', userId: 'u-1', cycleId: 'c-reply', attemptNumber: 2, status: 'PENDING', scheduledAt: t0 });

    const updated = await handleCustomerReplyLifecycle({
      prisma: mockPrismaClient,
      userId: 'u-1',
      ticketId: 't-reply',
      now: new Date(t0.getTime() + 1000),
    });

    expect(updated.engagementStatus).toBe('ACTIVE');
    expect(updated.recoveredAt).toBeTruthy();
    expect(fakeCycles[0].status).toBe('CANCELLED');
    expect(fakeJobs[0].status).toBe('CANCELLED');
  });

  it('enforces channel compliance (WhatsApp 24h window, Gmail disabled, opt-out)', () => {
    const now = new Date('2026-12-23T12:00:00Z');
    const user = {
      id: 'u-1',
      whatsappToken: 'tok',
      whatsappPhoneNumberId: 'num',
      leadAutomationConfig: {
        ...DEFAULT_LEAD_AUTOMATION_CONFIG,
        followUpsEnabled: true,
        channels: { whatsapp: true, gmail: true },
        whatsappTemplateName: '',
      },
    };
    const oldLead = {
      qualificationStatus: 'QUALIFIED',
      engagementStatus: 'NOT_REPLYING',
      followUpOptOut: false,
      lastCustomerReplyAt: new Date(now.getTime() - 25 * 3600 * 1000),
    };

    const waBlocked = checkChannelCompliance({ user, lead: oldLead, channel: 'whatsapp', now });
    expect(waBlocked.allowed).toBe(false);

    const gmailBlocked = checkChannelCompliance({ user, lead: oldLead, channel: 'gmail', now });
    expect(gmailBlocked.allowed).toBe(false);

    const optedOut = checkChannelCompliance({
      user,
      lead: { ...oldLead, followUpOptOut: true, lastCustomerReplyAt: now },
      channel: 'whatsapp',
      now,
    });
    expect(optedOut.allowed).toBe(false);
  });

  it('supports manual classification override with required reason and lead stats API', async () => {
    const user = { id: 'u-api', email: 'api@test.com', leadAutomationConfig: DEFAULT_LEAD_AUTOMATION_CONFIG };
    fakeUsers.push(user);
    fakeLeads.push({
      id: 'l-api-1',
      userId: user.id,
      ticketId: 't-api-1',
      channel: 'whatsapp',
      name: 'Bilal',
      qualificationStatus: 'QUALIFIED',
      engagementStatus: 'NOT_REPLYING',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const token = makeToken(user.id, user.email);

    const hotRes = await request(app)
      .patch('/api/leads/l-api-1/classification')
      .set('Authorization', `Bearer ${token}`)
      .send({ interestLevel: 'Hot' });
    expect(hotRes.status).toBe(200);
    expect(hotRes.body.interestLevel).toBe('Hot');

    const invalidInterestRes = await request(app)
      .patch('/api/leads/l-api-1/classification')
      .set('Authorization', `Bearer ${token}`)
      .send({ interestLevel: 'Urgent' });
    expect(invalidInterestRes.status).toBe(400);

    const badRes = await request(app)
      .patch('/api/leads/l-api-1/classification')
      .set('Authorization', `Bearer ${token}`)
      .send({ qualificationStatus: 'ELIMINATED' });
    expect(badRes.status).toBe(400);

    const okRes = await request(app)
      .patch('/api/leads/l-api-1/classification')
      .set('Authorization', `Bearer ${token}`)
      .send({ qualificationStatus: 'ELIMINATED', reason: 'Not interested' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.qualificationStatus).toBe('ELIMINATED');

    const statsRes = await request(app)
      .get('/api/leads/stats?days=30')
      .set('Authorization', `Bearer ${token}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.totalLeads).toBe(1);
    expect(statsRes.body.eliminatedLeads).toBe(1);
  });

  it('keeps card counts and list totals aligned for every lead group and period', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00.000Z'));
    const user = { id: 'u-periods', email: 'periods@test.com', leadAutomationConfig: DEFAULT_LEAD_AUTOMATION_CONFIG };
    fakeUsers.push(user);
    fakeLeads.push(
      {
        id: 'today-hot',
        userId: user.id,
        name: 'Today Hot',
        interestLevel: 'Hot',
        qualificationStatus: 'QUALIFIED',
        engagementStatus: 'NOT_REPLYING',
        createdAt: new Date('2026-12-26T05:00:00.000Z'),
        updatedAt: new Date('2026-12-26T05:00:00.000Z'),
      },
      {
        id: 'today-fee-submitted',
        userId: user.id,
        name: 'Today Fee Submitted',
        leadStatus: 'Fee Submitted',
        createdAt: new Date('2026-12-26T05:30:00.000Z'),
        updatedAt: new Date('2026-12-26T05:30:00.000Z'),
      },
      {
        id: 'today-eliminated',
        userId: user.id,
        name: 'Today Eliminated',
        interestLevel: 'Cold',
        qualificationStatus: 'ELIMINATED',
        engagementStatus: 'ACTIVE',
        createdAt: new Date('2026-12-26T06:00:00.000Z'),
        updatedAt: new Date('2026-12-26T06:00:00.000Z'),
      },
      {
        id: 'week-hot',
        userId: user.id,
        name: 'Week Hot',
        interestLevel: 'Hot',
        qualificationStatus: 'QUALIFIED',
        engagementStatus: 'ACTIVE',
        createdAt: new Date('2026-12-20T05:00:00.000Z'),
        updatedAt: new Date('2026-12-20T05:00:00.000Z'),
      },
      {
        id: 'month-new',
        userId: user.id,
        name: 'Month New',
        interestLevel: 'Cold',
        qualificationStatus: 'NEW',
        engagementStatus: 'ACTIVE',
        createdAt: new Date('2026-11-27T05:00:00.000Z'),
        updatedAt: new Date('2026-11-27T05:00:00.000Z'),
      },
    );
    const token = makeToken(user.id, user.email);

    for (const period of ['today', 'week', 'month']) {
      const statsRes = await request(app)
        .get(`/api/leads/stats?period=${period}`)
        .set('Authorization', `Bearer ${token}`);
      expect(statsRes.status).toBe(200);
      expect(statsRes.body.period).toBe(period);
      expect(statsRes.body.overallTotalLeads).toBe(5);

      for (const group of ['new', 'hot', 'qualified', 'eliminated', 'not_replying', 'fee_submitted']) {
        const listRes = await request(app)
          .get(`/api/leads?period=${period}&group=${group}&page=1&pageSize=25`)
          .set('Authorization', `Bearer ${token}`);
        expect(listRes.status).toBe(200);
        expect(listRes.body.total).toBe(statsRes.body.counts[group]);
      }
    }

    const todayStats = await request(app)
      .get('/api/leads/stats?period=today')
      .set('Authorization', `Bearer ${token}`);
    expect(todayStats.body.range.start).toBe('2026-12-25T19:00:00.000Z');
    expect(todayStats.body.timeZone).toBe('Asia/Karachi');
    expect(todayStats.body.counts.fee_submitted).toBe(1);
  });
});
