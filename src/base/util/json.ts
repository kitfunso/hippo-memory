// Leaf module: the one value space JSON.parse can produce, so boundary guards narrow a shared type.

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export function isJsonString(value: JsonValue | undefined): value is string {
  return typeof value === 'string';
}

/** The option in `allowed` that `value` names, or undefined: a parsed value narrows to a literal
 * union with no cast. */
export function knownOption<T extends string>(
  allowed: readonly T[],
  value: JsonValue | undefined,
): T | undefined {
  return allowed.find((option) => option === value);
}

export function isJsonNumber(value: JsonValue | undefined): value is number {
  return typeof value === 'number';
}

export function isJsonBoolean(value: JsonValue | undefined): value is boolean {
  return typeof value === 'boolean';
}

/** A non-null, non-array object. */
export function isJsonObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return (
    value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
  );
}

/** Like `isJsonObject`, but also false for an object whose own `constructor` key shadows
 * `Object`. */
export function isJsonObjectLiteral(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return (
    value !== undefined && value !== null && !Array.isArray(value) && value.constructor === Object
  );
}

/** `JSON.parse` typed as the values it can produce, so a reader narrows with the guards above
 * instead of a cast. */
export function parseJson(text: string): JsonValue {
  return JSON.parse(text);
}

/** The parsed value, or undefined when the text is not JSON; only the parser's SyntaxError is
 * absorbed. */
export function tryParseJson(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

/** The JSON list in a model's reply, or undefined. Models put it in a code fence, behind a lead-in
 * or inside an object. */
export function tryParseJsonList(reply: string): JsonValue[] | undefined {
  const parsed = tryParseJson(reply.slice(reply.indexOf('['), reply.lastIndexOf(']') + 1));
  return Array.isArray(parsed) ? parsed : undefined;
}

/** The strings a value holds: its own text, or every string and key when it is a JSON document. */
export function textsIn(value: string): string[] {
  const parsed = /^\s*[[{]/.test(value) ? tryParseJson(value) : undefined;
  if (parsed === undefined) return [value];
  const texts: string[] = [];
  const left: JsonValue[] = [parsed];
  while (left.length > 0) {
    const next = left.pop()!;
    if (isJsonString(next)) texts.push(next);
    if (isJsonObject(next)) texts.push(...Object.keys(next));
    if (isJsonObject(next) || Array.isArray(next)) {
      for (const child of Object.values(next)) left.push(child);
    }
  }
  return texts;
}

const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;

/** `raw` with `change` made to each JSON string and key in it and every other byte kept; a text
 * that is not JSON has no structure to keep, so it is changed whole. */
export function mapJsonStrings(raw: string, change: (text: string) => string): string {
  if (tryParseJson(raw) === undefined) return change(raw);
  return raw.replace(JSON_STRING, (literal) => {
    const text: string = JSON.parse(literal);
    const next = change(text);
    return next === text ? literal : JSON.stringify(next);
  });
}
