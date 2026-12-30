// 存凭证的地方。这一份给网页导出版（电脑上的预览）用：浏览器没有钥匙串，照旧放 AsyncStorage。
// 手机上走 secretStore.native.ts。
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { KeyValueStore } from "./storedKeys";

export const secretStore: KeyValueStore = AsyncStorage;
