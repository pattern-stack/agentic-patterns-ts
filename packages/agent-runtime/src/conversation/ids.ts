/**
 * The one id generator for conversation records: a v4 uuid, lowercase, from
 * the platform's `crypto` (Node 22+, Bun, browsers). Every store and the
 * contract use it, so an id minted anywhere fits every store.
 */
export function newId(): string {
  return (globalThis as unknown as { crypto: { randomUUID(): string } }).crypto.randomUUID();
}
