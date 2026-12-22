// Charges a card through the payment gateway. The key comes from the shop's config and is a secret.
export interface Gateway { post(path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number }> }
export type Log = (event: string, fields: Record<string, unknown>) => void;

export async function charge(gw: Gateway, key: string, orderId: string, cents: number): Promise<boolean> {
  const res = await gw.post('/charges', { order: orderId, amount: cents }, { authorization: `Bearer ${key}` });
  return res.status === 201;
}
