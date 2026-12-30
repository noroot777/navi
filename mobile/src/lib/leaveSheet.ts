// 从表单页（presentation: "formSheet"）去另一页。
//
// 不能直接 replace：表单还在往下收的时候挂上新页，新页第一次排版（安全区还是 0、导航栏只算半截）之后的那次更新会
// 丢，会话就一直盖在标题上，直到别的东西让它重排（iOS 26.5 模拟器，react-native-screens 4.26；键盘、
// LayoutAnimation、replace 还是 push 都逐个排除过）。所以先收表单，收完再开。
// 收完的时刻导航库没给：由 JS 关掉的页面，路由先出状态，它的 transitionEnd 没有人能收到。
import { Platform } from "react-native";
import type { Href, useRouter } from "expo-router";

const SHEET_GONE_MS = 600;

export function leaveSheetFor(router: ReturnType<typeof useRouter>, href: Href, stillWanted: () => boolean): void {
  if (Platform.OS === "web") return router.replace(href);
  router.dismissTo("/");
  setTimeout(() => { if (stillWanted()) router.push(href); }, SHEET_GONE_MS);
}
