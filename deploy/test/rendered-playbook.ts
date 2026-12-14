// The playbook, rendered as Ansible would: its plain vars substituted, each looped task once per
// item, so a test reads paths and unit names whichever var or loop the playbook spells them with.
import { readFileSync } from "node:fs";

const RAW = readFileSync(new URL("../ansible/playbook.yaml", import.meta.url), "utf8");
const VARS_BLOCK = RAW.match(/^ {2}vars:\n([\s\S]*?)^ {2}\w+:/m)![1]!;
const SCALARS = new Map(
  [...VARS_BLOCK.matchAll(/^ {4}(\w+): (\S.*)$/gm)].map((m) => [
    m[1]!,
    m[2]!.replace(/^"(.*)"$/, "$1"),
  ]),
);
export const LISTS = new Map(
  [...VARS_BLOCK.matchAll(/^ {4}(\w+):\n((?: {6}(?:- .*|#.*)\n)+)/gm)].map((m) => [
    m[1]!,
    m[2]!
      .split("\n")
      .filter((l) => /^\s*- /.test(l))
      .map((l) => l.replace(/^\s*- /, "").replace(/^"(.*)"$/, "$1")),
  ]),
);
export const renderVars = (text: string) => {
  let out = text;
  for (let pass = 0; pass < 4; pass++)
    for (const [name, value] of SCALARS) out = out.replaceAll(`{{ ${name} }}`, value);
  return out;
};
const flowDict = (item: string) =>
  Object.fromEntries(
    item
      .replace(/^\{\s*|\s*\}$/g, "")
      .split(/,\s*/)
      .map((kv) => {
        const at = kv.indexOf(":");
        return [
          kv.slice(0, at).trim(),
          kv
            .slice(at + 1)
            .trim()
            .replace(/^"(.*)"$/, "$1"),
        ];
      }),
  ) as Record<string, string>;
const loopItems = (task: string): string[] | undefined => {
  const inline = task.match(/^ {6}loop: \[(.*)\]$/m);
  if (inline) return inline[1]!.split(/,\s*/).map((s) => s.trim().replace(/^"(.*)"$/, "$1"));
  const ref = task.match(/^ {6}loop: "\{\{ (\w+) \}\}"$/m);
  if (ref) return LISTS.get(ref[1]!) ?? [];
  const list = task.match(/^ {6}loop:\n((?: {8}.*(?:\n|$))+)/m);
  if (list)
    return list[1]!
      .split("\n")
      .filter((l) => /^\s*- /.test(l))
      .map((l) =>
        l
          .replace(/^\s*- /, "")
          .trim()
          .replace(/^"(.*)"$/, "$1"),
      );
  return undefined;
};
const withItem = (task: string, item: string) => {
  if (!item.startsWith("{")) return task.replaceAll("{{ item }}", item);
  const dict = flowDict(item);
  return task.replace(/\{\{ item\.(\w+) \}\}/g, (_, k: string) => dict[k] ?? `{{ item.${k} }}`);
};
export const RENDERED: string[] = RAW.split(/\n(?= {4}- name: )/)
  .slice(1)
  .flatMap((task) => {
    const items = loopItems(task);
    return (items ? items.map((i) => withItem(task, i)) : [task]).map(renderVars);
  });
export const PLAYBOOK = RENDERED.join("\n");
export const param = (text: string, key: string) =>
  text.match(new RegExp(`^ {8}${key}: "?([^"\\n]+?)"?$`, "m"))?.[1];
const named = (pattern: RegExp) =>
  RENDERED.filter((t) => pattern.test(t)).map((t) => param(t, "name") ?? "");
export const enabled = () => named(/^ {8}enabled: true$/m);
export const disabled = () => [
  ...named(/^ {8}enabled: false$/m),
  ...[...PLAYBOOK.matchAll(/systemctl disable[^\n]*/g)].flatMap((m) => m[0].split(/\s+/)),
];
export const copied = (srcSuffix: string, dest: string) =>
  RENDERED.some((t) => param(t, "src")?.endsWith(`/${srcSuffix}`) && param(t, "dest") === dest);
export const directory = (path: string) =>
  RENDERED.find((t) => /^ {8}state: directory$/m.test(t) && param(t, "path") === path);
