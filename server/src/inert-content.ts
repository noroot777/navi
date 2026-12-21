// 同源端出「不是 navi 自己写的字节」(附件、任务工作区里的文件、项目头像)时一律带的响应头。
//
// 这些字节可能出自 agent 之手(被提示词注入时就是攻击者之手)。SVG 能带 `<script>`,`<img>`
// 里不跑,但用户把地址单独开在标签页里就会 —— 以 navi 的源、带着用户的登录态跑。将来哪张
// MIME 表里多出 `text/html` / `application/xhtml+xml` 也是同一回事。所以不按类型挑着防,
// 全部钉进 sandbox:文档成了不透明源,脚本不跑,同源的 cookie 与接口一样都碰不到。
// `nosniff` 堵另一头:不在表里的落成 `application/octet-stream`、纯文本是 `text/plain`,
// 不许浏览器把它们嗅探成 HTML。
//
// 唯一的例外是 PDF:Chrome 的 PDF 查看器在 sandbox 文档里直接拒绝渲染(文件查看器的
// `<iframe>` 就会变成一张「已屏蔽」页)。PDF 自己的脚本跑在查看器的独立沙箱里,摸不到
// navi 的源,所以只给它 `nosniff`。
export const SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export function inertContentHeaders(mime: string): Record<string, string> {
  const headers: Record<string, string> = { "x-content-type-options": "nosniff" };
  if (mime.split(";")[0].trim().toLowerCase() !== "application/pdf") headers["content-security-policy"] = SANDBOX_CSP;
  return headers;
}
