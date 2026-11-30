// 问整理模型一次，拿合格的结构化输出：不合格就把哪里不对告诉它、再问一次，还不合格就放弃。
//
// 两种失败分开：输出不合格（`RetroOutputError`）是这一批的事，调用方记账放弃、记日志；
// 模型根本没跑起来（执行器起不来、超时、进程挂了）是环境的事，原样抛出，调用方退避、不记账 ——
// 否则执行器一坏，整个积压会被一口气标成「失败」。
import { extractJson, RetroOutputError } from "./validate.js";
import { retryPrompt } from "./prompts.js";

/** 整理模型：给一段提示词，回一段文字。默认走 CLI 执行器（model.ts），测试换成假的。 */
export type RetroModel = (prompt: string) => Promise<string>;

export async function askJson<T>(model: RetroModel, prompt: string, parse: (raw: unknown) => T): Promise<T> {
  let problem: string | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const text = await model(problem ? retryPrompt(prompt, problem) : prompt);
    try {
      return parse(extractJson(text));
    } catch (error) {
      if (!(error instanceof RetroOutputError)) throw error;
      problem = error.message;
    }
  }
  throw new RetroOutputError(`模型输出两次都不合格：${problem}`);
}
