// 这台设备上装没装某个字体。浏览器不给字体清单（Chrome 有一个，但要弹权限框，别家没有），
// 所以拿它排在通用字体前面量一次宽度：装了就会跟只用通用字体时不一样宽。对三种通用字体各量
// 一次，因为它可能恰好和其中一种同宽（等宽字体之间最常见），不会和三种都同宽。
const SAMPLE = "mmmwwwiiill 0Oo1Il 永和字体";
const GENERIC = ["monospace", "serif", "sans-serif"] as const;

let context: CanvasRenderingContext2D | null = null;

function widthOf(family: string): number {
  context ??= document.createElement("canvas").getContext("2d");
  if (!context) return 0;
  context.font = `72px ${family}`;
  return context.measureText(SAMPLE).width;
}

export function isFontInstalled(name: string): boolean {
  return GENERIC.some((generic) => widthOf(`"${name}", ${generic}`) !== widthOf(generic));
}
