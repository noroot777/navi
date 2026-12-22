import { createContext, useContext } from "react";
import type { AuthState } from "@navi/shared";

export interface AuthContextValue {
  state: AuthState;
  /**
   * 重新确认身份。**回 false = 这一次没问到**(服务端不可达 / 比前端旧)。
   *
   * 返回值不是装饰:吞掉失败的那一版让首启向导的「进入 navi」在一次 503 之后永久停在
   * 「正在进入…」—— 状态已经有旧的那份,`AuthGate` 的错误屏不出来,子组件也看不见
   * 失败,服务恢复了按钮还是灰的(第 1 轮审查实测)。调用方据此恢复自己的入口。
   */
  refresh: () => Promise<boolean>;
}

// 自用模式的兜底值:`mode: "single"`、没有用户、已被认成机主。这样每个消费点都不必写
// `?.` —— 「有没有多人这回事」用 `mode` 判断,而不是用「context 在不在」。
const SINGLE: AuthContextValue = {
  state: { mode: "single", workplace: "server", needsSetup: false, needsAccessKey: false, user: null, rootDir: null, homeDir: null, needsOnboarding: false, localOnly: false, desktopApp: false },
  refresh: async () => true,
};

export const AuthContext = createContext<AuthContextValue>(SINGLE);

export function useAuth(): AuthContextValue {
  return useContext(AuthContext);
}

/**
 * 经 Hub 打开的吗(docs/hub.md)。这时身份状态是 Hub 答的(多人、「在各自电脑上干活」),而工作台的数据全来自
 * **自己那台本机** —— 它一定是自用的(只有自用的 Navi 能绑 Hub),经 Hub 来的请求在本机就是机主本人。所以
 * 「这台实例是不是多人」「我是不是实例管理员」这类问本机的判据,经 Hub 时按自用答;只有账号这一摊(登录、
 * 「我的账号」「用户」、绑定本机)问的是 Hub,看 `state.user`。
 */
export const isViaHub = (state: AuthState): boolean => state.mode === "multi" && state.workplace === "local";

export function useViaHub(): boolean {
  return isViaHub(useAuth().state);
}

/** 当前这个人是不是(工作台那台)实例的管理员。自用模式恒为 true(那条路人人是管理员),经 Hub 也是(本机的机主)。 */
export function useIsInstanceAdmin(): boolean {
  const { state } = useAuth();
  return state.mode !== "multi" || isViaHub(state) || state.user?.role === "admin";
}

/** 有没有账号这回事:多人模式,或者经 Hub 登录(账号在 Hub 上)。「我的账号」这一节看它。 */
export function useHasAccount(): boolean {
  const { state } = useAuth();
  return state.mode === "multi" && !!state.user;
}

/** 是不是账号那一层的管理员(多人实例的管理员,或 Hub 的管理员)。「用户」这一节看它。 */
export function useIsAccountAdmin(): boolean {
  const { state } = useAuth();
  return state.mode === "multi" && state.user?.role === "admin";
}

/** 本机自用模式(`NAVI_LOCAL_ONLY`)吗。远程配对这些「从别处进来」的入口都看它藏起来。 */
export function useIsLocalOnly(): boolean {
  return useAuth().state.localOnly;
}

/** 模式固定自用吗(本机自用模式,或 Navi.app 起的服务)。转多人、邀请这些入口看它藏起来。 */
export function useIsSingleOnly(): boolean {
  const { state } = useAuth();
  return state.localOnly || state.desktopApp;
}

/** 工作台那台实例处于多人模式吗。界面上一大堆「要不要显示这一块」都问它。经 Hub 时是 false(本机是自用的)。 */
export function useIsMultiUser(): boolean {
  const { state } = useAuth();
  return state.mode === "multi" && !isViaHub(state);
}
