// 同源端出「不是 navi 自己写的字节」(附件、任务工作区里的文件、项目头像)时一律带的响应头。
//
// 这些字节可能出自 agent 之手(被提示词注入时就是攻击者之手)。SVG 能带 `<script>`,`<img>`
// 里不跑,但用户把地址单独开在标签页里就会 —— 以 navi 的源、带着用户的登录态跑。将来哪张
// MIME 表里多出 `text/html` / `application/xhtml+xml` 也是同一回事。所以不按「哪种危险」挑着
// 防,默认全部钉进 sandbox:文档成了不透明源,脚本不跑,同源的 cookie 与接口一样都碰不到。
// `nosniff` 堵另一头:不在表里的落成 `application/octet-stream`、纯文本是 `text/plain`,
// 不许浏览器把它们嗅探成 HTML。
//
// 例外只有「浏览器拿自带的查看器摊开」的那几类:PDF、音频、视频。顶层打开它们时浏览器
// 自己生成一份查看器文档,再从这个地址把字节取回来 —— 文档 CSP 会把这一下也拦掉:
// `default-src 'none'` 让顶层打开的音视频停在 0:00(审查第 1 轮实测 mp4/wav),Chrome 的
// PDF 查看器在 sandbox 里干脆拒绝渲染(文件查看器的 `<iframe>` 就会变成一张屏蔽页)。这几类
// 带上 `nosniff` 就只会被当成媒体 / PDF,里面没有能以 navi 的源执行的东西(PDF 自己的脚本
// 跑在查看器的独立沙箱里),所以只给 `nosniff`。
export const SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const VIEWER_RENDERED = (essence: string) =>
  essence === "application/pdf" || essence.startsWith("audio/") || essence.startsWith("video/");

export function inertContentHeaders(mime: string): Record<string, string> {
  const headers: Record<string, string> = { "x-content-type-options": "nosniff" };
  if (!VIEWER_RENDERED(mime.split(";")[0].trim().toLowerCase())) headers["content-security-policy"] = SANDBOX_CSP;
  return headers;
}
