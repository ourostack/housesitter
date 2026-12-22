// ax/check-uses.mts: a card's uses must name doors some Housesitter walker finds.
import "../setup.mjs";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unresolvedUses } from "../../ax/check-uses.mts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("a uses entry naming a door another walker finds resolves; a mistyped one doesn't; host tools and built-in walkers are skipped", async () => {
  assert.deepEqual(await unresolvedUses("test/ax/fixtures/uses/config.json", ROOT), [
    `skill:plug:watch: uses mcp:sitter_statsu, which no walker finds. Fix: name a door that exists, or "host:<tool>" for a host tool.`,
  ]);
});

test("Housesitter's own config resolves every uses entry", async () => {
  assert.deepEqual(await unresolvedUses("ax/census.config.json", ROOT), []);
});
