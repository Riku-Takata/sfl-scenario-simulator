import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeCliUsage, writeWithClaudeCli } from "../scripts/recap/claude-cli-writer";
import { readPreparedNarratives, type WriteRequest } from "../scripts/recap/writer-state";

const output = {
  matchHeadline: "Aが30-10で勝利", matchSummary: "先鋒戦はAが勝利した。", matchEvidenceIds: ["official"],
  bouts: [{ boutId: "bout-1", summary: "ACQUAが2-1で勝利した。", summaryEvidenceIds: ["official"], keyPoints: [] }],
};

// A stand-in for the Claude Code CLI. `auth status` reports the sign-in state from a
// fixture file; `-p` fails if an API key leaked in or tools were not disabled.
const stub = `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth") { process.stdout.write(fs.readFileSync(process.env.STUB_AUTH_FILE, "utf8")); process.exit(0); }
let input = "";
process.stdin.on("data", (d) => input += d).on("end", () => {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) { console.error("api key leaked"); process.exit(3); }
  const at = (flag) => args[args.indexOf(flag) + 1];
  if (!args.includes("-p") || at("--output-format") !== "json" || at("--tools") !== "" || !args.includes("--strict-mcp-config")) process.exit(4);
  if (!JSON.parse(at("--json-schema")).required.includes("matchSummary")) process.exit(5);
  if (!input.includes("VERIFIED-PROMPT")) process.exit(6);
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "", structured_output: ${JSON.stringify(output)},
    usage: { input_tokens: 50, cache_creation_input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 300 } }));
});`;

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) value === undefined ? delete process.env[key] : process.env[key] = value;
  try { return run(); } finally {
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
}

test("claudeCliUsage counts cache writes and reads as input", () => {
  assert.deepEqual(claudeCliUsage({ input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 7 }),
    { inputTokens: 35, cachedInputTokens: 20, outputTokens: 7 });
  assert.equal(claudeCliUsage(undefined), undefined);
});

test("Claude Code writer needs a subscription sign-in and never passes API keys to the CLI", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sfl-claude-cli-"));
  const root = path.join(dir, "writer");
  fs.mkdirSync(root);
  const cli = path.join(dir, "claude-stub.cjs");
  const authFile = path.join(dir, "auth.json");
  fs.writeFileSync(cli, stub);
  const request: WriteRequest = {
    matchId: "div-f-sec8-m1", sectionId: "div-f-sec8", inputHash: "0123456789abcdef", sourceHash: "source",
    prompt: "VERIFIED-PROMPT", stage: "queued", attempts: 0, updatedAt: new Date().toISOString(),
  };
  try {
    withEnv({ SFL_CLAUDE_PATH: cli, STUB_AUTH_FILE: authFile, ANTHROPIC_API_KEY: "paid-key" }, () => {
      fs.writeFileSync(authFile, JSON.stringify({ loggedIn: false, authMethod: "none" }));
      assert.throws(() => writeWithClaudeCli(request, root), /signed in with a Claude subscription/);
      fs.writeFileSync(authFile, JSON.stringify({ loggedIn: true, authMethod: "api_key" }));
      assert.throws(() => writeWithClaudeCli(request, root), /API-key fallback is disabled/);
      fs.writeFileSync(authFile, JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
      const prepared = writeWithClaudeCli(request, root);
      assert.ok(prepared, fs.readFileSync(path.join(root, request.inputHash, "stderr.log"), "utf8"));
      assert.equal(prepared.model, "claude-cli");
      assert.deepEqual(prepared.output.bouts[0].summaryEvidenceIds, ["official"]);
      assert.deepEqual(prepared.usage, { inputTokens: 1250, cachedInputTokens: 200, outputTokens: 300 });
      // The draft travels to Actions the same way a Codex draft does.
      assert.equal(readPreparedNarratives(Buffer.from(JSON.stringify([prepared])).toString("base64"))[0].model, "claude-cli");
      // A second call reuses the cached result without spending another daily slot.
      const usage = fs.readFileSync(path.join(root, "local-writer-usage.json"), "utf8");
      assert.equal(writeWithClaudeCli(request, root)?.runId, prepared.runId);
      assert.equal(fs.readFileSync(path.join(root, "local-writer-usage.json"), "utf8"), usage);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
