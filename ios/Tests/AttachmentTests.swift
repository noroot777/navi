import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import NaviCore

/// 当场画一张图写进文件。
private enum Painter {
    static func image(_ width: Int, _ height: Int, clear: Bool = false, noise: Bool = false) -> CGImage {
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        if noise {
            var seed: UInt64 = 7
            let bytes = context.data!.assumingMemoryBound(to: UInt8.self)
            for at in 0..<(width * height * 4) where at % 4 != 3 {
                seed = seed &* 6364136223846793005 &+ 1442695040888963407
                bytes[at] = UInt8(truncatingIfNeeded: seed >> 33)
            }
        }
        // 左上角一块红：转正以后还该在左上角。
        context.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
        context.fill(CGRect(x: 0, y: height * 3 / 4, width: width / 4, height: height / 4))
        if clear { context.clear(CGRect(x: width / 2, y: 0, width: 8, height: 8)) }
        return context.makeImage()!
    }

    static func write(_ image: CGImage, _ type: UTType, _ name: String, _ info: [CFString: Any] = [:], frames: Int = 1) throws -> URL {
        let file = try Picture.folder().appending(path: name)
        let out = try #require(CGImageDestinationCreateWithURL(file as CFURL, type.identifier as CFString, frames, nil))
        for _ in 0..<frames { CGImageDestinationAddImage(out, image, info as CFDictionary) }
        #expect(CGImageDestinationFinalize(out))
        return file
    }
    static var place: [CFString: Any] { [
        kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 31.2, kCGImagePropertyGPSLatitudeRef: "N", kCGImagePropertyGPSLongitude: 121.5, kCGImagePropertyGPSLongitudeRef: "E"],
        kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFModel: "iPhone 99"],
    ] }

    struct Facts { var type: UTType; var width: Int; var height: Int; var info: [CFString: Any]; var corner: [UInt8] }
    static func facts(_ file: URL) throws -> Facts {
        let source = try #require(CGImageSourceCreateWithURL(file as CFURL, nil)), image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        var pixel = [UInt8](repeating: 0, count: 4)
        let context = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.draw(image, in: CGRect(x: -image.width / 16, y: 1 - image.height + image.height / 16, width: image.width, height: image.height))
        return Facts(type: UTType(CGImageSourceGetType(source)! as String)!, width: image.width, height: image.height, info: CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as! [CFString: Any], corner: pixel)
    }
    static func isPrivate(_ facts: Facts) -> Bool {
        facts.info[kCGImagePropertyGPSDictionary] == nil && (facts.info[kCGImagePropertyTIFFDictionary] as? [CFString: Any])?[kCGImagePropertyTIFFModel] == nil
    }
}

struct PictureTests {
    @Test func 苹果格式的照片转成JPEG转正不带地点() throws {
        let sideways = Painter.place.merging([kCGImagePropertyOrientation: 6]) { $1 }
        for photo in [true, false] {
            let ready = try Picture.prepare(try Painter.write(Painter.image(400, 200), .heic, "海边 1.HEIC", sideways), photo: photo)
            #expect(ready.name == "海边 1.jpeg" && ready.mime == "image/jpeg" && ready.image)
            let facts = try Painter.facts(ready.file)
            #expect(facts.type == .jpeg && facts.width == 200 && facts.height == 400 && Painter.isPrivate(facts))
            #expect(facts.info[kCGImagePropertyOrientation] as? Int ?? 1 == 1)
        }
    }

    @Test func 本来就能看的只去掉地点像素不动() throws {
        for (type, name) in [(UTType.jpeg, "a.JPG"), (.png, "a.png")] {
            let file = try Painter.write(Painter.image(300, 200), type, name, Painter.place), before = try Painter.facts(file)
            #expect(before.info[kCGImagePropertyGPSDictionary] != nil, "样本里得真有地点")
            let ready = try Picture.prepare(file, photo: true), after = try Painter.facts(ready.file)
            #expect(ready.name == name && after.type == type && after.width == 300 && after.height == 200 && Painter.isPrivate(after))
        }
        let turned = try Picture.prepare(try Painter.write(Painter.image(300, 200), .jpeg, "a.jpg", [kCGImagePropertyOrientation: 3]), photo: true)
        #expect(try Painter.facts(turned.file).corner[1] > 200, "倒着的转正以后，红的那块不在左上角了")
        let upright = try Picture.prepare(try Painter.write(Painter.image(300, 200), .heic, "a.heic"), photo: true)
        #expect(try Painter.facts(upright.file).corner[1] < 60)
    }

    @Test func 太大的压到收得下() throws {
        let photo = try Painter.write(Painter.image(3000, 2400, noise: true), .png, "噪点.png")
        #expect(Picture.size(photo) > Picture.imageLimit)
        let small = try Picture.prepare(photo, photo: true)
        #expect(small.name == "噪点.jpeg" && Picture.size(small.file) <= Picture.imageLimit)
        let clear = try Picture.prepare(try Painter.write(Painter.image(2400, 2000, clear: true, noise: true), .png, "图标.png"), photo: true)
        let facts = try Painter.facts(clear.file)
        #expect(clear.mime == "image/png" && facts.type == .png && Picture.size(clear.file) <= Picture.imageLimit, "有透明的不变成 JPEG")
        // 长截图：一个像素都不少。
        let long = try Picture.prepare(try Painter.write(Painter.image(1179, 12000), .heic, "长图.heic"), photo: true)
        #expect(try Painter.facts(long.file).height == 12000)
    }

    @Test func 动图原样太大就说() throws {
        let moving = try Painter.write(Painter.image(40, 40), .gif, "动.gif", frames: 3), bytes = try Data(contentsOf: moving)
        let ready = try Picture.prepare(moving, photo: true)
        #expect(try ready.mime == "image/gif" && Data(contentsOf: ready.file) == bytes)
        let big = try Painter.write(Painter.image(2600, 2400, noise: true), .gif, "大.gif")
        #expect(throws: Picture.Refused("「大.gif」超过 5MB，没加上")) { try Picture.prepare(big, photo: true) }
    }

    @Test func 别的文件原样超了先说清() throws {
        func file(_ name: String, _ size: Int) throws -> URL {
            let file = try Picture.folder().appending(path: name)
            try Data(repeating: 0x41, count: size).write(to: file)
            return file
        }
        let pdf = try Picture.prepare(try Picture.take(try file("第九期 说明.pdf", 100), photo: false), photo: false)
        #expect(pdf.name == "第九期 说明.pdf" && pdf.mime == "application/pdf" && !pdf.image)
        #expect(try Picture.prepare(try file("假的.png", 10), photo: false).mime == "application/octet-stream")
        #expect(try Picture.prepare(try file("没后缀", 10), photo: false).mime == "application/octet-stream")
        #expect(throws: Picture.Refused("「录像.mov」超过 20MB，没加上")) { try Picture.take(try file("录像.mov", Picture.fileLimit + 1), photo: false) }
        #expect(throws: Picture.Refused("「空.txt」是空的，没加上")) { try Picture.prepare(try file("空.txt", 0), photo: false) }
        #expect(throws: Picture.Refused.self) { try Picture.take(try Picture.folder(), photo: false) }
        #expect(try Picture.prepare(try Painter.write(Painter.image(20, 20), .tiff, "扫描.tiff"), photo: false).mime == "image/tiff", "特意挑的格式不替人换")
        #expect(try Picture.prepare(try Painter.write(Painter.image(20, 20), .tiff, "扫描.tiff"), photo: true).mime == "image/jpeg")
    }

    @Test func 送上去的那一段拆得回来() throws {
        struct Body: Decodable { var name: String; var dataUrl: String }
        for size in [1, 3 << 18, (3 << 18) + 5] {
            let file = try Picture.folder().appending(path: "x"), body = file.appendingPathExtension("json"), bytes = Data((0..<size).map { UInt8(truncatingIfNeeded: $0 &* 31) })
            try bytes.write(to: file)
            try UploadBody.write(.init(file: file, name: "引号\"和\\.txt", mime: "text/plain", image: false), to: body)
            let sent = try JSONDecoder().decode(Body.self, from: Data(contentsOf: body))
            #expect(sent.name == "引号\"和\\.txt" && sent.dataUrl.hasPrefix("data:text/plain;base64,"))
            #expect(Data(base64Encoded: String(sent.dataUrl.dropFirst("data:text/plain;base64,".count))) == bytes)
        }
    }
}

@MainActor @Suite(.timeLimit(.minutes(1)))
struct TrayTests {
    private nonisolated static let root = "/Users/me/uploads"
    /// 收上传的一端：第几份、叫什么都记下来。
    private actor Shelf {
        var names: [String] = [], failing = false
        func fail(_ on: Bool) { failing = on }
        func take(_ body: URL) throws -> HTTPReply {
            struct Body: Decodable { var name: String }
            if failing { throw URLError(.networkConnectionLost) }
            let name = try JSONDecoder().decode(Body.self, from: Data(contentsOf: body)).name
            names.append(name)
            return HTTPReply(status: 200, data: Data(#"{"path":"\#(TrayTests.root)/abcdefghij\#(names.count + 9)-\#(name)"}"#.utf8))
        }
    }

    private func open(_ more: [String: String] = [:]) async -> (mac: FakeMac, shelf: Shelf, desk: Desk, model: TaskModel) {
        let task = #"{"id":"t","projectId":"p","title":"x","status":"done"}"#
        let mac = FakeMac(["/tasks": "[\(task)]", "/tasks/t": task, "/resource-roots": #"{"uploads":"\#(Self.root)","runs":[]}"#, "POST /tasks/t/reply": #"{"started":true}"#].merging(more) { $1 })
        let shelf = Shelf()
        let desk = Desk(api: API(client: Client(base: "http://mac-\(UUID().uuidString)", transport: { try await mac.answer($0) }, uploading: { _, body, _ in try await shelf.take(body) })))
        let model = TaskModel(id: "t", desk: desk)
        await model.refresh()
        return (mac, shelf, desk, model)
    }
    private func text(_ name: String, size: Int = 10) -> Tray.Pick {
        Tray.Pick(name: name, photo: false) {
            let file = try Picture.folder().appending(path: name)
            try Data(repeating: 0x41, count: size).write(to: file)
            return try Picture.take(file, photo: false)
        }
    }
    private struct Reply: Decodable { var text: String; var attachments: [String]?; var clientKey: String?; var sendAt: String? }
    private func sent(_ mac: FakeMac) async throws -> Reply { try JSONDecoder().decode(Reply.self, from: Data(try #require(await mac.sent["POST /tasks/t/reply"]).utf8)) }

    @Test func 超限的先说别的照传() async throws {
        let (mac, shelf, desk, model) = await open()
        await model.tray.add([text("甲.txt"), text("大.zip", size: Picture.fileLimit + 1), text("乙.txt")], to: desk)?.value
        #expect(await shelf.names == ["甲.txt", "乙.txt"])
        #expect(model.tray.trouble == "「大.zip」超过 20MB，没加上" && model.tray.settled && model.ready, "没写字，光有附件也能发")
        #expect(await model.send() == nil)
        let reply = try await sent(mac)
        #expect(reply.text == "" && reply.attachments == ["\(Self.root)/abcdefghij10-甲.txt", "\(Self.root)/abcdefghij11-乙.txt"])
        #expect(model.tray.isEmpty && model.tray.trouble == nil && model.echo?.said.attachments.count == 2)
    }

    @Test func 没传完不能发断了能单独重试() async throws {
        let (_, shelf, desk, model) = await open()
        model.draft = "看看"
        await shelf.fail(true)
        await model.tray.add([text("甲.txt")], to: desk)?.value
        #expect(!model.ready && model.tray.items[0].failure == "网络不通" && model.tray.trouble == "「甲.txt」没传上：网络不通")
        #expect(await model.send() == nil && model.draft == "看看", "没传完，按了也不发")
        await shelf.fail(false)
        await model.tray.add([text("乙.txt")], to: desk)?.value
        #expect(await shelf.names == ["乙.txt"] && !model.ready)
        await model.tray.retry(model.tray.items[0].id, to: desk)?.value
        #expect(await shelf.names == ["乙.txt", "甲.txt"] && model.ready && model.tray.items.map(\.name) == ["甲.txt", "乙.txt"], "按挑的先后排着")
        model.tray.remove(model.tray.items[0].id)
        #expect(model.tray.items.map(\.name) == ["乙.txt"])
    }

    @Test func 离开再回来还在不串到别的任务() async {
        let (_, _, desk, model) = await open()
        await model.tray.add([text("甲.txt")], to: desk)?.value
        #expect(TaskModel(id: "t", desk: desk).tray.items.count == 1 && TaskModel(id: "u", desk: desk).tray.isEmpty)
        let shelf = NaviCore.Shelf()
        func hub(_ user: String) -> Account { Account(url: "http://hub", credential: "k", viaHub: true, user: user) }
        #expect(shelf.drafts(hub("甲"), "a").tray("reply:t") !== shelf.drafts(hub("甲"), "b").tray("reply:t"), "换一台电脑是另一份")
        #expect(shelf.drafts(hub("甲"), "a").tray("reply:t") !== shelf.drafts(hub("乙"), "a").tray("reply:t"), "换个人也是")
    }

    @Test func 没发成都放回来() async {
        let (mac, _, desk, model) = await open()
        await model.tray.add([text("甲.txt")], to: desk)?.value
        model.draft = "看看"
        await mac.fail("POST /tasks/t/reply", 409)
        #expect(await model.send() == Notice("没发出去", "不行"))
        #expect(model.draft == "看看" && model.tray.paths.count == 1 && model.ready && model.echo == nil)
    }

    @Test func 断在路上的再发不会说两遍() async throws {
        let (mac, _, desk, model) = await open(["/tasks/t/sessions": #"[{"id":"s","role":"single","agentType":"claude","startedAt":"2026-12-30T10:00:00.000Z","endedAt":"2026-12-30T10:05:00.000Z"}]"#])
        await model.tray.add([text("甲.txt")], to: desk)?.value
        model.draft = "看看"
        // 到没到说不准，去看也没看到：都放回来。
        await mac.fail("POST /tasks/t/reply", 502)
        #expect(await model.send()?.title == "没发出去")
        let first = try await sent(mac)
        let key = try #require(first.clientKey)
        #expect(model.draft == "看看" && model.tray.paths == first.attachments)
        // 其实到了，还排着：再按一次不再发。
        await mac.put("/tasks/t/scheduled-messages", #"[{"id":"m","text":"看看","attachments":["x"],"mode":"queued","clientKey":"\#(key)"}]"#)
        await mac.fail("POST /tasks/t/reply", nil)
        await mac.forget()
        #expect(await model.send() == nil)
        #expect(await !mac.seen.contains("POST /tasks/t/reply") && model.draft.isEmpty && model.tray.isEmpty)

        // 晚一点才在会话里看到它：没动过的那份自己收走。
        await mac.put("/tasks/t/scheduled-messages", "[]")
        model.draft = "再看"
        await mac.fail("POST /tasks/t/reply", 504)
        _ = await model.send()
        let again = try #require(try await sent(mac).clientKey)
        #expect(again != key && model.draft == "再看")
        await mac.put("/sessions/s/output", "\u{1e}{\"t\":\"user\",\"text\":\"再看\",\"clientKeys\":[\"\(again)\"]}")
        await model.refresh()
        #expect(model.draft.isEmpty)

        // 真没到：还用原来的凭据补发。
        model.draft = "三看"
        _ = await model.send()
        let third = try await sent(mac).clientKey
        await mac.fail("POST /tasks/t/reply", nil)
        #expect(await model.send() == nil)
        #expect(try await sent(mac).clientKey == third)
    }

    @Test func 查完它才到的不多排一条被取消了的重新说() async throws {
        let (mac, _, _, model) = await open()
        func unsure(_ text: String) async throws -> String {
            model.draft = text
            await mac.fail("POST /tasks/t/reply", 502)
            _ = await model.send()
            await mac.fail("POST /tasks/t/reply", nil)
            return try #require(try await sent(mac).clientKey)
        }
        // 查的时候还没到，再发时电脑认出了凭据：已经发出去的不又列成排着的。
        let key = try await unsure("看看")
        await mac.put("POST /tasks/t/reply", #"{"scheduled":true,"message":{"id":"m","text":"看看","mode":"queued","status":"sent","clientKey":"\#(key)"}}"#)
        await mac.fail("/tasks/t/scheduled-messages", nil)
        #expect(await model.send() == nil)
        #expect(try await sent(mac).clientKey == key && model.pending.isEmpty && model.draft.isEmpty)
        // 到过、又在别处取消了的：这回是重新说一遍，不能当成已经发了。
        let gone = try await unsure("再看")
        await mac.put("POST /tasks/t/reply", #"{"scheduled":true,"message":{"id":"m","text":"再看","mode":"queued","status":"canceled","clientKey":"\#(gone)"}}"#)
        await mac.forget()
        #expect(await model.send() == nil)
        #expect(await mac.seen.count { $0 == "POST /tasks/t/reply" } == 2)
        #expect(try await sent(mac).clientKey != gone)
    }

    @Test func 附件目录头一次没问到连上了就补上() async {
        let said = "\u{1e}{\"t\":\"user\",\"text\":\"看图\\n\\n[用户附带的文件（本地绝对路径，请按需读取）]\\n- \(Self.root)/abcdefghijkl-图.png\"}"
        let (mac, _, desk, model) = await open(["/tasks/t/sessions": #"[{"id":"s","role":"single","agentType":"claude","startedAt":"2026-12-30T10:00:00.000Z","endedAt":"2026-12-30T10:05:00.000Z"}]"#, "/sessions/s/output": said, "/resource-roots": "坏的"])
        #expect(desk.uploads == nil && model.lines.contains { if case .user(let said, _) = $0.content { !said.attachments.isEmpty } else { false } })
        await mac.fail("/resource-roots", 503)
        await model.refresh()
        #expect(desk.uploads == nil)
        await mac.fail("/resource-roots", nil)
        await mac.put("/resource-roots", #"{"uploads":"\#(Self.root)","runs":[]}"#)
        await desk.refresh()
        #expect(desk.uploads == Self.root, "会话一个字没变也补得上")
        await mac.forget()
        await desk.refresh()
        #expect(await !mac.seen.contains("/resource-roots"), "知道了就不再问")
        // 老电脑没有这个接口：问过一次就算。
        let (old, _, plain, page) = await open(["/sessions/s/output": said])
        await old.fail("/resource-roots", 404)
        await plain.learnUploads()
        _ = page
        await old.forget()
        await plain.refresh()
        #expect(await !old.seen.contains("/resource-roots"))
    }

    @Test func 画不出来的图原件照样打得开() async throws {
        let (mac, _, desk, _) = await open()
        await desk.learnUploads()
        await mac.put("/uploads/abcdefghijkl-a.svg", #"<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>"#)
        await mac.put("/uploads/abcdefghijkl-b.png", "不是图")
        for name in ["a.svg", "b.png"] {
            let file = AttachedFile("\(Self.root)/abcdefghijkl-\(name)", uploads: desk.uploads)
            let look = try #require(try await desk.files.look(file, local: nil, desk.api))
            #expect(file.image && look.small == nil && look.original.lastPathComponent == name)
            #expect(desk.files.drawn(file) == nil)
        }
        await mac.fail("/uploads/abcdefghijkl-c.svg", 404)
        let lost = AttachedFile("\(Self.root)/abcdefghijkl-c.svg", uploads: desk.uploads)
        await #expect(throws: AttachmentFiles.Gone.self) { try await desk.files.look(lost, local: nil, desk.api) }
    }

    @Test func 看过的图不带到另一台电脑和另一个人() async throws {
        let file = AttachedFile("\(Self.root)/abcdefghijkl-图.png", uploads: Self.root)
        // 同一个地址、同一个文件名，两个人（或者两台）各连一次。
        func desk(_ answer: HTTPReply) -> Desk { Desk(api: API(client: Client(base: "http://same", transport: { _ in answer }))) }
        let mine = desk(HTTPReply(status: 200, data: try Data(contentsOf: Painter.write(Painter.image(40, 20), .png, "图.png")))), theirs = desk(HTTPReply(status: 200, data: try Data(contentsOf: Painter.write(Painter.image(20, 40), .png, "图.png"))))
        let first = try #require(try await mine.files.look(file, local: nil, mine.api)?.small)
        #expect(first.width > first.height && mine.files.drawn(file) != nil && theirs.files.drawn(file) == nil && theirs.files.held(file) == nil)
        let second = try #require(try await theirs.files.look(file, local: nil, theirs.api)?.small)
        #expect(second.width < second.height, "画的是这边自己的那张")
        let barred = desk(HTTPReply(status: 403, data: Data()))
        await #expect(throws: AttachmentFiles.Gone.self) { try await barred.files.look(file, local: nil, barred.api) }
        // 手上的那份没了，回头去电脑上取。
        #expect(try await mine.files.look(file, local: URL(filePath: "/nowhere/图.png"), mine.api)?.original == mine.files.held(file))
    }

    @Test func 换个地方或换个人再回来没传上的还能接着传() async throws {
        let (mac, server, _, _) = await open(), notes = NaviCore.Shelf()
        // 换连接：旧的那个扔掉，照新账号开一个，草稿都在同一个架子上（AppModel.connect）。
        func connect(_ url: String, _ user: String, uploading: @escaping Uploading) -> Desk {
            let account = Account(url: url, credential: "k", viaHub: false, user: user)
            let api = API(client: Client(base: url, transport: { try await mac.answer($0) }, uploading: uploading))
            return Desk(api: api, drafts: notes.drafts(account, nil))
        }
        for key in ["reply:t", "new-task", "answer:t"] {
            var desk: Desk? = connect("http://a", "甲") { _, _, _ in throw URLError(.networkConnectionLost) }
            await desk!.drafts.tray(key).add([text("甲.txt")], to: desk!)?.value
            let original = try #require(desk!.drafts.tray(key).items[0].file)
            #expect(desk!.drafts.tray(key).items[0].failure == "网络不通")
            for (url, user) in [("http://b", "甲"), ("http://a", "乙")] {
                desk = connect(url, user) { _, body, _ in try await server.take(body) }
                #expect(desk!.drafts.tray(key).isEmpty, "别处看不到这份草稿")
            }
            desk = connect("http://a", "甲") { _, body, _ in try await server.take(body) }
            let tray = desk!.drafts.tray(key)
            #expect(FileManager.default.fileExists(atPath: original.path(percentEncoded: false)))
            await tray.retry(tray.items[0].id, to: desk!)?.value
            #expect(tray.settled && tray.paths.count == 1 && tray.trouble == nil, "\(key)")
        }
        #expect(await server.names == ["甲.txt", "甲.txt", "甲.txt"])
    }

    @Test func 原件跟着草稿走看过的跟着连接走() async throws {
        func there(_ file: URL?) -> Bool { file.map { FileManager.default.fileExists(atPath: $0.path(percentEncoded: false)) } ?? false }
        let (mac, _, desk, model) = await open()
        await model.tray.add([text("甲.txt"), text("乙.txt")], to: desk)?.value
        let files = model.tray.items.map(\.file), sent = AttachedFile(model.tray.paths[1], uploads: desk.uploads)
        #expect(files.allSatisfy(there))
        model.tray.remove(model.tray.items[0].id)
        #expect(!there(files[0]) && there(files[1]))
        await mac.fail("POST /tasks/t/reply", 409)
        _ = await model.send()
        #expect(there(files[1]) && model.ready, "没发成，原件还在")
        await mac.fail("POST /tasks/t/reply", nil)
        #expect(await model.send() == nil)
        #expect(!there(files[1]) && desk.files.held(sent) != nil, "发出去了：原件删掉，看的那份还在")

        // 连接扔掉，看过的跟着删；断开，草稿和原件一起删。
        var other: Desk? = Desk(api: desk.api, drafts: desk.drafts)
        await other!.learnUploads()
        await mac.put("/uploads/abcdefghijkl-b.txt", "字")
        let seen = try await other!.files.get(AttachedFile("\(Self.root)/abcdefghijkl-b.txt", uploads: other!.uploads), desk.api)
        #expect(there(seen))
        other = nil
        #expect(!there(seen))
        let notes = NaviCore.Shelf(), tray = notes.drafts(Account(url: "http://a", credential: "k", viaHub: false), nil).tray("reply:t")
        await tray.add([text("丙.txt")], to: desk)?.value
        let last = tray.items[0].file
        #expect(there(last))
        notes.forgetDrafts()
        #expect(!there(last) && tray.isEmpty)
    }

    @Test func 没加上的不留下拷贝() async throws {
        let (_, _, desk, model) = await open()
        nonisolated(unsafe) var copies: [URL] = []
        func pick(_ name: String, _ fill: @escaping @Sendable (URL) throws -> Void) -> Tray.Pick {
            Tray.Pick(name: name, photo: true) {
                let file = try Picture.put(name, fill)
                await MainActor.run { copies.append(file) }
                return file
            }
        }
        await model.tray.add([pick("空.png") { try Data().write(to: $0) }, pick("太大.bin") { try Data(count: Picture.fileLimit + 1).write(to: $0) }], to: desk)?.value
        #expect(model.tray.isEmpty && copies.count == 2)
        for copy in copies { #expect(!FileManager.default.fileExists(atPath: copy.deletingLastPathComponent().path(percentEncoded: false)), "\(copy.lastPathComponent)") }
    }

    @Test func 撤回来附件排在前面() async {
        let old = "\(Self.root)/zzzzzzzzzzzz-电脑上的图.png"
        let (mac, _, desk, model) = await open(["/tasks/t/scheduled-messages": #"[{"id":"m","text":"","attachments":["\#(old)","/repo/说明.md"],"mode":"timed","sendAt":"2027-01-01T00:00:00.000Z"}]"#])
        await model.tray.add([text("甲.txt")], to: desk)?.value
        await mac.put("/tasks/t/scheduled-messages", "[]")
        #expect(await model.cancel(model.pending[0], keep: true) == nil)
        #expect(model.draft.isEmpty && model.tray.items.map(\.name) == ["电脑上的图.png", "说明.md", "甲.txt"] && model.tray.items.map(\.image) == [true, false, false] && model.ready)
        #expect(await model.send() == nil)
        #expect(try! await sent(mac).attachments?.prefix(2) == [old, "/repo/说明.md"])
    }

    @Test func 答提问和新建任务也带着() async throws {
        let (mac, _, desk, _) = await open()
        let task = try JSONDecoder().decode(TaskItem.self, from: Data(#"{"id":"t","projectId":"p","status":"paused","question":"？","questionOccurrence":"q"}"#.utf8))
        try await _ = desk.api.answer("t", Answer(task, ["好"], attachments: ["/a"]))
        #expect(await mac.sent["POST /tasks/t/answer"]?.contains(#""attachments":["\/a"]"#) == true)
        try await _ = desk.api.answer("t", Answer(task, ["好"]))
        #expect(await mac.sent["POST /tasks/t/answer"]?.contains("attachments") == false)
        await mac.put("POST /tasks", #"{"id":"n","projectId":"p"}"#)
        try await _ = desk.api.createTask(API.NewTask(projectId: "p", title: "x", body: "", attachments: ["/a"], agentType: "claude", useWorktree: false))
        #expect(await mac.sent["POST /tasks"]?.contains(#""attachments":["\/a"]"#) == true)
    }

    @Test func 看过的图不再取没有的不再问() async throws {
        let (mac, shelf, desk, model) = await open()
        await desk.learnUploads()
        await mac.put("/uploads/abcdefghijkl-%E5%9B%BE.png", "图")
        let file = AttachedFile("\(Self.root)/abcdefghijkl-图.png", uploads: desk.uploads), lost = AttachedFile("\(Self.root)/abcdefghijkl-没了.png", uploads: desk.uploads)
        await mac.forget()
        async let one = desk.files.get(file, desk.api)
        async let two = desk.files.get(file, desk.api)
        let (a, b) = try await (one, two)
        #expect(try a == b && String(contentsOf: a, encoding: .utf8) == "图" && a.lastPathComponent == "图.png")
        _ = try await desk.files.get(file, desk.api)
        #expect(await mac.seen.count == 1)
        await mac.fail("/uploads/abcdefghijkl-%E6%B2%A1%E4%BA%86.png", 404)
        for _ in 0..<2 { await #expect(throws: AttachmentFiles.Gone.self) { try await desk.files.get(lost, desk.api) } }
        #expect(await mac.seen.count == 2)
        // 刚从这台手机传上去的，手上就有。
        await model.tray.add([text("甲.txt")], to: desk)?.value
        #expect(await shelf.names.count == 1 && desk.files.held(AttachedFile(model.tray.paths[0], uploads: desk.uploads)) != nil)
    }
}
