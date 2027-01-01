import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EVAL_CASES, type EvalCaseResult } from "./cases.ts";
import { resolveEvalModelConfig } from "./harness.ts";

function parseArgs(argv: string[]): { filter?: string; outPath: string } {
  let filter: string | undefined;
  let outPath = "/tmp/minai-eval-report.json";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--filter" && argv[i + 1]) {
      filter = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i]!;
    }
  }
  return { filter, outPath };
}

async function main(): Promise<void> {
  const { filter, outPath } = parseArgs(process.argv.slice(2));
  const modelConfig = resolveEvalModelConfig();
  const rulesText = readFileSync(fileURLToPath(new URL("../templates/RULES.md", import.meta.url)), "utf8");
  const rulesHash = createHash("sha256").update(rulesText).digest("hex").slice(0, 12);

  const selected = filter
    ? EVAL_CASES.filter((c) => c.id.includes(filter) || c.category.toLowerCase().includes(filter.toLowerCase()))
    : EVAL_CASES;

  console.log(`Running ${selected.length} minai evals on ${modelConfig.label} (rules ${rulesHash})...\n`);

  const results: EvalCaseResult[] = [];
  for (const c of selected) {
    process.stdout.write(`- ${c.id} ... `);
    const started = Date.now();
    try {
      const res = await c.run(modelConfig);
      results.push(res);
      const hardFails = res.checks.filter((ch) => ch.severity === "hard" && !ch.passed).length;
      const softWarns = res.checks.filter((ch) => ch.severity === "soft" && !ch.passed).length;
      console.log(
        `${res.status.toUpperCase()} (${(res.durationMs / 1000).toFixed(1)}s, tools=${res.toolCalls.length}, cards=${res.cardsOpened}, hardFail=${hardFails}, softWarn=${softWarns})`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({
        id: c.id,
        title: c.title,
        category: c.category,
        status: "infra_error",
        durationMs: Date.now() - started,
        checks: [],
        timeline: [],
        toolCalls: [],
        botReplies: [],
        cardsOpened: 0,
        workspaceSnapshot: {},
        error: message,
      });
      console.log(`INFRA_ERROR (${message})`);
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    model: modelConfig.label,
    rulesHash,
    summary: {
      total: results.length,
      passed: results.filter((r) => r.status === "pass").length,
      failed: results.filter((r) => r.status === "fail").length,
      infraErrors: results.filter((r) => r.status === "infra_error").length,
      totalDurationMs: results.reduce((sum, r) => sum + r.durationMs, 0),
    },
    results,
  };

  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\nDone: ${report.summary.passed}/${report.summary.total} passed. Report written to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
