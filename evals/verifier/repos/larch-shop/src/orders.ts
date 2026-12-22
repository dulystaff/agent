// Orders, and who may change them.
export interface User { id: string; role: 'customer' | 'admin' }
export interface Order { id: string; userId: string; status: 'open' | 'shipped' | 'cancelled'; address: string; placedAt: string }

const mayChange = (order: Order, user: User): boolean => user.role === 'admin' || user.id === order.userId;

// Cancels an open order. Only the customer who placed it, or an admin, may.
export function cancel(order: Order, user: User): Order {
  if (!mayChange(order, user)) throw new Error('Only the customer who placed the order, or an admin, may cancel it.');
  if (order.status !== 'open') throw new Error('Only an open order can be cancelled.');
  return { ...order, status: 'cancelled' };
}

// The order list, newest first.
export const newestFirst = (orders: Order[]): Order[] => orders.toSorted((a, b) => b.placedAt.localeCompare(a.placedAt));
