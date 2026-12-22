import { networkInterfaces } from "node:os";

/** 这台机器此刻对外的网卡地址，排好序拼成一串。换了网（换 Wi-Fi、插拔网线、开关 VPN）它就变：轮询比较它就能察觉换网。 */
export const networkSignature = (): string => JSON.stringify(Object.values(networkInterfaces()).flat()
  .filter((nic) => nic && !nic.internal).map((nic) => nic!.address).sort());
