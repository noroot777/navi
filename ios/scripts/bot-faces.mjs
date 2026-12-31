// 生成 ios/Core/BotFaces.swift：Bot 头像的六张底稿（web/src/bot/avatars，DiceBear Notionists，CC0），按部件拆好。
// 换了底稿后重新跑一遍：node ios/scripts/bot-faces.mjs；忘了跑，node ios/scripts/test-core.mjs 会红。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, source } from "./shared-source.mjs";

const FILE = fileURLToPath(new URL("../Core/BotFaces.swift", import.meta.url));

/** 照电脑上挑脸的次序：换了次序，同一个种子就是另一张。 */
function names() {
  const [, list] = /const ORIGINALS[^=]*= \{ ([^}]*) \}/.exec(readFileSync(join(ROOT, "web/src/bot/botAvatar.ts"), "utf8")) ?? [];
  if (!list) throw new Error("web/src/bot/botAvatar.ts 里找不到那六张底稿的名单");
  return list.split(", ");
}

export const originals = () => names().map((name) => ({ name, svg: readFileSync(join(ROOT, `web/src/bot/avatars/${name[0].toUpperCase()}${name.slice(1)}.svg`), "utf8") }));

export async function render() {
  const { avatarParts } = await source("web/src/bot/avatarCompose.ts");
  const text = (value) => {
    if (/"##|\\##|\n/.test(value)) throw new Error("底稿里有 Swift 原样字符串装不下的写法");
    return `##"${value}"##`;
  };
  const faces = originals().map(({ name, svg }) => {
    const parts = avatarParts(svg);
    let at = 0;
    const gaps = parts.map((part) => { const start = svg.indexOf(part, at), gap = svg.slice(at, start); at = start + part.length; return gap; });
    if (gaps.slice(1).some(Boolean)) throw new Error(`${name} 的部件不是挨着的`);
    return `        Face(name: "${name}", head: ${text(gaps[0])}, parts: [\n${parts.map((part) => `            ${text(part)},`).join("\n")}\n        ], tail: ${text(svg.slice(at))}),`;
  });
  return `// 由 ios/scripts/bot-faces.mjs 从 web/src/bot/avatars（DiceBear Notionists，CC0）生成，下次生成会整份覆盖。

/// Bot 头像的底稿，拆成一个个部件。
enum BotFaces {
    struct Face: Sendable {
        var name: String
        var head: String
        var parts: [String]
        var tail: String
        /// 没拆过的那一整张。
        var whole: String { head + parts.joined() + tail }
    }

    static let all: [Face] = [
${faces.join("\n")}
    ]
}
`;
}

export const upToDate = async () => readFileSync(FILE, "utf8") === (await render());

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(FILE, await render());
