// 经 Hub 打开时会话里的图（断言在 test-hub-attachments-dom.mjs）。真的 AuthGate 和会话组件，接口由测试打桩。
//   ?machine=<编号>  这个文档是哪一台的。
import "../../src/lib/storageRenameBoot.ts";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/global.css";
import { AuthGate } from "../../src/auth/AuthGate.tsx";
import { AgentTurnBody } from "../../src/components/AgentTurnBody.tsx";
import { MarkdownBody } from "../../src/components/MarkdownBody.tsx";
import { HubNotice } from "../../src/hub/HubNotice.tsx";
import { api } from "../../src/lib/api.ts";
import { MessageAttachments, UploadAttachmentList, type UploadAttachment } from "../../src/task-detail/Attachments.tsx";

// mac 版的数据目录：路径里没有 `data/uploads`，只有本机说得出它是附件。
const ROOT = "/Users/someone/Library/Application Support/dev.navi.mac";

/** 智能体那一回合：图配的是「说那句话时的那份拷贝」，认不认得它是附件要看目录。 */
const TURN = [{
  id: "s1", markdown: "截图：![新的](shot.png)", events: [], attachments: [],
  attachmentSources: [{ source: "shot.png", path: `${ROOT}/uploads/klmnopqrstuv-shot.png` }],
}];

function Conversation() {
  const [uploaded, setUploaded] = useState<UploadAttachment[]>([]);
  return (
    <main style={{ padding: 16 }}>
      <HubNotice />
      <section id="attached"><MessageAttachments paths={[`${ROOT}/uploads/abcdefghijkl-shot.png`]} /></section>
      <section id="written"><MarkdownBody text={`![正文](<${ROOT}/uploads/mnopqrstuvwx-chart.png>)\n\n![证据](<${ROOT}/runs/T1/review/round-1/proof.png>)`} /></section>
      <section id="turn"><AgentTurnBody segments={TURN} running={false} taskId="T1" /></section>
      <section id="composer">
        <button type="button" onClick={() => void api.uploadFile("data:image/png;base64,AAAA", "新图.png").then((one) => setUploaded([one]))}>上传</button>
        <UploadAttachmentList attachments={uploaded} error={null} onRemove={() => setUploaded([])} />
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><AuthGate><Conversation /></AuthGate></StrictMode>);
