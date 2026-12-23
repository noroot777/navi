// 设置读到手没有。读到之前界面上摆的只是本机镜像或出厂值，照着它改就是拿一份不作数的旧值
// 盖掉用户存着的那份；而且那时选了也不会显示出来（settingsSync 的 publish），连点两下只算一下。
import { useSyncExternalStore } from "react";
import { confirmedSettings, onSettingsReady } from "./settingsSync.ts";

const ready = () => confirmedSettings() !== null;

export const useSettingsReady = (): boolean => useSyncExternalStore(onSettingsReady, ready, ready);
