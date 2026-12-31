// 附件块的**读端**。写端是 server/src/util.ts 的 `attachmentsPrompt()`：它把用户挑的
// 文件拼成一段固定格式的纯文本塞进 prompt（agent 只认文本，没有别的通道）。读端要把这段
// 文本从正文里摘回来，才能在界面上重新变成缩略图。
//
// 两端必须逐字对得上，所以读端住在 shared —— server（侧边栏铺开时的「最后一条消息」）和
// web（会话气泡、悬浮全文卡片）用的是同一份，不会各自漂。
const ATTACHMENT_HEADER = /^\s*\[用户附带的文件[^\]]*\]\s*$/;
const ATTACHMENT_PATH = /^\s*-\s+(.+?)\s*$/;

export function parseAttachmentText(text: string): { body: string; paths: string[] } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const body: string[] = [];
  const paths: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!ATTACHMENT_HEADER.test(lines[index] ?? "")) {
      body.push(lines[index] ?? "");
      continue;
    }
    let cursor = index + 1;
    while (cursor < lines.length && !(lines[cursor] ?? "").trim()) cursor += 1;
    const block: string[] = [];
    while (cursor < lines.length) {
      const match = ATTACHMENT_PATH.exec(lines[cursor] ?? "");
      if (!match) break;
      block.push(match[1]!);
      cursor += 1;
    }
    if (!block.length) {
      body.push(lines[index] ?? "");
      continue;
    }
    paths.push(...block);
    index = cursor - 1;
  }
  return { body: body.join("\n").trim(), paths };
}

const IMAGE_EXT = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;

/** 这个路径/URL 指向图片吗（查询串与 #hash 不参与判断）。判定单点，别再另写一份后缀表。 */
export function isImagePath(path: string): boolean {
  return IMAGE_EXT.test(path.split(/[?#]/)[0] ?? "");
}

const normalize = (path: string): string => path.trim().replaceAll("\\", "/").replace(/\/+$/, "");
// 盘符与 UNC 是 Windows 路径，大小写不敏感。
const caseless = (root: string): boolean => /^[A-Za-z]:\//.test(root) || root.startsWith("//");

/** 磁盘路径在这个目录底下的那一段；不在底下是 null。 */
export function pathBelow(path: string, root: string): string | null {
  const target = normalize(path);
  const prefix = `${normalize(root)}/`;
  const hit = caseless(prefix) ? target.toLowerCase().startsWith(prefix.toLowerCase()) : target.startsWith(prefix);
  return hit ? target.slice(prefix.length) : null;
}

// 本实例的附件按真实 uploads 目录认（`GET /resource-roots`）。`data/uploads/` 是改认真实根之前就有
// 的老口径，留着给**别的根**下的历史附件：mac 版导入、仓库搬家都不改写消息里的旧路径，而
// `/api/uploads/:file` 按文件名取，同名文件在本机照样取得到。只认绝对路径：相对路径属于引用
// 它的那份文档（报告里的 `data/uploads/x.png` 是证据目录里那一张）。
const LEGACY_UPLOAD = /^(?:[A-Za-z]:)?(?:\/.*)?\/data\/uploads\/([^/]+)$/;

/**
 * 一份附件给人看的样子。`uploaded` 是拿去问 `/api/uploads/:file` 的文件名，不是附件目录里的就是 null，只能写个名字。
 * 手机端（ios/Core/Attachment.swift）是照着这一份写的，样本对照在 ios/scripts/samples.mjs。
 */
export function attachmentFile(path: string, uploadsRoot: string | null | undefined): { name: string; uploaded: string | null; image: boolean } {
  const normalized = path.trim().replaceAll("\\", "/");
  const name = normalized.split("/").filter(Boolean).pop() ?? normalized;
  const rest = uploadsRoot ? pathBelow(normalized, uploadsRoot) : null;
  const found = rest && !rest.includes("/") ? rest : LEGACY_UPLOAD.exec(normalized)?.[1];
  const uploaded = found && found !== "." && found !== ".." ? found : null;
  return { name: name.replace(/^[A-Za-z0-9_-]{12}-/, "") || name, uploaded, image: !!uploaded && isImagePath(uploaded) };
}
