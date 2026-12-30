/** A vendor may write a symbol its own way (`BRK-B`): try the spellings until one answers. */

/** The symbol resolver, seen from the vendor side. */
export type Spellings = {
  resolve(vendor: string, symbol: string): string[];
  remember(vendor: string, symbol: string, spelling: string): void;
  forgetFailure(vendor: string, symbol: string): void;
};

/**
 * The answer of the first spelling that has one. With none, the last error is thrown, and `empty` is
 * returned only when every spelling answered "nothing".
 */
export async function withSpellings<T>(
  spellings: Spellings | undefined,
  vendor: string,
  symbol: string,
  empty: T,
  fetch: (spelling: string) => Promise<T>,
  isEmpty: (answer: T) => boolean,
): Promise<T> {
  const candidates = spellings?.resolve(vendor, symbol) ?? [symbol];
  let failure: unknown = null;
  for (const spelling of candidates) {
    try {
      const answer = await fetch(spelling);
      if (isEmpty(answer)) continue;
      if (spelling !== symbol) spellings?.remember(vendor, symbol, spelling);
      return answer;
    } catch (error) {
      failure = error;
    }
  }
  if (candidates.length > 1) spellings?.forgetFailure(vendor, symbol);
  if (failure !== null) throw failure;
  return empty;
}
