export interface PbClient {
  collection(name: string): {
    getFullList(opts?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
    getList(page: number, perPage: number, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
    getOne(id: string, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
}

export async function listQualifiedDeals(pb: PbClient): Promise<Array<Record<string, unknown>>> {
  return pb.collection('deals').getFullList({ filter: "stage = 'qualified'", sort: '-amount_cents', fields: 'id,title,amount_cents,stage,owner_email' });
}
