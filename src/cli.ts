#!/usr/bin/env node
import { readFile } from "node:fs/promises";

const HELP = `Usage: fiftyeight [options]

Personal budgeting, 58/42 spouse reconciliation and Standard Bank CSV imports.

Options:
  -v, --version  Print the version
  -h, --help     Print this help

Commands (status, reconcile, import, add, trends, config) arrive in a later phase.`;

async function readVersion(): Promise<string> {
  const pkg: unknown = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  if (typeof pkg === "object" && pkg !== null && "version" in pkg && typeof pkg.version === "string") {
    return pkg.version;
  }
  throw new Error("package.json has no version");
}

export async function main(args: readonly string[]): Promise<number> {
  const [first] = args;
  if (first === undefined || first === "-h" || first === "--help") {
    console.log(HELP);
    return 0;
  }
  if (first === "-v" || first === "--version") {
    console.log(await readVersion());
    return 0;
  }
  console.error(`fiftyeight: "${first}" is not implemented yet. Run "fiftyeight --help".`);
  return 1;
}

process.exitCode = await main(process.argv.slice(2));
