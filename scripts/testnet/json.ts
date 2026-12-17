// Evidence files keep every amount as a string of digits, so no precision is
// lost; reading one back turns those strings into bigints.

export const toJson = (value: unknown) =>
  `${JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2)}\n`;

export const fromJson = <T>(text: string): T =>
  JSON.parse(text, (_key, item) => (typeof item === "string" && /^-?\d+$/.test(item) ? BigInt(item) : item)) as T;
