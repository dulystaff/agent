// The order list is shown a page at a time. Pages are counted from 1.
export const pageCount = (total: number, size: number): number => Math.max(1, Math.ceil(total / size));

export const pageOf = <T>(items: T[], page: number, size: number): T[] => items.slice((page - 1) * size, page * size);
