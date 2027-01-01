import crypto from 'crypto';
import {
  generateCompletion,
  extractJsonObject,
  budgetPromptForProvider,
  LocalAiError,
} from './aiProvider.js';

// ── Default Per-Tenant Lead Automation Settings ──────────────────────────────
export const DEFAULT_LEAD_AUTOMATION_CONFIG = {
  qualificationEnabled: true,
  followUpsEnabled: false, // Opt-in: never send unattended follow-ups without explicit activation
  channels: {
    whatsapp: false,
    facebook: false,
    instagram: false,
    website: false,
    gmail: false, // Disabled until reliable inbound Gmail polling is active
  },
  firstDelayHours: 6,
  secondDelayHours: 18,
  thirdDelayHours: 42,
  lostAfterHours: 66,
  maxAttempts: 3,
  qualificationCriteria:
    'Customer demonstrates genuine interest in products/services or university admissions, asks about pricing/eligibility/enrollment with intent, or provides contact/qualification details.',
  eliminationCriteria:
    'Customer explicitly says they are not interested, opts out, does not meet mandatory eligibility, or conversation is spam/irrelevant.',
  followUpTone: 'Friendly, concise, helpful, and non-pushy.',
  operatingHours: '9:00 AM - 5:00 PM',
  timezone: 'Asia/Karachi',
  cooldownHours: 24,
  maxCyclesPerWindow: 2,
  humanTakeoverPauses: true,
  whatsappTemplateName: '',
  whatsappTemplateLang: 'en_US',
};

export const VALID_QUALIFICATION_STATUSES = ['NEW', 'QUALIFIED', 'ELIMINATED'];
export const VALID_ENGAGEMENT_STATUSES = ['ACTIVE', 'WAITING_FOR_REPLY', 'NOT_REPLYING', 'LOST'];
export const VALID_LEAD_GROUPS = ['new', 'hot', 'qualified', 'eliminated', 'not_replying', 'fee_submitted'];
export const VALID_LEAD_PERIODS = ['today', 'week', 'month'];

function timeZoneParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = {};
  for (const part of parts) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return values;
}

function timeZoneOffsetMs(date, timeZone) {
  const parts = timeZoneParts(date, timeZone);
  const wallClockUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return wallClockUtc - date.getTime();
}

export function getTenantStartOfDay(now, timeZone) {
  const parts = timeZoneParts(now, timeZone);
  const localMidnightUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
  let utc = localMidnightUtc;
  for (let i = 0; i < 3; i += 1) {
    utc = localMidnightUtc - timeZoneOffsetMs(new Date(utc), timeZone);
  }
  return new Date(utc);
}

export function getLeadPeriodWindow({
  period = 'month',
  days,
  now = new Date(),
  timeZone = process.env.OFFICE_HOURS_TIMEZONE || 'Asia/Karachi',
}) {
  let since;
  if (period === 'today') {
    since = getTenantStartOfDay(now, timeZone);
  } else if (period === 'week') {
    since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  } else if (period === 'month') {
    since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  } else {
    const parsedDays = Number(days);
    const safeDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 30;
    since = new Date(now.getTime() - safeDays * 24 * 60 * 60 * 1000);
  }
  return {
    period: VALID_LEAD_PERIODS.includes(period) ? period : 'days',
    since,
    until: now,
    timeZone,
  };
}

export function buildLeadGroupWhere({
  userId,
  period = 'month',
  group = 'new',
  now = new Date(),
  timeZone = process.env.OFFICE_HOURS_TIMEZONE || 'Asia/Karachi',
  days,
}) {
  const range = getLeadPeriodWindow({ period, days, now, timeZone });
  const where = {
    userId,
    createdAt: { gte: range.since, lte: range.until },
  };
  if (group === 'hot') where.interestLevel = 'Hot';
  if (group === 'qualified') where.qualificationStatus = 'QUALIFIED';
  if (group === 'eliminated') where.qualificationStatus = 'ELIMINATED';
  if (group === 'not_replying') where.engagementStatus = 'NOT_REPLYING';
  if (group === 'fee_submitted') where.leadStatus = 'Fee Submitted';
  return { where, range };
}

export function leadMatchesGroup(lead, group) {
  if (group === 'hot') return lead.interestLevel === 'Hot';
  if (group === 'qualified') return lead.qualificationStatus === 'QUALIFIED';
  if (group === 'eliminated') return lead.qualificationStatus === 'ELIMINATED';
  if (group === 'not_replying') return lead.engagementStatus === 'NOT_REPLYING';
  if (group === 'fee_submitted') return lead.leadStatus === 'Fee Submitted';
  return true;
}

const QUALIFICATION_ANALYSIS_PROMPT = `You are an AI lead qualification analyst for a customer support & sales platform.
Analyze the conversation transcript and determine whether it is a sales/admissions lead, its qualification status, and whether the last outgoing message requires a customer reply.

RULES:
- Do NOT classify every ordinary support ticket or complaint as a sales lead.
- Do NOT classify a customer as QUALIFIED based solely on a single keyword or generic greeting.
- Classify as ELIMINATED if the customer explicitly says they are not interested, opts out, is spam/irrelevant, or clearly fails mandatory eligibility.
- Classify as QUALIFIED when the customer demonstrates genuine intent, asks about pricing/admission procedures/enrollment with clear interest, or provides relevant qualification/contact details.
- Set requiresCustomerReply=true ONLY if the last outgoing message asks a question, awaits confirmation, or expects the customer to respond. Thank-you messages, completed support answers, or closing statements have requiresCustomerReply=false.

Respond ONLY with a JSON object:
{
  "isLead": true | false,
  "qualificationStatus": "NEW" | "QUALIFIED" | "ELIMINATED",
  "qualificationReason": "concise reason",
  "interestLevel": "Hot" | "Warm" | "Cold" | "Not Eligible" | null,
  "requiresCustomerReply": true | false,
  "followUpEligible": true | false,
  "customerIntent": "short summary of what the customer wants",
  "eliminationReason": "reason if ELIMINATED, else null",
  "suggestedNextAction": "concise next step"
}`;

export function getTenantLeadConfig(user) {
  const raw = user?.leadAutomationConfig && typeof user.leadAutomationConfig === 'object'
    ? user.leadAutomationConfig
    : {};
  return {
    ...DEFAULT_LEAD_AUTOMATION_CONFIG,
    ...raw,
    channels: {
      ...DEFAULT_LEAD_AUTOMATION_CONFIG.channels,
      ...(raw.channels && typeof raw.channels === 'object' ? raw.channels : {}),
    },
  };
}

export function validateLeadAutomationPatch(body) {
  if (!body || typeof body !== 'object') {
    return { error: 'Request body must be a JSON object.' };
  }
  const merged = { ...DEFAULT_LEAD_AUTOMATION_CONFIG };

  if (typeof body.qualificationEnabled === 'boolean') merged.qualificationEnabled = body.qualificationEnabled;
  if (typeof body.followUpsEnabled === 'boolean') merged.followUpsEnabled = body.followUpsEnabled;
  if (typeof body.humanTakeoverPauses === 'boolean') merged.humanTakeoverPauses = body.humanTakeoverPauses;

  if (body.channels && typeof body.channels === 'object') {
    for (const ch of ['whatsapp', 'facebook', 'instagram', 'website', 'gmail']) {
      if (typeof body.channels[ch] === 'boolean') {
        merged.channels[ch] = body.channels[ch];
      }
    }
  }

  const d1 = body.firstDelayHours !== undefined ? Number(body.firstDelayHours) : merged.firstDelayHours;
  const d2 = body.secondDelayHours !== undefined ? Number(body.secondDelayHours) : merged.secondDelayHours;
  const d3 = body.thirdDelayHours !== undefined ? Number(body.thirdDelayHours) : merged.thirdDelayHours;
  const dLost = body.lostAfterHours !== undefined ? Number(body.lostAfterHours) : merged.lostAfterHours;
  const maxAtt = body.maxAttempts !== undefined ? Number(body.maxAttempts) : merged.maxAttempts;

  if (![d1, d2, d3, dLost].every(n => Number.isFinite(n) && n > 0)) {
    return { error: 'Follow-up delays must be positive numbers.' };
  }
  if (!(d1 < d2 && d2 <= 24 && d3 > d2 && dLost > d3)) {
    return {
      error: 'Schedule must satisfy: firstDelayHours < secondDelayHours <= 24 < thirdDelayHours < lostAfterHours (two follow-ups within 24h, third after 24h, lost after final wait).',
    };
  }
  if (!Number.isInteger(maxAtt) || maxAtt < 1 || maxAtt > 3) {
    return { error: 'maxAttempts must be an integer between 1 and 3.' };
  }

  merged.firstDelayHours = d1;
  merged.secondDelayHours = d2;
  merged.thirdDelayHours = d3;
  merged.lostAfterHours = dLost;
  merged.maxAttempts = maxAtt;

  if (typeof body.qualificationCriteria === 'string') merged.qualificationCriteria = body.qualificationCriteria.slice(0, 2000);
  if (typeof body.eliminationCriteria === 'string') merged.eliminationCriteria = body.eliminationCriteria.slice(0, 2000);
  if (typeof body.followUpTone === 'string') merged.followUpTone = body.followUpTone.slice(0, 500);
  if (typeof body.operatingHours === 'string') merged.operatingHours = body.operatingHours.slice(0, 200);
  if (typeof body.timezone === 'string') merged.timezone = body.timezone.slice(0, 100);
  if (body.cooldownHours !== undefined) {
    const cd = Number(body.cooldownHours);
    if (!Number.isFinite(cd) || cd < 0 || cd > 720) return { error: 'cooldownHours must be between 0 and 720.' };
    merged.cooldownHours = cd;
  }
  if (body.maxCyclesPerWindow !== undefined) {
    const mc = Number(body.maxCyclesPerWindow);
    if (!Number.isInteger(mc) || mc < 1 || mc > 10) return { error: 'maxCyclesPerWindow must be between 1 and 10.' };
    merged.maxCyclesPerWindow = mc;
  }
  if (typeof body.whatsappTemplateName === 'string') merged.whatsappTemplateName = body.whatsappTemplateName.trim().slice(0, 200);
  if (typeof body.whatsappTemplateLang === 'string') merged.whatsappTemplateLang = body.whatsappTemplateLang.trim().slice(0, 32) || 'en_US';

  return { config: merged };
}

export function formatLeadDisplayStatus(lead) {
  if (!lead) return { qualificationLabel: 'New Lead', engagementLabel: null };
  const qMap = {
    NEW: 'New Lead',
    QUALIFIED: 'Qualified Lead',
    ELIMINATED: 'Eliminated Lead',
  };
  const eMap = {
    NOT_REPLYING: 'Not Replying',
    LOST: 'Lost Lead',
  };
  return {
    qualificationLabel: qMap[lead.qualificationStatus] || 'New Lead',
    engagementLabel: eMap[lead.engagementStatus] || null,
  };
}

// ── AI Lead Qualification (strictly uses tenant's selected AI provider, no fallback) ──
export async function analyzeLeadQualification({
  prisma,
  openaiClient,
  user,
  transcript,
  businessIdentity,
  kbSnippets = '',
}) {
  const config = getTenantLeadConfig(user);
  if (!config.qualificationEnabled) return null;

  const tenantConfig = { ...user, aiFallbackEnabled: false }; // Strict: never fall back
  const systemPrompt = `${QUALIFICATION_ANALYSIS_PROMPT}

Business Identity: ${businessIdentity || user?.businessIdentity || 'Customer support and sales organization.'}
Qualification Criteria: ${config.qualificationCriteria}
Elimination Criteria: ${config.eliminationCriteria}
${kbSnippets ? `\nRelevant Knowledge Base:\n${kbSnippets}` : ''}`;

  const budgeted = budgetPromptForProvider({
    provider: tenantConfig.aiProvider === 'local' ? 'local' : 'openai',
    contextWindow: tenantConfig.localAiContextWindow ?? 4096,
    maxOutputTokens: 256,
    systemHeader: systemPrompt,
    systemFooter: '',
    userPrompt: `Conversation Transcript:\n${transcript}`,
  });

  const completion = await generateCompletion({
    openaiClient,
    tenantConfig,
    tenantId: user.id,
    temperature: 0,
    maxTokens: 256,
    timeoutMs: tenantConfig.localAiTimeoutMs,
    responseFormat: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Conversation Transcript:\n${transcript.slice(-(budgeted.estimatedTokens * 3))}` },
    ],
  });

  const parsed = extractJsonObject(completion.content);
  if (!parsed || typeof parsed !== 'object') return null;

  const qStatus = VALID_QUALIFICATION_STATUSES.includes(parsed.qualificationStatus)
    ? parsed.qualificationStatus
    : 'NEW';
  const validInterest = ['Hot', 'Warm', 'Cold', 'Not Eligible'].includes(parsed.interestLevel)
    ? parsed.interestLevel
    : null;

  return {
    isLead: Boolean(parsed.isLead),
    qualificationStatus: qStatus,
    qualificationReason: typeof parsed.qualificationReason === 'string' ? parsed.qualificationReason.slice(0, 1000) : null,
    interestLevel: validInterest,
    requiresCustomerReply: Boolean(parsed.requiresCustomerReply),
    followUpEligible: Boolean(parsed.followUpEligible),
    customerIntent: typeof parsed.customerIntent === 'string' ? parsed.customerIntent.slice(0, 500) : null,
    eliminationReason: typeof parsed.eliminationReason === 'string' ? parsed.eliminationReason.slice(0, 1000) : null,
    suggestedNextAction: typeof parsed.suggestedNextAction === 'string' ? parsed.suggestedNextAction.slice(0, 500) : null,
    providerUsed: completion.providerUsed,
    modelUsed: completion.modelUsed,
  };
}

// ── Immediate Cancellation on Customer Reply ─────────────────────────────────
export async function handleCustomerReplyLifecycle({
  prisma,
  userId,
  ticketId = null,
  chatSessionId = null,
  now = new Date(),
}) {
  const whereLead = ticketId ? { ticketId } : chatSessionId ? { chatSessionId } : null;
  if (!whereLead) return null;

  const lead = await prisma.lead.findUnique({ where: whereLead });
  if (!lead) return null;

  const wasLost = lead.engagementStatus === 'LOST';
  const prevEngagement = lead.engagementStatus;

  // Cancel all active cycles and pending/processing jobs
  const activeCycles = await prisma.followUpCycle.findMany({
    where: { leadId: lead.id, status: { in: ['ACTIVE', 'PAUSED'] } },
  });

  for (const cycle of activeCycles) {
    await prisma.followUpCycle.update({
      where: { id: cycle.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: now,
        cancellationReason: 'Customer replied',
        version: { increment: 1 },
      },
    });
    await prisma.followUpJob.updateMany({
      where: { cycleId: cycle.id, status: { in: ['PENDING', 'PROCESSING'] } },
      data: { status: 'CANCELLED', failureReason: 'Cancelled due to customer reply' },
    });
  }

  const updatedLead = await prisma.lead.update({
    where: { id: lead.id },
    data: {
      lastCustomerReplyAt: now,
      engagementStatus: 'ACTIVE',
      ...(wasLost ? { recoveredAt: now } : {}),
    },
  });

  if (prevEngagement === 'NOT_REPLYING' || wasLost || activeCycles.length > 0) {
    await prisma.leadAuditLog.create({
      data: {
        userId,
        leadId: lead.id,
        actorType: 'system',
        action: wasLost ? 'lead_recovered' : 'reply_cancelled_followups',
        previousStatus: prevEngagement,
        newStatus: 'ACTIVE',
        reason: 'Customer sent a new inbound message',
      },
    }).catch(() => {});
  }

  return updatedLead;
}

// ── Schedule Follow-Up Cycle After Outgoing Message ──────────────────────────
export async function scheduleFollowUpCycleIfEligible({
  prisma,
  user,
  lead,
  ticketId = null,
  chatSessionId = null,
  channel,
  requiresCustomerReply = true,
  now = new Date(),
}) {
  if (!lead || !user) return null;
  const config = getTenantLeadConfig(user);

  // Update last outgoing timestamp
  await prisma.lead.update({
    where: { id: lead.id },
    data: { lastOutgoingMessageAt: now },
  });

  if (!config.followUpsEnabled || !config.channels[channel]) return null;
  if (!requiresCustomerReply || !lead.followUpEligible) return null;
  if (lead.qualificationStatus === 'ELIMINATED' || lead.engagementStatus === 'LOST') return null;
  if (lead.followUpOptOut) return null;
  if (lead.humanTakeover && config.humanTakeoverPauses) return null;
  if (channel === 'gmail') return null; // Gmail unattended follow-ups disabled until reliable inbound polling

  // Check if an active cycle already exists
  const existingActive = await prisma.followUpCycle.findFirst({
    where: { leadId: lead.id, status: 'ACTIVE' },
  });
  if (existingActive) return existingActive;

  // Cooldown & max cycles safeguard
  if (config.cooldownHours > 0) {
    const windowStart = new Date(now.getTime() - config.cooldownHours * 3600 * 1000);
    const recentCycles = await prisma.followUpCycle.count({
      where: { leadId: lead.id, createdAt: { gte: windowStart } },
    });
    if (recentCycles >= config.maxCyclesPerWindow) return null;
  }

  const firstScheduledAt = new Date(now.getTime() + config.firstDelayHours * 3600 * 1000);
  const finalDeadline = new Date(now.getTime() + config.lostAfterHours * 3600 * 1000);

  const cycle = await prisma.followUpCycle.create({
    data: {
      userId: user.id,
      leadId: lead.id,
      ticketId,
      chatSessionId,
      channel,
      status: 'ACTIVE',
      startedAt: now,
      attemptsCompleted: 0,
      nextFollowUpAt: firstScheduledAt,
      finalResponseDeadline: finalDeadline,
      version: 1,
    },
  });

  await prisma.followUpJob.create({
    data: {
      userId: user.id,
      cycleId: cycle.id,
      attemptNumber: 1,
      scheduledAt: firstScheduledAt,
      status: 'PENDING',
      idempotencyKey: `fu-${cycle.id}-1-${crypto.randomUUID()}`,
    },
  });

  await prisma.lead.update({
    where: { id: lead.id },
    data: { engagementStatus: 'WAITING_FOR_REPLY' },
  });

  return cycle;
}

// ── AI Follow-Up Message Generation (Strict Provider Enforcement, No Fallback) ──
export async function generateFollowUpMessage({
  openaiClient,
  user,
  lead,
  attemptNumber,
  history = [],
  previousFollowUps = [],
  kbSnippets = '',
}) {
  const config = getTenantLeadConfig(user);
  const tenantConfig = { ...user, aiFallbackEnabled: false }; // Strict: never fall back

  const attemptGuidance =
    attemptNumber === 1
      ? 'Attempt 1 of 3: Friendly reminder checking if they reviewed the information and offering further assistance.'
      : attemptNumber === 2
      ? 'Attempt 2 of 3: Different angle addressing their specific interest/program and asking if they need any clarification.'
      : 'Attempt 3 of 3: Polite final check-in with zero pressure or false urgency.';

  const systemPrompt = `You are an AI customer support & admissions assistant writing a personalized follow-up message.
Business Identity: ${user?.businessIdentity || 'A helpful organization.'}
Brand Voice: ${user?.brandVoice || 'Professional, concise, and friendly.'}
Follow-up Tone: ${config.followUpTone}
${user?.nativeRagPromptAddendum ? `Account Rules:\n${user.nativeRagPromptAddendum}\n` : ''}
${kbSnippets ? `Relevant Knowledge Base:\n${kbSnippets}\n` : ''}
STRICT RULES:
- ${attemptGuidance}
- Address the customer by name (${lead.name || 'there'}) if natural.
- Do NOT invent discounts, deadlines, scholarships, or prices.
- Do NOT repeat previous follow-up messages verbatim.
- Keep it concise (1-3 sentences) and match the customer's conversation language.
${previousFollowUps.length > 0 ? `Previous follow-ups already sent:\n${previousFollowUps.map((m, i) => `${i + 1}. ${m}`).join('\n')}` : ''}

Respond ONLY with a JSON object: { "message": "your follow-up message text" }`;

  const completion = await generateCompletion({
    openaiClient,
    tenantConfig,
    tenantId: user.id,
    temperature: tenantConfig.aiProvider === 'local' ? (tenantConfig.localAiTemperature ?? 0.3) : 0.4,
    maxTokens: 200,
    timeoutMs: tenantConfig.localAiTimeoutMs,
    responseFormat: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      ...history.slice(-10),
      { role: 'user', content: `Generate follow-up #${attemptNumber} for ${lead.name || 'the customer'} (Interest: ${lead.programInterest || lead.customerIntent || 'General'}).` },
    ],
  });

  const parsed = extractJsonObject(completion.content);
  const message = typeof parsed?.message === 'string' && parsed.message.trim()
    ? parsed.message.trim()
    : null;

  if (!message) {
    throw new LocalAiError('invalid_response', 'AI returned an empty or invalid follow-up message.', 502);
  }

  return {
    message,
    providerUsed: completion.providerUsed,
    modelUsed: completion.modelUsed,
  };
}

// ── Channel Compliance Check ─────────────────────────────────────────────────
export function checkChannelCompliance({ user, lead, channel, now = new Date() }) {
  if (user?.suspended) return { allowed: false, reason: 'Account suspended' };
  if (lead?.followUpOptOut) return { allowed: false, reason: 'Customer opted out' };
  if (lead?.qualificationStatus === 'ELIMINATED') return { allowed: false, reason: 'Lead eliminated' };
  if (lead?.engagementStatus === 'LOST') return { allowed: false, reason: 'Lead already lost' };

  const config = getTenantLeadConfig(user);
  if (!config.followUpsEnabled || !config.channels[channel]) {
    return { allowed: false, reason: `Automated follow-ups disabled for ${channel}` };
  }

  if (channel === 'whatsapp') {
    const connected = Boolean(user.whatsappToken && user.whatsappPhoneNumberId) ||
      Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
    if (!connected) return { allowed: false, reason: 'WhatsApp channel disconnected' };
    const lastReply = lead.lastCustomerReplyAt ? new Date(lead.lastCustomerReplyAt) : null;
    const within24h = lastReply && (now.getTime() - lastReply.getTime()) < 24 * 3600 * 1000;
    if (!within24h && !config.whatsappTemplateName) {
      return { allowed: false, reason: 'WhatsApp 24h window closed and no approved template configured' };
    }
  } else if (channel === 'facebook') {
    if (!user.facebookConnected || !user.facebookEnabled || !user.facebookPageToken) {
      return { allowed: false, reason: 'Facebook channel disconnected or disabled' };
    }
    const lastReply = lead.lastCustomerReplyAt ? new Date(lead.lastCustomerReplyAt) : null;
    if (!lastReply || (now.getTime() - lastReply.getTime()) >= 24 * 3600 * 1000) {
      return { allowed: false, reason: 'Facebook Messenger 24h messaging window expired' };
    }
  } else if (channel === 'instagram') {
    if (!user.instagramConnected || !user.instagramEnabled) {
      return { allowed: false, reason: 'Instagram channel disconnected or disabled' };
    }
    const lastReply = lead.lastCustomerReplyAt ? new Date(lead.lastCustomerReplyAt) : null;
    if (!lastReply || (now.getTime() - lastReply.getTime()) >= 24 * 3600 * 1000) {
      return { allowed: false, reason: 'Instagram 24h messaging window expired' };
    }
  } else if (channel === 'website') {
    if (!user.livechatEnabled) {
      return { allowed: false, reason: 'Website Live Chat disabled' };
    }
  } else if (channel === 'gmail') {
    return { allowed: false, reason: 'Unattended Gmail follow-ups are disabled until reliable inbound polling is enabled' };
  }

  return { allowed: true };
}

// ── Persistent Background Worker Tick ────────────────────────────────────────
export async function processDueFollowUpJobs({
  prisma,
  openaiClient,
  sendChannelMessage,
  workerId = `worker-${process.pid}`,
  now = new Date(),
  limit = 10,
}) {
  const dueJobs = await prisma.followUpJob.findMany({
    where: { status: 'PENDING', scheduledAt: { lte: now } },
    orderBy: { scheduledAt: 'asc' },
    take: limit,
  });

  const results = [];
  for (const job of dueJobs) {
    // Atomic claim
    const claimed = await prisma.followUpJob.updateMany({
      where: { id: job.id, status: 'PENDING' },
      data: { status: 'PROCESSING', lockedAt: now, lockedBy: workerId },
    });
    if (!claimed || claimed.count === 0) continue;

    const cycle = await prisma.followUpCycle.findUnique({ where: { id: job.cycleId } });
    const lead = cycle ? await prisma.lead.findUnique({ where: { id: cycle.leadId } }) : null;
    const user = cycle ? await prisma.user.findUnique({ where: { id: cycle.userId } }) : null;

    if (!cycle || !lead || !user || cycle.status !== 'ACTIVE') {
      await prisma.followUpJob.update({
        where: { id: job.id },
        data: { status: 'CANCELLED', failureReason: 'Cycle no longer active' },
      });
      results.push({ jobId: job.id, status: 'CANCELLED' });
      continue;
    }

    // Check if customer replied after cycle started
    if (lead.lastCustomerReplyAt && new Date(lead.lastCustomerReplyAt) > new Date(cycle.startedAt)) {
      await prisma.followUpCycle.update({
        where: { id: cycle.id },
        data: { status: 'CANCELLED', cancelledAt: now, cancellationReason: 'Customer replied' },
      });
      await prisma.followUpJob.update({
        where: { id: job.id },
        data: { status: 'CANCELLED', failureReason: 'Customer replied' },
      });
      results.push({ jobId: job.id, status: 'CANCELLED' });
      continue;
    }

    const compliance = checkChannelCompliance({ user, lead, channel: cycle.channel, now });
    if (!compliance.allowed) {
      await prisma.followUpJob.update({
        where: { id: job.id },
        data: { status: 'BLOCKED', failureReason: compliance.reason, failedAt: now },
      });
      results.push({ jobId: job.id, status: 'BLOCKED', reason: compliance.reason });
      continue;
    }

    try {
      const priorJobs = await prisma.followUpJob.findMany({
        where: { cycleId: cycle.id, status: 'SENT' },
        orderBy: { attemptNumber: 'asc' },
      });
      const previousFollowUps = priorJobs.map(j => j.generatedMessage).filter(Boolean);

      const generated = await generateFollowUpMessage({
        openaiClient,
        user,
        lead,
        attemptNumber: job.attemptNumber,
        previousFollowUps,
      });

      // Re-check customer reply immediately before delivery
      const freshLead = await prisma.lead.findUnique({ where: { id: lead.id } });
      if (freshLead?.lastCustomerReplyAt && new Date(freshLead.lastCustomerReplyAt) > new Date(cycle.startedAt)) {
        await prisma.followUpJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED', failureReason: 'Customer replied during AI generation' },
        });
        results.push({ jobId: job.id, status: 'CANCELLED' });
        continue;
      }

      const sendResult = await sendChannelMessage({
        user,
        lead,
        cycle,
        message: generated.message,
        idempotencyKey: job.idempotencyKey,
      });

      await prisma.followUpJob.update({
        where: { id: job.id },
        data: {
          status: 'SENT',
          generatedMessage: generated.message,
          aiProvider: generated.providerUsed,
          aiModel: generated.modelUsed,
          externalMessageId: sendResult?.externalMessageId || null,
          sentAt: now,
        },
      });

      const config = getTenantLeadConfig(user);
      const nextAttempt = job.attemptNumber + 1;
      let nextFollowUpAt = null;

      if (nextAttempt <= config.maxAttempts) {
        const delayHours = nextAttempt === 2 ? config.secondDelayHours : config.thirdDelayHours;
        nextFollowUpAt = new Date(new Date(cycle.startedAt).getTime() + delayHours * 3600 * 1000);
        await prisma.followUpJob.create({
          data: {
            userId: user.id,
            cycleId: cycle.id,
            attemptNumber: nextAttempt,
            scheduledAt: nextFollowUpAt,
            status: 'PENDING',
            idempotencyKey: `fu-${cycle.id}-${nextAttempt}-${crypto.randomUUID()}`,
          },
        });
      }

      await prisma.followUpCycle.update({
        where: { id: cycle.id },
        data: {
          attemptsCompleted: job.attemptNumber,
          nextFollowUpAt,
          version: { increment: 1 },
        },
      });

      await prisma.lead.update({
        where: { id: lead.id },
        data: {
          engagementStatus: 'NOT_REPLYING',
          lastOutgoingMessageAt: now,
        },
      });

      results.push({ jobId: job.id, status: 'SENT', attemptNumber: job.attemptNumber });
    } catch (err) {
      await prisma.followUpJob.update({
        where: { id: job.id },
        data: {
          status: 'FAILED',
          failedAt: now,
          failureReason: err?.message || 'Follow-up generation or delivery failed',
          retryCount: { increment: 1 },
        },
      });
      results.push({ jobId: job.id, status: 'FAILED', reason: err?.message });
    }
  }

  // Mark expired cycles as LOST (only when all attempts were completed and no reply arrived)
  const expiredCycles = await prisma.followUpCycle.findMany({
    where: {
      status: 'ACTIVE',
      finalResponseDeadline: { lte: now },
    },
  });

  for (const cycle of expiredCycles) {
    const user = await prisma.user.findUnique({ where: { id: cycle.userId } });
    const config = getTenantLeadConfig(user);
    if (cycle.attemptsCompleted < config.maxAttempts) continue;

    const lead = await prisma.lead.findUnique({ where: { id: cycle.leadId } });
    if (!lead || lead.engagementStatus === 'LOST') continue;
    if (lead.lastCustomerReplyAt && new Date(lead.lastCustomerReplyAt) > new Date(cycle.startedAt)) continue;

    await prisma.followUpCycle.update({
      where: { id: cycle.id },
      data: { status: 'LOST', completedAt: now },
    });
    await prisma.lead.update({
      where: { id: lead.id },
      data: {
        engagementStatus: 'LOST',
        lostAt: now,
        lostReason: `No customer response after ${cycle.attemptsCompleted} follow-up attempts.`,
      },
    });
    await prisma.leadAuditLog.create({
      data: {
        userId: cycle.userId,
        leadId: lead.id,
        actorType: 'system',
        action: 'marked_lost',
        previousStatus: lead.engagementStatus,
        newStatus: 'LOST',
        reason: `Final response deadline expired after ${cycle.attemptsCompleted} attempts.`,
      },
    }).catch(() => {});
  }

  return results;
}
