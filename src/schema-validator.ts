/**
 * A deliberately small JSON Schema (draft 2020-12) validator.
 *
 * It implements only the keywords the ledger schema uses, and refuses to
 * compile a schema containing any other keyword. That refusal is the point:
 * the schema cannot quietly gain a rule this validator would ignore.
 */

export interface ValidationIssue {
  /** JSON Pointer to the offending value, e.g. `/transactions/3/amount_cents`. Empty for the root. */
  path: string;
  message: string;
}

export interface SchemaValidator {
  validate(data: unknown): ValidationIssue[];
}

export class UnsupportedSchemaError extends Error {
  override name = "UnsupportedSchemaError";
}

type JsonType = "object" | "array" | "string" | "integer" | "number" | "boolean" | "null";

interface SchemaNode {
  $ref?: string;
  type?: JsonType;
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  format?: "date";
  minimum?: number;
  maximum?: number;
  required?: string[];
  properties?: Record<string, SchemaNode>;
  additionalProperties?: false | SchemaNode;
  dependentRequired?: Record<string, string[]>;
  items?: SchemaNode;
  allOf?: SchemaNode[];
  if?: SchemaNode;
  then?: SchemaNode;
  else?: SchemaNode;
  not?: SchemaNode;
}

const VALIDATION_KEYWORDS = new Set([
  "$ref",
  "type",
  "const",
  "enum",
  "pattern",
  "minLength",
  "format",
  "minimum",
  "maximum",
  "required",
  "properties",
  "additionalProperties",
  "dependentRequired",
  "items",
  "allOf",
  "if",
  "then",
  "else",
  "not",
]);

/** Keywords with no effect on validation. */
const ANNOTATION_KEYWORDS = new Set(["$schema", "$id", "$comment", "$defs", "title", "description"]);

const JSON_TYPES = new Set<string>(["object", "array", "string", "integer", "number", "boolean", "null"]);
const SUPPORTED_FORMATS = new Set<string>(["date"]);
const REF_PREFIX = "#/$defs/";

export function compileSchema(root: unknown): SchemaValidator {
  if (!isPlainObject(root)) {
    throw new UnsupportedSchemaError("Schema root must be an object");
  }
  const defs = isPlainObject(root["$defs"]) ? root["$defs"] : {};
  const patterns = new Map<string, RegExp>();

  checkNode(root, "#", defs, patterns);
  if (isPlainObject(root["$defs"])) {
    for (const [name, def] of Object.entries(root["$defs"])) {
      checkNode(def, `#/$defs/${name}`, defs, patterns);
    }
  }

  const rootNode = root as SchemaNode;
  const resolve = (ref: string): SchemaNode => defs[ref.slice(REF_PREFIX.length)] as SchemaNode;

  return {
    validate(data: unknown): ValidationIssue[] {
      const issues: ValidationIssue[] = [];
      validateNode(rootNode, data, "", issues, resolve, patterns);
      return issues;
    },
  };
}

/** Walks a schema node, rejecting anything this validator does not implement. */
function checkNode(
  node: unknown,
  at: string,
  defs: Record<string, unknown>,
  patterns: Map<string, RegExp>,
): void {
  if (!isPlainObject(node)) {
    throw new UnsupportedSchemaError(`${at}: schema must be an object`);
  }
  for (const [key, value] of Object.entries(node)) {
    if (ANNOTATION_KEYWORDS.has(key)) continue;
    if (!VALIDATION_KEYWORDS.has(key)) {
      throw new UnsupportedSchemaError(`${at}: unsupported keyword "${key}"`);
    }
    const here = `${at}/${key}`;
    switch (key) {
      case "$ref":
        if (typeof value !== "string" || !value.startsWith(REF_PREFIX) || !(value.slice(REF_PREFIX.length) in defs)) {
          throw new UnsupportedSchemaError(`${here}: only resolvable "${REF_PREFIX}<name>" references are supported`);
        }
        break;
      case "type":
        if (typeof value !== "string" || !JSON_TYPES.has(value)) {
          throw new UnsupportedSchemaError(`${here}: type must be a single JSON type name`);
        }
        break;
      case "format":
        if (typeof value !== "string" || !SUPPORTED_FORMATS.has(value)) {
          throw new UnsupportedSchemaError(`${here}: unsupported format ${JSON.stringify(value)}`);
        }
        break;
      case "pattern":
        if (typeof value !== "string") throw new UnsupportedSchemaError(`${here}: pattern must be a string`);
        patterns.set(value, new RegExp(value, "u"));
        break;
      case "enum":
        if (!Array.isArray(value)) throw new UnsupportedSchemaError(`${here}: enum must be an array`);
        break;
      case "minLength":
      case "minimum":
      case "maximum":
        if (typeof value !== "number") throw new UnsupportedSchemaError(`${here}: must be a number`);
        break;
      case "required":
        if (!isStringArray(value)) throw new UnsupportedSchemaError(`${here}: must be an array of strings`);
        break;
      case "dependentRequired":
        if (!isPlainObject(value) || !Object.values(value).every(isStringArray)) {
          throw new UnsupportedSchemaError(`${here}: must map property names to arrays of strings`);
        }
        break;
      case "properties":
        if (!isPlainObject(value)) throw new UnsupportedSchemaError(`${here}: must be an object`);
        for (const [name, sub] of Object.entries(value)) checkNode(sub, `${here}/${name}`, defs, patterns);
        break;
      case "additionalProperties":
        if (value !== false) checkNode(value, here, defs, patterns);
        break;
      case "allOf":
        if (!Array.isArray(value)) throw new UnsupportedSchemaError(`${here}: must be an array`);
        value.forEach((sub, i) => checkNode(sub, `${here}/${i}`, defs, patterns));
        break;
      case "items":
      case "if":
      case "then":
      case "else":
      case "not":
        checkNode(value, here, defs, patterns);
        break;
      case "const":
        break;
    }
  }
}

function validateNode(
  node: SchemaNode,
  data: unknown,
  path: string,
  issues: ValidationIssue[],
  resolve: (ref: string) => SchemaNode,
  patterns: Map<string, RegExp>,
): void {
  const fail = (message: string): void => {
    issues.push({ path, message });
  };

  if (node.$ref !== undefined) {
    validateNode(resolve(node.$ref), data, path, issues, resolve, patterns);
  }

  if (node.type !== undefined && !hasType(data, node.type)) {
    fail(`must be ${node.type}`);
    return;
  }

  if ("const" in node && !jsonEqual(data, node.const)) {
    fail(`must be equal to ${JSON.stringify(node.const)}`);
  }
  if (node.enum !== undefined && !node.enum.some((option) => jsonEqual(data, option))) {
    fail(`must be one of: ${node.enum.map((option) => JSON.stringify(option)).join(", ")}`);
  }

  if (typeof data === "string") {
    if (node.minLength !== undefined && [...data].length < node.minLength) {
      fail(`must have at least ${node.minLength} character(s)`);
    }
    if (node.pattern !== undefined && !(patterns.get(node.pattern) as RegExp).test(data)) {
      fail(`must match pattern ${node.pattern}`);
    }
    if (node.format === "date" && !isIsoDate(data)) {
      fail("must be a valid calendar date (YYYY-MM-DD)");
    }
  }

  if (typeof data === "number") {
    if (node.minimum !== undefined && data < node.minimum) fail(`must be >= ${node.minimum}`);
    if (node.maximum !== undefined && data > node.maximum) fail(`must be <= ${node.maximum}`);
  }

  if (isPlainObject(data)) {
    for (const name of node.required ?? []) {
      if (!Object.hasOwn(data, name)) fail(`must have required property "${name}"`);
    }
    for (const [name, needed] of Object.entries(node.dependentRequired ?? {})) {
      if (!Object.hasOwn(data, name)) continue;
      for (const other of needed) {
        if (!Object.hasOwn(data, other)) fail(`must have property "${other}" when "${name}" is present`);
      }
    }
    for (const [name, value] of Object.entries(data)) {
      const childPath = `${path}/${escapePointer(name)}`;
      const declared = node.properties?.[name];
      if (declared !== undefined) {
        validateNode(declared, value, childPath, issues, resolve, patterns);
      } else if (node.additionalProperties === false) {
        fail(`must not have additional property "${name}"`);
      } else if (node.additionalProperties !== undefined) {
        validateNode(node.additionalProperties, value, childPath, issues, resolve, patterns);
      }
    }
  }

  if (Array.isArray(data) && node.items !== undefined) {
    const items = node.items;
    data.forEach((item, i) => validateNode(items, item, `${path}/${i}`, issues, resolve, patterns));
  }

  for (const sub of node.allOf ?? []) {
    validateNode(sub, data, path, issues, resolve, patterns);
  }

  if (node.if !== undefined) {
    const branch = matches(node.if, data, path, resolve, patterns) ? node.then : node.else;
    if (branch !== undefined) validateNode(branch, data, path, issues, resolve, patterns);
  }

  if (node.not !== undefined && matches(node.not, data, path, resolve, patterns)) {
    fail(`must not match ${describe(node.not)}`);
  }
}

function matches(
  node: SchemaNode,
  data: unknown,
  path: string,
  resolve: (ref: string) => SchemaNode,
  patterns: Map<string, RegExp>,
): boolean {
  const scratch: ValidationIssue[] = [];
  validateNode(node, data, path, scratch, resolve, patterns);
  return scratch.length === 0;
}

function describe(node: SchemaNode): string {
  if (node.required !== undefined && Object.keys(node).length === 1) {
    return `a schema requiring ${node.required.map((name) => `"${name}"`).join(", ")}`;
  }
  return "the negated schema";
}

function hasType(data: unknown, type: JsonType): boolean {
  switch (type) {
    case "object":
      return isPlainObject(data);
    case "array":
      return Array.isArray(data);
    case "string":
      return typeof data === "string";
    case "integer":
      return Number.isInteger(data);
    case "number":
      return typeof data === "number" && Number.isFinite(data);
    case "boolean":
      return typeof data === "boolean";
    case "null":
      return data === null;
  }
}

/** True for `YYYY-MM-DD` strings naming a real calendar day. */
export function isIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return false;
}

function escapePointer(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
