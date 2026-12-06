import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  AccountMismatchError,
  classifyRow,
  cleanDescription,
  computeDedupeHash,
  extractTransactionDate,
  findCounterpartyAccount,
  importStatement,
  type ImportRow,
  matchText,
  parseAmountCents,
  parseCsv,
  parseStatement,
  parseStatementDate,
  StatementBalanceError,
  StatementFormatError,
} from "../src/csv-import.ts";
import { createLedger, validateLedger } from "../src/ledger.ts";
import type { CategorizationRule, Ledger, Transaction } from "../src/types.ts";

// Made-up statements in the real Standard Bank export layouts.
const CHEQUE_CSV = [
  "0,999,BRANCH,0,,TEST BRANCH,0,0",
  ",123451111,ACC-NO,0,,,0,0",
  ",0,OPEN,10000,OPEN BALANCE,,0,0",
  "HIST,20261102,,1300,IB PAYMENT FROM,JANELLE BOLTON,00379,0",
  "HIST,20261102,,-5500,INSURANCE PREMIUM,OLDMUTCOL    12345678901234567,00381,0",
  "HIST,20261103,,-4000,IB TRANSFER TO,*****9992222   19H39 *****2222,00378,0",
  "HIST,20261103,##,-1.6,FEE: ELECTRICITY PURCHASE,,01931,0",
  "HIST,20261104,,-500,AUTOBANK CASH WITHDRAWAL AT,12345678 2026-11-03T10:22:33 1234*2222,00499,0",
  "HIST,20261127,,-200,IB PAYMENT TO,SAMURAI CLAREMONT KARATE,00377,0",
  "HIST,20261127,,-200,IB PAYMENT TO,SAMURAI CLAREMONT KARATE,00377,0",
  "HIST,20261130,,25000,PAYSHAP PAYMENT FROM,Deel Inc payment,00379,0",
  "HIST,20261201,,-3000,IB Transfer to,*****9993333   08H31 *****2222,00378,0",
  "HIST,20261202,,-1104,DEBIT TRANSFER,VODACOM 0821234567 I1234567,1930,0",
  ",0,CLOSE,21794.4,CLOSE BALANCE,,0,0",
].join("\n");

const CARD_CSV = [
  "0,7505,BRANCH,0,,CARD DIVISION,0,0",
  ",4000000000002222,ACC-NO,0,,,0,0",
  ",0,OPEN,-1000.00,OPEN BALANCE,,0,0",
  "HIST,20261102,,-24.00,'+#CARD FEE,'+#CARD FEE,D,0",
  "HIST,20261103,,-295.80,WOOLWORTHS               CAPE,WOOLWORTHS               CAPE,D,0",
  "HIST,20261104,,4000.00,FUND TRANSFERS           MARSH,FUND TRANSFERS           MARSH,C,0",
  "HIST,20261105,,-50.00,#INTERNATIONAL TXN FEE,#INTERNATIONAL TXN FEE,D,0",
  "HIST,20261106,,80.80,DL*Uber Eats             Parkt,DL*Uber Eats             Parkt,C,0",
  "HIST,20261203,,-106.80,OUTS AUTH Vida E Caffe Mo,OUTS AUTH Vida E Caffe Mo,D,0",
  ",0,CLOSE,2604.20,CLOSE BALANCE,,0,0",
].join("\n");

const RULES: CategorizationRule[] = [
  { match: "JANELLE BOLTON", kind: "settlement", direction: "in" },
  { match: "OLDMUTCOL", kind: "savings", category: "retirement", direction: "out" },
  { match: "IB TRANSFER", kind: "transfer" },
  { match: "FUND TRANSFERS", kind: "transfer", direction: "in" },
  { match: "KARATE", kind: "expense", category: "solo_fixed", split: "solo" },
  { match: "CASH WITHDRAWAL", kind: "expense", category: "groceries", split: "shared" },
  { match: "WOOLWORTHS", kind: "expense", category: "groceries", split: "shared" },
  { match: "DEEL INC", kind: "income", category: "salary", direction: "in" },
];

const SUFFIXES: Partial<Record<string, string>> = {
  cheque: "1111",
  credit_card: "2222",
  mm_general: "3333",
  mm_home: "4444",
  notice_education: "5555",
};

function testLedger(): Ledger {
  const ledger = createLedger({ openingDate: "2026-10-01" });
  for (const account of ledger.accounts) {
    const suffix = SUFFIXES[account.id];
    if (suffix !== undefined) account.number_suffix = suffix;
  }
  ledger.settings.pay_schedules = [
    { source: "Deel Inc", payday_day: 31, effective_from: "2025-01-01", effective_until: "2026-11-30" },
    { source: "Salary", payday_day: 25, effective_from: "2026-12-01" },
  ];
  ledger.settings.categorization_rules = structuredClone(RULES);
  return ledger;
}

/** Applies an import result to the ledger, as the CLI will. */
function apply(ledger: Ledger, result: { transactions: Transaction[]; updated_transactions: Transaction[] }): void {
  for (const updated of result.updated_transactions) {
    const index = ledger.transactions.findIndex((transaction) => transaction.id === updated.id);
    ledger.transactions[index] = updated;
  }
  ledger.transactions.push(...result.transactions);
}

function byDescription(transactions: Transaction[], text: string): Transaction[] {
  return transactions.filter((transaction) => `${transaction.tx_type} ${transaction.description_raw}`.includes(text));
}

describe("parseCsv", () => {
  it("splits plain rows and numbers their lines", () => {
    assert.deepEqual(parseCsv("a,b,c\n1,2,3"), [
      { line: 1, fields: ["a", "b", "c"] },
      { line: 2, fields: ["1", "2", "3"] },
    ]);
  });

  it("handles quoted commas, escaped quotes and line breaks inside quotes", () => {
    assert.deepEqual(parseCsv('HIST,"SMITH, J","say ""hi""","two\nlines",x\nnext,row'), [
      { line: 1, fields: ["HIST", "SMITH, J", 'say "hi"', "two\nlines", "x"] },
      { line: 3, fields: ["next", "row"] },
    ]);
  });

  it("handles CRLF, a byte-order mark, blank lines and empty fields", () => {
    assert.deepEqual(parseCsv("﻿a,,c\r\n\r\n,b,\r\n"), [
      { line: 1, fields: ["a", "", "c"] },
      { line: 3, fields: ["", "b", ""] },
    ]);
  });

  it("rejects an unterminated quote", () => {
    assert.throws(() => parseCsv('a,"open\nstill open'), StatementFormatError);
  });
});

describe("parseAmountCents", () => {
  const valid: [string, number][] = [
    ["-1.6", -160],
    ["1300", 130000],
    ["-20399.00", -2039900],
    ["0.07", 7],
    ["-0.00", 0],
    ["+12.5", 1250],
    ["R1,234.50", 123450],
    ["-R 1 234", -123400],
    ["67737.27", 6773727],
  ];
  for (const [text, cents] of valid) {
    it(`parses ${text}`, () => assert.equal(parseAmountCents(text), cents));
  }

  it("avoids floating-point error", () => {
    assert.equal(parseAmountCents("1.15"), 115);
    assert.equal(parseAmountCents("4.35"), 435);
  });

  it("rejects malformed amounts", () => {
    for (const text of ["", "abc", "12.345", "1,23", "--5", "1.2.3"]) {
      assert.throws(() => parseAmountCents(text), RangeError, text);
    }
  });
});

describe("parseStatementDate", () => {
  it("normalises the supported formats", () => {
    assert.equal(parseStatementDate("20261127"), "2026-11-27");
    assert.equal(parseStatementDate("2026-11-27"), "2026-11-27");
    assert.equal(parseStatementDate("2026/11/27"), "2026-11-27");
    assert.equal(parseStatementDate("27/11/2026"), "2026-11-27");
  });

  it("rejects impossible or unknown dates", () => {
    for (const text of ["20260230", "2026-13-01", "11/27/2026", "27 Nov 2026", ""]) {
      assert.throws(() => parseStatementDate(text), RangeError, text);
    }
  });
});

describe("parseStatement (Standard Bank)", () => {
  it("reads metadata rows marked in column 2", () => {
    const statement = parseStatement(CHEQUE_CSV);
    assert.equal(statement.format, "standard_bank");
    assert.deepEqual(statement.branch, { code: "999", name: "TEST BRANCH" });
    assert.equal(statement.account_number, "123451111");
    assert.equal(statement.opening_balance_cents, 1000000);
    assert.equal(statement.closing_balance_cents, 2179440);
    assert.equal(statement.balance_checked, true);
  });

  it("maps headerless 8-column HIST rows and keeps metadata rows out", () => {
    const statement = parseStatement(CHEQUE_CSV);
    assert.equal(statement.rows.length, 10);
    assert.deepEqual(statement.rows[0], {
      line: 4,
      posted_date: "2026-11-02",
      flag: "",
      amount_cents: 130000,
      tx_type: "IB PAYMENT FROM",
      description: "JANELLE BOLTON",
      code: "00379",
    });
    assert.ok(statement.rows.every((row) => !["BRANCH", "ACC-NO", "OPEN", "CLOSE"].includes(row.tx_type)));
  });

  it("keeps the ## fee flag", () => {
    const fee = parseStatement(CHEQUE_CSV).rows.find((row) => row.flag === "##");
    assert.equal(fee?.amount_cents, -160);
    assert.equal(fee?.description, "");
  });

  it("sets pending card authorisations aside", () => {
    const statement = parseStatement(CARD_CSV);
    assert.equal(statement.rows.length, 5);
    assert.deepEqual(
      statement.pending.map((row) => [row.posted_date, row.amount_cents]),
      [["2026-12-03", -10680]],
    );
  });

  it("rejects a statement that does not balance", () => {
    const broken = CHEQUE_CSV.replace(",0,CLOSE,21794.4,", ",0,CLOSE,21794.5,");
    assert.throws(() => parseStatement(broken), (error) => {
      assert.ok(error instanceof StatementBalanceError);
      assert.equal(error.expectedCloseCents, 2179440);
      assert.equal(error.actualCloseCents, 2179450);
      return true;
    });
  });

  it("rejects a missing row (the balance no longer adds up)", () => {
    const truncated = CHEQUE_CSV.split("\n").filter((line) => !line.includes("OLDMUTCOL")).join("\n");
    assert.throws(() => parseStatement(truncated), StatementBalanceError);
  });

  it("skips the balance check when a balance row is absent", () => {
    const noClose = CHEQUE_CSV.split("\n").filter((line) => !line.includes("CLOSE")).join("\n");
    assert.equal(parseStatement(noClose).balance_checked, false);
  });

  it("reports the line of a malformed row", () => {
    const badAmount = CHEQUE_CSV.replace("HIST,20261102,,1300,", "HIST,20261102,,13O0,");
    assert.throws(() => parseStatement(badAmount), (error) => {
      assert.ok(error instanceof StatementFormatError);
      assert.equal(error.line, 4);
      assert.match(error.message, /Line 4: Invalid amount "13O0"/);
      return true;
    });
    assert.throws(() => parseStatement(`${CHEQUE_CSV}\nHIST,20261203,,-5`), /Line 15: HIST row has 4 columns/);
    assert.throws(() => parseStatement(`${CHEQUE_CSV}\n,0,MYSTERY,0,,,0,0`), /Line 15: unrecognised row/);
  });

  it("rejects a statement with no transactions", () => {
    assert.throws(() => parseStatement("0,999,BRANCH,0,,TEST,0,0\n,0,OPEN,5,,,0,0\n,0,CLOSE,5,,,0,0"), /no transactions/);
  });

  it("handles quoted HIST fields", () => {
    const statement = parseStatement('HIST,20261102,,"-1,234.50",IB PAYMENT TO,"SMITH, J",00377,0');
    assert.equal(statement.rows[0]?.amount_cents, -123450);
    assert.equal(statement.rows[0]?.description, "SMITH, J");
  });
});

describe("parseStatement (header fallback)", () => {
  it("finds columns by header name with a signed amount", () => {
    const statement = parseStatement(
      "Exported by some bank\nDate,Description,Amount,Reference\n27/11/2026,KARATE,-200.00,ABC\n28/11/2026,REFUND,15,DEF",
    );
    assert.equal(statement.format, "header");
    assert.deepEqual(
      statement.rows.map((row) => [row.line, row.posted_date, row.description, row.amount_cents, row.code]),
      [
        [3, "2026-11-27", "KARATE", -20000, "ABC"],
        [4, "2026-11-28", "REFUND", 1500, "DEF"],
      ],
    );
  });

  it("combines separate debit and credit columns", () => {
    const statement = parseStatement("Posting Date,Details,Debit,Credit\n2026-11-27,KARATE,200.00,\n2026-11-28,SALARY,,1000");
    assert.deepEqual(
      statement.rows.map((row) => row.amount_cents),
      [-20000, 100000],
    );
  });

  it("rejects a file with neither HIST rows nor a usable header", () => {
    assert.throws(() => parseStatement("Name,Value\nx,1"), /no header row/);
  });
});

describe("cleanDescription and matchText", () => {
  it("strips timestamps and masked account numbers", () => {
    assert.equal(cleanDescription("*****9992222   19H39 *****2222"), "");
    assert.equal(cleanDescription("IB TRANSFER TO *****9992222   08h31 *****2222"), "IB TRANSFER TO");
    assert.equal(cleanDescription("SBSA 2026-11-03T10:22:33 1234*2222"), "SBSA");
    assert.equal(cleanDescription("Paid 19:39 ok"), "PAID OK");
  });

  it("drops the '+ escape before card fee markers", () => {
    assert.equal(cleanDescription("'+#CARD FEE"), "#CARD FEE");
  });

  it("collapses padding and upper-cases", () => {
    assert.equal(cleanDescription("McD Kenilworth           Kenil"), "MCD KENILWORTH KENIL");
  });

  it("joins type and description, once when they are identical", () => {
    assert.equal(matchText({ tx_type: "IB Transfer to", description: "*****9993333   08H31 *****2222" }), "IB TRANSFER TO");
    assert.equal(matchText({ tx_type: "WOOLWORTHS    CAPE", description: "WOOLWORTHS CAPE" }), "WOOLWORTHS CAPE");
    assert.equal(matchText({ tx_type: "INSURANCE PREMIUM", description: "OLDMUTCOL  123" }), "INSURANCE PREMIUM OLDMUTCOL 123");
  });
});

describe("extractTransactionDate", () => {
  it("reads an embedded ATM timestamp", () => {
    assert.equal(extractTransactionDate("12345678 2026-11-03T10:22:33 1234*2222", "2026-11-04"), "2026-11-03");
  });

  it("ignores descriptions without one, impossible dates and dates after posting", () => {
    assert.equal(extractTransactionDate("*****9992222   19H39 *****2222", "2026-11-04"), undefined);
    assert.equal(extractTransactionDate("X 2026-02-30T10:22:33", "2026-03-04"), undefined);
    assert.equal(extractTransactionDate("X 2026-11-05T10:22:33", "2026-11-04"), undefined);
  });
});

describe("computeDedupeHash", () => {
  const row = {
    posted_date: "2026-11-27",
    flag: "",
    amount_cents: -20000,
    tx_type: "IB PAYMENT TO",
    description: "SAMURAI CLAREMONT KARATE",
    code: "00377",
  };

  it("is SHA-256 over the JSON-encoded fields", () => {
    const expected = createHash("sha256")
      .update(JSON.stringify(["2026-11-27", "", -20000, "IB PAYMENT TO", "SAMURAI CLAREMONT KARATE", "00377"]))
      .digest("hex");
    assert.equal(computeDedupeHash(row), expected);
    assert.match(computeDedupeHash(row), /^[0-9a-f]{64}$/);
  });

  it("ignores whitespace differences only", () => {
    assert.equal(computeDedupeHash({ ...row, description: "  SAMURAI   CLAREMONT KARATE " }), computeDedupeHash(row));
  });

  it("keeps embedded dates and times, so otherwise-identical rows stay distinct", () => {
    const atm = { ...row, description: "1234 2026-11-03T10:22:33" };
    assert.notEqual(computeDedupeHash(atm), computeDedupeHash({ ...atm, description: "1234 2026-11-02T09:15:00" }));
    const transfer = { ...row, description: "*****9992222   19H39 *****2222" };
    assert.notEqual(computeDedupeHash(transfer), computeDedupeHash({ ...transfer, description: "*****9992222   08H31 *****2222" }));
  });

  it("changes when any identifying field changes", () => {
    const base = computeDedupeHash(row);
    for (const change of [
      { posted_date: "2026-11-28" },
      { flag: "##" },
      { amount_cents: -20001 },
      { tx_type: "IB PAYMENT FROM" },
      { code: "00378" },
    ]) {
      assert.notEqual(computeDedupeHash({ ...row, ...change }), base, JSON.stringify(change));
    }
  });
});

describe("classifyRow", () => {
  const classify = (tx_type: string, description: string, amount_cents: number, flag = "") =>
    classifyRow({ tx_type, description, amount_cents, flag }, RULES);

  it("classifies OLDMUTCOL as savings", () => {
    assert.deepEqual(classify("INSURANCE PREMIUM", "OLDMUTCOL    12345678901234567", -550000), {
      kind: "savings",
      category: "retirement",
    });
  });

  it("classifies JANELLE BOLTON inflows as settlements, but not outflows", () => {
    assert.deepEqual(classify("IB PAYMENT FROM", "JANELLE BOLTON", 130000), { kind: "settlement" });
    assert.equal(classify("IB PAYMENT TO", "JANELLE BOLTON", -130000), undefined);
  });

  it("classifies IB TRANSFER as a transfer after stripping times and masks, in any case", () => {
    assert.deepEqual(classify("IB TRANSFER TO", "*****9992222   19H39 *****2222", -400000), { kind: "transfer" });
    assert.deepEqual(classify("IB Transfer to", "*****9993333   08H31 *****2222", -300000), { kind: "transfer" });
    assert.deepEqual(classify("IB TRANSFER FROM", "*****9993333   08H31 *****2222", 3000000), { kind: "transfer" });
  });

  it("does not treat DEBIT TRANSFER debit orders as transfers", () => {
    assert.equal(classify("DEBIT TRANSFER", "VODACOM 0821234567 I1234567", -110400), undefined);
  });

  it("classifies ## rows and # card fees as bank fees before any rule", () => {
    const fee = { kind: "fee", category: "bank_fees" };
    assert.deepEqual(classify("FEE: ELECTRICITY PURCHASE", "", -160, "##"), fee);
    assert.deepEqual(classify("'+#CARD FEE", "'+#CARD FEE", -2400), fee);
    assert.deepEqual(classify("#INTERNATIONAL TXN FEE", "#INTERNATIONAL TXN FEE", -5000), fee);
    assert.deepEqual(classifyRow({ tx_type: "IB TRANSFER TO", description: "", amount_cents: -100, flag: "##" }, RULES), fee);
  });

  it("uses the first matching rule", () => {
    const rules: CategorizationRule[] = [
      { match: "uber eats", kind: "expense", category: "groceries", split: "shared" },
      { match: "UBER", kind: "expense", category: "petrol", split: "solo" },
    ];
    assert.equal(classifyRow({ tx_type: "DL*Uber Eats  Parkt", description: "", amount_cents: -100, flag: "" }, rules)?.category, "groceries");
    assert.equal(classifyRow({ tx_type: "UBER TRIP", description: "", amount_cents: -100, flag: "" }, rules)?.category, "petrol");
  });

  it("carries a rule's counterparty account", () => {
    const rules: CategorizationRule[] = [
      { match: "VALUE LOADED TO VIRTUAL CARD", kind: "transfer", counterparty_account_id: "virtual_card" },
    ];
    assert.deepEqual(
      classifyRow({ tx_type: "VALUE LOADED TO VIRTUAL CARD", description: "123456789", amount_cents: -100000, flag: "" }, rules),
      { kind: "transfer", counterparty_account_id: "virtual_card" },
    );
  });
});

describe("findCounterpartyAccount", () => {
  const { accounts } = testLedger();

  it("uses the first mask belonging to another registered account", () => {
    assert.equal(findCounterpartyAccount("*****9993333   08H31 *****2222", "cheque", accounts), "mm_general");
    assert.equal(findCounterpartyAccount("*****9992222   19H39 *****2222", "cheque", accounts), "credit_card");
    assert.equal(findCounterpartyAccount("*****1111 *****4444", "cheque", accounts), "mm_home");
  });

  it("returns undefined for unknown or missing masks", () => {
    assert.equal(findCounterpartyAccount("*****9999", "cheque", accounts), undefined);
    assert.equal(findCounterpartyAccount("FUND TRANSFERS MARSH", "credit_card", accounts), undefined);
  });
});

describe("importStatement", () => {
  it("imports a cheque statement into valid transactions", async () => {
    const ledger = testLedger();
    const result = await importStatement(CHEQUE_CSV, ledger, { accountId: "cheque" });
    const { transactions, summary } = result;

    assert.equal(summary.rows, 10);
    assert.equal(summary.imported, 9);
    assert.equal(summary.balance_checked, true);
    assert.equal(summary.account_number, "123451111");
    assert.deepEqual(
      summary.unclassified.map((row) => row.tx_type),
      ["DEBIT TRANSFER"],
    );
    assert.deepEqual(
      transactions.map((transaction) => transaction.kind),
      ["settlement", "savings", "transfer", "fee", "expense", "expense", "expense", "income", "transfer"],
    );

    apply(ledger, result);
    const validation = await validateLedger(ledger);
    assert.deepEqual(validation.ok ? [] : validation.issues, []);
  });

  it("stores the CSV fields, a deterministic id, and the dedupe hash", async () => {
    const { transactions } = await importStatement(CHEQUE_CSV, testLedger(), { accountId: "cheque" });
    const [settlement] = byDescription(transactions, "JANELLE BOLTON");
    const hash = computeDedupeHash({
      posted_date: "2026-11-02",
      flag: "",
      amount_cents: 130000,
      tx_type: "IB PAYMENT FROM",
      description: "JANELLE BOLTON",
      code: "00379",
    });
    assert.deepEqual(settlement, {
      id: `sb-${hash.slice(0, 16)}-1`,
      account_id: "cheque",
      posted_date: "2026-11-02",
      amount_cents: 130000,
      description_raw: "JANELLE BOLTON",
      kind: "settlement",
      budget_period: "2026-11",
      source: "csv",
      tx_type: "IB PAYMENT FROM",
      code: "00379",
      dedupe_hash: hash,
      dedupe_occurrence: 1,
    });
  });

  it("records the fee flag and falls back to the type when the description is empty", async () => {
    const { transactions } = await importStatement(CHEQUE_CSV, testLedger(), { accountId: "cheque" });
    const fee = transactions.find((transaction) => transaction.flag === "##");
    assert.equal(fee?.kind, "fee");
    assert.equal(fee?.category, "bank_fees");
    assert.equal(fee?.description_raw, "FEE: ELECTRICITY PURCHASE");
  });

  it("extracts transaction_date and uses it for the budget period", async () => {
    const { transactions } = await importStatement(CHEQUE_CSV, testLedger(), { accountId: "cheque" });
    const [atm] = byDescription(transactions, "AUTOBANK");
    assert.equal(atm?.posted_date, "2026-11-04");
    assert.equal(atm?.transaction_date, "2026-11-03");
    assert.equal(atm?.budget_period, "2026-11");
  });

  it("resolves budget periods from the pay schedules", async () => {
    const { transactions } = await importStatement(CHEQUE_CSV, testLedger(), { accountId: "cheque" });
    assert.equal(byDescription(transactions, "Deel Inc")[0]?.budget_period, "2026-12"); // paid on the last Deel payday
    assert.equal(byDescription(transactions, "KARATE")[0]?.budget_period, "2026-11");
  });

  it("finds transfer counterparties from account masks", async () => {
    const { transactions, summary } = await importStatement(CHEQUE_CSV, testLedger(), { accountId: "cheque" });
    const transfers = transactions.filter((transaction) => transaction.kind === "transfer");
    assert.deepEqual(
      transfers.map((transaction) => [transaction.amount_cents, transaction.counterparty_account_id]),
      [
        [-400000, "credit_card"],
        [-300000, "mm_general"],
      ],
    );
    assert.ok(transfers.every((transaction) => transaction.transfer_group_id === `tg-${transaction.id}`));
    assert.equal(summary.transfers_unpaired, 2);
  });

  describe("duplicates", () => {
    it("numbers identical rows and asks about the repeat, keeping it by default", async () => {
      const asked: [ImportRow, ImportRow][] = [];
      const { transactions, summary } = await importStatement(CHEQUE_CSV, testLedger(), {
        accountId: "cheque",
        confirmDuplicate: (row, { previous }) => {
          asked.push([row, previous]);
          return true;
        },
      });
      const karate = byDescription(transactions, "KARATE");
      assert.deepEqual(
        karate.map((transaction) => transaction.dedupe_occurrence),
        [1, 2],
      );
      assert.equal(karate[0]?.dedupe_hash, karate[1]?.dedupe_hash);
      assert.notEqual(karate[0]?.id, karate[1]?.id);
      assert.equal(asked.length, 1);
      assert.equal(asked[0]?.[0].dedupe_occurrence, 2);
      assert.equal(asked[0]?.[1].dedupe_occurrence, 1);
      assert.equal(summary.duplicates_kept.length, 1);
    });

    it("keeps repeats without a callback and lists them", async () => {
      const { summary } = await importStatement(CHEQUE_CSV, testLedger(), { accountId: "cheque" });
      assert.equal(summary.duplicates_kept.length, 1);
    });

    it("drops a repeat the callback rejects", async () => {
      const { transactions, summary } = await importStatement(CHEQUE_CSV, testLedger(), {
        accountId: "cheque",
        confirmDuplicate: () => false,
      });
      assert.equal(byDescription(transactions, "KARATE").length, 1);
      assert.equal(summary.duplicates_skipped.length, 1);
    });

    it("silently skips rows already in the ledger when re-importing", async () => {
      const ledger = testLedger();
      apply(ledger, await importStatement(CHEQUE_CSV, ledger, { accountId: "cheque" }));
      let asked = 0;
      const again = await importStatement(CHEQUE_CSV, ledger, {
        accountId: "cheque",
        confirmDuplicate: () => {
          asked++;
          return true;
        },
      });
      assert.equal(again.transactions.length, 0);
      assert.equal(again.summary.already_imported, 9);
      assert.equal(asked, 0);
    });

    it("imports only the new rows of an overlapping statement", async () => {
      const ledger = testLedger();
      apply(ledger, await importStatement(CHEQUE_CSV, ledger, { accountId: "cheque" }));
      const later = [
        ",0,OPEN,21794.4,OPEN BALANCE,,0,0",
        "HIST,20261202,,-1104,DEBIT TRANSFER,VODACOM 0821234567 I1234567,1930,0",
        "HIST,20261127,,-200,IB PAYMENT TO,SAMURAI CLAREMONT KARATE,00377,0",
        "HIST,20261127,,-200,IB PAYMENT TO,SAMURAI CLAREMONT KARATE,00377,0",
        "HIST,20261127,,-200,IB PAYMENT TO,SAMURAI CLAREMONT KARATE,00377,0",
        ",0,CLOSE,20090.4,CLOSE BALANCE,,0,0",
      ].join("\n");
      const { transactions, summary } = await importStatement(later, ledger, { accountId: "cheque" });
      assert.equal(summary.already_imported, 2);
      assert.deepEqual(
        transactions.map((transaction) => transaction.dedupe_occurrence),
        [3],
      );
    });
  });

  describe("unmatched rows", () => {
    it("asks the callback and uses its classification", async () => {
      const seen: string[] = [];
      const { transactions, summary } = await importStatement(CHEQUE_CSV, testLedger(), {
        accountId: "cheque",
        classifyUnmatched: (row) => {
          seen.push(row.match_text);
          return { kind: "expense", category: "solo_fixed", split: "solo" };
        },
      });
      assert.deepEqual(seen, ["DEBIT TRANSFER VODACOM 0821234567 I1234567"]);
      assert.equal(byDescription(transactions, "VODACOM")[0]?.category, "solo_fixed");
      assert.equal(summary.unclassified.length, 0);
    });

    it("leaves out rows the callback skips", async () => {
      const { transactions, summary } = await importStatement(CHEQUE_CSV, testLedger(), {
        accountId: "cheque",
        classifyUnmatched: () => "skip",
      });
      assert.equal(byDescription(transactions, "VODACOM").length, 0);
      assert.equal(summary.skipped.length, 1);
    });

    it("rejects an incomplete or unknown classification", async () => {
      for (const bad of [
        { kind: "expense" as const, category: "groceries" },
        { kind: "income" as const },
        { kind: "expense" as const, category: "takeaways", split: "solo" as const },
        { kind: "savings" as const, category: "retirement", split: "solo" as const },
        { kind: "income" as const, category: "salary", counterparty_account_id: "mm_general" as const },
      ]) {
        await assert.rejects(
          importStatement(CHEQUE_CSV, testLedger(), { accountId: "cheque", classifyUnmatched: () => bad }),
          /Line 13: invalid classification/,
          JSON.stringify(bad),
        );
      }
    });
  });

  describe("credit card statements", () => {
    it("skips pending authorisations, classifies card fees and sends refunds to the callback", async () => {
      const refunds: number[] = [];
      const { transactions, summary } = await importStatement(CARD_CSV, testLedger(), {
        accountId: "credit_card",
        classifyUnmatched: (row) => {
          refunds.push(row.amount_cents);
          return { kind: "expense", category: "groceries", split: "shared" };
        },
      });
      assert.deepEqual(summary.pending_skipped, { count: 1, total_cents: -10680 });
      assert.equal(summary.closing_balance_cents, 260420);
      assert.deepEqual(refunds, [8080]);
      assert.deepEqual(
        transactions.filter((transaction) => transaction.kind === "fee").map((transaction) => transaction.amount_cents),
        [-2400, -5000],
      );
      assert.ok(!transactions.some((transaction) => transaction.description_raw.includes("OUTS AUTH")));
    });

    it("pairs a card payment with the cheque transfer posted a day earlier", async () => {
      const ledger = testLedger();
      apply(ledger, await importStatement(CHEQUE_CSV, ledger, { accountId: "cheque" }));
      const [chequeLeg] = byDescription(ledger.transactions, "*****9992222");

      const result = await importStatement(CARD_CSV, ledger, { accountId: "credit_card", classifyUnmatched: () => "skip" });
      const [cardLeg] = byDescription(result.transactions, "FUND TRANSFERS");

      assert.equal(cardLeg?.transfer_group_id, chequeLeg?.transfer_group_id);
      assert.equal(cardLeg?.counterparty_account_id, "cheque");
      assert.deepEqual(
        result.updated_transactions.map((transaction) => transaction.id),
        [chequeLeg?.id],
      );
      assert.equal(result.summary.transfers_paired, 1);
      assert.equal(ledger.transactions.find((transaction) => transaction.id === chequeLeg?.id), chequeLeg, "ledger untouched");

      apply(ledger, result);
      const validation = await validateLedger(ledger);
      assert.deepEqual(validation.ok ? [] : validation.issues, []);
    });

    it("does not pair legs further apart than 3 days", async () => {
      const ledger = testLedger();
      apply(ledger, await importStatement(CHEQUE_CSV, ledger, { accountId: "cheque" }));
      const lateCard = CARD_CSV.replace("HIST,20261104,,4000.00,FUND", "HIST,20261107,,4000.00,FUND");
      const result = await importStatement(lateCard, ledger, { accountId: "credit_card", classifyUnmatched: () => "skip" });
      assert.equal(result.summary.transfers_paired, 0);
      assert.deepEqual(result.updated_transactions, []);
    });

    it("does not pair with a leg whose counterparty is a different account", async () => {
      const ledger = testLedger();
      apply(ledger, await importStatement(CHEQUE_CSV, ledger, { accountId: "cheque" }));
      // R3,000 left cheque for mm_general; an R3,000 card payment two days later is not that transfer.
      const card = [
        ",0,OPEN,0,OPEN BALANCE,,0,0",
        "HIST,20261203,,3000.00,FUND TRANSFERS           MARSH,FUND TRANSFERS           MARSH,C,0",
        ",0,CLOSE,3000.00,CLOSE BALANCE,,0,0",
      ].join("\n");
      const result = await importStatement(card, ledger, { accountId: "credit_card" });
      assert.equal(result.summary.transfers_paired, 0);
    });
  });

  describe("account checks", () => {
    it("refuses a statement whose account number does not match the account", async () => {
      await assert.rejects(importStatement(CHEQUE_CSV, testLedger(), { accountId: "credit_card" }), (error) => {
        assert.ok(error instanceof AccountMismatchError);
        assert.match(error.message, /ending 1111, but "credit_card" ends 2222/);
        return true;
      });
    });

    it("imports when the account has no suffix to check", async () => {
      const ledger = testLedger();
      delete ledger.accounts.find((account) => account.id === "cheque")!.number_suffix;
      const { summary } = await importStatement(CHEQUE_CSV, ledger, { accountId: "cheque" });
      assert.equal(summary.imported, 9);
    });

    it("refuses an account that is not registered", async () => {
      const ledger = testLedger();
      ledger.accounts = ledger.accounts.filter((account) => account.id !== "mm_home");
      await assert.rejects(importStatement(CHEQUE_CSV, ledger, { accountId: "mm_home" }), AccountMismatchError);
    });
  });
});
