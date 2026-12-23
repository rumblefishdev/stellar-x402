// Checks the package as npm would serve it: packs it, lints the tarball (publint, attw), then
// installs it in an empty project, as a developer would, and imports and type-checks each entry
// point there. Needs a build and the npm registry. In this repository a workspace link hides what
// breaks an install: a missing dependency, a file left out, a type that names a private package.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const run = (command, args, cwd = root) =>
  execFileSync(command, args, { cwd, stdio: "inherit", timeout: 300_000 });

const dir = mkdtempSync(join(tmpdir(), "sdk-package-"));
try {
  const tarball = join(dir, "sdk.tgz");
  run("pnpm", ["pack", "--out", tarball]);

  const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n");
  for (const file of ["README.md", "CHANGELOG.md", "LICENSE"])
    if (!files.includes(`package/${file}`)) throw new Error(`the package has no ${file}`);
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8").split("\n");
  // A release candidate is described by its release's entry.
  const version = manifest.version.replace(/-.*$/, "");
  if (!changelog.includes(`## ${version}`)) throw new Error(`CHANGELOG.md has no ${version}`);

  run("pnpm", ["exec", "publint", tarball, "--strict"]);
  // ESM only: `require()` of it is not promised, so attw's CommonJS columns don't count.
  run("pnpm", ["exec", "attw", tarball, "--profile", "esm-only"]);

  const peers = Object.entries(manifest.peerDependencies).map(
    ([name, range]) => `${name}@${range}`,
  );
  // TypeScript, and the Node types `@x402/core`'s own types name, at this repository's versions.
  const types = ["typescript", "@types/node"].map((name) => {
    const file = join(root, "../../node_modules", name, "package.json");
    return `${name}@${JSON.parse(readFileSync(file, "utf8")).version}`;
  });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", tarball, ...peers, ...types], dir);

  const entries = Object.keys(manifest.exports).map((path) => manifest.name + path.slice(1));
  const imports = entries.map((entry, i) => `import * as e${i} from "${entry}";`).join("\n");
  const check = entries
    .map((entry, i) => `if (Object.keys(e${i}).length === 0) throw new Error("${entry} is empty");`)
    .join("\n");
  writeFileSync(join(dir, "use.ts"), `${imports}\n${check}\n`);
  // `skipLibCheck` is off by default, so the package's own types are checked too.
  const options = ["--strict", "--module", "nodenext", "--target", "es2023", "--types", "node"];
  run(join(dir, "node_modules/.bin/tsc"), [...options, "use.ts"], dir);
  run(process.execPath, ["use.js"], dir);
  console.log(`${manifest.name}@${manifest.version}: ${entries.join(", ")} install and import`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
