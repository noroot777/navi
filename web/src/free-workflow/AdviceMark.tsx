import { Compass } from "@phosphor-icons/react";

/** 「这是顾问说的」：会话里它那颗气泡和回复框顶上它摆的选项，打头都是这一个。 */
export function AdviceMark() {
  return <span className="advice-mark"><Compass size={14} weight="fill" aria-hidden="true" />顾问</span>;
}
