#!/usr/bin/env bun
// Build the single-file `pirex` binary with `bun build --compile`.
//
//   bun run build                         this machine's platform: dist/pirex (dist/pirex.exe on Windows)
//   bun run build -- --target linux-x64   one target (repeatable): dist/pirex-linux-x64
//   bun run build:all                     every release target: dist/pirex-<os>-<arch>
//
// The binary embeds Bun, Pirex and its dependencies, and the native libraries of OpenTUI and fff for the target, so it
// needs nothing else installed except Rex and the agent CLIs. It reads no `.env`, `bunfig.toml`, `tsconfig.json` or `package.json`
// from the directory it runs in.
//
// `bun install` only fetches the native packages for the host. For another target, this script downloads them from the
// npm registry, checks them against the integrity hashes in bun.lock, and unpacks them under dist/.native/, without
// touching node_modules.
import fs from "node:fs";
import path from "node:path";
import type { BunPlugin } from "bun";
import solidPlugin from "@opentui/solid/bun-plugin";
import { Effect, fromPromise, Result } from "@/effect.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const DIST = path.join(ROOT, "dist");
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64"] as const;
type Target = (typeof TARGETS)[number];
const HOST = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
/** What npm packages call `target`: Node's name for the platform. */
const npmPlatform = (target: Target): string => target.replace("windows-", "win32-");

function usage(message: string): never {
	console.error(`build: ${message}\nusage: bun scripts/build.ts [--all | --target ${TARGETS.join("|")} ...]`);
	process.exit(2);
}

function parseArgs(argv: readonly string[]): { targets: Target[]; host: boolean } {
	const targets: Target[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--all") targets.push(...TARGETS);
		else if (arg === "--target") {
			const value = argv[++i];
			if (!(TARGETS as readonly string[]).includes(value ?? "")) usage(`unknown target ${JSON.stringify(value ?? "")}`);
			targets.push(value as Target);
		} else usage(`unknown argument ${JSON.stringify(arg)}`);
	}
	if (targets.length) return { targets: [...new Set(targets)], host: false };
	if (!(TARGETS as readonly string[]).includes(HOST))
		usage(`no release target for this machine (${HOST}); pass --target`);
	return { targets: [HOST as Target], host: true };
}

/** The version and integrity hash bun.lock records for `pkg`. */
const lockedPackage = Effect.fn(function* (pkg: string) {
	const lock = yield* fromPromise(() => Bun.file(path.join(ROOT, "bun.lock")).text());
	const escaped = pkg.replace(/[/@-]/g, "\\$&");
	const match = new RegExp(`"${escaped}": \\["${escaped}@([^"]+)", "[^"]*", \\{[^}]*\\}, "(sha512-[^"]+)"\\]`).exec(
		lock,
	);
	if (!match) return yield* Effect.fail(new Error(`${pkg} is not in bun.lock`));
	return { version: match[1]!, integrity: match[2]! };
});

/** A directory holding the native package `pkg`: node_modules when installed, else a verified download. */
const nativePackage = Effect.fn(function* (pkg: string) {
	const { version, integrity } = yield* lockedPackage(pkg);
	const installed = path.join(ROOT, "node_modules", pkg);
	const installedVersion = yield* Effect.result(
		fromPromise(
			async () => ((await Bun.file(path.join(installed, "package.json")).json()) as { version?: string }).version,
		),
	);
	if (Result.getOrUndefined(installedVersion) === version) return installed;

	const archiveName = `${path.basename(pkg)}-${version}`;
	const staged = path.join(DIST, ".native", archiveName);
	if (yield* fromPromise(() => Bun.file(path.join(staged, "package.json")).exists())) return staged;
	const url = `https://registry.npmjs.org/${pkg}/-/${archiveName}.tgz`;
	console.log(`fetching ${pkg}@${version}`);
	const response = yield* fromPromise(signal => fetch(url, { signal }));
	if (!response.ok) return yield* Effect.fail(new Error(`${url}: HTTP ${response.status}`));
	const tarball = new Uint8Array(yield* fromPromise(() => response.arrayBuffer()));
	const digest = `sha512-${new Bun.CryptoHasher("sha512").update(tarball).digest("base64")}`;
	if (digest !== integrity)
		return yield* Effect.fail(
			new Error(`${pkg}@${version}: integrity mismatch (expected ${integrity}, got ${digest})`),
		);
	const archive = `${staged}.tgz`;
	fs.mkdirSync(staged, { recursive: true });
	yield* fromPromise(() => Bun.write(archive, tarball));
	const untar = Bun.spawnSync(["tar", "-xzf", archive, "-C", staged, "--strip-components=1"], { stderr: "inherit" });
	yield* Effect.ignore(fromPromise(() => Bun.file(archive).delete()));
	if (untar.exitCode !== 0) {
		fs.rmSync(staged, { recursive: true, force: true });
		return yield* Effect.fail(new Error(`could not unpack ${pkg}@${version}`));
	}
	return staged;
});

/**
 * Resolve OpenTUI's platform packages for `target`: its own package to `dir`, and the musl variant of a Linux target to
 * a module that explains it is not included (OpenTUI only loads it when OPENTUI_LIBC=musl). Bun drops the branches
 * for other platforms when compiling for `target`.
 */
function opentuiPlugin(target: Target, dir: string): BunPlugin {
	return {
		name: "pirex-opentui-platform",
		setup(build) {
			build.onResolve({ filter: /^@opentui\/core-(darwin|linux|win32)-/ }, args => {
				if (args.path === `@opentui/core-${npmPlatform(target)}`) return { path: path.join(dir, "index.bun.js") };
				return { path: args.path, namespace: "pirex-missing-platform" };
			});
			build.onLoad({ filter: /.*/, namespace: "pirex-missing-platform" }, args => ({
				contents: `throw new Error(${JSON.stringify(`This pirex binary was built for ${target} and does not include ${args.path}`)});`,
				loader: "js",
			}));
		},
	};
}

/** fff's native package for `target`. Bun's Linux targets use glibc, so theirs do too. */
const fffPackageName = (target: Target): string =>
	`@ff-labs/fff-bin-${npmPlatform(target)}${target.startsWith("linux-") ? "-gnu" : ""}`;

/** Resolve the library fff embeds for `target` to its package in `dir`, which may not be in node_modules. */
function fffPlugin(target: Target, dir: string): BunPlugin {
	const pkg = fffPackageName(target);
	return {
		name: "pirex-fff-platform",
		setup(build) {
			build.onResolve({ filter: /^@ff-labs\/fff-bin-/ }, args =>
				args.path.startsWith(`${pkg}/`) ? { path: path.join(dir, args.path.slice(pkg.length + 1)) } : undefined,
			);
		},
	};
}

/**
 * Resolve `@mathlabs/mathra` to its web entry so the compiled single-file binary never runs
 * `fs.readFileSync(__dirname + "/../mathra.wasm")`. Instead, `src/tui/latex.ts` embeds `mathra.wasm` via
 * `import ... with { type: "file" }` and passes the bytes to `mathra.init(bytes)`.
 */
function mathraPlugin(): BunPlugin {
	const webEntry = path.join(ROOT, "node_modules", "@mathlabs", "mathra", "web", "index.js");
	return {
		name: "pirex-mathra-web",
		setup(build) {
			build.onResolve({ filter: /^@mathlabs\/mathra$/ }, () => ({ path: webEntry }));
		},
	};
}

const bunBuildTemps = (): string[] =>
	fs.readdirSync(ROOT).filter(name => name.startsWith(".") && name.endsWith(".bun-build"));

const compile = Effect.fn(function* (target: Target, outfile: string) {
	const opentui = yield* nativePackage(`@opentui/core-${npmPlatform(target)}`);
	const fff = yield* nativePackage(fffPackageName(target));
	const before = new Set(bunBuildTemps());
	const result = yield* fromPromise(() =>
		Bun.build({
			entrypoints: [path.join(ROOT, "bin", "pirex.ts")],
			define: { PIREX_COMPILED: "true", FFF_LIBC: '"gnu"' },
			throw: false,
			compile: {
				target: `bun-${target}`,
				outfile,
				autoloadDotenv: false,
				autoloadBunfig: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
			// Unminified, so stack traces from the binary stay readable without a separate source map.
			plugins: [opentuiPlugin(target, opentui), fffPlugin(target, fff), mathraPlugin(), solidPlugin],
		}),
	).pipe(
		Effect.ensuring(
			Effect.gen(function* () {
				for (const name of bunBuildTemps()) {
					if (!before.has(name)) yield* Effect.ignore(fromPromise(() => Bun.file(path.join(ROOT, name)).delete()));
				}
			}),
		),
	);
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		return yield* Effect.fail(new Error(`build for ${target} failed`));
	}
	const size = Bun.file(outfile).size;
	console.log(`${path.relative(ROOT, outfile)}  ${target}  ${(size / 1024 / 1024).toFixed(1)} MiB`);
});

const { targets, host } = parseArgs(process.argv.slice(2));
fs.mkdirSync(DIST, { recursive: true });
const build = await Effect.runPromise(
	Effect.result(
		Effect.forEach(
			targets,
			target =>
				compile(
					target,
					path.join(DIST, `${host ? "pirex" : `pirex-${target}`}${target.startsWith("windows-") ? ".exe" : ""}`),
				),
			{
				discard: true,
			},
		),
	),
);
if (Result.isFailure(build)) {
	const error = build.failure;
	console.error(`build: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
