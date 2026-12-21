// 生成测试夹具:几版假的前端产物、发布签名密钥、各种包(签名的、未签名的、被改过的)、自签证书。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const out = process.argv[2];
const pack = (...a) => execFileSync("node", ["/opt/proto/pack-web.mjs", ...a], { stdio: "inherit" });
mkdirSync(join(out, "release"), { recursive: true });
pack("--gen-key", join(out, "rel.pem"), join(out, "rel.pub"));

function dist(name, version, marker = version) {
  const d = join(out, `web-${name}`);
  mkdirSync(join(d, "assets"), { recursive: true });
  // 文件名带内容 hash,与 vite 的产物同一个约定:不同版本的 chunk 不会同名。
  writeFileSync(join(d, "assets", `index-${marker.replace(/\W/g, "")}.js`), `console.log("navi web ${marker}")\n`);
  writeFileSync(join(d, "index.html"),
    `<!doctype html><title>Navi ${marker}</title><script type="module" src="/assets/index-${marker.replace(/\W/g, "")}.js"></script><body>navi web ${marker}</body>\n`);
  return d;
}
for (const v of ["0.3.11", "0.3.12", "0.3.13"]) dist(v, v);
// 自己构建、却沿用官方版本号 0.3.12:内容不同,指纹自然不同。
dist("0.3.12-custom", "0.3.12", "0.3.12-custom");
dist("dev", "0.3.12-dev.7f3a", "0.3.12-dev.7f3a");

const key = ["--key", join(out, "rel.pem")];
pack(join(out, "web-0.3.11"), "0.3.11", join(out, "navi-web-0.3.11.tar.gz"), ...key);
mkdirSync(join(out, "release", "v0.3.12"), { recursive: true });
pack(join(out, "web-0.3.12"), "0.3.12", join(out, "release", "v0.3.12", "navi-web-0.3.12.tar.gz"), ...key);
// 0.3.13 故意不放进「发布地址」:模拟 Hub 连不上 GitHub,只能管理员 scp 过来离线导入。
pack(join(out, "web-0.3.13"), "0.3.13", join(out, "navi-web-0.3.13.tar.gz"), ...key);
pack(join(out, "web-dev"), "0.3.12-dev.7f3a", join(out, "navi-web-dev.tar.gz"));
pack(join(out, "web-0.3.11"), "0.3.11", join(out, "navi-web-0.3.11-unsigned.tar.gz"));

// 被改过的包:签名是真的,但 index.html 被换了一行。
const t2 = mkdtempSync(join(tmpdir(), "tamper-"));
execFileSync("tar", ["-xzf", join(out, "release", "v0.3.12", "navi-web-0.3.12.tar.gz"), "-C", t2]);
writeFileSync(join(t2, "files", "index.html"), readFileSync(join(t2, "files", "index.html"), "utf8").replace("<body>", "<body><script>steal()</script>"));
execFileSync("tar", ["-czf", join(out, "navi-web-tampered.tar.gz"), "-C", t2, "."]);
rmSync(t2, { recursive: true, force: true });

execFileSync("openssl", [
  "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-days", "30", "-nodes",
  "-subj", "/CN=hub.test", "-addext", "subjectAltName=DNS:hub.test",
  "-keyout", join(out, "hub.key"), "-out", join(out, "hub.crt"),
], { stdio: "ignore" });
console.log("fixtures ready");
