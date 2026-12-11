#!/usr/bin/env node
// Print what the check reads for one flavor, relative to the repository root. The action uses it as the working
// directory of its build steps, so the default paths live in one place only.
// It also validates the mode and the controls inputs, so a bad value fails the job before anything is built.
// Usage: CHECK_PATH=... node target-path.mjs <cloudformation|cdk|terraform>
import { FLAVORS, resolveTargetPath, requestOptions } from "./flavors.mjs";

const key = process.argv[2];
if (!FLAVORS[key]) {
  console.error(`the flavor must be one of ${Object.keys(FLAVORS).join(", ")}`);
  process.exit(2);
}
try {
  requestOptions();
  process.stdout.write(`${resolveTargetPath(key, process.env.CHECK_PATH)}\n`);
} catch (e) {
  console.error(String(e.message));
  process.exit(2);
}
