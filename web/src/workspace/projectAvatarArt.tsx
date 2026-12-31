import { useId } from "react";
import {
  Books, Brain, Camera, Cat, Code, Coffee, Compass, Cube, Database, DeviceMobile, FilmSlate, Flask, Globe, Heart, Key, Leaf,
  Lightning, MagnifyingGlass, MusicNote, NotePencil, Palette, Plug, Robot, Rocket, Scales, Scissors, Shield, Sparkle, Star,
  Table, Terminal, Newspaper, type Icon,
} from "@phosphor-icons/react";
import type { ProjectAvatarIcon, ProjectAvatarPattern } from "@navi/shared/project-avatar";
import { patternDrawing, type PatternShape } from "./projectAvatarRules.ts";

// 项目头像里不是字的那几样：可选的图标、按种子画的四种图案。样机 docs/demos/bot-sidebar/v5。

export const PROJECT_ICON_COMPONENTS: Record<ProjectAvatarIcon, Icon> = {
  Compass, Plug, Cat, Key, Books, DeviceMobile, Newspaper, Flask, Sparkle, Scales, NotePencil, FilmSlate, Cube, MagnifyingGlass,
  Scissors, Table, Rocket, Leaf, Lightning, Code, Globe, Heart, Star, Coffee, Terminal, Brain, Camera, MusicNote, Palette, Robot,
  Database, Shield,
};

function Shape({ shape }: { shape: PatternShape }) {
  if (shape.kind === "polygon") return <polygon points={shape.points.join(" ")} fill={shape.fill} opacity={shape.opacity} />;
  const transform = shape.rotate ? `rotate(${shape.rotate} 17 17)` : undefined;
  if (shape.kind === "ellipse") return <ellipse cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} fill={shape.fill} transform={transform} />;
  return <rect x={shape.x} y={shape.y} width={shape.width} height={shape.height} fill={shape.fill ?? "currentColor"} transform={transform} />;
}

/** 按种子画一张 34×34 的图案，铺满整格（外面那层负责圆角）。 */
export function PatternArt({ pattern, seed }: { pattern: ProjectAvatarPattern; seed: number }) {
  const filterId = useId();
  const { background, blur, shapes } = patternDrawing(pattern, seed);
  const drawn = shapes.map((shape, i) => <Shape key={i} shape={shape} />);
  return (
    <svg viewBox="0 0 34 34" width="100%" height="100%" aria-hidden>
      {blur > 0 && <defs><filter id={filterId} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation={blur} /></filter></defs>}
      {background && <rect width="34" height="34" fill={background} />}
      {blur > 0 ? <g filter={`url(#${filterId})`}>{drawn}</g> : drawn}
    </svg>
  );
}
