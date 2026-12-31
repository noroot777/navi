import Foundation

/// 把文件送上去的那一下，边送边报送了几成。测试里换成假的一端。
typealias Uploading = @Sendable (URLRequest, URL, @escaping @Sendable (Double) -> Void) async throws -> HTTPReply

struct Uploaded: Decodable, Sendable {
    /// 在电脑上的位置：回复、答提问、新建任务时报的就是它。
    var path: String
}

/// 那台电脑的附件放在哪个目录。
struct UploadPlace: Decodable, Sendable { var uploads: String }

extension API {
    @concurrent func upload(_ ready: Picture.Ready, progress: @escaping @Sendable (Double) -> Void) async throws -> Uploaded {
        let body = ready.file.deletingLastPathComponent().appending(path: "\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: body) }
        try UploadBody.write(ready, to: body)
        // 断了线别让它转五分钟：一直在送就不算超时。
        var request = try client.request("POST", "/uploads", timeout: 60)
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        let reply = try client.accept(try await client.uploading(request, body, progress))
        do { return try JSONDecoder().decode(Uploaded.self, from: reply) } catch { throw NotNavi() }
    }

    func uploaded(_ name: String) async throws -> Data {
        try await client.data(client.request("GET", "/uploads/\(id(name))"))
    }

    func uploadPlace() async throws -> UploadPlace { try await client.json(client.request("GET", "/resource-roots")) }
}

/// 接口收的是一段写着 base64 的 JSON。一块块写进文件再送，20MB 的东西不在内存里摊开好几份。
enum UploadBody {
    static func write(_ ready: Picture.Ready, to body: URL) throws {
        FileManager.default.createFile(atPath: body.path(percentEncoded: false), contents: nil)
        let from = try FileHandle(forReadingFrom: ready.file), to = try FileHandle(forWritingTo: body)
        defer { try? from.close(); try? to.close() }
        let name = String(decoding: try JSONEncoder().encode(ready.name), as: UTF8.self)
        try to.write(contentsOf: Data("{\"name\":\(name),\"dataUrl\":\"data:\(ready.mime);base64,".utf8))
        // 三个字节一组，每一块都正好编完，接起来就是整份的。
        while try autoreleasepool(invoking: {
            guard let chunk = try from.read(upToCount: 3 << 18), !chunk.isEmpty else { return false }
            try to.write(contentsOf: chunk.base64EncodedData())
            return true
        }) {}
        try to.write(contentsOf: Data("\"}".utf8))
    }
}

final class UploadProgress: NSObject, URLSessionTaskDelegate {
    private let report: @Sendable (Double) -> Void
    init(_ report: @escaping @Sendable (Double) -> Void) { self.report = report }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        if totalBytesExpectedToSend > 0 { report(Double(totalBytesSent) / Double(totalBytesExpectedToSend)) }
    }
}
