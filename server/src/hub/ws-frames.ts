// 隧道的两层包装（docs/hub.md 4.1），Hub 和本机连接器共用：
//
//  · WebSocket 退路：最小的 RFC 6455 分帧，把一条已经升级好的 socket 包成「只传二进制载荷」的 Duplex，
//    HTTP/2 直接跑在上面。两头都是自己人，所以只实现用得到的那部分：不分片发送、不做扩展协商、收到的
//    控制帧（ping / close）照协议回应。
//  · Upgrade 通道下本机那头要包的那层普通 Duplex（plainDuplex，原型里踩到的坑 1）。
import { createHash, randomBytes } from "node:crypto";
import { Duplex } from "node:stream";
import type { Socket } from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** 单帧上限。HTTP/2 帧本身不超过 16KB，这里只是挡住畸形长度把内存撑爆。 */
const MAX_FRAME = 16 * 1024 * 1024;

export const acceptKeyFor = (key: string): string => createHash("sha1").update(key + GUID).digest("base64");
export const newClientKey = (): string => randomBytes(16).toString("base64");

function encodeFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const len = payload.length;
  const head = [0x80 | opcode];
  const maskBit = mask ? 0x80 : 0;
  let ext = Buffer.alloc(0);
  if (len < 126) head.push(maskBit | len);
  else if (len < 65536) {
    head.push(maskBit | 126);
    ext = Buffer.alloc(2);
    ext.writeUInt16BE(len);
  } else {
    head.push(maskBit | 127);
    ext = Buffer.alloc(8);
    ext.writeBigUInt64BE(BigInt(len));
  }
  if (!mask) return Buffer.concat([Buffer.from(head), ext, payload]);
  const key = randomBytes(4);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) body[i] = payload[i]! ^ key[i & 3]!;
  return Buffer.concat([Buffer.from(head), ext, key, body]);
}

/**
 * socket 已完成 WebSocket 握手。`mask`：客户端（本机）发出的帧必须加掩码（协议要求，中间代理据此防缓存
 * 投毒），服务端（Hub）发出的不加。
 */
export function wsDuplex(socket: Socket, { mask, head }: { mask: boolean; head?: Buffer }): Duplex {
  let buf: Buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  const duplex = new Duplex({
    write(chunk: Buffer, _enc, cb) {
      if (closed) return cb(new Error("websocket closed"));
      socket.write(encodeFrame(0x2, chunk, mask), cb);
    },
    final(cb) {
      if (!closed) socket.write(encodeFrame(0x8, Buffer.alloc(0), mask));
      socket.end();
      cb();
    },
    read() {
      socket.resume();
    },
    destroy(err, cb) {
      closed = true;
      socket.destroy();
      cb(err);
    },
  });

  const drain = (): void => {
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0]! & 0x0f;
      const masked = (buf[1]! & 0x80) !== 0;
      let len = buf[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) { duplex.destroy(new Error("websocket frame too large")); return; }
        len = Number(big);
        off = 10;
      }
      if (len > MAX_FRAME) { duplex.destroy(new Error("websocket frame too large")); return; }
      const keyLen = masked ? 4 : 0;
      if (buf.length < off + keyLen + len) return;
      let payload = buf.subarray(off + keyLen, off + keyLen + len);
      if (masked) {
        const key = buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < len; i++) payload[i] = payload[i]! ^ key[i & 3]!;
      }
      buf = buf.subarray(off + keyLen + len);
      if (opcode === 0x8) {
        closed = true;
        duplex.push(null);
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeFrame(0xa, payload, mask));
        continue;
      }
      if (opcode === 0xa) continue;
      // 0x0 续帧 / 0x1 文本 / 0x2 二进制：对端只发二进制且不分片，载荷按序拼回字节流即可。
      if (!duplex.push(Buffer.from(payload))) socket.pause();
    }
  };

  socket.on("data", (d: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    drain();
  });
  socket.on("end", () => duplex.push(null));
  socket.on("close", () => duplex.destroy());
  socket.on("error", (e) => duplex.destroy(e));
  if (buf.length) queueMicrotask(drain);
  return duplex;
}

/**
 * Upgrade 通道下本机那头把 socket 原样包一层。不能直接把 TLSSocket 交给 http2 server：它在 TLS 上协商的
 * ALPN 是 http/1.1（那是本机和 nginx 之间那一跳的协议），http2 server 见到就当成「对端不会 h2」当场销毁
 * （Node 的 connectionListener → unknownProtocol）。隧道里跑什么协议是两头自己约定的，与外面那层 TLS 的
 * ALPN 无关。对端发完 FIN 就当场销毁，理由同 Hub 那头（tunnel-registry.ts 的坑 2）。
 */
export function plainDuplex(socket: Socket, head?: Buffer): Duplex {
  const duplex = new Duplex({
    write(chunk: Buffer, _enc, cb) { socket.write(chunk, cb); },
    final(cb) { socket.end(); cb(); },
    read() { socket.resume(); },
    destroy(err, cb) { socket.destroy(); cb(err); },
  });
  if (head?.length) duplex.push(Buffer.from(head));
  socket.on("data", (d: Buffer) => { if (!duplex.push(d)) socket.pause(); });
  socket.on("end", () => { duplex.push(null); socket.destroy(); });
  socket.on("close", () => duplex.destroy());
  socket.on("error", (e) => duplex.destroy(e));
  return duplex;
}
