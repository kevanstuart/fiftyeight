import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateLedger } from "../src/ledger.ts";
import {
  broughtForward,
  computeDelta,
  computeReconciliation,
  finalizeReconciliation,
  listUnassignedSettlements,
  ReconciliationAlreadySettledError,
  ReconciliationOrderError,
  SettlementAssignmentError,
  sharedTotals,
} from "../src/reconciliation.ts";
import type { Ledger } from "../src/types.ts";
import { engineLedger, loadFixture, makeTransaction } from "./helpers.ts";

const FINALIZED_AT = "2027-01-26T08:00:00Z";

describe("sharedTotals", () => {
  it("sums shared expenses net of refunds, and spouse-paid costs, leaving solo items out", () => {
    assert.deepEqual(sharedTotals(engineLedger(), "2027-01"), {
      user_paid_shared_cents: 280_000, // 200 000 − 20 000 refund + 100 000 levy
      spouse_paid_shared_cents: 100_000,
    });
  });
});

describe("computeDelta", () => {
  const ledger = engineLedger();
  const delta = (user: number, spouse: number, forward = 0) =>
    computeDelta(ledger, { user_paid_shared_cents: user, spouse_paid_shared_cents: spouse }, forward);

  it("applies 42% to your payments and 50% to your spouse's", () => {
    assert.equal(delta(280_000, 100_000), 67_600);
    assert.equal(delta(0, 100_000), -50_000);
  });

  it("adds the brought-forward balance", () => assert.equal(delta(280_000, 100_000, -7_600), 60_000));

  it("rounds the combined amount once, halves away from zero", () => {
    assert.equal(delta(25, 0), 11); // 10.5
    assert.equal(delta(0, 1), -1); // -0.5
    assert.equal(delta(25, 1), 10); // 10.5 − 0.5
  });

  it("uses the shares in settings", () => {
    const custom = engineLedger();
    custom.settings.reconciliation = { user_share_bps: 6000, spouse_paid_user_share_bps: 4000 };
    assert.equal(computeDelta(custom, { user_paid_shared_cents: 100_000, spouse_paid_shared_cents: 100_000 }, 0), 0);
  });
});

describe("computeReconciliation", () => {
  it("builds an open draft", () => {
    assert.deepEqual(computeReconciliation(engineLedger(), "2027-01"), {
      period_id: "2027-01",
      status: "open",
      brought_forward_cents: 0,
      user_paid_shared_cents: 280_000,
      spouse_paid_shared_cents: 100_000,
      delta_cents: 67_600,
      settlement_transaction_ids: [],
      settled_cents: 0,
      carried_forward_cents: 67_600,
    });
  });

  it("reproduces the fixture's settled snapshot", async () => {
    const fixture = await loadFixture();
    const stored = fixture.reconciliations[0]!;
    const draft = computeReconciliation({ ...fixture, reconciliations: [] }, "2026-12");
    assert.equal(draft.user_paid_shared_cents, stored.user_paid_shared_cents);
    assert.equal(draft.spouse_paid_shared_cents, stored.spouse_paid_shared_cents);
    assert.equal(draft.delta_cents, 47_280);
  });

  it("brings forward the latest settled carry-forward", async () => {
    const fixture = await loadFixture();
    assert.equal(broughtForward(fixture, "2027-01"), -52_720);
    assert.equal(broughtForward(fixture, "2026-12"), 0);
    assert.equal(computeReconciliation(fixture, "2027-01").delta_cents, -52_720);
  });

  it("rejects a malformed period", () => {
    assert.throws(() => computeReconciliation(engineLedger(), "2027-1"), RangeError);
  });
});

describe("finalizeReconciliation", () => {
  const settle = (ledger: Ledger, period: string, ids: string[]) =>
    finalizeReconciliation(ledger, period, { settlementTransactionIds: ids, finalizedAt: FINALIZED_AT });

  it("stores a settled snapshot and returns a new ledger", async () => {
    const ledger = engineLedger();
    const before = structuredClone(ledger);
    const settled = settle(ledger, "2027-01", ["settlement"]);

    assert.deepEqual(ledger, before, "the input ledger must not change");
    assert.deepEqual(settled.reconciliations, [
      {
        period_id: "2027-01",
        status: "settled",
        brought_forward_cents: 0,
        user_paid_shared_cents: 280_000,
        spouse_paid_shared_cents: 100_000,
        delta_cents: 67_600,
        settlement_transaction_ids: ["settlement"],
        settled_cents: 50_000,
        carried_forward_cents: 17_600,
        finalized_at: FINALIZED_AT,
      },
    ]);
    const result = await validateLedger(settled);
    assert.equal(result.ok, true, JSON.stringify(result));
  });

  it("carries the unpaid balance into the next period", () => {
    const ledger = settle(engineLedger(), "2027-01", ["settlement"]);
    ledger.transactions.push(
      makeTransaction("feb-groceries", {
        posted_date: "2027-02-02",
        budget_period: "2027-02",
        amount_cents: -100_000,
        kind: "expense",
        category: "groceries",
        split: "shared",
      }),
    );
    const february = computeReconciliation(ledger, "2027-02");
    assert.equal(february.brought_forward_cents, 17_600);
    assert.equal(february.delta_cents, 42_000 + 17_600);
  });

  it("treats a payment to your spouse as a negative settlement", () => {
    const ledger = engineLedger();
    ledger.spouse_expenses.push({
      id: "sp-big",
      date: "2027-01-15",
      amount_cents: 400_000,
      description: "Holiday booking",
      category: "groceries",
      budget_period: "2027-01",
    });
    ledger.transactions.push(
      makeTransaction("paid-spouse", { posted_date: "2027-01-22", amount_cents: -100_000, kind: "settlement" }),
    );
    const settled = settle(ledger, "2027-01", ["paid-spouse", "settlement"]);
    const snapshot = settled.reconciliations[0]!;
    assert.equal(snapshot.delta_cents, 117_600 - 250_000);
    assert.equal(snapshot.settled_cents, -50_000);
    assert.equal(snapshot.carried_forward_cents, -132_400 + 50_000);
  });

  it("can settle with no payment, carrying the whole delta", () => {
    const snapshot = settle(engineLedger(), "2027-01", []).reconciliations[0]!;
    assert.equal(snapshot.carried_forward_cents, 67_600);
  });

  it("replaces a stored open reconciliation", () => {
    const ledger = engineLedger();
    ledger.reconciliations.push(computeReconciliation(ledger, "2027-01"));
    const settled = settle(ledger, "2027-01", ["settlement"]);
    assert.equal(settled.reconciliations.length, 1);
    assert.equal(settled.reconciliations[0]?.status, "settled");
  });

  it("refuses to settle a period twice", () => {
    const ledger = settle(engineLedger(), "2027-01", ["settlement"]);
    assert.throws(() => settle(ledger, "2027-01", []), ReconciliationAlreadySettledError);
  });

  it("refuses to skip an earlier period with shared activity", () => {
    const ledger = engineLedger();
    ledger.spouse_expenses.push({
      id: "sp-dec",
      date: "2026-12-10",
      amount_cents: 10_000,
      description: "Groceries",
      category: "groceries",
      budget_period: "2026-12",
    });
    assert.throws(
      () => settle(ledger, "2027-01", ["settlement"]),
      (error: unknown) => error instanceof ReconciliationOrderError && error.blockingPeriods.join() === "2026-12",
    );
    const december = settle(ledger, "2026-12", []);
    assert.equal(settle(december, "2027-01", ["settlement"]).reconciliations[1]?.brought_forward_cents, -5_000);
  });

  it("refuses to settle a period before an already settled one", () => {
    const ledger = settle(engineLedger(), "2027-01", ["settlement"]);
    assert.throws(() => settle(ledger, "2026-12", []), ReconciliationOrderError);
  });

  it("rejects bad settlement choices", () => {
    const ledger = engineLedger();
    const cases: [string[], RegExp][] = [
      [["nope"], /Unknown transaction "nope"/],
      [["salary"], /is not a settlement \(kind income\)/],
      [["settlement", "settlement"], /listed twice/],
    ];
    for (const [ids, message] of cases) {
      assert.throws(
        () => settle(ledger, "2027-01", ids),
        (error: unknown) => error instanceof SettlementAssignmentError && message.test(error.message),
      );
    }
  });

  it("refuses a settlement already used by another period", () => {
    const ledger = settle(engineLedger(), "2027-01", ["settlement"]);
    assert.throws(() => settle(ledger, "2027-02", ["settlement"]), /already settles another period/);
  });
});

describe("listUnassignedSettlements", () => {
  it("lists settlements not linked to a reconciliation", () => {
    const ledger = engineLedger();
    assert.deepEqual(
      listUnassignedSettlements(ledger).map((transaction) => transaction.id),
      ["settlement"],
    );
    const settled = finalizeReconciliation(ledger, "2027-01", {
      settlementTransactionIds: ["settlement"],
      finalizedAt: FINALIZED_AT,
    });
    assert.deepEqual(listUnassignedSettlements(settled), []);
  });
});
