/**
 * The deliberately small JSON-Schema subset this package validates against.
 *
 * It is not a general validator, and that is the point: configuration and
 * capture evidence are both checked with it, validation and generated
 * documentation come from the same dependency-free source, and every failure it
 * can report is one we have decided how to name. `PLAN.md` requires that
 * unsupported capture versions and malformed evidence be *distinct* failures, so
 * `schemaIssues()` reports a path plus a reason rather than a boolean.
 */

export type SchemaType =
  | "object"
  | "array"
  | "string"
  | "boolean"
  | "integer"
  | "number"
  | "null";

export type Schema = Readonly<{
  /**
   * Absent when `$ref` names a definition instead: a node is either a reference or
   * a shape, never both.
   */
  type?: SchemaType | readonly SchemaType[];
  /**
   * Reference to a definition under `$defs`, resolved as `#/$defs/<name>`.
   *
   * Included so configuration and capture evidence share one vocabulary — endpoint
   * identity, payload budgets, operational bounds, retention ceilings — instead of
   * two hand-copies of it that can drift apart. A reading's identity is what makes
   * it reusable or not; if the two validators disagreed about its shape, evidence
   * could be attributed to an identity the live configuration would never accept.
   */
  $ref?: string;
  const?: string | number | boolean;
  enum?: readonly (string | number | boolean)[];
  /** `null` is accepted in addition to `type`, for fields that are explicitly absent. */
  nullable?: boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  properties?: Readonly<Record<string, Schema>>;
  required?: readonly string[];
  additionalProperties?: false;
  items?: Schema;
  /**
   * Every own property value must satisfy this. Used for free-form maps, which
   * declare no `properties`: an object schema with no `properties` accepts any
   * keys, and `value` is what keeps those keys from being unchecked.
   */
  value?: Schema;
  /** Named subschemas, resolvable by `$ref`. The root schema carries them. */
  $defs?: Readonly<Record<string, Schema>>;
}>;

export interface SchemaIssue {
  /** JSON-pointer-ish path, e.g. `$.outbound.payloadJson`. */
  readonly path: string;
  readonly issue: string;
}

function typeOf(value: unknown): SchemaType | "undefined" {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "object":
      return "object";
    case "string":
      return "string";
    case "boolean":
      return "boolean";
    case "number":
      return Number.isInteger(value) ? "integer" : "number";
    default:
      return "undefined";
  }
}

function matches(value: unknown, type: SchemaType): boolean {
  if (type === "number")
    return typeof value === "number" && Number.isFinite(value);
  if (type === "integer")
    return typeof value === "number" && Number.isInteger(value);
  return typeOf(value) === type;
}

/**
 * Resolve a `$ref` against the root schema.
 *
 * Only `#/$defs/<name>` is supported, which is all this package needs. An
 * unresolvable or malformed reference is an authoring bug rather than a validation
 * result, so it throws: a silently skipped `$ref` would accept a document that
 * never satisfied the definition everyone believed it checked against.
 */
function resolveRef(root: Schema, ref: string, path: string): Schema {
  const prefix = "#/$defs/";
  if (!ref.startsWith(prefix))
    throw new Error(`Unsupported $ref at ${path}: ${ref}`);
  const schema = root.$defs?.[ref.slice(prefix.length)];
  if (schema === undefined)
    throw new Error(`Unresolvable $ref at ${path}: ${ref}`);
  return schema;
}

/** Every way `value` can fail `schema`, with the path it failed at. */
export function schemaIssues(
  value: unknown,
  schema: Schema,
  path = "$",
  root: Schema = schema,
): readonly SchemaIssue[] {
  if (schema.$ref !== undefined)
    return schemaIssues(value, resolveRef(root, schema.$ref, path), path, root);
  if (value === undefined) return [{ path, issue: "missing" }];
  if (value === null)
    return schema.nullable
      ? []
      : [
          {
            path,
            issue: `null is not allowed (expected ${schema.type ?? "a value"})`,
          },
        ];

  const types =
    schema.type === undefined
      ? undefined
      : typeof schema.type === "string"
        ? [schema.type]
        : schema.type;
  if (types !== undefined && !types.some((type) => matches(value, type)))
    return [
      {
        path,
        issue: `expected ${types.join(" | ")}, got ${typeOf(value)}`,
      },
    ];

  if (schema.const !== undefined && value !== schema.const)
    return [
      { path, issue: `expected the constant ${JSON.stringify(schema.const)}` },
    ];
  if (schema.enum && !schema.enum.includes(value as string | number | boolean))
    return [{ path, issue: `expected one of ${schema.enum.join(", ")}` }];

  if (typeof value === "string") {
    const issues: SchemaIssue[] = [];
    if (schema.minLength !== undefined && value.length < schema.minLength)
      issues.push({
        path,
        issue: `shorter than ${schema.minLength} characters`,
      });
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      issues.push({
        path,
        issue: `longer than ${schema.maxLength} characters`,
      });
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value))
      issues.push({ path, issue: `does not match ${schema.pattern}` });
    return issues;
  }

  if (typeof value === "number") {
    const issues: SchemaIssue[] = [];
    if (schema.minimum !== undefined && value < schema.minimum)
      issues.push({ path, issue: `below minimum ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum)
      issues.push({ path, issue: `above maximum ${schema.maximum}` });
    return issues;
  }

  if (Array.isArray(value)) {
    const issues: SchemaIssue[] = [];
    if (schema.minItems !== undefined && value.length < schema.minItems)
      issues.push({ path, issue: `fewer than ${schema.minItems} items` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      issues.push({ path, issue: `more than ${schema.maxItems} items` });
    if (
      schema.uniqueItems &&
      new Set(value.map((item) => JSON.stringify(item))).size !== value.length
    )
      issues.push({ path, issue: "items are not unique" });
    if (schema.items)
      for (let index = 0; index < value.length; index += 1)
        issues.push(
          ...schemaIssues(value[index], schema.items, `${path}[${index}]`),
        );
    return issues;
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const issues: SchemaIssue[] = [];
    for (const key of schema.required ?? [])
      if (record[key] === undefined)
        issues.push({ path: `${path}.${key}`, issue: "missing" });
    if (schema.properties === undefined) {
      // Free-form map: keys are the data, so only their values are constrained.
      if (schema.value)
        for (const key of Object.keys(record))
          issues.push(
            ...schemaIssues(record[key], schema.value, `${path}.${key}`),
          );
      return issues;
    }
    for (const key of Object.keys(record)) {
      const child = schema.properties[key];
      if (child === undefined) {
        issues.push({ path: `${path}.${key}`, issue: "unexpected property" });
        continue;
      }
      issues.push(...schemaIssues(record[key], child, `${path}.${key}`));
    }
    return issues;
  }

  return [];
}

export function schemaConforms(value: unknown, schema: Schema): boolean {
  return schemaIssues(value, schema).length === 0;
}

/**
 * The shared schema vocabulary.
 *
 * Configuration and capture evidence validate against these, so "what counts as a
 * profile identity", "what counts as a model identity" and "what counts as a
 * payload budget" are decided once. A reading's identity is what makes it
 * reusable or not; if the two validators disagreed about its shape, a capture could
 * be attributed to an identity configuration would never have accepted.
 */

/** Profile identity: a SHA-256 digest of the whole candidate, hex-encoded. */
export const profileIdentityString = {
  type: "string",
  pattern: "^[0-9a-f]{64}$",
} as const satisfies Schema;

/** Question-text version, as the question modules name it (e.g. `2026-10-15.1`). */
export const versionString = {
  type: "string",
  minLength: 1,
  maxLength: 64,
} as const satisfies Schema;

/** A model name, as configured and as a capture attributes a reading to it. */
export const modelIdentityString = {
  type: "string",
  minLength: 1,
  maxLength: 256,
} as const satisfies Schema;

/** Payload budget, in tokens. The same bound governs a request and its replay. */
export const payloadBudget = {
  type: "integer",
  minimum: 256,
  maximum: 32768,
} as const satisfies Schema;

/** A field that is deliberately absent, as distinct from a field never declared. */
export const nullableString = {
  type: "string",
  nullable: true,
} as const satisfies Schema;

/** Endpoint accounting. Never a compute budget, never a sharing signal. */
export const tokenUsage = {
  type: "object",
  additionalProperties: false,
  nullable: true,
  required: ["input_tokens", "output_tokens"],
  properties: {
    input_tokens: { type: "integer", minimum: 0 },
    output_tokens: { type: "integer", minimum: 0 },
  },
} as const satisfies Schema;

/** A threshold map. Keys belong to the profile, so only values are constrained. */
export const numberMap = {
  type: "object",
  value: { type: "number" },
} as const satisfies Schema;
