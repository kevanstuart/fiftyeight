import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EditError, editTransactions, missingFields, removeTransactions, saveRuleFor } from "../src/edit.ts";
import { validateLedger } from "../src/ledger.ts";
import { finalizeReconciliation } from "../src/reconciliation.ts";
import type { Ledger, Transaction } from "../src/types.ts";
import { engineLedger } from "./helpers.ts";

const row = (ledger: Ledger, id: string): Transaction => ledger.transactions.find((transaction) => transaction.id === id)!;

async function assertValid(ledger: Ledger): Promise<void> {
  const result = await validateLedger(ledger);
  assert.equal(result.ok, true, JSON.stringify(result));
}

/** Engine ledger with 2027-01 settled using the incoming "settlement" payment, plus an open shared row in 2027-02. */
function settledLedger(): Ledger {
  const ledger = engineLedger();
  ledger.transactions.push({ ...row(ledger, "levy"), id: "levy-feb", posted_date: "2027-02-01", budget_period: "2027-02" });
  return finalizeReconciliation(ledger, "2027-01", {
    settlementTransactionIds: ["settlement"],
    finalizedAt: "2027-01-25T08:00:00Z",
  });
}

function assertEditError(fn: () => unknown, message: RegExp, usage: boolean): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof EditError, String(error));
    assert.match(error.message, message);
    assert.equal(error.usage, usage, `usage flag for "${error.message}"`);
    return true;
  });
}

describe("editTransactions", () => {
  it("recategorises several rows and describes each change", async () => {
    const ledger = engineLedger();
    const result = editTransactions(ledger, ["petrol", "streaming"], { category: "groceries", notes: "Checked" });
    assert.equal(row(result.ledger, "petrol").category, "groceries");
    assert.equal(row(result.ledger, "streaming").category, "groceries");
    assert.deepEqual(result.changes, [
      "Edit petrol (2027-01-05, PETROL): category petrol → groceries, notes none → Checked",
      "Edit streaming (2027-01-05, STREAMING): category solo_fixed → groceries, notes none → Checked",
    ]);
    assert.equal(row(ledger, "petrol").category, "petrol", "the input ledger is untouched");
    await assertValid(result.ledger);
  });

  it("reports rows that already have the values", () => {
    const result = editTransactions(engineLedger(), ["petrol", "streaming"], { split: "solo" });
    assert.deepEqual(result.changes, []);
    assert.deepEqual(result.unchanged, ["petrol", "streaming"]);
  });

  it("turns an incoming payment into a refund, keeping its sign", async () => {
    const result = editTransactions(engineLedger(), ["settlement"], { kind: "expense", category: "groceries", split: "shared" });
    const refund = row(result.ledger, "settlement");
    assert.equal(refund.amount_cents, 50_000);
    assert.equal(refund.kind, "expense");
    assert.equal(refund.split, "shared");
    await assertValid(result.ledger);
  });

  it("drops fields the new kind doesn't have, and starts a one-sided transfer", async () => {
    const result = editTransactions(engineLedger(), ["petrol"], { kind: "transfer", counterparty: "mm_general" });
    const transfer = row(result.ledger, "petrol");
    assert.equal(transfer.category, undefined);
    assert.equal(transfer.split, undefined);
    assert.equal(transfer.transfer_group_id, "tg-petrol");
    assert.equal(transfer.counterparty_account_id, "mm_general");
    await assertValid(result.ledger);

    const back = editTransactions(result.ledger, ["petrol"], { kind: "expense", category: "petrol", split: "solo" });
    assert.equal(row(back.ledger, "petrol").transfer_group_id, undefined);
    assert.equal(row(back.ledger, "petrol").counterparty_account_id, undefined);
    await assertValid(back.ledger);
  });

  it("keeps a category when the new kind also takes one", () => {
    const result = editTransactions(engineLedger(), ["petrol"], { kind: "fee" });
    assert.equal(row(result.ledger, "petrol").category, "petrol");
    assert.equal(row(result.ledger, "petrol").split, undefined);
  });

  it("refuses requests that don't fit the row as usage errors", () => {
    const ledger = engineLedger();
    assertEditError(() => editTransactions(ledger, ["settlement"], { kind: "income" }), /needs --category/, true);
    assertEditError(() => editTransactions(ledger, ["settlement"], { kind: "expense", category: "gifts" }), /needs --split/, true);
    assertEditError(() => editTransactions(ledger, ["sweep"], { category: "groceries" }), /transfer has no category/, true);
    assertEditError(() => editTransactions(ledger, ["salary"], { split: "solo" }), /only expenses have a split/, true);
    assertEditError(() => editTransactions(ledger, ["petrol"], { counterparty: "cheque" }), /only transfers/, true);
    assertEditError(() => editTransactions(ledger, ["sweep"], { counterparty: "cheque" }), /its own account/, true);
    assertEditError(() => editTransactions(ledger, ["nope"], { notes: "x" }), /No transaction with id "nope"/, false);
  });

  it("keeps paired transfers consistent", () => {
    const ledger = engineLedger();
    assertEditError(() => editTransactions(ledger, ["card-payment-out"], { kind: "expense", category: "petrol", split: "solo" }), /paired/, false);
    assertEditError(() => editTransactions(ledger, ["card-payment-in"], { counterparty: "mm_home" }), /paired/, false);
  });

  it("only changes the amount, date and description of rows added by hand", async () => {
    const ledger = engineLedger();
    row(ledger, "streaming").source = "csv";
    assertEditError(() => editTransactions(ledger, ["streaming"], { amount_cents: 100 }), /imported; --amount/, true);
    assertEditError(() => editTransactions(ledger, ["streaming"], { date: "2027-01-07" }), /imported; --date/, true);
    assertEditError(() => editTransactions(ledger, ["streaming"], { description: "X" }), /imported; --description/, true);

    const result = editTransactions(ledger, ["petrol"], { amount_cents: 90_000, date: "2027-01-26", description: "Fuel" });
    const petrol = row(result.ledger, "petrol");
    assert.equal(petrol.amount_cents, -90_000, "money out stays out");
    assert.equal(petrol.posted_date, "2027-01-26");
    assert.equal(petrol.budget_period, "2027-02", "the period follows the new date (payday Mon 25 Jan 2027)");
    assert.equal(petrol.description_raw, "Fuel");
    await assertValid(result.ledger);
  });

  it("sets a period by hand, or back to the resolved one with auto", () => {
    const moved = editTransactions(engineLedger(), ["petrol"], { period: "2027-02" });
    assert.equal(row(moved.ledger, "petrol").budget_period, "2027-02");
    const auto = editTransactions(moved.ledger, ["petrol"], { period: "auto" });
    assert.equal(row(auto.ledger, "petrol").budget_period, "2027-01");
  });

  it("clears notes with null", () => {
    const ledger = engineLedger();
    row(ledger, "petrol").notes = "Old";
    assert.equal(row(editTransactions(ledger, ["petrol"], { notes: null }).ledger, "petrol").notes, undefined);
  });
});

describe("editTransactions and settled reconciliations", () => {
  it("refuses to change a shared expense in a settled period", () => {
    const ledger = settledLedger();
    assertEditError(() => editTransactions(ledger, ["levy"], { split: "solo" }), /settled 2027-01 reconciliation/, false);
    assertEditError(() => editTransactions(ledger, ["groceries"], { category: "petrol" }), /settled 2027-01/, false);
    assertEditError(() => editTransactions(ledger, ["levy"], { period: "2027-02" }), /settled 2027-01/, false);
  });

  it("refuses to make a row shared in a settled period, or move a shared row into one", () => {
    const ledger = settledLedger();
    assertEditError(() => editTransactions(ledger, ["petrol"], { split: "shared" }), /settled 2027-01/, false);
    assertEditError(() => editTransactions(ledger, ["levy-feb"], { period: "2027-01" }), /settled 2027-01/, false);
  });

  it("still allows solo rows and notes in a settled period", async () => {
    const ledger = settledLedger();
    const result = editTransactions(ledger, ["petrol", "levy"], { notes: "Reviewed" });
    assert.equal(result.changes.length, 2);
    const solo = editTransactions(ledger, ["petrol"], { category: "parking" });
    assert.equal(row(solo.ledger, "petrol").category, "parking");
    await assertValid(solo.ledger);
  });

  it("refuses to change the kind or amount of a settlement a reconciliation uses", () => {
    const ledger = settledLedger();
    assertEditError(
      () => editTransactions(ledger, ["settlement"], { kind: "expense", category: "gifts", split: "solo" }),
      /settlement in the 2027-01 reconciliation/,
      false,
    );
    assertEditError(() => editTransactions(ledger, ["settlement"], { amount_cents: 1 }), /settlement in the 2027-01/, false);
    assert.equal(editTransactions(ledger, ["settlement"], { notes: "January" }).changes.length, 1);
  });
});

describe("missingFields", () => {
  it("lists what the new kind needs and the row doesn't have", () => {
    const ledger = engineLedger();
    assert.deepEqual(missingFields(row(ledger, "settlement"), { kind: "expense" }), ["category", "split"]);
    assert.deepEqual(missingFields(row(ledger, "settlement"), { kind: "expense", category: "gifts" }), ["split"]);
    assert.deepEqual(missingFields(row(ledger, "salary"), { kind: "expense" }), ["split"]);
    assert.deepEqual(missingFields(row(ledger, "petrol"), { kind: "fee" }), []);
    assert.deepEqual(missingFields(row(ledger, "petrol"), { notes: "x" }), []);
  });
});

describe("saveRuleFor", () => {
  it("places the rule above the first rule that matches the row", async () => {
    const ledger = engineLedger();
    ledger.settings.categorization_rules = [
      { match: "STREAMING", kind: "expense", category: "solo_fixed", split: "solo" },
      { match: "GROCERIES", kind: "expense", category: "groceries", split: "shared" },
    ];
    const edited = editTransactions(ledger, ["groceries-refund"], { category: "parking", split: "solo" }).ledger;
    const position = saveRuleFor(edited, row(edited, "groceries-refund"), "groceries-refund");
    assert.equal(position, 2);
    assert.deepEqual(edited.settings.categorization_rules[1], {
      match: "groceries-refund",
      kind: "expense",
      direction: "in",
      category: "parking",
      split: "solo",
    });
    assert.equal(edited.settings.categorization_rules[2]!.match, "GROCERIES");
    await assertValid(edited);
  });

  it("adds the rule last when no rule matches, keeping a transfer's counterparty", () => {
    const ledger = engineLedger();
    ledger.settings.categorization_rules = [{ match: "OTHER", kind: "income", category: "salary" }];
    const position = saveRuleFor(ledger, row(ledger, "sweep"), "SWEEP");
    assert.equal(position, 2);
    assert.equal(ledger.settings.categorization_rules[1]!.direction, "out");
    assert.equal(ledger.settings.categorization_rules[1]!.counterparty_account_id, row(ledger, "sweep").counterparty_account_id);
  });

  it("refuses a match that doesn't match the row", () => {
    const ledger = engineLedger();
    assertEditError(() => saveRuleFor(ledger, row(ledger, "petrol"), "DIESEL"), /doesn't match/, false);
  });
});

describe("removeTransactions", () => {
  it("removes rows added by hand", async () => {
    const ledger = engineLedger();
    const result = removeTransactions(ledger, ["petrol", "petrol"]);
    assert.equal(result.ledger.transactions.some((transaction) => transaction.id === "petrol"), false);
    assert.deepEqual(result.changes, ["Remove petrol (2027-01-05, PETROL), -R800.00"]);
    assert.equal(ledger.transactions.length, 13, "the input ledger is untouched");
    await assertValid(result.ledger);
  });

  it("leaves the other side of a hand-added transfer as a one-sided transfer", async () => {
    const result = removeTransactions(engineLedger(), ["card-payment-out"]);
    assert.equal(row(result.ledger, "card-payment-in").transfer_group_id !== undefined, true);
    await assertValid(result.ledger);
  });

  it("refuses imported rows, assigned settlements and shared rows in a settled period", () => {
    const imported = engineLedger();
    row(imported, "petrol").source = "csv";
    assertEditError(() => removeTransactions(imported, ["petrol"]), /imported; the next import/, false);
    const settled = settledLedger();
    assertEditError(() => removeTransactions(settled, ["settlement"]), /settlement in the 2027-01/, false);
    assertEditError(() => removeTransactions(settled, ["levy"]), /settled 2027-01/, false);
    assert.equal(removeTransactions(settled, ["petrol"]).changes.length, 1);
  });
});
