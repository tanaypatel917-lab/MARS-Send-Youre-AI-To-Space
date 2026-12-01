/** Redact decoded values, never serialized JSON whose escape syntax may match a secret. */
export function redactMemoryForDisplay(
  text: string,
  publicText: (value: string) => string,
): string | null {
  if (!text) return "";
  try {
    const output = JSON.stringify(JSON.parse(text), (_key, value: unknown) =>
      typeof value === "string" ? publicText(value) : value,
    );
    return output.length <= 16_384 ? output : null;
  } catch {
    return null;
  }
}
