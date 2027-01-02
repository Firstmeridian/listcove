// Exercise the same two decision tests against private copies. Neither
// the checkout nor the bundled app ever imports the mutated modules.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const source = read("../../src/detail-session.ts");
const tests = read("./sequences.test.mjs");
const opened = "if (!accepted) return { ...initialReview, accepted: seen };";
assert.equal(
  source.split(opened).length,
  2,
  "Check the mutation site after changes to observe()",
);
const variants = [
  {
    name: "return-to-origin",
    path: "active → move → move",
    code: source.replace(
      opened,
      `
      if (!accepted) return { ...initialReview, accepted: seen, origin: seen.list };
      if (seen.list === review.origin) return { ...review, accepted: seen, pending: false };`,
    ),
  },
  {
    name: "unrelated-refresh",
    path: "active → notes",
    code: source.replace(
      opened,
      `${opened}
      if (!review.pending) return { ...review, pending: true };`,
    ),
  },
];

const copy = mkdtempSync(join(tmpdir(), "listcove-decision-"));
try {
  mkdirSync(join(copy, "src"));
  mkdirSync(join(copy, "tests/detail"), { recursive: true });
  writeFileSync(join(copy, "package.json"), '{"type":"module"}');
  writeFileSync(join(copy, "tests/detail/sequences.test.mjs"), tests);
  for (const { name, path, code } of [
    ...variants,
    { name: "restored", code: source },
  ]) {
    writeFileSync(join(copy, "src/detail-session.ts"), code);
    const start = performance.now();
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        "--test-name-pattern=^(return-to-origin|unrelated-refresh)$",
        "tests/detail/sequences.test.mjs",
      ],
      { cwd: copy, encoding: "utf8", timeout: 10000 },
    );
    const elapsed = performance.now() - start;
    const diagnostic = stdout + stderr;
    assert.equal(status, path ? 1 : 0, diagnostic);
    assert.match(stdout, /^# tests 2$/m, diagnostic);
    for (const variant of variants) {
      const result = variant.name === name ? "not ok" : "ok";
      assert.match(
        stdout,
        new RegExp(`^${result} [12] - ${variant.name}(?: |$)`, "m"),
        diagnostic,
      );
    }
    if (path) {
      assert.match(stdout, /ERR_ASSERTION/, diagnostic);
      assert.ok(stdout.includes(path), diagnostic);
    }
    console.log(
      `${process.version} ${name}: ${path ? "detected at " + path : "both controls passed"} (${elapsed.toFixed(1)} ms)`,
    );
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
