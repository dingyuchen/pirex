#!/usr/bin/env node
import { cli } from "../src/cli.mjs";

const code = await cli(process.argv.slice(2));
// Let pending writes flush; stores are closed before `cli` returns.
process.exitCode = code;
setImmediate(() => process.exit(code));
