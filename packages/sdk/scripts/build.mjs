// Bundles the SDK's entry points. `/seller` runs the catalog's own rules from
// `@stellar-x402/bazaar`, which stays private, so its code is built in; every other package stays
// an import, resolved from the SDK's own dependencies. The types come from tsc.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const dist = join(root, "dist");
const IMPORTS_PRIVATE = /(from|import)\s*\(?\s*["']@stellar-x402\/bazaar/;
const { dependencies, peerDependencies } = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);

rmSync(dist, { recursive: true, force: true });
execFileSync("tsc", ["-p", "tsconfig.build.json", "--emitDeclarationOnly"], {
  cwd: root,
  stdio: "inherit",
});
const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: ["src/buyer/index.ts", "src/seller/index.ts", "src/bazaar/index.ts"],
  outbase: "src",
  outdir: "dist",
  bundle: true,
  // One copy of what the entry points share, such as the trustline check.
  splitting: true,
  platform: "neutral",
  target: "es2023",
  format: "esm",
  sourcemap: true,
  external: [...Object.keys({ ...dependencies, ...peerDependencies }), "node:*"],
  metafile: true,
  logLevel: "warning",
});

// A package missing from `dependencies` would be built in unnoticed, and a type that names the
// private package would break every install.
const foreign = Object.keys(metafile.inputs).filter(
  (file) => !/^(src|\.\.\/bazaar\/dist)\//.test(file),
);
if (foreign.length > 0) throw new Error(`built in from another package: ${foreign.join(", ")}`);
const naming = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter(
  (file) =>
    /\.(js|d\.ts)$/.test(file) && IMPORTS_PRIVATE.test(readFileSync(join(dist, file), "utf8")),
);
if (naming.length > 0)
  throw new Error(`@stellar-x402/bazaar is private, but imported in: ${naming.join(", ")}`);
