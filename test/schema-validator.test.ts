import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { createLedger, SCHEMA_URL } from "../src/ledger.ts";
import { isIsoDate } from "../src/dates.ts";
import { compileSchema, UnsupportedSchemaError } from "../src/schema-validator.ts";
import * as types from "../src/types.ts";
import { LEDGER_RULE_CASES, loadFixture, SCHEMA_RULE_CASES } from "./helpers.ts";

/** Ajv (dev dependency only) is the reference implementation our validator must agree with. */
function referenceValidator(schema: object): (data: unknown) => boolean {
  const ajv = new Ajv2020.default({ strict: true, strictTypes: false, strictRequired: false, allErrors: true });
  ajv.addFormat("date", { type: "string", validate: isIsoDate });
  const validate = ajv.compile(schema);
  return (data) => validate(data);
}

function ourValidator(schema: object): (data: unknown) => boolean {
  const validator = compileSchema(schema);
  return (data) => validator.validate(data).length === 0;
}

interface KeywordCase {
  keyword: string;
  schema: object;
  valid: unknown[];
  invalid: unknown[];
}

const KEYWORD_CASES: KeywordCase[] = [
  {
    keyword: "type",
    schema: { type: "integer" },
    valid: [0, -3, 5800],
    invalid: [1.5, "1", null, true, [], {}],
  },
  { keyword: "type object", schema: { type: "object" }, valid: [{}], invalid: [[], null, "x"] },
  { keyword: "type array", schema: { type: "array" }, valid: [[], [1]], invalid: [{}, "x"] },
  { keyword: "type boolean", schema: { type: "boolean" }, valid: [true, false], invalid: [0, "true"] },
  { keyword: "const", schema: { const: "ZAR" }, valid: ["ZAR"], invalid: ["zar", "USD", 1] },
  {
    keyword: "enum",
    schema: { enum: ["solo", "shared"] },
    valid: ["solo", "shared"],
    invalid: ["Solo", "", null],
  },
  {
    keyword: "pattern",
    schema: { type: "string", pattern: "^\\d{4}-(0[1-9]|1[0-2])$" },
    valid: ["2026-12", "2027-01"],
    invalid: ["2026-13", "2026-1", "x2026-12"],
  },
  { keyword: "minLength", schema: { type: "string", minLength: 1 }, valid: ["a", "é"], invalid: [""] },
  {
    keyword: "format date",
    schema: { type: "string", format: "date" },
    valid: ["2026-12-05", "2028-02-29"],
    invalid: ["2026-02-29", "2026-02-30", "2026-13-01", "20261205", "2026-12-5"],
  },
  {
    keyword: "minimum and maximum",
    schema: { type: "integer", minimum: 0, maximum: 10000 },
    valid: [0, 5800, 10000],
    invalid: [-1, 10001],
  },
  {
    keyword: "properties, required and additionalProperties",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: { id: { type: "string" }, note: { type: "string" } },
    },
    valid: [{ id: "a" }, { id: "a", note: "b" }],
    invalid: [{}, { id: 1 }, { id: "a", extra: true }],
  },
  {
    keyword: "additionalProperties as a schema",
    schema: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
    valid: [{}, { groceries: 100 }],
    invalid: [{ groceries: -1 }, { groceries: "100" }],
  },
  {
    keyword: "dependentRequired",
    schema: { type: "object", dependentRequired: { hash: ["occurrence"] } },
    valid: [{}, { occurrence: 1 }, { hash: "h", occurrence: 1 }],
    invalid: [{ hash: "h" }],
  },
  {
    keyword: "items",
    schema: { type: "array", items: { type: "integer" } },
    valid: [[], [1, 2]],
    invalid: [[1, "2"]],
  },
  {
    keyword: "$ref and $defs",
    schema: { $defs: { cents: { type: "integer" } }, type: "array", items: { $ref: "#/$defs/cents" } },
    valid: [[1, -2]],
    invalid: [[1.5]],
  },
  {
    keyword: "allOf, if, then, else and not",
    schema: {
      type: "object",
      allOf: [
        {
          if: { properties: { kind: { const: "expense" } } },
          then: { required: ["split"] },
          else: { not: { required: ["split"] } },
        },
      ],
    },
    valid: [{ kind: "expense", split: "solo" }, { kind: "income" }],
    invalid: [{ kind: "expense" }, { kind: "income", split: "solo" }],
  },
];

describe("compileSchema keywords (checked against Ajv)", () => {
  for (const { keyword, schema, valid, invalid } of KEYWORD_CASES) {
    it(keyword, () => {
      const ours = ourValidator(schema);
      const reference = referenceValidator(schema);
      for (const data of valid) {
        assert.equal(ours(data), true, `ours should accept ${JSON.stringify(data)}`);
        assert.equal(reference(data), true, `Ajv should accept ${JSON.stringify(data)}`);
      }
      for (const data of invalid) {
        assert.equal(ours(data), false, `ours should reject ${JSON.stringify(data)}`);
        assert.equal(reference(data), false, `Ajv should reject ${JSON.stringify(data)}`);
      }
    });
  }

  it("reports JSON Pointer paths, escaping ~ and /", () => {
    const validator = compileSchema({ type: "object", additionalProperties: { type: "integer" } });
    assert.deepEqual(validator.validate({ "a/b~c": "x" }), [{ path: "/a~1b~0c", message: "must be integer" }]);
  });
});

describe("compileSchema refuses what it does not implement", () => {
  const unsupported: [string, object][] = [
    ["an unknown keyword", { oneOf: [] }],
    ["an unknown keyword nested in properties", { properties: { a: { anyOf: [] } } }],
    ["an unknown keyword inside $defs", { $defs: { a: { uniqueItems: true } } }],
    ["a type list", { type: ["string", "null"] }],
    ["an unsupported format", { type: "string", format: "email" }],
    ["a non-$defs reference", { $ref: "#/definitions/a" }],
    ["a dangling reference", { $ref: "#/$defs/missing" }],
  ];
  for (const [name, schema] of unsupported) {
    it(name, () => {
      assert.throws(() => compileSchema(schema), UnsupportedSchemaError);
    });
  }
});

describe("budget-ledger.schema.json", async () => {
  const schema = JSON.parse(await readFile(SCHEMA_URL, "utf8")) as Record<string, unknown>;
  const ours = ourValidator(schema);
  const reference = referenceValidator(schema);

  it("is a valid draft 2020-12 schema", () => {
    const ajv = new Ajv2020.default();
    assert.equal(ajv.validateSchema(schema), true, JSON.stringify(ajv.errors));
  });

  it("is accepted by both validators for the fixture and a new ledger", async () => {
    for (const ledger of [await loadFixture(), createLedger({ openingDate: "2026-12-01" })]) {
      assert.equal(ours(ledger), true);
      assert.equal(reference(ledger), true);
    }
  });

  for (const { name, breakLedger } of SCHEMA_RULE_CASES) {
    it(`rejects ${name} in both validators`, async () => {
      const ledger = await loadFixture();
      breakLedger(ledger);
      assert.equal(ours(ledger), false);
      assert.equal(reference(ledger), false);
    });
  }

  for (const { name, breakLedger } of LEDGER_RULE_CASES) {
    it(`leaves ${name} to the ledger rules (both validators accept it)`, async () => {
      const ledger = await loadFixture();
      breakLedger(ledger);
      assert.equal(ours(ledger), true);
      assert.equal(reference(ledger), true);
    });
  }

  it("uses the same value lists as src/types.ts", () => {
    const defs = schema["$defs"] as Record<string, { enum?: unknown[] }>;
    const enumOf = (name: string): unknown[] | undefined => defs[name]?.enum;
    assert.deepEqual(enumOf("account_id"), [...types.ACCOUNT_IDS]);
    assert.deepEqual(enumOf("account_type"), [...types.ACCOUNT_TYPES]);
    assert.deepEqual(enumOf("account_status"), [...types.ACCOUNT_STATUSES]);
    assert.deepEqual(enumOf("pillar"), [...types.PILLARS]);
    assert.deepEqual(enumOf("transaction_kind"), [...types.TRANSACTION_KINDS]);
    assert.deepEqual(enumOf("split"), [...types.SPLITS]);

    const props = (def: string, prop: string): unknown =>
      (defs[def] as { properties: Record<string, { enum?: unknown[] }> }).properties[prop]?.enum;
    assert.deepEqual(props("transaction", "source"), [...types.TRANSACTION_SOURCES]);
    assert.deepEqual(props("reconciliation", "status"), [...types.RECONCILIATION_STATUSES]);
    assert.deepEqual(props("debt", "type"), [...types.DEBT_TYPES]);
  });
});
