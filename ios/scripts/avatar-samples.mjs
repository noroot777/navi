// 项目头像和抽屉里的项目列表：拿电脑端的代码现场算答案，Tests/AvatarTests.swift 照着对。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, source } from "./shared-source.mjs";

export async function avatarSamples({ task, ago, NOW }) {
  const shared = await source("shared/src/project-avatar.ts");
  const { patternDrawing, projectTone } = await source("web/src/workspace/projectAvatarRules.ts");

  // —— 认头像：好的、坏的、将来才有的 ——
  const raws = [
    null, 5, "repo", {}, { kind: "repo" }, { kind: "hologram", seed: 1 },
    ...shared.PROJECT_AVATAR_LETTER_LOOKS.map((look, tone) => ({ kind: "letter", look, text: null, tone })), { kind: "letter", look: "tint", text: " 知识 ", tone: 6 }, { kind: "letter", look: "serif", text: "👨‍👩‍👧é" },
    { kind: "letter", look: "tint", text: "三个字", tone: 1 }, { kind: "letter", look: "mono", text: null, tone: 1 }, { kind: "letter", look: "outline", text: "  ", tone: 7 }, { kind: "letter", look: "outline", text: "A", tone: -1 }, { kind: "letter", look: "outline", text: "A", tone: 1.5 },
    ...shared.PROJECT_AVATAR_ICONS.map((icon, i) => ({ kind: "icon", look: shared.PROJECT_AVATAR_ICON_LOOKS[i % 2], icon, tone: i % 8 })), { kind: "icon", look: "tint", icon: "Unicorn", tone: 0 }, { kind: "icon", look: "serif", icon: "Cat", tone: 0 },
    { kind: "emoji", emoji: "📱" }, { kind: "emoji", emoji: " 👨‍👩‍👧 " }, { kind: "emoji", emoji: "📱📝" }, { kind: "emoji", emoji: "" }, { kind: "emoji" },
    ...shared.PROJECT_AVATAR_PATTERNS.map((pattern, i) => ({ kind: "pattern", pattern, seed: [0, 0xffffffff, 3781656134, 7][i] })), { kind: "pattern", pattern: "ring", seed: -1 }, { kind: "pattern", pattern: "ring", seed: 2 ** 32 }, { kind: "pattern", pattern: "waves", seed: 1 },
    { kind: "upload", file: "a b.PNG" }, { kind: "upload", file: "../x.png" }, { kind: "upload", file: 3 },
  ];
  const avatars = raws.map((raw, i) => {
    const avatar = shared.normalizeProjectAvatar(raw), id = `项目${i}-😀`;
    return { raw, id, avatar, tone: projectTone({ id }, avatar) };
  });
  const initials = ["navi", " 知识库", "éa", "👨‍👩‍👧家", "", "   ", "_x", "ßa"].map((text) => ({ text, value: shared.projectInitial(text) }));
  const hashes = ["", "a", "jiocMqeoIcmq", "项目😀"].map((text) => ({ text, value: shared.projectAvatarHash(text) }));

  // —— 图案 ——
  const seeds = [0, 1, 2, 3, 4, 5, 6, 7919, 3781656134, 3265252976, 0x7fffffff, 0x80000000, 0xffffffff];
  const patterns = shared.PROJECT_AVATAR_PATTERNS.flatMap((pattern) => seeds.map((seed) => ({ pattern, seed, drawing: patternDrawing(pattern, seed) })));

  // —— 颜色：从样式表里读，掺色按 CSS 的 oklab 另算一遍 ——
  const css = readFileSync(join(ROOT, "web/src/styles/project-switcher.css"), "utf8"), theme = readFileSync(join(ROOT, "web/src/styles/global.css"), "utf8");
  const read = (text, pattern) => { const [, found] = pattern.exec(text) ?? []; if (!found) throw new Error(`样式表里找不到 ${pattern}`); return found; };
  const share = (text, name) => Number(read(text, new RegExp(`${name}: color-mix\\(in oklab, var\\(--tone\\) (\\d+)%`))) / 100;
  const night = css.slice(css.indexOf('[data-theme="dark"] .workspace-project-avatar'));
  const accents = [...theme.matchAll(/--color-accent: (#[0-9a-f]{6})/g)].map(([, hex]) => hex);
  const mini = Number(read(css.slice(css.indexOf(".workspace-project-avatar--mini:is(")), /var\(--tone\) (\d+)%/)) / 100;
  const looks = [{ dark: false, panel: "#ffffff" }, { dark: true, panel: "#202023" }].flatMap(({ dark, panel }, at) => Array.from({ length: shared.PROJECT_AVATAR_TONE_COUNT }, (_, tone) => {
    const written = read(css, new RegExp(`--tone-${tone} \\{ --tone: ([^;]+);`)), base = written === "var(--accent)" ? accents[at] : written;
    return {
      tone, dark, base: number(base), fill: mix(base, share(dark ? night : css, "--tone-bg"), panel), mini: mix(base, mini, panel),
      ink: dark ? mix(base, share(night, "--tone-ink"), "#ffffff") : number(base),
    };
  }));

  return { avatars, initials, hashes, patterns, looks, ring: share(css, "--ring"), board: await board({ task, ago, NOW }) };
}

// —— 哪些项目有事、哪些收起来 ——
async function board({ task, ago, NOW }) {
  const { indexWorkers, spreadBucket, workersFrom } = await source("web/src/lib/taskAttention.ts");
  const { quietProjects } = await source("web/src/workspace/railModel.ts");
  const { isListedTopLevel } = await source("shared/src/task-order.ts");
  const day = 24, tasks = [];
  const project = (id, created, ...rows) => { tasks.push(...rows.map((row) => task({ projectId: id, updatedAt: ago(1), ...row }))); return { id, name: id, createdAt: ago(created) }; };
  const team = (id, lead, crew) => [{ id, mode: "team", ...lead }, ...crew.map((more) => ({ parentId: id, ...more }))];
  const old = { updatedAt: ago(20 * day) };
  const projects = [
    project("空的-新", day), project("空的-旧", 15 * day), project("刚好十四天", 14 * day), project("旧的-归档了的刚动过", 90 * day, { archived: true, question: "？" }), project("旧的-执行者刚动过", 90 * day, { ...old, id: "lead0", mode: "team", status: "idle", stage: "accepted" }, { parentId: "lead0", stage: "accepted" }),
    project("旧的-攒着没验收", 90 * day, old, old, { ...old, stage: "accepted" }),
    project("在跑", 90 * day, { status: "running" }, { status: "running", stage: "accepted" }), project("只在排队", 90 * day, { status: "queued" }), project("等审核", 90 * day, { status: "awaiting_review" }, { status: "queued" }),
    project("各种等你", 90 * day, { status: "failed" }, { question: "？", status: "paused" }, { disputeOpen: true, status: "paused" }, { stage: "verify_failed", status: "running" }, { status: "done" }, { stage: "awaiting_acceptance", status: "paused" }),
    project("都不算", 90 * day, { status: "canceled" }, { status: "paused" }, { status: "backlog" }, { status: "paused", monitorRunning: true }, { stage: "merged" }, { handoff: { direction: "out", pending: false } }, { status: "failed", archived: true }),
    project("接力还没送到", 90 * day, { handoff: { direction: "out", pending: true } }),
    project("团队", 90 * day, ...team("lead1", { status: "idle" }, [{ status: "running" }]), ...team("lead2", { status: "idle" }, [{ status: "paused", question: "？" }]), ...team("lead3", { status: "idle" }, [{ status: "done" }]), ...team("lead4", { status: "running" }, [{ status: "paused", question: "？" }]), ...team("lead5", { status: "backlog" }, [])),
  ];
  const workers = indexWorkers(tasks), quiet = quietProjects(projects, tasks, NOW);
  return {
    now: new Date(NOW).toISOString(), projects, tasks, quiet: projects.map(({ id }) => id).filter((id) => quiet.has(id)),
    counts: projects.map(({ id }) => {
      const buckets = tasks.filter((item) => item.projectId === id && isListedTopLevel({ parentId: null, ...item })).map((item) => spreadBucket(item, workersFrom(workers, item.id)));
      return { id, waiting: buckets.filter((bucket) => bucket === "todo").length, moving: buckets.includes("run") };
    }),
  };
}

const number = (hex) => Number.parseInt(hex.slice(1), 16);

/** CSS Color 4 的 sRGB → OKLab（先过 XYZ），跟 Swift 那边直接用合并好的矩阵不是同一份算式。 */
function mix(a, share, b) {
  const times = (rows, v) => rows.map((row) => row.reduce((sum, k, i) => sum + k * v[i], 0));
  const bytes = (hex) => [16, 8, 0].map((shift) => ((number(hex) >> shift) & 255) / 255);
  const toXYZ = [[0.41239079926595934, 0.357584339383878, 0.1804807884018343], [0.21263900587151027, 0.715168678767756, 0.07219231536073371], [0.01933081871559182, 0.11919477979462598, 0.9505321522496607]];
  const fromXYZ = [[3.2409699419045226, -1.537383177570094, -0.4986107602930034], [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559], [0.05563007969699366, -0.20397695888897652, 1.0569715142428786]];
  const toLMS = [[0.819022437996703, 0.3619062600528904, -0.1288737815209879], [0.0329836539323885, 0.9292868615863434, 0.0361446663506424], [0.0481771893596242, 0.2642395317527308, 0.6335478284694309]];
  const fromLMS = [[1.2268798758459243, -0.5578149944602171, 0.2813910456659647], [-0.0405757452148008, 1.112286803280317, -0.0717110580655164], [-0.0763729366746601, -0.4214933324022432, 1.5869240198367816]];
  const toLab = [[0.210454268309314, 0.7936177747023054, -0.0040720430116193], [1.9779985324311684, -2.4285922420485799, 0.450593709617411], [0.0259040424655478, 0.7827717124575296, -0.8086757549230774]];
  const fromLab = [[1, 0.3963377773761749, 0.2158037573099136], [1, -0.1055613458156586, -0.0638541728258133], [1, -0.0894841775298119, -1.2914855480194092]];
  const lab = (hex) => times(toLab, times(toLMS, times(toXYZ, bytes(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)))).map(Math.cbrt));
  const [one, two] = [lab(a), lab(b)];
  const linear = times(fromXYZ, times(fromLMS, times(fromLab, one.map((v, i) => v * share + two[i] * (1 - share))).map((v) => v ** 3)));
  return linear.map((c) => Math.round(255 * Math.min(1, Math.max(0, c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)))).reduce((sum, c) => sum * 256 + c, 0);
}
