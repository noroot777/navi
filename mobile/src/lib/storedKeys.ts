// 手机端本机存储里的键（凭证在钥匙串，其余在 AsyncStorage）。项目改过两次名（harness → ash → navi），老版本存下的
// 服务器地址和 key 还挂在旧名上：读的时候新键没有就按顺序找旧键，找到了挪到新键、旧的删掉。
//
// 旧键是兼容值：批量改名时别把它们也换成 navi，不然旧数据就没人认了。
// 注意它管不到的那一种：Expo Go 按 app.json 的 slug 给每个应用分一块存储，slug 从 ash 换成 navi
// 之后，Expo Go 里打开的是另一块地，旧的那块这里读不到 —— 那种情况只能在设置页重填一次。
export const STORED_KEYS = {
  baseURL: { current: "navi.baseURL", legacy: ["ash.baseURL", "harness.baseURL"] },
  apiKey: { current: "navi.apiKey", legacy: ["ash.apiKey"] },
  // 直连本机还是经 Hub（connection.ts）。改名之后才有，没有旧名；没存过 = 直连。
  connection: { current: "navi.connection", legacy: [] },
  // 经 Hub 时上次看的是哪一台电脑（machines.ts 的 parseMachineRecord），连同是哪个 Hub 的一起存。没存过 =
  // 还不分台数的旧版本留下的连接，或者从没选过。
  hubMachine: { current: "navi.hubMachine", legacy: [] },
} as const;

export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/**
 * 读一个键；新键没有时从旧键里取，取到就挪到新键（新键已经有了，旧的直接作废）。
 *
 * 挪和删只是顺手的兼容清理，失败了不能拖住启动：读到的值照样返回，写不进新键时旧键留着（它就是「下次
 * 再挪」的记号），删不掉的旧键下次再删。只有读本身出错才往外抛。
 */
export async function readStoredKey(
  store: KeyValueStore,
  { current, legacy }: { current: string; legacy: readonly string[] },
): Promise<string | null> {
  let value = await store.getItem(current);
  for (const key of legacy) {
    const old = await store.getItem(key);
    if (old === null) continue;
    try {
      if (value === null) {
        value = old;
        await store.setItem(current, old);
      }
      await store.removeItem(key);
    } catch (error) {
      console.warn(`[navi] ${key} → ${current} 这次没挪成，下次启动再挪`, error);
    }
  }
  return value;
}

/**
 * 读凭证：在 `secret`（钥匙串）里。早先它和别的设置一起明文放在 `plain` 里，还在那儿的挪过来、原地删掉；
 * 挪不成时照样返回、原地留着下次再挪。两边是同一处时（网页）就是普通的读。
 */
export async function readSecretKey(
  secret: KeyValueStore,
  plain: KeyValueStore,
  names: { current: string; legacy: readonly string[] },
): Promise<string | null> {
  if (secret === plain) return readStoredKey(plain, names);
  const kept = await secret.getItem(names.current).catch((error) => {
    console.warn("[navi] 钥匙串读不出来，这次当作没存过", error);
    return null;
  });
  const old = await readStoredKey(plain, names);
  if (old === null) return kept;
  try {
    if (kept === null) await secret.setItem(names.current, old);
    await plain.removeItem(names.current);
  } catch (error) {
    console.warn("[navi] 凭证这次没挪进钥匙串，下次启动再挪", error);
  }
  return kept ?? old;
}
