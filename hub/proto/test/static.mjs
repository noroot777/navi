// 模拟 GitHub Release 的下载地址:把目录原样发出去。
import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
const [root, port] = process.argv.slice(2);
http.createServer((req, res) => {
  // 每个请求记一行:驱动据此核对 Hub 有没有反复下载同一个包。
  console.log(`${req.method} ${req.url}`);
  const file = join(root, normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end("not found");
  res.writeHead(200, { "content-type": "application/gzip" });
  createReadStream(file).pipe(res);
}).listen(Number(port), () => console.log(`release mirror on ${port}`));
