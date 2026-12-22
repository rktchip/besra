// @doc docs/workflows/deals.md#deal-lifecycle
import type { DealDto, DealStage } from '@crm/dto/deal';

export interface RouteDefinition {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  handler: string;
  entity: string;
}

export const DEAL_ROUTES: RouteDefinition[] = [
  { method: 'GET', path: '/api/deals', handler: 'listDeals', entity: 'deals' },
  { method: 'GET', path: '/api/deals/:id', handler: 'getDealById', entity: 'deals' },
  { method: 'PATCH', path: '/api/deals/:id/stage', handler: 'updateDealStage', entity: 'deals' },
];

export function listDeals(deals: DealDto[], stage?: DealStage): DealDto[] {
  if (!stage) return deals;
  return deals.filter((deal) => deal.stage === stage);
}

export function getDealById(deals: DealDto[], dealId: number): DealDto | undefined {
  return deals.find((deal) => deal.id === dealId);
}

export function updateDealStage(deal: DealDto, stage: DealStage): DealDto {
  return {
    ...deal,
    stage,
  };
}
