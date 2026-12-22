import type { DealDto } from '@crm/dto/deal';

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      required: string[];
      properties: Record<string, { type: string; description: string; enum?: string[] }>;
    };
  };
}

export const UPDATE_DEAL_TOOL: LlmToolDefinition = {
  type: 'function',
  function: {
    name: 'update_deal',
    description: 'Update a CRM Deal record with validated stage, value, and ownership fields.',
    parameters: {
      type: 'object',
      required: ['deal_id', 'customer_id', 'title', 'amount_cents', 'stage'],
      properties: {
        deal_id: { type: 'integer', description: 'Primary key referencing deals.id' },
        customer_id: { type: 'integer', description: 'Foreign key referencing customers.id' },
        title: { type: 'string', description: 'Deal title' },
        amount_cents: { type: 'integer', description: 'Total deal amount in cents' },
        stage: {
          type: 'string',
          description: 'Current pipeline stage',
          enum: ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'],
        },
        owner_email: { type: 'string', description: 'Account owner email address' },
        expected_close_date: { type: 'string', description: 'ISO date (YYYY-MM-DD)' },
      },
    },
  },
};

export const DEAL_ANALYSIS_OUTPUT_SCHEMA = {
  name: 'deal_analysis',
  entity: 'deals',
  type: 'object',
  required: ['id', 'customer_id', 'title', 'amount_cents', 'stage', 'risk_level'],
  properties: {
    id: { type: 'integer' },
    customer_id: { type: 'integer' },
    title: { type: 'string' },
    amount_cents: { type: 'integer' },
    stage: { type: 'string' },
    owner_email: { type: 'string' },
    risk_level: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
} as const;

export const DEAL_PROMPTS = {
  summarizeDeal: (deal: DealDto): string =>
    `Summarize deal "${deal.title}" (stage=${deal.stage}, amount_cents=${deal.amount_cents}, owner=${deal.owner_email}).`,
};
