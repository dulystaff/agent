// Stock levels. One store serves every request, and requests run at the same time.
export interface Store {
  level(sku: string): Promise<number>;
  // Takes qty of sku in one step, or nothing when there is not enough. No other request can come between the check and the take.
  take(sku: string, qty: number): Promise<boolean>;
  give(sku: string, qty: number): Promise<void>;
  // Sets a level, as a stock count does.
  set(sku: string, qty: number): Promise<void>;
}

export const reserve = (store: Store, sku: string, qty: number): Promise<boolean> => store.take(sku, qty);

// A store in memory, for the tests.
export function memoryStore(levels: Record<string, number>): Store {
  const now = new Map(Object.entries(levels));
  return {
    level: async (sku) => now.get(sku) ?? 0,
    take: async (sku, qty) => {
      const have = now.get(sku) ?? 0;
      if (have < qty) return false;
      now.set(sku, have - qty);
      return true;
    },
    give: async (sku, qty) => { now.set(sku, (now.get(sku) ?? 0) + qty); },
    set: async (sku, qty) => { now.set(sku, qty); },
  };
}
