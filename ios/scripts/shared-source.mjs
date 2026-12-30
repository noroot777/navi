// 让 node 直接跑仓库里的 TypeScript 源码：`@navi/shared` 指这份检出自己的 shared/，`@/` 指 mobile/src/。
// 不靠 node_modules，在工作区、验收快照里都一样。
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const shared = join(ROOT, "shared");
const entries = JSON.parse(readFileSync(join(shared, "package.json"), "utf8")).exports;

registerHooks({
  resolve(specifier, context, next) {
    const [, name] = /^@navi\/shared(?:\/(.+))?$/.exec(specifier) ?? [];
    if (specifier === "@navi/shared" || name) {
      const entry = entries[name ? `./${name}` : "."];
      const file = typeof entry === "string" ? entry : entry?.default ?? entry?.import ?? entry?.types;
      return { url: pathToFileURL(join(shared, file)).href, shortCircuit: true };
    }
    if (specifier.startsWith("@/")) return { url: pathToFileURL(join(ROOT, "mobile/src", `${specifier.slice(2)}.ts`)).href, shortCircuit: true };
    return next(specifier, context);
  },
});

export const source = (path) => import(pathToFileURL(join(ROOT, path)).href);
