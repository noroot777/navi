// 这份服务是不是经 `navi serve` 起的 —— Linux 服务器版（docs/hub.md 10.1）的唯一入口。桌面版、源码
// 检出、scripts/restart.mjs 都直接起 dist/index.js，不经过 cli.ts，所以这一位恒为 false。
//
// 它只管「首次设置要不要凭设置令牌」（auth/setup-token.ts）和「丢了管理员密钥该敲哪条命令」这两件
// 跟安装形态有关的事。是不是 Hub 看的是库里的 workplace（auth/mode.ts），不看这里。
let serverEdition = false;

/** cli.ts 在加载服务本体之前调。 */
export function markServerEdition(): void {
  serverEdition = true;
}

export const isServerEdition = (): boolean => serverEdition;
