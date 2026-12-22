import type { PbClient } from './clean-deals.js';

export async function loadRiskyDeals(pb: PbClient, deals: Array<{ customer_id: string }>): Promise<unknown[]> {
  // Intentional pb_schema_drift: legacy_amount does not exist on deals
  await pb.collection('deals').getFullList({ filter: 'legacy_amount > 100' });

  // Intentional pb_expand_rule_risk: customers.viewRule is locked (null)
  await pb.collection('deals').getList(1, 20, { expand: 'customer_id' });

  // Intentional pb_loop_io: per-item PocketBase fetch inside loop
  const customers: unknown[] = [];
  for (const deal of deals) {
    customers.push(await pb.collection('customers').getOne(deal.customer_id));
  }
  return customers;
}
