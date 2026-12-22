import { Alert } from "react-native";
import { StaleConnectionError } from "./freshness";

/** 操作没成，弹窗说原因。发出之后连接换掉了的不弹：那说的是上一台，而且它多半已经收下了，不能报成失败。 */
export function alertFailure(title: string, error: unknown): void {
  if (error instanceof StaleConnectionError) return;
  Alert.alert(title, error instanceof Error ? error.message : String(error));
}
