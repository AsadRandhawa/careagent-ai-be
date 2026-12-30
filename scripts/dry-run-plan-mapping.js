import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { LEGACY_PLAN_KEYS, LEGACY_PLAN_CATALOG } from '../plans.js';

const prisma = new PrismaClient();

try {
  const tenants = await prisma.user.findMany({
    where: { plan: { in: LEGACY_PLAN_KEYS } },
    select: { id: true, email: true, plan: true, replyLimitOverride: true },
    orderBy: { createdAt: 'asc' },
  });

  const proposed = tenants.map(tenant => ({
    userId: tenant.id,
    email: tenant.email,
    currentPlanKey: tenant.plan,
    proposedPlanKey: tenant.plan,
    action: 'keep_legacy',
    reason: 'Preserve current limit and pricing; no automatic migration.',
    currentReplyLimit: tenant.replyLimitOverride ?? LEGACY_PLAN_CATALOG[tenant.plan]?.entitlements?.repliesPerMonth ?? null,
  }));

  console.log(JSON.stringify({
    dryRun: true,
    tenantCount: proposed.length,
    proposedMapping: proposed,
  }, null, 2));
} finally {
  await prisma.$disconnect();
}
