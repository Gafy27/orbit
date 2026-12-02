import type { Item } from './source.ts';

// Greedy, in order, within maxRows and maxBytes of the exact body a request carries. Shared by every connector that
// splits a batch into requests (P1.2 D2, P7.4 D1). A row that cannot fit even alone is returned in `rejected`, never
// cut (P4.2 D7). The byte count is the JSON array's: a connector whose body is smaller by a few bytes is still within it.
export function pack(items: Item[], maxRows: number, maxBytes: number): { requests: Item[][]; rejected: Item[] } {
  const requests: Item[][] = [];
  const rejected: Item[] = [];
  let cur: Item[] = [];
  let bytes = 2; // the brackets of an empty array
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item.row));
    if (2 + size > maxBytes) {
      rejected.push(item);
      continue;
    }
    if (cur.length && (cur.length === maxRows || bytes + 1 + size > maxBytes)) {
      requests.push(cur);
      cur = [];
      bytes = 2;
    }
    bytes += (cur.length ? 1 : 0) + size;
    cur.push(item);
  }
  if (cur.length) requests.push(cur);
  return { requests, rejected };
}
