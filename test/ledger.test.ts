import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createLedger,
  LedgerNotFoundError,
  LedgerParseError,
  LedgerValidationError,
  loadLedger,
  saveLedger,
  validateLedger,
} from "../src/ledger.ts";
import { LEDGER_RULE_CASES, loadFixture, SCHEMA_RULE_CASES } from "./helpers.ts";

describe("createLedger", () => {
  it("creates a ledger that passes validation", async () => {
    const result = await validateLedger(createLedger({ openingDate: "2026-12-01" }));
    assert.deepEqual(result.ok ? [] : result.issues, []);
  });

  it("registers all six accounts with the virtual card dormant", () => {
    const ledger = createLedger({ openingDate: "2026-12-01" });
    assert.deepEqual(
      ledger.accounts.map((account) => [account.id, account.status, account.counts_toward_savings]),
      [
        ["cheque", "active", false],
        ["credit_card", "active", false],
        ["virtual_card", "dormant", false],
        ["notice_education", "active", true],
        ["mm_vacation", "active", true],
        ["mm_general", "active", true],
      ],
    );
  });

  it("defaults to the 58/42 and 50/50 reconciliation shares", () => {
    const { settings } = createLedger({ openingDate: "2026-12-01" });
    assert.deepEqual(settings.reconciliation, { user_share_bps: 5800, spouse_paid_user_share_bps: 5000 });
  });

  it("returns independent copies", () => {
    const first = createLedger({ openingDate: "2026-12-01" });
    first.categories[0]!.name = "Changed";
    first.accounts[0]!.status = "closed";
    const second = createLedger({ openingDate: "2026-12-01" });
    assert.notEqual(second.categories[0]!.name, "Changed");
    assert.equal(second.accounts[0]!.status, "active");
  });
});

describe("validateLedger", () => {
  it("accepts the valid fixture", async () => {
    const result = await validateLedger(await loadFixture());
    assert.deepEqual(result.ok ? [] : result.issues, []);
  });

  it("rejects data that is not a ledger", async () => {
    for (const data of [null, [], "ledger", 58]) {
      const result = await validateLedger(data);
      assert.equal(result.ok, false, JSON.stringify(data));
    }
  });

  for (const { name, breakLedger, expectedPath } of [...SCHEMA_RULE_CASES, ...LEDGER_RULE_CASES]) {
    it(`rejects ${name}`, async () => {
      const ledger = await loadFixture();
      breakLedger(ledger);
      const result = await validateLedger(ledger);
      assert.equal(result.ok, false, "expected validation to fail");
      if (result.ok) return;
      assert.ok(
        result.issues.some((issue) => issue.path === expectedPath),
        `expected an issue at "${expectedPath}", got ${JSON.stringify(result.issues)}`,
      );
    });
  }
});

describe("loadLedger and saveLedger", () => {
  let directory: string;
  let ledgerPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "fiftyeight-"));
    ledgerPath = path.join(directory, "budget-ledger.json");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("round-trips a ledger unchanged", async () => {
    const ledger = await loadFixture();
    await saveLedger(ledgerPath, ledger);
    assert.deepEqual(await loadLedger(ledgerPath), ledger);
  });

  it("writes 2-space-indented JSON with a trailing newline", async () => {
    const ledger = createLedger({ openingDate: "2026-12-01" });
    await saveLedger(ledgerPath, ledger);
    assert.equal(await readFile(ledgerPath, "utf8"), `${JSON.stringify(ledger, null, 2)}\n`);
  });

  it("replaces an existing ledger and leaves no temp files", async () => {
    await saveLedger(ledgerPath, createLedger({ openingDate: "2026-12-01" }));
    const fixture = await loadFixture();
    await saveLedger(ledgerPath, fixture);
    assert.deepEqual(await loadLedger(ledgerPath), fixture);
    assert.deepEqual(await readdir(directory), ["budget-ledger.json"]);
  });

  it("refuses to save an invalid ledger and leaves the existing file untouched", async () => {
    await saveLedger(ledgerPath, await loadFixture());
    const before = await readFile(ledgerPath);

    const broken = await loadFixture();
    broken.transactions[2]!.id = "t1";
    await assert.rejects(saveLedger(ledgerPath, broken), (error) => {
      assert.ok(error instanceof LedgerValidationError);
      assert.equal(error.issues[0]?.path, "/transactions/2/id");
      return true;
    });

    assert.deepEqual(await readFile(ledgerPath), before);
    assert.deepEqual(await readdir(directory), ["budget-ledger.json"]);
  });

  it("does not create a file when saving an invalid ledger", async () => {
    const broken = await loadFixture();
    broken.transactions[0]!.amount_cents = 0.5;
    await assert.rejects(saveLedger(ledgerPath, broken), LedgerValidationError);
    assert.deepEqual(await readdir(directory), []);
  });

  it("removes the temp file when the write fails", async () => {
    const missingDirectory = path.join(directory, "missing", "budget-ledger.json");
    await assert.rejects(saveLedger(missingDirectory, await loadFixture()), { code: "ENOENT" });
    assert.deepEqual(await readdir(directory), []);
  });

  it("throws LedgerNotFoundError for a missing file", async () => {
    await assert.rejects(loadLedger(ledgerPath), (error) => {
      assert.ok(error instanceof LedgerNotFoundError);
      assert.equal(error.filePath, ledgerPath);
      return true;
    });
  });

  it("throws LedgerParseError for malformed JSON", async () => {
    await writeFile(ledgerPath, "{ not json");
    await assert.rejects(loadLedger(ledgerPath), LedgerParseError);
  });

  it("throws LedgerValidationError listing the issues for an invalid file", async () => {
    const broken = await loadFixture();
    (broken as { currency: string }).currency = "USD";
    await writeFile(ledgerPath, JSON.stringify(broken));
    await assert.rejects(loadLedger(ledgerPath), (error) => {
      assert.ok(error instanceof LedgerValidationError);
      assert.deepEqual(error.issues, [{ path: "/currency", message: 'must be equal to "ZAR"' }]);
      assert.match(error.message, /\/currency: must be equal to "ZAR"/);
      return true;
    });
  });
});
