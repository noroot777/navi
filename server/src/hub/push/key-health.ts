// 苹果认不认配着的那把密钥（docs/hub.md 17.2）。每发一条都记一笔：直接发的（dispatcher.ts）和替别的 Hub 转发的（relay/）用的是同一把。
import { PUSH_TOPIC, type PushEnvironment, type PushKeyView } from "@navi/shared/hub-push";
import { explainOutcome, verdictOf, type ApnsOutcome } from "./apns.js";
import { readPushKey, type PushKey } from "./key.js";
import { readState, writeState } from "./store.js";

/** `keyVersion`：说的是哪一把（key.ts `updatedAt`），换了密钥这条自然不算数。 */
type KeyProblem = { keyVersion: string; environment: PushEnvironment; reason: string; text: string };

async function problemOf(keyVersion: string): Promise<KeyProblem | null> {
  const problem = await readState<KeyProblem>("problem");
  return problem?.keyVersion === keyVersion ? problem : null;
}

/** 只在一种环境上不认的那种不算：另一种环境的手机照收。 */
const blocksEveryone = (problem: KeyProblem | null): boolean => problem !== null && problem.reason !== "BadEnvironmentKeyIdInToken";

export const keyRejected = async (key: PushKey): Promise<boolean> => blocksEveryone(await problemOf(key.updatedAt));

export async function noteKeyOutcome(key: PushKey, sent: { environment: PushEnvironment; topic: string }, outcome: ApnsOutcome): Promise<void> {
  if (outcome.kind === "sent") {
    // 在这个环境发成了一条：之前在这个环境上说的不算了。
    const problem = await problemOf(key.updatedAt);
    if (problem && (problem.environment === sent.environment || blocksEveryone(problem))) await writeState("problem", null);
    return;
  }
  if (outcome.kind !== "refused" || verdictOf(outcome) !== "key_rejected") return;
  // 自己编译的应用可以有好几个，密钥管不着其中一个，不算密钥的错。
  if (sent.topic !== PUSH_TOPIC && (outcome.reason === "TopicDisallowed" || outcome.reason === "BadTopic")) return;
  await writeState("problem", { keyVersion: key.updatedAt, environment: sent.environment, reason: outcome.reason, text: explainOutcome(outcome) } satisfies KeyProblem);
}

export async function pushKeyView(): Promise<PushKeyView> {
  const read = readPushKey();
  if (read.kind === "missing") return { configured: false, keyId: null, teamId: null, updatedAt: null, problem: null };
  if (read.kind === "broken") return { configured: true, keyId: null, teamId: null, updatedAt: null, problem: read.error };
  const { keyId, teamId, updatedAt } = read.key;
  return { configured: true, keyId, teamId, updatedAt, problem: (await problemOf(updatedAt))?.text ?? null };
}
