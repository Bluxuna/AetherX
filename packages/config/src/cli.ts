/**
 * Usage: node packages/config/dist/cli.js <process>
 * Prints a secret-free readiness report. Exit 0 = ready, 1 = invalid, 2 = usage.
 * Load a private env file with Node, for example: node --env-file=.env ...
 */
import { PROCESS_NAMES, isProcessName, readinessReport } from "./index.js";

const processName = process.argv[2];

if (!isProcessName(processName)) {
  console.error(`Usage: config:check <${PROCESS_NAMES.join("|")}>`);
  process.exitCode = 2;
} else {
  const report = readinessReport(processName, process.env);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ready ? 0 : 1;
}
