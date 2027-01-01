export const PLAN_KEYS = [
  'edge_lite',
  'edge_plus',
  'edge_pro',
  'cloud_starter',
  'cloud_growth',
  'cloud_business',
  'private_shared',
  'private_enterprise',
  'private_dedicated',
];

export const LEGACY_PLAN_KEYS = ['startup', 'starter', 'growth', 'managed'];

export const PLAN_CATALOG = {
  edge_lite: {
    key: 'edge_lite',
    name: 'Lite',
    deployment: 'Edge',
    status: 'Pilot',
    benchmarkingRequired: true,
    cta: 'Join Edge pilot',
    bestFor: 'Small teams starting with customer-care automation.',
    aiProcessing: 'OpenAI or Local AI (selected in AI Models)',
    setup: 'Free self-service',
    prices: {
      pkr: { monthly: 2999, annual: 29990 },
      usd: { monthly: 19, annual: 190 },
    },
    entitlements: {
      channels: 1,
      teamMembers: 1,
      aiAgents: 1,
      repliesPerMonth: null,
      kbTier: 'Basic',
      leadCapture: 'Basic',
      humanHandover: 'Yes',
      reportingTier: 'Basic',
      support: 'Email',
    },
  },
  edge_plus: {
    key: 'edge_plus',
    name: 'Plus',
    deployment: 'Edge',
    status: 'Pilot',
    benchmarkingRequired: true,
    cta: 'Join Edge pilot',
    bestFor: 'Growing teams using two customer channels.',
    aiProcessing: 'OpenAI or Local AI (selected in AI Models)',
    setup: 'PKR 5,000',
    setupPkr: 5000,
    prices: {
      pkr: { monthly: 4999, annual: 49990 },
      usd: { monthly: 29, annual: 290 },
    },
    entitlements: {
      channels: 2,
      teamMembers: 2,
      aiAgents: 2,
      repliesPerMonth: null,
      kbTier: 'Standard',
      leadCapture: 'Yes',
      humanHandover: 'Yes',
      reportingTier: 'Standard',
      support: 'Standard',
    },
  },
  edge_pro: {
    key: 'edge_pro',
    name: 'Pro',
    deployment: 'Edge',
    status: 'Pilot',
    benchmarkingRequired: true,
    cta: 'Join Edge pilot',
    bestFor: 'Multi-channel teams needing more capacity.',
    aiProcessing: 'OpenAI or Local AI (selected in AI Models)',
    setup: 'PKR 10,000',
    setupPkr: 10000,
    prices: {
      pkr: { monthly: 7999, annual: 79990 },
      usd: { monthly: 49, annual: 490 },
    },
    entitlements: {
      channels: 3,
      teamMembers: 5,
      aiAgents: 3,
      repliesPerMonth: null,
      kbTier: 'Enhanced',
      leadCapture: 'Yes',
      humanHandover: 'Yes',
      reportingTier: 'Advanced',
      support: 'Priority',
    },
  },
  cloud_starter: {
    key: 'cloud_starter',
    name: 'Starter',
    deployment: 'Cloud',
    status: 'Available',
    cta: 'Start free trial',
    bestFor: 'Small businesses starting with customer-care automation.',
    aiProcessing: 'Commercial cloud',
    setup: 'PKR 5,000',
    setupPkr: 5000,
    prices: {
      pkr: { monthly: 7999, annual: 79990 },
      usd: { monthly: 49, annual: 490 },
    },
    entitlements: {
      channels: 2,
      teamMembers: 2,
      aiAgents: 1,
      repliesPerMonth: 3000,
      kbTier: 'Standard',
      sentiment: 'Basic',
      humanEscalation: 'Yes',
      leadQualification: 'Basic',
      workflowAutomation: 'Limited',
      reportingTier: 'Basic',
      onboarding: 'Self-service',
    },
  },
  cloud_growth: {
    key: 'cloud_growth',
    name: 'Growth',
    deployment: 'Cloud',
    status: 'Available',
    cta: 'Start free trial',
    bestFor: 'Teams with higher volume and multiple agents.',
    aiProcessing: 'Commercial cloud',
    setup: 'PKR 20,000',
    setupPkr: 20000,
    prices: {
      pkr: { monthly: 19999, annual: 199990 },
      usd: { monthly: 99, annual: 990 },
    },
    entitlements: {
      channels: 4,
      teamMembers: 5,
      aiAgents: 3,
      repliesPerMonth: 12000,
      kbTier: 'Advanced',
      sentiment: 'Yes',
      humanEscalation: 'Yes',
      leadQualification: 'Advanced',
      workflowAutomation: 'Standard',
      reportingTier: 'Advanced',
      onboarding: 'Assisted',
    },
  },
  cloud_business: {
    key: 'cloud_business',
    name: 'Business',
    deployment: 'Cloud',
    status: 'Available',
    cta: 'Start free trial',
    bestFor: 'Large teams needing custom reporting and scale.',
    aiProcessing: 'Commercial cloud',
    setup: 'PKR 50,000',
    setupPkr: 50000,
    prices: {
      pkr: { monthly: 49999, annual: 499990 },
      usd: { monthly: 249, annual: 2490 },
    },
    entitlements: {
      channels: 5,
      teamMembers: 15,
      aiAgents: 10,
      repliesPerMonth: 30000,
      kbTier: 'Advanced',
      sentiment: 'Yes',
      humanEscalation: 'Yes',
      leadQualification: 'Advanced',
      workflowAutomation: 'Advanced',
      reportingTier: 'Custom reporting',
      onboarding: 'Dedicated',
    },
  },
  private_shared: {
    key: 'private_shared',
    name: 'Shared',
    deployment: 'Private AI',
    status: 'Proposed',
    cta: 'Request consultation',
    bestFor: 'Organisations wanting private hosted AI capacity.',
    aiProcessing: 'Private GPU',
    setup: 'PKR 250,000',
    setupPkr: 250000,
    minimumContract: '12 months',
    priceFrom: true,
    prices: {
      pkr: { monthly: 150000, annual: null },
      usd: { monthly: 799, annual: 9588 },
    },
    entitlements: {
      capacity: 'Shared capacity',
      isolation: 'Logical isolation',
      internallyHostedAI: 'Yes',
      independentOfCommercialLLMs: 'Intended',
      modelCustomisation: 'Limited',
      integration: 'Standard',
      support: 'Priority',
    },
  },
  private_enterprise: {
    key: 'private_enterprise',
    name: 'Enterprise',
    deployment: 'Private AI',
    status: 'Proposed',
    cta: 'Request consultation',
    bestFor: 'Organisations needing reserved private capacity.',
    aiProcessing: 'Private GPU',
    setup: 'PKR 500,000',
    setupPkr: 500000,
    minimumContract: '12 months',
    priceFrom: true,
    prices: {
      pkr: { monthly: 300000, annual: null },
      usd: { monthly: 1499, annual: 17988 },
    },
    entitlements: {
      capacity: 'Reserved capacity',
      isolation: 'Enhanced isolation',
      modelCustomisation: 'Advanced',
      integration: 'Custom',
      support: 'Dedicated',
    },
  },
  private_dedicated: {
    key: 'private_dedicated',
    name: 'Dedicated',
    deployment: 'Private AI',
    status: 'Proposed',
    cta: 'Request consultation',
    bestFor: 'Organisations needing a dedicated private environment.',
    aiProcessing: 'Private GPU',
    setup: 'PKR 1,000,000+',
    setupPkr: 1000000,
    minimumContract: '24 months',
    priceFrom: true,
    pricePlus: true,
    prices: {
      pkr: { monthly: 600000, annual: null },
      usd: { monthly: 2999, annual: 35988 },
    },
    entitlements: {
      capacity: 'Dedicated capacity',
      environment: 'Dedicated',
      modelCustomisation: 'Custom',
      integration: 'Enterprise',
      sla: 'Contractual SLA',
      support: 'Dedicated',
    },
  },
};

export const LEGACY_PLAN_CATALOG = {
  startup: {
    key: 'startup',
    name: 'Startup',
    deployment: 'Legacy',
    status: 'Legacy',
    cta: 'Manage plan',
    entitlements: { repliesPerMonth: null },
    legacy: true,
  },
  starter: {
    key: 'starter',
    name: 'Starter',
    deployment: 'Legacy',
    status: 'Legacy',
    cta: 'Manage plan',
    entitlements: { repliesPerMonth: 1500 },
    legacy: true,
  },
  growth: {
    key: 'growth',
    name: 'Growth',
    deployment: 'Legacy',
    status: 'Legacy',
    cta: 'Manage plan',
    entitlements: { repliesPerMonth: 6000 },
    legacy: true,
  },
  managed: {
    key: 'managed',
    name: 'Managed',
    deployment: 'Legacy',
    status: 'Legacy',
    cta: 'Manage plan',
    entitlements: { repliesPerMonth: null },
    legacy: true,
  },
};

export const ADD_ON_CATALOG = {
  reply_1000: { key: 'reply_1000', name: '1,000 replies', pricePkr: 1000 },
  reply_5000: { key: 'reply_5000', name: '5,000 replies', pricePkr: 4500 },
  reply_10000: { key: 'reply_10000', name: '10,000 replies', pricePkr: 8500 },
  extra_team_member: { key: 'extra_team_member', name: 'Extra team member', pricePkr: 1000, interval: 'month' },
  extra_channel: { key: 'extra_channel', name: 'Extra channel', pricePkr: 1500, interval: 'month' },
  extra_ai_agent: { key: 'extra_ai_agent', name: 'Extra AI agent', pricePkr: 2500, interval: 'month' },
  custom_workflow: { key: 'custom_workflow', name: 'Custom workflow', pricePkr: 25000, from: true },
  crm_integration: { key: 'crm_integration', name: 'CRM integration', pricePkr: 50000, from: true },
  dedicated_account_management: {
    key: 'dedicated_account_management',
    name: 'Dedicated account management',
    pricePkr: 20000,
    interval: 'month',
  },
};

export const DEPLOYMENT_TEXT = {
  cloud:
    'Uses the integrated OpenAI commercial API through external APIs. Customers need no dedicated AI hardware. This option supports advanced conversational intelligence through a SaaS delivery model, subject to provider availability and data-processing policies.',
  edge:
    'Flint Sol has established essential customer-care functionality using an internally trained lightweight language model. It is intended to run on compatible standard laptops or desktops without a dedicated GPU. ... Its feature set is more limited, and hardware compatibility and performance require further benchmarking. The host device must remain powered on and connected for the service to remain available.',
  edgeLimits: [
    "The customer's computer must remain operational.",
    "Performance depends on the customer's hardware.",
    'AI capabilities are limited compared with advanced commercial models.',
    'Local inference does not automatically mean all communication data remains on the device, particularly with external messaging channels.',
    'No unlimited manual support.',
  ],
  private:
    'Dedicated GPU infrastructure hosted at Flint Sol would enable internally trained and optimised models to be integrated with CareAgent. The intended service offers higher computational capacity and continuous availability without requiring a customer laptop to remain operational. Actual capacity, uptime and security controls will depend on the deployed infrastructure and validation.',
  billing:
    'Platform subscriptions are paid through the selected checkout. Extra AI consumption, messaging provider charges (WhatsApp, SMS, OTP), custom development and applicable taxes are billed separately. WhatsApp: billed by Meta to your WhatsApp Business account.',
};

export function getPlan(planKey) {
  return PLAN_CATALOG[planKey] || LEGACY_PLAN_CATALOG[planKey] || null;
}

export function getPlanReplyLimit(planKey) {
  return getPlan(planKey)?.entitlements?.repliesPerMonth ?? null;
}

export function getPlanChannelLimit(planKey) {
  return getPlan(planKey)?.entitlements?.channels ?? null;
}

export function resolveCurrencyForBillingCountry(country) {
  const normalized = String(country || '').trim().toUpperCase();
  return normalized === 'PK' || normalized === 'PAKISTAN' ? 'PKR' : 'USD';
}

export function getTrialDays(env = process.env) {
  const value = Number(env.TRIAL_DAYS);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function providerPriceEnvNames(provider, planKey, currency, interval) {
  const prefix = provider === 'paddle' ? 'PADDLE_PRICE_' : 'STRIPE_PRICE_';
  const plan = planKey.toUpperCase();
  const curr = currency.toUpperCase();
  if (interval === 'annual') {
    return [`${prefix}${plan}_${curr}_ANNUAL`];
  }
  return [
    `${prefix}${plan}_${curr}_MONTHLY`,
    `${prefix}${plan}_${curr}`,
  ];
}

export function getProviderPriceId({ provider, planKey, interval = 'monthly', currency = 'USD', env = process.env }) {
  if (!PLAN_CATALOG[planKey]) return null;
  const names = providerPriceEnvNames(provider, planKey, currency, interval);
  for (const name of names) {
    if (env[name]) return env[name];
  }
  return null;
}

export function resolvePlanKeyFromProviderPriceId(provider, priceId, env = process.env) {
  if (!priceId) return null;
  for (const planKey of PLAN_KEYS) {
    for (const currency of ['PKR', 'USD']) {
      for (const interval of ['monthly', 'annual']) {
        const configured = getProviderPriceId({ provider, planKey, interval, currency, env });
        if (configured === priceId) return { planKey, interval, currency };
      }
    }
  }
  return null;
}

export function getPlanAmount(planKey, interval = 'monthly', currency = 'USD') {
  const prices = PLAN_CATALOG[planKey]?.prices?.[currency.toLowerCase()];
  return prices ? prices[interval] ?? null : null;
}

export function getPublicPlanCatalog() {
  const trialConfigured = getTrialDays() > 0;
  return {
    deployments: ['Edge', 'Cloud', 'Private AI'],
    plans: Object.values(PLAN_CATALOG).map(plan =>
      plan.deployment === 'Cloud'
        ? { ...plan, cta: trialConfigured ? 'Start free trial' : 'Subscribe' }
        : plan
    ),
    legacyPlans: Object.values(LEGACY_PLAN_CATALOG),
    addOns: Object.values(ADD_ON_CATALOG),
    deploymentText: DEPLOYMENT_TEXT,
    trialConfigured,
  };
}
