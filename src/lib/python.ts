const IMPORT = "import hyperbloom as hbt\n\n";

// JSON.stringify output is a valid Python literal for strings and lists of strings (validated
// symbols are printable ASCII, so no \u escapes differ). The SDK passes plain symbols through.
const lit = (v: string) => JSON.stringify(v);

export function quoteSnippet(symbol: string): string {
  return `${IMPORT}hbt.bdp(${lit(symbol)}, ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D", "VOLUME"])`;
}

export function chartSnippet(symbol: string, range: string, interval: string): string {
  const fields = '["PX_OPEN", "PX_HIGH", "PX_LOW", "PX_LAST", "VOLUME"]';
  return `${IMPORT}hbt.bdh(${lit(symbol)}, ${fields}, range=${lit(range)}, interval=${lit(interval)})`;
}

export function watchlistSnippet(symbols: readonly string[]): string {
  return `${IMPORT}hbt.bdp([${symbols.map(lit).join(", ")}], ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D"])`;
}
