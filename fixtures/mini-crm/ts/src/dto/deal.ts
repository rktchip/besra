export type DealStage = 'lead' | 'qualified' | 'proposal' | 'negotiation' | 'won' | 'lost';

export interface CustomerDto {
  id: number;
  company_name: string;
  email: string;
  tier: string;
  created_at: string;
}

export interface DealDto {
  id: number;
  customer_id: number;
  title: string;
  amount_cents: number;
  stage: DealStage;
  expected_close_date: string | null;
  owner_email: string;
  created_at: string;
}

export interface DealActivityDto {
  id: number;
  deal_id: number;
  activity_type: string;
  notes: string;
  occurred_at: string;
}

export const DealSchema = {
  entity: 'deals',
  required: ['id', 'customer_id', 'title', 'amount_cents', 'stage', 'owner_email'] as const,
  optional: ['expected_close_date', 'created_at'] as const,
};
