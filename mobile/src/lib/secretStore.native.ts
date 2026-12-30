// 存凭证的地方：系统钥匙串。只留在这台手机上，不跟着备份搬到新手机 —— 凭证是按设备发的，新手机自己配对一次。
import * as SecureStore from "expo-secure-store";
import type { KeyValueStore } from "./storedKeys";

const OPTIONS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const secretStore: KeyValueStore = {
  getItem: (key) => SecureStore.getItemAsync(key, OPTIONS),
  setItem: (key, value) => SecureStore.setItemAsync(key, value, OPTIONS),
  removeItem: (key) => SecureStore.deleteItemAsync(key, OPTIONS),
};
