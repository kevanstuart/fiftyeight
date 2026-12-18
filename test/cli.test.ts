import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { getPeriodStatus } from "../src/budget-engine.ts";
import { main, resolveLedgerPath } from "../src/cli.ts";
import { loadLedger, saveLedger } from "../src/ledger.ts";
import { debtStatus } from "../src/reporting.ts";
import type { Ledger } from "../src/types.ts";
import { matchChoice } from "../src/ui.ts";
import type { Choice, Prompter } from "../src/ui.ts";
import { CARD_CSV, CHEQUE_CSV, engineLedger, importLedger, roundingLedger } from "./helpers.ts";

// ---------------------------------------------------------------------------
// Harness

type Answer = string | boolean | string[];
interface Step {
  /** The prompt text must match. */
  expect: RegExp;
  answer: Answer;
}

/** Answers prompts in order, failing on any prompt the test didn't script. */
function scriptedPrompter(steps: Step[]): Prompter & { remaining: () => Step[] } {
  const queue = [...steps];
  const next = (question: string): Answer => {
    const step = queue.shift();
    assert.ok(step !== undefined, `Unexpected prompt: ${question}`);
    assert.match(question, step.expect, `Prompt order: expected ${step.expect}, got "${question}"`);
    return step.answer;
  };
  return {
    async ask(question, defaultValue) {
      const answer = next(question);
      return answer === "" ? (defaultValue ?? "") : String(answer);
    },
    async confirm(question) {
      const answer = next(question);
      assert.equal(typeof answer, "boolean", `confirm "${question}" needs a boolean answer`);
      return answer as boolean;
    },
    async choose<T extends string>(question: string, choices: readonly Choice<T>[]) {
      const value = matchChoice(String(next(question)), choices);
      assert.ok(value !== undefined, `No choice matches for "${question}"`);
      return value;
    },
    async chooseMany<T extends string>(question: string) {
      return next(question) as T[];
    },
    close() {},
    remaining: () => queue,
  };
}

interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Local date-time; defaults to noon on 8 Jan 2027 (period 2027-01). */
  now?: Date;
  steps?: Step[];
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(args: string[], options: RunOptions = {}): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const prompter = options.steps === undefined ? undefined : scriptedPrompter(options.steps);
  const code = await main(args, {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    env: options.env ?? {},
    cwd: options.cwd ?? tmpdir(),
    now: () => options.now ?? new Date(2027, 0, 8, 12),
    interactive: prompter !== undefined,
    color: false,
    createPrompter: () => {
      assert.ok(prompter !== undefined, "A prompt was opened in a non-interactive run");
      return prompter;
    },
  });
  if (prompter !== undefined) assert.deepEqual(prompter.remaining(), [], "Not every scripted prompt was used");
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

let dir: string;
let counter = 0;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fiftyeight-cli-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes a fresh ledger file and returns its path. */
async function ledgerFile(ledger: Ledger = engineLedger()): Promise<string> {
  const file = path.join(dir, `ledger-${++counter}.json`);
  await saveLedger(file, ledger);
  return file;
}

async function csvFile(text: string): Promise<string> {
  const file = path.join(dir, `statement-${++counter}.csv`);
  await writeFile(file, text);
  return file;
}

// ---------------------------------------------------------------------------
// Tests

describe("basics", () => {
  it("prints help and version", async () => {
    const help = await run([]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: fiftyeight <command>/);
    assert.match((await run(["help", "reconcile"])).stdout, /--no-payment/);
    assert.match((await run(["add", "--help"])).stdout, /spouse-expense/);
    assert.match((await run(["--version"])).stdout, /^\d+\.\d+\.\d+$/);
  });

  it("exits 2 on unknown commands and options", async () => {
    const unknown = await run(["bogus"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Unknown command "bogus"/);
    assert.equal((await run(["status", "--bogus"])).code, 2);
  });

  it("suggests init when the ledger is missing", async () => {
    const result = await run(["status", "--ledger", path.join(dir, "missing.json")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /fiftyeight init/);
  });
});

describe("ledger path", () => {
  it("prefers --ledger, then FIFTYEIGHT_LEDGER, then ./budget-ledger.json", () => {
    const io = { cwd: "/work", env: { FIFTYEIGHT_LEDGER: "from-env.json" } };
    assert.equal(resolveLedgerPath("flag.json", io), path.resolve("/work/flag.json"));
    assert.equal(resolveLedgerPath(undefined, io), path.resolve("/work/from-env.json"));
    assert.equal(resolveLedgerPath(undefined, { cwd: "/work", env: {} }), path.resolve("/work/budget-ledger.json"));
  });

  it("reads the ledger named by the environment variable", async () => {
    const file = await ledgerFile();
    const result = await run(["status"], { env: { FIFTYEIGHT_LEDGER: file } });
    assert.equal(result.code, 0, result.stderr);
  });

  it("reads budget-ledger.json from the working directory", async () => {
    const cwd = await mkdtemp(path.join(dir, "cwd-"));
    await saveLedger(path.join(cwd, "budget-ledger.json"), engineLedger());
    assert.equal((await run(["status"], { cwd })).code, 0);
  });
});

describe("init", () => {
  it("creates a valid ledger and refuses to overwrite it", async () => {
    const file = path.join(dir, "new-ledger.json");
    const created = await run(["init", "--ledger", file, "--opening-date", "2026-11-01"]);
    assert.equal(created.code, 0, created.stderr);
    const ledger = await loadLedger(file);
    assert.equal(ledger.accounts[0]?.opening_date, "2026-11-01");
    const again = await run(["init", "--ledger", file]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
  });

  it("writes nothing on a dry run", async () => {
    const file = path.join(dir, "dry-init.json");
    assert.equal((await run(["init", "--ledger", file, "--dry-run"])).code, 0);
    await assert.rejects(readFile(file));
  });
});

describe("transactions", () => {
  it("shows the newest rows with a footer counting and totalling every match", async () => {
    const result = await run(["transactions", "--account", "credit_card", "-n", "2", "--ledger", await ledgerFile()]);
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout.split("\n");
    assert.match(lines[0]!, /^Posted\s+Account\s+Amount\s+Kind\s+Category\s+Split\s+Period\s+Description\s+Id$/);
    assert.match(lines[1]!, /^2027-01-06\s+credit_card\s+R3,000\.00\s+transfer\s+2027-01\s+CARD-PAYMENT-IN \(manual\)\s+card-payment-in$/);
    assert.match(lines[2]!, /^2027-01-06\s+credit_card\s+R200\.00\s+expense\s+Groceries\s+shared\s+2027-01\s+GROCERIES-REFUND/);
    assert.equal(lines.at(-1), "Showing the newest 2 of 4 transactions; total of all 4: R900.00");
  });

  it("shows every row in a period, and marks only manual rows", async () => {
    const ledger = engineLedger();
    for (const transaction of ledger.transactions) {
      if (transaction.id !== "salary") {
        transaction.source = "csv";
      }
    }
    const result = await run(["transactions", "--period", "2027-01", "--ledger", await ledgerFile(ledger)]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /13 transactions, total R47,025\.00$/);
    assert.equal(result.stdout.match(/\(manual\)/g)?.length, 1);
    assert.match(result.stdout, /SALARY \(manual\)/);
  });

  it("defaults to the newest 20", async () => {
    const ledger = engineLedger();
    for (let i = 0; i < 25; i++) {
      ledger.transactions.push({ ...ledger.transactions[3]!, id: `petrol-${i}`, description_raw: `PETROL ${i}` });
    }
    const result = await run(["transactions", "--ledger", await ledgerFile(ledger)]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Showing the newest 20 of 38 transactions/);
  });

  it("prints the shown rows as stored with --json", async () => {
    const result = await run(["transactions", "--search", "groceries", "--json", "--ledger", await ledgerFile()]);
    assert.equal(result.code, 0, result.stderr);
    const rows = JSON.parse(result.stdout) as { id: string; amount_cents: number }[];
    assert.deepEqual(rows.map((row) => [row.id, row.amount_cents]), [["groceries-refund", 20_000], ["groceries", -200_000]]);
  });

  it("says when nothing matches", async () => {
    const result = await run(["transactions", "--kind", "fee", "--account", "credit_card", "--ledger", await ledgerFile()]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "No matching transactions.");
  });

  it("rejects bad filters with exit code 2", async () => {
    const file = await ledgerFile();
    for (const args of [
      ["--account", "savings"],
      ["--kind", "spending"],
      ["--split", "half"],
      ["--category", "nope"],
      ["--period", "2027-13"],
      ["-n", "0"],
      ["-n", "five"],
      ["extra"],
    ]) {
      assert.equal((await run(["transactions", ...args, "--ledger", file])).code, 2, args.join(" "));
    }
  });
});

describe("edit", () => {
  const cents = (text: string) => Math.round(Number(text.replace(/[R,]/g, "")) * 100);

  it("saves the changes and lists the effect on an open reconciliation", async () => {
    const file = await ledgerFile();
    const result = await run(["edit", "levy", "--split", "solo", "--notes", "Body corporate", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Edit levy \(2027-01-05, LEVY\): split shared → solo, notes none → Body corporate/);
    const due = /2027-01 \(open\): amount due (-?R[\d,.]+) → (-?R[\d,.]+)/.exec(result.stdout);
    assert.ok(due !== null, result.stdout);
    assert.equal(cents(due[1]!) - cents(due[2]!), 42_000, "42% of the R1,000 levy");
    const saved = await loadLedger(file);
    assert.equal(saved.transactions.find((transaction) => transaction.id === "levy")?.split, "solo");
  });

  it("edits several rows and saves a rule", async () => {
    const file = await ledgerFile();
    const result = await run(["edit", "petrol", "streaming", "--category", "parking", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.match(/Edit /g)?.length, 2);

    const rule = await run(["edit", "petrol", "--category", "petrol", "--save-rule", "PETROL", "--ledger", file]);
    assert.equal(rule.code, 0, rule.stderr);
    assert.match(rule.stdout, /Add rule 1: "PETROL" → expense \(petrol\)/);
    const saved = await loadLedger(file);
    assert.deepEqual(saved.settings.categorization_rules[0], {
      match: "PETROL",
      kind: "expense",
      direction: "out",
      category: "petrol",
      split: "solo",
    });
  });

  it("asks for what a new kind needs in a terminal", async () => {
    const file = await ledgerFile();
    const result = await run(["edit", "settlement", "--kind", "expense", "--ledger", file], {
      steps: [
        { expect: /Category/, answer: "groceries" },
        { expect: /Split/, answer: "shared" },
        { expect: /Save to/, answer: true },
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    const refund = (await loadLedger(file)).transactions.find((transaction) => transaction.id === "settlement")!;
    assert.deepEqual([refund.kind, refund.category, refund.split, refund.amount_cents], ["expense", "groceries", "shared", 50_000]);
  });

  it("says when nothing changes, and prints the edited rows with --json", async () => {
    const file = await ledgerFile();
    const same = await run(["edit", "petrol", "--split", "solo", "--ledger", file]);
    assert.equal(same.code, 0, same.stderr);
    assert.match(same.stdout, /Nothing to change/);

    const json = await run(["edit", "petrol", "--notes", "Fuel", "--json", "--dry-run", "--ledger", file]);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual((JSON.parse(json.stdout) as { id: string; notes: string }[]).map((t) => [t.id, t.notes]), [["petrol", "Fuel"]]);
    assert.match(json.stderr, /Dry run/);
  });

  it("refuses edits that would change a settled reconciliation with exit code 1", async () => {
    const file = await ledgerFile();
    assert.equal((await run(["reconcile", "2027-01", "--settle", "--settlement", "settlement", "--ledger", file])).code, 0);
    const result = await run(["edit", "levy", "--split", "solo", "--ledger", file]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /would change the settled 2027-01 reconciliation/);
    assert.equal((await run(["edit", "petrol", "--category", "parking", "--ledger", file])).code, 0);
  });

  it("rejects bad requests with exit code 2", async () => {
    const file = await ledgerFile();
    for (const args of [
      [],
      ["nope", "--notes", "x"],
      ["petrol"],
      ["petrol", "--kind", "spending"],
      ["petrol", "--category", "nope"],
      ["petrol", "--period", "2027-13"],
      ["petrol", "--amount", "0"],
      ["petrol", "--description", " "],
      ["petrol", "streaming", "--save-rule", "X"],
      ["sweep", "--category", "groceries"],
      ["settlement", "--kind", "income"],
    ]) {
      assert.equal((await run(["edit", ...args, "--ledger", file])).code, 2, args.join(" "));
    }
  });
});

describe("remove", () => {
  it("removes rows added by hand, and refuses imported ones", async () => {
    const ledger = engineLedger();
    ledger.transactions.find((transaction) => transaction.id === "streaming")!.source = "csv";
    const file = await ledgerFile(ledger);
    const result = await run(["remove", "petrol", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Remove petrol \(2027-01-05, PETROL\), -R800\.00/);
    assert.equal((await loadLedger(file)).transactions.some((transaction) => transaction.id === "petrol"), false);

    const imported = await run(["remove", "streaming", "--ledger", file]);
    assert.equal(imported.code, 1);
    assert.match(imported.stderr, /imported; the next import of that statement would add it back/);
    assert.equal((await run(["remove", "--ledger", file])).code, 2);
    assert.equal((await run(["remove", "nope", "--ledger", file])).code, 2);
  });
});

describe("debts", () => {
  async function cardFile(): Promise<string> {
    const ledger = engineLedger();
    ledger.debts = [];
    return ledgerFile(ledger);
  }

  it("adds a card's terms, lists them and changes them", async () => {
    const file = await cardFile();
    const added = await run([
      "config", "debt", "add", "card", "--name", "Credit card", "--account", "credit_card", "--rate", "17.16",
      "--credit-limit", "75000", "--min-percent", "5%", "--statement-day", "12", "--due-day", "31", "--ledger", file,
    ]);
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /Add debt card \(Credit card\) on credit_card at 17\.16%/);
    const debt = (await loadLedger(file)).debts[0]!;
    assert.deepEqual(debt, {
      id: "card",
      name: "Credit card",
      type: "credit_card",
      opening_balance_cents: 320_000,
      interest_rate_bps: 1716,
      min_payment_cents: 0,
      account_id: "credit_card",
      credit_limit_cents: 7_500_000,
      min_payment_bps: 500,
      statement_day: 12,
      payment_due_day: 31,
    });

    const list = await run(["config", "debt", "--ledger", file]);
    assert.match(list.stdout, /card\s+Credit card\s+credit_card\s+17\.16%\s+R75,000\.00\s+5%\s+12\s+last/);

    const changed = await run(["config", "debt", "card", "--rate", "18.5", "--min-payment", "100", "--credit-limit", "none", "--ledger", file]);
    assert.equal(changed.code, 0, changed.stderr);
    const updated = (await loadLedger(file)).debts[0]!;
    assert.deepEqual([updated.interest_rate_bps, updated.min_payment_cents, updated.credit_limit_cents], [1850, 10_000, undefined]);
    assert.match((await run(["config", "show", "--ledger", file])).stdout, /Debts\n\s+Id\s+Name/);
  });

  it("rejects bad debt settings with exit code 2", async () => {
    const file = await cardFile();
    const add = ["config", "debt", "add", "card", "--name", "Card", "--account", "credit_card", "--rate", "17.16", "--ledger", file];
    for (const args of [
      ["config", "debt", "add", "card", "--name", "Card", "--ledger", file],
      [...add.slice(0, -2), "--rate", "abc", "--ledger", file],
      [...add, "--statement-day", "32"],
      [...add, "--min-percent", "150"],
      ["config", "debt", "nope", "--rate", "1", "--ledger", file],
    ]) {
      assert.equal((await run(args)).code, 2, args.join(" "));
    }
    assert.equal((await run(add)).code, 0);
    assert.equal((await run(add)).code, 2, "already exists");
    assert.equal((await run(["config", "debt", "card", "--ledger", file])).code, 2, "nothing to change");
    assert.equal((await run(["config", "debt", "card", "--account", "cheque", "--ledger", file])).code, 2);
  });

  it("sets, copies and clears a budget's paydown target", async () => {
    const file = await ledgerFile();
    assert.equal((await run(["config", "budget", "2027-01", "--paydown", "1000", "--ledger", file])).code, 0);
    assert.equal((await run(["config", "budget", "2027-02", "--copy-from", "2027-01", "--ledger", file])).code, 0);
    const shown = await run(["config", "budget", "2027-02", "--ledger", file]);
    assert.match(shown.stdout, /debt paydown target R1,000\.00/);
    assert.equal((await run(["config", "budget", "2027-02", "--paydown", "none", "--ledger", file])).code, 0);
    const budgets = (await loadLedger(file)).budget_periods;
    assert.deepEqual(
      budgets.map((budget) => [budget.id, budget.debt_paydown_target_cents]),
      [["2027-01", 100_000], ["2027-02", undefined]],
    );
  });

  it("shows each debt in status, with the statement check and the paydown target", async () => {
    const ledger = engineLedger();
    Object.assign(ledger.debts[0]!, { credit_limit_cents: 1_000_000, min_payment_bps: 500, min_payment_cents: 0, statement_day: 3, payment_due_day: 25 });
    ledger.budget_periods.find((budget) => budget.id === "2027-01")!.debt_paydown_target_cents = 50_000;
    const file = await ledgerFile(ledger);
    const result = await run(["status", "2027-01", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    for (const text of [
      "Credit card  ·  20.75% · limit R10,000.00",
      "Owed            R2,300.00  (23.0% of limit, R7,700.00 available)",
      "Last statement  R3,200.00 on 3 Jan, due 25 Jan · ✓ paid in full, no interest on purchases",
      "This period     charged R2,300.00 · paid R3,200.00 · down R900.00",
      "Minimum due     R160.00 ✓ paid",
      "Paydown target: R900.00 of R500.00 ✓",
      "At this period's paydown, clear by 2027-04",
    ]) {
      assert.ok(result.stdout.includes(text), `missing "${text}" in:\n${result.stdout}`);
    }
    const json = JSON.parse((await run(["status", "2027-01", "--json", "--ledger", file])).stdout) as {
      debts: { debts: { owed_cents: number; statement: { state: string } }[] };
    };
    assert.equal(json.debts.debts[0]?.owed_cents, 230_000);
    assert.equal(json.debts.debts[0]?.statement.state, "paid_in_full");
  });

  it("shows month-by-month debt movements in trends", async () => {
    const result = await run(["trends", "2027", "--ledger", await ledgerFile()]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Credit card \(net change: positive means the debt grew\)/);
    assert.match(result.stdout, /2027-01\s+R2,300\.00\s+R3,200\.00\s+-R900\.00\s+R2,300\.00/);
    const json = JSON.parse((await run(["trends", "2027", "--json", "--ledger", await ledgerFile()])).stdout) as {
      debts: { periods: { period_id: string }[] }[];
    };
    assert.deepEqual(json.debts[0]?.periods.map((period) => period.period_id), ["2027-01"]);
  });
});

describe("status", () => {
  const periodOn = async (file: string, now: Date) => {
    const result = await run(["status", "--ledger", file, "--json"], { now });
    assert.equal(result.code, 0, result.stderr);
    return (JSON.parse(result.stdout) as { period_id: string }).period_id;
  };

  it("defaults to the period today resolves to", async () => {
    const file = await ledgerFile();
    assert.equal(await periodOn(file, new Date(2026, 11, 23, 12)), "2026-12");
    assert.equal(await periodOn(file, new Date(2026, 11, 24, 12)), "2027-01"); // payday before Christmas
    assert.equal(await periodOn(file, new Date(2027, 0, 25, 12)), "2027-02");
  });

  it("prints the engine's status and debts as JSON", async () => {
    const file = await ledgerFile();
    const result = await run(["status", "2027-01", "--ledger", file, "--json"]);
    assert.deepEqual(JSON.parse(result.stdout), {
      ...getPeriodStatus(engineLedger(), "2027-01", { asOf: "2027-01-08" }),
      debts: debtStatus(engineLedger(), "2027-01", { asOf: "2027-01-08" }),
    });
  });

  it("renders buckets, burn, savings and unpaired transfers", async () => {
    const result = await run(["status", "--period", "2027-01", "--ledger", await ledgerFile()]);
    assert.equal(result.code, 0, result.stderr);
    for (const text of [
      "Budget period 2027-01",
      "24 Dec 2026 – 24 Jan 2027",
      "Fixed obligations",
      "Variable pool",
      "Bank fees",
      "Spouse's part",
      "R756.00", // groceries: your spouse's 42% of what you paid
      "R1,244.00", // groceries: your share
      "Variable burn: R146.50/day",
      "R109.18/day left for 17 days",
      "R9,500.00 of R10,000.00 (95.0%)",
      "savings rate 15.8%",
      "awaiting import (2)",
    ]) {
      assert.ok(result.stdout.includes(text), `missing "${text}" in:\n${result.stdout}`);
    }
  });

  it("explains how to fix a missing pay schedule", async () => {
    const ledger = engineLedger();
    ledger.settings.pay_schedules = [];
    const result = await run(["status", "--ledger", await ledgerFile(ledger)]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /config schedule add/);
  });

  it("rejects conflicting or malformed periods", async () => {
    const file = await ledgerFile();
    assert.equal((await run(["status", "2027-01", "--period", "2027-02", "--ledger", file])).code, 2);
    assert.equal((await run(["status", "2027-13", "--ledger", file])).code, 2);
  });
});

describe("writes", () => {
  const addArgs = (file: string, ...extra: string[]) => [
    "add",
    "expense",
    "--ledger",
    file,
    "--amount",
    "250.50",
    "--date",
    "2027-01-10",
    "--category",
    "groceries",
    "--split",
    "shared",
    "--description",
    "FRESH MART",
    "--account",
    "cheque",
    ...extra,
  ];

  it("leave the file untouched on --dry-run", async () => {
    const file = await ledgerFile();
    const statement = await csvFile(CHEQUE_CSV);
    const before = await readFile(file, "utf8");
    const commands = [
      addArgs(file, "--dry-run"),
      ["add", "spouse-expense", "--ledger", file, "--amount", "10", "--category", "groceries", "--description", "x", "--dry-run"],
      ["import", statement, "--account", "cheque", "--ledger", file, "--dry-run"],
      ["reconcile", "2027-01", "--settle", "--settlement", "settlement", "--ledger", file, "--dry-run"],
      ["config", "rule", "add", "--match", "SHOP", "--kind", "expense", "--category", "groceries", "--split", "solo", "--ledger", file, "--dry-run"],
      ["config", "budget", "2027-02", "--copy-from", "2027-01", "--ledger", file, "--dry-run"],
      ["config", "account", "cheque", "--suffix", "1111", "--ledger", file, "--dry-run"],
      ["add", "valuation", "retirement_fund", "--value", "870000", "--ledger", file, "--dry-run"],
    ];
    for (const args of commands) {
      const result = await run(args);
      assert.equal(result.code, 0, `${args.join(" ")}\n${result.stderr}`);
      assert.match(result.stdout, /Dry run: nothing saved/, args.join(" "));
    }
    assert.equal(await readFile(file, "utf8"), before);
  });

  it("save without asking when there is no terminal", async () => {
    const file = await ledgerFile();
    const result = await run(addArgs(file));
    assert.equal(result.code, 0, result.stderr);
    const added = (await loadLedger(file)).transactions.at(-1)!;
    assert.equal(added.amount_cents, -25_050);
    assert.equal(added.budget_period, "2027-01");
    assert.equal(added.split, "shared");
    assert.match(added.id, /^m-[0-9a-f]{8}$/);
  });

  it("ask before saving in a terminal, and respect a no", async () => {
    const file = await ledgerFile();
    const before = await readFile(file, "utf8");
    const result = await run(addArgs(file), { steps: [{ expect: /Save to/, answer: false }] });
    assert.match(result.stdout, /Nothing saved/);
    assert.equal(await readFile(file, "utf8"), before);
    await run(addArgs(file), { steps: [{ expect: /Save to/, answer: true }] });
    assert.notEqual(await readFile(file, "utf8"), before);
  });

  it("skip the question with --yes", async () => {
    const file = await ledgerFile();
    const result = await run(addArgs(file, "--yes"), { steps: [] });
    assert.equal(result.code, 0, result.stderr);
  });

  it("send messages to stderr with --json so stdout parses", async () => {
    const file = await ledgerFile();
    const result = await run(addArgs(file, "--json"));
    assert.equal((JSON.parse(result.stdout) as { kind: string }).kind, "expense");
    assert.match(result.stderr, /Saved/);
  });
});

describe("add", () => {
  it("adds a refund, a spouse expense, an outgoing settlement and a transfer with the right signs", async () => {
    const file = await ledgerFile();
    const base = ["--ledger", file, "--date", "2026-12-28", "--description", "test"];
    const runs = [
      ["add", "expense", "--amount", "20", "--category", "groceries", "--split", "shared", "--refund", ...base],
      ["add", "settlement", "--amount", "100", "--outgoing", ...base],
      ["add", "transfer", "--amount", "1000", "--counterparty", "mm_home", ...base],
      ["add", "income", "--amount", "50", "--category", "salary", "--period", "2027-02", ...base],
      ["add", "spouse-expense", "--amount", "300", "--category", "pharmacy", ...base],
    ];
    for (const args of runs) assert.equal((await run(args)).code, 0, args.join(" "));
    const ledger = await loadLedger(file);
    const added = ledger.transactions.slice(-4);
    assert.deepEqual(
      added.map((transaction) => [transaction.kind, transaction.amount_cents, transaction.budget_period]),
      [
        ["expense", 2_000, "2027-01"],
        ["settlement", -10_000, "2027-01"],
        ["transfer", -100_000, "2027-01"],
        ["income", 5_000, "2027-02"],
      ],
    );
    const transfer = added[2]!;
    assert.equal(transfer.counterparty_account_id, "mm_home");
    assert.equal(transfer.transfer_group_id, `tg-${transfer.id}`);
    const spouse = ledger.spouse_expenses.at(-1)!;
    assert.deepEqual([spouse.amount_cents, spouse.budget_period, spouse.category], [30_000, "2027-01", "pharmacy"]);
  });

  it("works out the full spouse expense from your share with --my-share", async () => {
    const file = await ledgerFile();
    const base = ["add", "spouse-expense", "--ledger", file, "--date", "2026-12-28", "--category", "groceries", "--description", "x"];
    const result = await run([...base, "--amount", "875", "--my-share"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Add spouse expense R1,750\.00 \(your share R875\.00\) on 2026-12-28/);
    assert.equal((await loadLedger(file)).spouse_expenses.at(-1)!.amount_cents, 175_000);

    const plain = await run([...base, "--amount", "875"]);
    assert.doesNotMatch(plain.stdout, /your share/);
    assert.equal((await loadLedger(file)).spouse_expenses.at(-1)!.amount_cents, 87_500);
  });

  it("rounds a --my-share amount to the cent for an uneven share", async () => {
    const ledger = engineLedger();
    ledger.settings.reconciliation.spouse_paid_user_share_bps = 4_200;
    const file = await ledgerFile(ledger);
    const args = ["add", "spouse-expense", "--ledger", file, "--amount", "100", "--my-share", "--category", "groceries", "--description", "x"];
    assert.equal((await run(args)).code, 0);
    // R100 / 42% = R238.095… → R238.10
    assert.equal((await loadLedger(file)).spouse_expenses.at(-1)!.amount_cents, 23_810);
  });

  it("rejects --my-share on other kinds and with a 0% spouse-paid share", async () => {
    const file = await ledgerFile();
    const other = await run(["add", "expense", "--ledger", file, "--amount", "5", "--category", "petrol", "--split", "solo", "--description", "x", "--my-share"]);
    assert.equal(other.code, 2);
    assert.match(other.stderr, /--my-share only applies to add spouse-expense/);

    const ledger = engineLedger();
    ledger.settings.reconciliation.spouse_paid_user_share_bps = 0;
    const zeroFile = await ledgerFile(ledger);
    const zero = await run(["add", "spouse-expense", "--ledger", zeroFile, "--amount", "5", "--my-share", "--category", "groceries", "--description", "x"]);
    assert.equal(zero.code, 1);
    assert.match(zero.stderr, /above 0%/);
    assert.equal((await loadLedger(zeroFile)).spouse_expenses.length, ledger.spouse_expenses.length);
  });

  it("asks for missing details in a terminal", async () => {
    const file = await ledgerFile();
    const result = await run(["add", "expense", "--ledger", file], {
      steps: [
        { expect: /Amount/, answer: "99.90" },
        { expect: /Date/, answer: "" },
        { expect: /Description/, answer: "PARKING GARAGE" },
        { expect: /Category/, answer: "parking" },
        { expect: /Split/, answer: "solo" },
        { expect: /Account/, answer: "credit_card" },
        { expect: /Save to/, answer: true },
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    const added = (await loadLedger(file)).transactions.at(-1)!;
    assert.deepEqual(
      [added.amount_cents, added.posted_date, added.category, added.account_id],
      [-9_990, "2027-01-08", "parking", "credit_card"],
    );
  });

  it("rejects unknown categories, missing flags and bad amounts", async () => {
    const file = await ledgerFile();
    const base = ["--ledger", file, "--description", "x", "--split", "solo"];
    const unknown = await run(["add", "expense", "--amount", "5", "--category", "yachts", ...base]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Unknown category "yachts"/);
    const missing = await run(["add", "expense", "--ledger", file]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /missing --amount, --description, --category, --split/);
    assert.equal((await run(["add", "expense", "--amount", "-5", "--category", "petrol", ...base])).code, 2);
    assert.equal((await run(["add", "lottery", "--ledger", file])).code, 2);
  });

  it("adds a valuation, refusing a second one on the same date", async () => {
    const file = await ledgerFile();
    const args = ["add", "valuation", "retirement_fund", "--value", "870000", "--date", "2027-03-31", "--ledger", file];
    assert.equal((await run(args)).code, 0);
    const holding = (await loadLedger(file)).external_holdings[0]!;
    assert.deepEqual(holding.valuations.at(-1), { date: "2027-03-31", value_cents: 87_000_000 });
    assert.equal((await run(args)).code, 2);
  });
});

describe("import", () => {
  /** importLedger without the spouse rule, so that row needs classifying. */
  const ledgerWithoutSpouseRule = () => {
    const ledger = importLedger();
    ledger.settings.categorization_rules = ledger.settings.categorization_rules.filter((rule) => rule.kind !== "settlement");
    return ledger;
  };

  it("classifies unmatched rows, learns a rule and confirms same-day repeats", async () => {
    const file = await ledgerFile(ledgerWithoutSpouseRule());
    const statement = await csvFile(CHEQUE_CSV);
    const result = await run(["import", statement, "--account", "cheque", "--ledger", file], {
      steps: [
        { expect: /Kind/, answer: "settlement" },
        { expect: /Save a rule/, answer: true },
        { expect: /Match text/, answer: "" }, // accept the suggestion
        { expect: /Same-day repeat[\s\S]*KARATE[\s\S]*Keep both/, answer: false },
        { expect: /Kind/, answer: "skip" }, // the VODACOM debit order
        { expect: /Set cheque's opening balance to R10,000\.00 on 2 Nov 2026\?/, answer: true },
        { expect: /Save to/, answer: true },
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Repeats skipped\s+1/);
    assert.match(result.stdout, /Skipped by you\s+1/);
    assert.match(result.stdout, /Add rule "JORDAN SMITH" → settlement/);
    assert.match(result.stdout, /Set cheque opening balance to R10,000\.00 on 2026-11-02/);
    assert.match(result.stdout, /Balance differs[\s\S]*the 2 row\(s\) left out of this import/);

    const ledger = await loadLedger(file);
    assert.deepEqual(ledger.settings.categorization_rules.at(-1), {
      match: "JORDAN SMITH",
      kind: "settlement",
      direction: "in",
    });
    assert.equal(ledger.transactions.filter((t) => t.description_raw.includes("KARATE")).length, 1);
    assert.equal(ledger.transactions.filter((t) => t.kind === "settlement").length, 1);
    assert.ok(!ledger.transactions.some((t) => t.description_raw.includes("VODACOM")));

    // The learned rule now classifies the spouse row. Skipped rows are asked about again.
    const again = await run(["import", statement, "--account", "cheque", "--ledger", file], {
      steps: [
        { expect: /Same-day repeat/, answer: false },
        { expect: /Kind/, answer: "skip" },
      ],
    });
    assert.match(again.stdout, /Already in the ledger\s+8/);
    assert.match(again.stdout, /Nothing new to save/);
  });

  it("reports unmatched rows and keeps repeats without a terminal", async () => {
    const file = await ledgerFile(ledgerWithoutSpouseRule());
    const result = await run(["import", await csvFile(CHEQUE_CSV), "--account", "cheque", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Unclassified \(not imported\)\s+2/);
    assert.match(result.stdout, /JORDAN SMITH/);
    assert.match(result.stdout, /awaiting import/);
    const ledger = await loadLedger(file);
    assert.equal(ledger.transactions.filter((t) => t.description_raw.includes("KARATE")).length, 2);
  });

  it("returns the summary as JSON", async () => {
    const file = await ledgerFile(importLedger());
    const result = await run(["import", await csvFile(CHEQUE_CSV), "--account", "cheque", "--ledger", file, "--json"]);
    const parsed = JSON.parse(result.stdout) as { summary: { imported: number }; transaction_ids: string[] };
    assert.equal(parsed.summary.imported, 9);
    assert.equal(parsed.transaction_ids.length, 9);
  });

  /** A cheque statement with the given opening balance and rows; the closing balance is worked out. */
  const chequeStatement = (openRand: number, rows: [date: string, amountRand: number, txType: string, description: string][]) =>
    [
      ",123451111,ACC-NO,0,,,0,0",
      `,0,OPEN,${openRand},OPEN BALANCE,,0,0`,
      ...rows.map(([date, amount, txType, description], i) => `HIST,${date},,${amount},${txType},${description},${100 + i},0`),
      `,0,CLOSE,${rows.reduce((sum, [, amount]) => sum + amount, openRand)},CLOSE BALANCE,,0,0`,
    ].join("\n");
  const SALARY = "PAYSHAP PAYMENT FROM";
  const NOVEMBER = chequeStatement(9000, [["20261102", 1000, SALARY, "Deel Inc payment"]]);
  const DECEMBER = chequeStatement(10000, [["20261201", -200, "IB PAYMENT TO", "SAMURAI CLAREMONT KARATE"]]);
  const JANUARY = chequeStatement(12000, [["20270104", -200, "IB PAYMENT TO", "SAMURAI CLAREMONT KARATE"]]);

  type ImportJson = {
    opening_balance: { cents: number; date: string } | null;
    balance_check: { matches: boolean; explained_by_left_out: boolean; closing: { difference_cents: number } } | null;
  };
  const importJson = async (file: string, text: string, account = "cheque") => {
    const result = await run(["import", await csvFile(text), "--account", account, "--ledger", file, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    return { ...(JSON.parse(result.stdout) as ImportJson), stderr: result.stderr };
  };
  const cheque = async (file: string) => (await loadLedger(file)).accounts.find((account) => account.id === "cheque")!;

  it("takes the opening balance from the first statement and checks the closing balance", async () => {
    const file = await ledgerFile(importLedger());
    const first = await importJson(file, NOVEMBER);
    assert.deepEqual(first.opening_balance, { cents: 900_000, date: "2026-11-02" });
    assert.equal(first.balance_check?.matches, true);
    assert.deepEqual([(await cheque(file)).opening_balance_cents, (await cheque(file)).opening_date], [900_000, "2026-11-02"]);

    // A later statement leaves the opening alone and still matches.
    const second = await importJson(file, DECEMBER);
    assert.equal(second.opening_balance, null);
    assert.equal(second.balance_check?.matches, true);

    const text = await run(["import", await csvFile(DECEMBER), "--account", "cheque", "--ledger", file]);
    assert.match(text.stdout, /Balance matches the statement: R9,800\.00 on 1 Dec 2026/);
  });

  it("explains a gap from rows left out of the import", async () => {
    const result = await importJson(await ledgerFile(importLedger()), CHEQUE_CSV);
    assert.equal(result.balance_check?.explained_by_left_out, true);
    assert.equal(result.balance_check?.closing.difference_cents, 110_400); // the unmatched VODACOM debit order
  });

  it("flags a missing statement", async () => {
    const file = await ledgerFile(importLedger());
    await importJson(file, NOVEMBER);
    const gap = await run(["import", await csvFile(JANUARY), "--account", "cheque", "--ledger", file]);
    assert.equal(gap.code, 0, gap.stderr);
    assert.match(gap.stdout, /already off when the statement starts: R10,000\.00 against R12,000\.00 on 4 Jan 2027/);
  });

  it("keeps a hand-set opening unless you choose to change it", async () => {
    const ledger = importLedger();
    ledger.accounts.find((account) => account.id === "cheque")!.opening_balance_cents = 123_400;
    const file = await ledgerFile(ledger);
    const unattended = await importJson(file, NOVEMBER);
    assert.equal(unattended.opening_balance, null);
    assert.equal((await cheque(file)).opening_balance_cents, 123_400);

    const other = await ledgerFile(ledger);
    const asked = await run(["import", await csvFile(NOVEMBER), "--account", "cheque", "--ledger", other], {
      steps: [
        { expect: /Change cheque's opening balance to R9,000\.00 on 2 Nov 2026\? It is R1,234\.00 on 1 Oct 2026 now/, answer: true },
        { expect: /Save to/, answer: true },
      ],
    });
    assert.equal(asked.code, 0, asked.stderr);
    assert.equal((await cheque(other)).opening_balance_cents, 900_000);
  });

  it("moves the opening back for an older statement in a terminal", async () => {
    const file = await ledgerFile(importLedger());
    await importJson(file, DECEMBER); // opens at R10,000 on 1 Dec
    const older = await run(["import", await csvFile(NOVEMBER), "--account", "cheque", "--ledger", file], {
      steps: [
        { expect: /starts before cheque's opening \(R10,000\.00 on 1 Dec 2026\)\. Move cheque's opening balance to R9,000\.00/, answer: true },
        { expect: /Save to/, answer: true },
      ],
    });
    assert.equal(older.code, 0, older.stderr);
    assert.match(older.stdout, /Balance matches the statement/);
    assert.deepEqual([(await cheque(file)).opening_balance_cents, (await cheque(file)).opening_date], [900_000, "2026-11-02"]);
  });

  it("leaves the opening alone for an older statement without a terminal, and says so", async () => {
    const file = await ledgerFile(importLedger());
    await importJson(file, DECEMBER);
    const older = await importJson(file, NOVEMBER);
    assert.equal(older.opening_balance, null);
    assert.match(older.stderr, /Rows before 1 Dec 2026 don't count toward cheque's balance/);
    assert.equal((await cheque(file)).opening_date, "2026-12-01");
  });

  it("keeps the card's debt in step with its opening balance", async () => {
    const ledger = importLedger();
    ledger.debts.push({
      id: "card",
      name: "Credit card",
      type: "credit_card",
      opening_balance_cents: 0,
      interest_rate_bps: 2075,
      min_payment_cents: 50_000,
      account_id: "credit_card",
    });
    const file = await ledgerFile(ledger);
    const result = await run(["import", await csvFile(CARD_CSV), "--account", "credit_card", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Set debt "Credit card" opening to R1,000\.00 owed/);
    const saved = await loadLedger(file);
    assert.equal(saved.accounts.find((account) => account.id === "credit_card")?.opening_balance_cents, -100_000);
    assert.equal(saved.debts[0]?.opening_balance_cents, 100_000);
  });

  /** The card export with its opening balance overstated by R100. */
  const OVERSTATED_CARD = CARD_CSV.replace(",0,OPEN,-1000.00,", ",0,OPEN,-900.00,");
  const card = async (file: string) => (await loadLedger(file)).accounts.find((account) => account.id === "credit_card")!;

  it("rejects a statement that doesn't balance without a terminal, pointing to --trust-closing", async () => {
    const file = await ledgerFile(importLedger());
    const result = await run(["import", await csvFile(OVERSTATED_CARD), "--account", "credit_card", "--ledger", file]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /gap R100\.00[\s\S]*--trust-closing/);
    assert.equal((await loadLedger(file)).transactions.length, 0);
  });

  it("imports it using the closing balance with --trust-closing", async () => {
    const file = await ledgerFile(importLedger());
    const args = ["import", await csvFile(OVERSTATED_CARD), "--account", "credit_card", "--trust-closing", "--ledger", file];
    const result = await run(args);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /opening taken from the closing balance/);
    assert.match(result.stdout, /Opening balance -R1,000\.00 \(closing balance less every row\); the file says -R900\.00/);
    assert.deepEqual([(await card(file)).opening_balance_cents, (await card(file)).opening_date], [-100_000, "2026-11-02"]);

    const json = JSON.parse((await run([...args, "--json", "--dry-run"])).stdout) as {
      summary: { stated_opening_balance_cents: number; opening_balance_cents: number };
    };
    assert.deepEqual([json.summary.opening_balance_cents, json.summary.stated_opening_balance_cents], [-100_000, -90_000]);
  });

  it("asks in a terminal, and imports nothing if you decline", async () => {
    const file = await ledgerFile(importLedger());
    const statement = await csvFile(OVERSTATED_CARD);
    const declined = await run(["import", statement, "--account", "credit_card", "--ledger", file], {
      steps: [{ expect: /gap R100\.00[\s\S]*Import it using the closing balance\?/, answer: false }],
    });
    assert.equal(declined.code, 1);
    assert.match(declined.stderr, /Import cancelled/);

    const accepted = await run(["import", statement, "--account", "credit_card", "--ledger", file], {
      steps: [
        { expect: /Import it using the closing balance\?/, answer: true },
        { expect: /Kind/, answer: "skip" }, // the Uber Eats refund
        { expect: /Set credit_card's opening balance to -R1,000\.00/, answer: true },
        { expect: /Save to/, answer: true },
      ],
    });
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.equal((await card(file)).opening_balance_cents, -100_000);
  });

  it("checks a later export with an overstated opening against the ledger", async () => {
    const file = await ledgerFile(importLedger());
    await importJson(file, CARD_CSV, "credit_card");
    // A later export from 4 Nov: the true balance then is -R1,319.80, but the file says -R1,200.00.
    const later = CARD_CSV.split("\n")
      .filter((line) => !/HIST,2026110[23]/.test(line))
      .join("\n")
      .replace(",0,OPEN,-1000.00,", ",0,OPEN,-1200.00,");
    const result = await run(["import", await csvFile(later), "--account", "credit_card", "--trust-closing", "--ledger", file, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const { opening_balance, balance_check } = JSON.parse(result.stdout) as {
      opening_balance: unknown;
      balance_check: { opening: { difference_cents: number }; explained_by_left_out: boolean };
    };
    assert.equal(opening_balance, null);
    assert.equal(balance_check.opening.difference_cents, 0);
    assert.equal(balance_check.explained_by_left_out, true); // only the unmatched Uber Eats refund
  });

  it("refuses a statement for another account", async () => {
    const file = await ledgerFile(importLedger());
    const result = await run(["import", await csvFile(CHEQUE_CSV), "--account", "credit_card", "--ledger", file]);
    assert.equal(result.code, 1);
  });

  it("needs a file and an account", async () => {
    const file = await ledgerFile(importLedger());
    assert.equal((await run(["import", "--ledger", file])).code, 2);
    assert.equal((await run(["import", "x.csv", "--ledger", file])).code, 2);
    assert.equal((await run(["import", "x.csv", "--account", "savings_pot", "--ledger", file])).code, 2);
  });
});

describe("reconcile", () => {
  it("shows the rounded amount due, the write-off and the matching payment", async () => {
    const file = await ledgerFile(roundingLedger());
    const result = await run(["reconcile", "2027-01", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /you paid × 42% \(each category rounded down to R1\)/);
    assert.match(result.stdout, /Delta\s+R7,907\.00/);
    assert.match(result.stdout, /Due \(rounded down to R1,000\)\s+R7,000\.00/);
    assert.match(result.stdout, /Written off\s+R907\.00/);
    assert.match(result.stdout, /Your spouse owes you R7,000\.00\./);
    assert.match(result.stdout, /Suggested \(the payments match the amount due\): fiftyeight reconcile 2027-01 --settle --settlement payment/);

    const json = JSON.parse((await run(["reconcile", "2027-01", "--json", "--ledger", file])).stdout);
    assert.deepEqual([json.reconciliation.due_cents, json.reconciliation.written_off_cents, json.suggested_settlement_ids], [700_000, 90_700, ["payment"]]);

    const settled = await run(["reconcile", "2027-01", "--settle", "--settlement", "payment", "--yes", "--ledger", file]);
    assert.equal(settled.code, 0, settled.stderr);
    assert.match(settled.stdout, /R907\.00 written off, settled R7,000\.00, R0\.00 carried into 2027-02/);
  });

  it("prints only the WhatsApp text with --whatsapp", async () => {
    const file = await ledgerFile(roundingLedger());
    const result = await run(["reconcile", "2027-01", "--whatsapp", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "Monthly:\nHome loan: 12,250\nCar: 3,153\nUtilities: 1,587\nInsurance: 1,022\nTOTAL: 18,012\nDIFF: 7,000");
    assert.equal((await run(["reconcile", "2027-01", "--whatsapp", "--json", "--ledger", file])).code, 2);
    assert.equal((await run(["reconcile", "2027-01", "--whatsapp", "--settle", "--ledger", file])).code, 2);
  });

  it("shows the delta and the settlements to choose from", async () => {
    const result = await run(["reconcile", "--ledger", await ledgerFile()]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Reconciliation 2027-01/); // earliest unsettled period
    assert.match(result.stdout, /Your spouse owes you R676\.00/);
    assert.match(result.stdout, /1 {2}2027-01-20 {2}R500\.00/);
  });

  it("settles a period and carries the balance into the next one", async () => {
    const file = await ledgerFile();
    const settled = await run(["reconcile", "2027-01", "--settle", "--settlement", "settlement", "--yes", "--ledger", file]);
    assert.equal(settled.code, 0, settled.stderr);
    assert.match(settled.stdout, /R176\.00 carried into 2027-02/);
    const snapshot = (await loadLedger(file)).reconciliations[0]!;
    assert.equal(snapshot.status, "settled");
    assert.equal(snapshot.carried_forward_cents, 17_600);
    assert.equal(snapshot.finalized_at, new Date(2027, 0, 8, 12).toISOString());

    const next = await run(["reconcile", "2027-02", "--json", "--ledger", file]);
    const { reconciliation } = JSON.parse(next.stdout) as { reconciliation: { brought_forward_cents: number; delta_cents: number } };
    assert.equal(reconciliation.brought_forward_cents, 17_600);
    assert.equal(reconciliation.delta_cents, 17_600);

    const twice = await run(["reconcile", "2027-01", "--settle", "--no-payment", "--yes", "--ledger", file]);
    assert.equal(twice.code, 1);
    assert.match(twice.stderr, /already settled/);
  });

  it("lets you pick settlements in a terminal", async () => {
    const file = await ledgerFile();
    const result = await run(["reconcile", "2027-01", "--settle", "--ledger", file], {
      steps: [
        { expect: /Which payments/, answer: ["settlement"] },
        { expect: /Save to/, answer: true },
      ],
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await loadLedger(file)).reconciliations[0]?.settled_cents, 50_000);
  });

  it("needs explicit settlements without a terminal", async () => {
    const file = await ledgerFile();
    const result = await run(["reconcile", "2027-01", "--settle", "--yes", "--ledger", file]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--no-payment/);
    const settled = await run(["reconcile", "2027-01", "--settle", "--no-payment", "--ledger", file]);
    assert.equal(settled.code, 0);
    assert.equal((await loadLedger(file)).reconciliations[0]?.carried_forward_cents, 67_600);
  });
});

describe("trends", () => {
  it("returns calendar and Mar–Feb years, holdings and unpaired transfers as JSON", async () => {
    const result = await run(["trends", "2027", "--json", "--ledger", await ledgerFile()]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as {
      calendar_year: { years: { year: string }[] };
      mar_feb_year: { years: { year: string; first_period: string }[] };
      holdings: { holdings: { locked: boolean; liquid: boolean }[] };
      unpaired_transfers: { status: string }[];
    };
    assert.deepEqual(parsed.calendar_year.years.map((year) => year.year), ["2027"]);
    assert.deepEqual(parsed.mar_feb_year.years.map((year) => [year.year, year.first_period]), [["2027", "2026-03"]]);
    assert.deepEqual(parsed.holdings.holdings.map((h) => [h.locked, h.liquid]), [[true, false]]);
    assert.deepEqual(parsed.unpaired_transfers.map((group) => group.status), ["awaiting_import", "awaiting_import"]);
  });

  it("renders tables", async () => {
    const result = await run(["trends", "--ledger", await ledgerFile()]);
    for (const text of ["Calendar year 2027", "Mar–Feb year 2027", "External holdings", "Net liquid", "Unpaired transfers"]) {
      assert.ok(result.stdout.includes(text), `missing "${text}"`);
    }
  });

  it("rejects a malformed year", async () => {
    assert.equal((await run(["trends", "27", "--ledger", await ledgerFile()])).code, 2);
  });
});

describe("config", () => {
  it("sets and clears reconciliation rounding, listing open periods whose amount due changes", async () => {
    const file = await ledgerFile();
    const config = (...args: string[]) => run(["config", "reconciliation", ...args, "--yes", "--ledger", file]);
    const set = await config("--round-share", "1", "--round-settlement", "R1,000");
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /2027-01 \(open\): amount due R676\.00 → R0\.00/);
    assert.match(set.stdout, /Round your spouse's part of each category down to R1/);
    assert.match(set.stdout, /Round the amount due \(writing off the rest\) down to R1,000/);
    let settings = (await loadLedger(file)).settings.reconciliation;
    assert.deepEqual([settings.user_part_round_down_cents, settings.settlement_round_down_cents], [100, 100_000]);
    assert.match((await run(["config", "--ledger", file])).stdout, /amount due rounded down to R1,000, the rest written off/);

    assert.equal((await config("--round-settlement", "none")).code, 0);
    settings = (await loadLedger(file)).settings.reconciliation;
    assert.deepEqual([settings.user_part_round_down_cents, settings.settlement_round_down_cents], [100, undefined]);
    assert.equal((await config("--round-share", "0")).code, 2);
    assert.equal((await config("--round-share", "-1")).code, 2);
  });

  it("shows settings", async () => {
    const result = await run(["config", "--ledger", await ledgerFile()]);
    for (const text of ["Accounts", "Pay schedules", "Monthly salary", "Categories", "Categorization rules"]) {
      assert.ok(result.stdout.includes(text), `missing "${text}"`);
    }
  });

  it("adds, moves and removes rules", async () => {
    const file = await ledgerFile();
    const config = (...args: string[]) => run(["config", "rule", ...args, "--ledger", file]);
    assert.equal((await config("add", "--match", "FRESH MART", "--kind", "expense", "--category", "groceries", "--split", "shared")).code, 0);
    assert.equal((await config("add", "--match", "SALARY CO", "--kind", "income", "--category", "salary", "--direction", "in")).code, 0);
    assert.equal((await config("move", "2", "1")).code, 0);
    let rules = (await loadLedger(file)).settings.categorization_rules;
    assert.deepEqual(rules.map((rule) => rule.match), ["SALARY CO", "FRESH MART"]);
    assert.equal((await config("remove", "1")).code, 0);
    rules = (await loadLedger(file)).settings.categorization_rules;
    assert.deepEqual(rules.map((rule) => rule.match), ["FRESH MART"]);
    assert.equal((await config("remove", "5")).code, 2);
  });

  it("refuses a rule the schema forbids", async () => {
    const file = await ledgerFile();
    const result = await run(["config", "rule", "add", "--match", "X", "--kind", "expense", "--ledger", file]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /failed validation/);
  });

  it("edits accounts", async () => {
    const file = await ledgerFile();
    const result = await run(["config", "account", "mm_home", "--suffix", "4444", "--savings", "no", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    const account = (await loadLedger(file)).accounts.find((candidate) => candidate.id === "mm_home")!;
    assert.deepEqual([account.number_suffix, account.counts_toward_savings], ["4444", false]);
    assert.equal((await run(["config", "account", "mm_home", "--suffix", "12", "--ledger", file])).code, 2);
  });

  it("sets an account's opening balance and date, and its linked debt", async () => {
    const file = await ledgerFile();
    const args = ["config", "account", "credit_card", "--opening-balance=-R1,234.50", "--opening-date", "2026-10-15"];
    const result = await run([...args, "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Set credit_card opening balance to -R1,234\.50 on 2026-10-15/);
    const saved = await loadLedger(file);
    const card = saved.accounts.find((account) => account.id === "credit_card")!;
    assert.deepEqual([card.opening_balance_cents, card.opening_date], [-123_450, "2026-10-15"]);
    assert.equal(saved.debts[0]?.opening_balance_cents, 123_450);

    // The date alone keeps the balance.
    await run(["config", "account", "credit_card", "--opening-date", "2026-10-01", "--ledger", file]);
    const moved = (await loadLedger(file)).accounts.find((account) => account.id === "credit_card")!;
    assert.deepEqual([moved.opening_balance_cents, moved.opening_date], [-123_450, "2026-10-01"]);

    assert.match((await run(["config", "--ledger", file])).stdout, /-R1,234\.50 {2}2026-10-01/);
    assert.equal((await run(["config", "account", "cheque", "--opening-balance", "lots", "--ledger", file])).code, 2);
    assert.equal((await run(["config", "account", "cheque", "--opening-date", "1 Oct", "--ledger", file])).code, 2);
    // Without "=", a negative amount reads as an option.
    assert.equal((await run(["config", "account", "cheque", "--opening-balance", "-5", "--ledger", file])).code, 2);
  });

  it("adds a schedule with a month override, and changes overrides", async () => {
    const file = await ledgerFile();
    await run(["config", "schedule", "end", "2", "--until", "2027-06-30", "--ledger", file]);
    const added = await run([
      "config", "schedule", "add", "--source", "New job", "--payday-day", "25",
      "--month-override", "12=18", "--from", "2027-07-01", "--ledger", file,
    ]);
    assert.equal(added.code, 0, added.stderr);
    const schedule = () => loadLedger(file).then((ledger) => ledger.settings.pay_schedules[2]!);
    assert.deepEqual((await schedule()).month_overrides, [{ month: 12, payday_day: 18 }]);
    assert.match((await run(["config", "--ledger", file])).stdout, /New job +25 +2027-07-01 +Dec: 18/);

    const changed = await run(["config", "schedule", "override", "3", "6=20", "--ledger", file]);
    assert.match(changed.stdout, /Pay schedule "New job" pays on day 20 in month 6/);
    await run(["config", "schedule", "override", "3", "12=19", "--ledger", file]);
    assert.deepEqual((await schedule()).month_overrides, [
      { month: 6, payday_day: 20 },
      { month: 12, payday_day: 19 },
    ]);
    await run(["config", "schedule", "override", "3", "6=none", "--ledger", file]);
    await run(["config", "schedule", "override", "3", "12=none", "--ledger", file]);
    assert.equal((await schedule()).month_overrides, undefined);

    for (const bad of ["13=18", "12=32", "Dec=18", "12"]) {
      assert.equal((await run(["config", "schedule", "override", "3", bad, "--ledger", file])).code, 2, bad);
    }
    assert.equal((await run(["config", "schedule", "override", "3", "--ledger", file])).code, 2);
    const noDay = await run([
      "config", "schedule", "add", "--source", "X", "--payday-day", "1", "--month-override", "12=none",
      "--from", "2030-01-01", "--ledger", file,
    ]);
    assert.equal(noDay.code, 2);
  });

  it("lists stored rows a schedule change would move, and keeps their period", async () => {
    const file = await ledgerFile();
    // A December payday on the 28th puts the 24 Dec salary back into 2026-12.
    const result = await run(["config", "schedule", "override", "2", "12=28", "--ledger", file]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /1 stored transaction\(s\) would now fall in a different period/);
    assert.match(result.stdout, /2026-12-24 {2}R60,000\.00 .* 2027-01 → 2026-12/);
    const salary = (await loadLedger(file)).transactions.find((transaction) => transaction.id === "salary")!;
    assert.equal(salary.budget_period, "2027-01");
  });

  it("adds and ends pay schedules, rejecting overlaps", async () => {
    const file = await ledgerFile();
    const overlap = await run(["config", "schedule", "add", "--source", "Bonus", "--payday-day", "15", "--from", "2027-01-01", "--ledger", file]);
    assert.equal(overlap.code, 1);
    assert.match(overlap.stderr, /overlaps/);
    assert.equal((await run(["config", "schedule", "end", "2", "--until", "2027-06-30", "--ledger", file])).code, 0);
    assert.equal(
      (await run(["config", "schedule", "add", "--source", "New job", "--payday-day", "20", "--from", "2027-07-01", "--ledger", file])).code,
      0,
    );
    const schedules = (await loadLedger(file)).settings.pay_schedules;
    assert.deepEqual(schedules.map((schedule) => schedule.source), ["Contractor payouts", "Monthly salary", "New job"]);
  });

  it("sets a budget, copying the previous one", async () => {
    const file = await ledgerFile();
    const result = await run([
      "config", "budget", "2027-02", "--copy-from", "2027-01", "--target", "12000", "--limit", "petrol=1500", "--limit", "parking=none", "--ledger", file,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const budget = (await loadLedger(file)).budget_periods.find((period) => period.id === "2027-02")!;
    assert.equal(budget.savings_target_cents, 1_200_000);
    assert.deepEqual(budget.category_limits, { groceries: 300_000, petrol: 150_000, solo_fixed: 50_000 });
  });

  it("adds categories and holidays", async () => {
    const file = await ledgerFile();
    assert.equal((await run(["config", "category", "add", "diy", "--name", "DIY", "--pillar", "variable", "--ledger", file])).code, 0);
    assert.equal((await run(["config", "holiday", "add", "2027-05-29", "--ledger", file])).code, 0);
    const ledger = await loadLedger(file);
    assert.ok(ledger.categories.some((category) => category.id === "diy"));
    assert.deepEqual(ledger.settings.extra_public_holidays, ["2027-05-29"]);
    assert.equal((await run(["config", "category", "add", "Bad Id", "--name", "x", "--pillar", "fixed", "--ledger", file])).code, 2);
  });
});

describe("process smoke test", () => {
  const exec = promisify(execFile);
  const cli = path.resolve(import.meta.dirname, "../src/cli.ts");

  it("runs as a real process", async () => {
    const { stdout } = await exec(process.execPath, [cli, "--version"]);
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/);
    const file = await ledgerFile();
    const status = await exec(process.execPath, [cli, "status", "2027-01", "--json", "--ledger", file]);
    assert.equal((JSON.parse(status.stdout) as { period_id: string }).period_id, "2027-01");
  });

  it("exits non-zero on errors", async () => {
    await assert.rejects(exec(process.execPath, [cli, "bogus"]), (error: { code?: number }) => error.code === 2);
  });
});
