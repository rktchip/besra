import { listDeals } from '../src/routes/deals.js';

export function runDealsSmokeTest(): boolean {
  const result = listDeals([], 'qualified');
  return Array.isArray(result) && result.length === 0;
}
