// A cart's sums. Every amount is a whole number of cents.
export interface Item { sku: string; price: number; qty: number }

export const subtotal = (items: Item[]): number => items.reduce((sum, i) => sum + i.price * i.qty, 0);

export const total = (items: Item[], shipping: number): number => subtotal(items) + shipping;
