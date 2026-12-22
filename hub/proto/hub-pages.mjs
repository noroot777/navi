// Hub 自己的几张页面(登录、提示)。正式实现里它们属于 Hub 自己那一版前端;原型用最小 HTML。
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const shell = (title, body, head = "") => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${head}<title>${esc(title)}</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:560px;margin:12vh auto;padding:0 20px;color:#111}
h1{font-size:20px;font-weight:600}code{background:#f3f3f3;padding:2px 5px;border-radius:4px;word-break:break-all}
input,button{font:inherit;padding:8px 10px}button{background:#000;color:#fff;border:0;border-radius:6px}</style>
</head><body>${body}</body></html>`;

/** body 是调用方拼好的可信 HTML:里面凡是来自本机的字段,调用方负责先 esc。 */
export const messagePage = (title, body, { refresh } = {}) =>
  shell(title, `<h1>${esc(title)}</h1><p>${body}</p>`, refresh ? `<meta http-equiv="refresh" content="${Number(refresh)}">` : "");

export const loginPage = () => shell("登录 Navi Hub", `<h1>登录 Navi Hub</h1>
<form id="f"><input id="k" type="password" placeholder="个人密钥" autocomplete="current-password" size="40">
<button>登录</button></form><p id="e"></p>
<script>
document.getElementById("f").onsubmit = async (ev) => {
  ev.preventDefault();
  const r = await fetch("/_hub/login", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: document.getElementById("k").value }) });
  if (r.ok) location.reload(); else document.getElementById("e").textContent = (await r.json()).error;
};
</script>`);
