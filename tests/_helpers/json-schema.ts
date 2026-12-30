// A small JSON Schema reader for the published schemas in tests/fixtures: it throws on a rule it does not know.
import { type JsonValue, isJsonBoolean, isJsonObject, isJsonString } from '../../src/base/util/json.js';

export interface Schema {
  $ref?: string;
  definitions?: Record<string, Schema>;
  allOf?: Schema[];
  anyOf?: Schema[];
  enum?: JsonValue[];
  type?: string;
  const?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
}

const RULES =
  '$ref allOf anyOf enum type const minLength maxLength pattern properties required additionalProperties items';
// `format` is a hint, not a rule: the drafts let a validator leave it unchecked.
const NOT_RULES = '$schema $id $comment title description default example examples definitions format';
const KNOWN = new Set(`${RULES} ${NOT_RULES}`.split(' '));
const IS_TYPE = new Map<string, (value: JsonValue) => boolean>([
  ['string', isJsonString],
  ['boolean', isJsonBoolean],
  ['object', isJsonObject],
  ['array', Array.isArray],
]);

function stringProblems(schema: Schema, value: string, at: string): string[] {
  const out: string[] = [];
  if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${at}: too short`);
  if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${at}: too long`);
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    out.push(`${at}: does not match ${schema.pattern}`);
  }
  return out;
}

function objectProblems(root: Schema, schema: Schema, value: Record<string, JsonValue>, at: string): string[] {
  const out = (schema.required ?? []).filter((key) => !(key in value)).map((key) => `${at}: missing ${key}`);
  const extra = schema.additionalProperties;
  for (const [key, child] of Object.entries(value)) {
    const rule = schema.properties?.[key];
    if (rule !== undefined) out.push(...problems(root, rule, child, `${at}.${key}`));
    else if (extra === false) out.push(`${at}: unexpected key ${key}`);
    else if (extra !== undefined && extra !== true) out.push(...problems(root, extra, child, `${at}.${key}`));
  }
  return out;
}

function definition(root: Schema, ref: string): Schema {
  const found = root.definitions?.[ref.replace('#/definitions/', '')];
  if (found === undefined) throw new Error(`the schema has no ${ref}`);
  return found;
}

function typeProblems(type: string, value: JsonValue, at: string): string[] {
  const isType = IS_TYPE.get(type);
  if (isType === undefined) throw new Error(`${at}: this reader does not know type ${type}`);
  return isType(value) ? [] : [`${at}: must be of type ${type}`];
}

function choiceProblems(root: Schema, choices: Schema[], value: JsonValue, at: string): string[] {
  const found = choices.map((choice) => problems(root, choice, value, at));
  return found.some((each) => each.length === 0) ? [] : [`${at}: fits no choice (${found.join(' / ')})`];
}

function problems(root: Schema, schema: Schema, value: JsonValue, at: string): string[] {
  const unknown = Object.keys(schema).find((key) => !KNOWN.has(key));
  if (unknown !== undefined) throw new Error(`${at}: this reader does not know the schema rule ${unknown}`);
  const { $ref, allOf = [], anyOf, enum: values, type, items } = schema;
  const out = type === undefined ? [] : typeProblems(type, value, at);
  if ($ref !== undefined) out.push(...problems(root, definition(root, $ref), value, at));
  for (const part of allOf) out.push(...problems(root, part, value, at));
  if (anyOf !== undefined) out.push(...choiceProblems(root, anyOf, value, at));
  if (schema.const !== undefined && value !== schema.const) out.push(`${at}: must be ${schema.const}`);
  if (values !== undefined && !values.includes(value)) out.push(`${at}: must be one of ${values.join(', ')}`);
  if (isJsonString(value)) out.push(...stringProblems(schema, value, at));
  if (isJsonObject(value)) out.push(...objectProblems(root, schema, value, at));
  if (Array.isArray(value) && items !== undefined) {
    out.push(...value.flatMap((item, i) => problems(root, items, item, `${at}[${i}]`)));
  }
  return out;
}

/** What `value` breaks in `schema`, one line for each problem; empty when it fits. */
export const schemaProblems = (schema: Schema, value: JsonValue): string[] => problems(schema, schema, value, '$');
