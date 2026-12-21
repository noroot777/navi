// 隧道的 WebSocket 退路:最小的 RFC 6455 分帧,把一条已经升级好的 socket 包成「只传二进制
// 载荷」的 Duplex,让 HTTP/2 直接跑在上面。两头都是自己人,所以只实现用得到的那部分:
// 不分片发送、不做扩展协商、收到的控制帧(ping/close)照协议回应。
import { Duplex } from "node:stream";
import { createHash, randomBytes } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** 单帧上限。HTTP/2 帧本身不超过 16KB,这里只是挡住畸形长度把内存撑爆。 */
const MAX_FRAME = 16 * 1024 * 1024;

export const acceptKeyFor = (key) => createHash("sha1").update(key + GUID).digest("base64");
export const newClientKey = () => randomBytes(16).toString("base64");

function encodeFrame(opcode, payload, mask) {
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
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ key[i & 3];
  return Buffer.concat([Buffer.from(head), ext, key, body]);
}

/**
 * socket 已完成握手。`mask`:客户端发出的帧必须加掩码(协议要求,中间代理据此防缓存投毒),
 * 服务端发出的不加。
 */
export function wsDuplex(socket, { mask, head }) {
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  const duplex = new Duplex({
    write(chunk, _enc, cb) {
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

  const drain = () => {
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) return duplex.destroy(new Error("websocket frame too large"));
        len = Number(big);
        off = 10;
      }
      if (len > MAX_FRAME) return duplex.destroy(new Error("websocket frame too large"));
      const keyLen = masked ? 4 : 0;
      if (buf.length < off + keyLen + len) return;
      let payload = buf.subarray(off + keyLen, off + keyLen + len);
      if (masked) {
        const key = buf.subarray(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < len; i++) payload[i] ^= key[i & 3];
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
      // 0x0 续帧 / 0x1 文本 / 0x2 二进制:对端只发二进制且不分片,载荷按序拼回字节流即可。
      if (!duplex.push(Buffer.from(payload))) socket.pause();
    }
  };

  socket.on("data", (d) => {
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
 * 升级通道下把 socket 原样包一层。不能直接把 TLSSocket 交给 http2 server:它在 TLS 上协商的
 * ALPN 是 http/1.1(那是本机和 nginx 之间那一跳的协议),http2 server 见到就当成「对端不会 h2」
 * 当场销毁(Node 的 connectionListener → unknownProtocol)。隧道里跑什么协议是两头自己约定的,
 * 与外面那层 TLS 的 ALPN 无关。
 */
export function plainDuplex(socket, head) {
  const duplex = new Duplex({
    write(chunk, _enc, cb) { socket.write(chunk, cb); },
    final(cb) { socket.end(); cb(); },
    read() { socket.resume(); },
    destroy(err, cb) { socket.destroy(); cb(err); },
  });
  if (head?.length) duplex.push(Buffer.from(head));
  socket.on("data", (d) => { if (!duplex.push(d)) socket.pause(); });
  socket.on("end", () => { duplex.push(null); socket.destroy(); });
  socket.on("close", () => duplex.destroy());
  socket.on("error", (e) => duplex.destroy(e));
  return duplex;
}
