// JSON Canonicalization Scheme (RFC 8785) for the JSON the profile allows:
// objects, arrays and strings. Every value in a payment request is text, so
// numbers, booleans and null are refused instead of being normalized.

export function canonicalize(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // Array.prototype.sort compares UTF-16 code units, which is the order RFC 8785 asks for.
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(",")}}`;
  }
  throw new TypeError(`only text values are allowed, found ${value === null ? "null" : typeof value}`);
}
