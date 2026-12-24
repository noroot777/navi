/**
 * 这句话**再送一遍也是同一个结局**：原因当场说给用户，消息了结，不留在待发送里重投。
 *
 * 投递途中抛出来的异常默认只说明「这一次没送成」（连接、工作区、读写库的一时故障），已经收下的话照样
 * 留着重投（pending-dispatch.ts）。只有抛的人确知重投没有意义，才抛这一种 —— 要自己认领，不靠别人猜。
 */
export class Undeliverable extends Error {
  override name = "Undeliverable";
}
