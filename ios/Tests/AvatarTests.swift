import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import NaviCore

/// 答案由 ios/scripts/avatar-samples.mjs 拿电脑端的代码现场算出来。
struct AvatarRules: Decodable {
    /// 电脑那边规整过的样子，逐字段比。
    struct Settled: Decodable, Equatable {
        var kind: String
        var look: String?, text: String?, icon: String?, emoji: String?, pattern: String?, file: String?
        var tone: Int?
        var seed: UInt32?

        init(_ avatar: ProjectAvatar) {
            switch avatar {
            case .repo: kind = "repo"
            case .letter(let look, let text, let tone): kind = "letter"; self.look = look.rawValue; self.text = text; self.tone = tone
            case .icon(let look, let name, let tone): kind = "icon"; self.look = look.rawValue; icon = name; self.tone = tone
            case .emoji(let emoji): kind = "emoji"; self.emoji = emoji
            case .pattern(let pattern, let seed): kind = "pattern"; self.pattern = pattern.rawValue; self.seed = seed
            case .upload(let file): kind = "upload"; self.file = file
            }
        }
    }
    struct Avatar: Decodable { var raw: ProjectAvatar?; var id: String; var avatar: Settled; var tone: Int }
    struct Text: Decodable { var text: String; var value: String }
    struct Hash: Decodable { var text: String; var value: UInt32 }
    struct Look: Decodable { var tone: Int; var dark: Bool; var base: UInt32; var fill: UInt32; var ink: UInt32; var mini: UInt32 }
    struct Pattern: Decodable {
        struct Shape: Decodable {
            var kind: String
            var x: Double?, y: Double?, width: Double?, height: Double?, cx: Double?, cy: Double?, rx: Double?, ry: Double?, rotate: Double?, opacity: Double?
            var points: [[Double]]?
            var fill: String?
        }
        struct Drawing: Decodable { var background: String?; var blur: Double; var shapes: [Shape] }
        var pattern: ProjectAvatar.Pattern
        var seed: UInt32
        var drawing: Drawing
    }
    struct Board: Decodable {
        struct Count: Decodable { var id: String; var waiting: Int; var moving: Bool }
        var now: String; var projects: [Project]; var tasks: [TaskItem]; var quiet: [String]; var counts: [Count]
    }
    var avatars: [Avatar]
    var initials: [Text]
    var hashes: [Hash]
    var patterns: [Pattern]
    var looks: [Look]
    var ring: Double
    var board: Board

    static func load() throws -> AvatarRules {
        struct File: Decodable { var avatars: AvatarRules }
        let path = try #require(ProcessInfo.processInfo.environment["NAVI_SAMPLES"], "从 node ios/scripts/test-core.mjs 跑")
        return try JSONDecoder().decode(File.self, from: Data(contentsOf: URL(filePath: path))).avatars
    }
}

struct AvatarRulesTests {
    let rules: AvatarRules
    init() throws { rules = try AvatarRules.load() }

    @Test func 头像认得和电脑一样() {
        #expect(rules.avatars.count > 50)
        for (at, sample) in rules.avatars.enumerated() {
            let mine = sample.raw ?? .repo
            #expect(AvatarRules.Settled(mine) == sample.avatar, "第 \(at) 个")
            #expect(mine.tone(sample.id) == sample.tone, "第 \(at) 个")
        }
        for sample in rules.initials { #expect(ProjectAvatar.initial(sample.text) == sample.value, "\(sample.text)") }
        for sample in rules.hashes { #expect(ProjectAvatar.hash(sample.text) == sample.value, "\(sample.text)") }
    }

    @Test func 旧电脑不带头像就是首字母() throws {
        let project = try JSONDecoder().decode(Project.self, from: Data(#"{"id":"p","name":"navi"}"#.utf8))
        #expect(project.avatar == .repo && project.avatarImage == nil)
    }

    @Test func 颜色和样式表一样() {
        func near(_ a: UInt32, _ b: UInt32) -> Bool { [16, 8, 0].allSatisfy { abs(Int(a >> $0 & 255) - Int(b >> $0 & 255)) <= 1 } }
        #expect(rules.looks.count == ProjectAvatar.toneCount * 2 && rules.ring == AvatarTone.ring)
        for look in rules.looks {
            let mine = AvatarTone(look.tone, dark: look.dark)
            #expect(mine.base == look.base && near(mine.fill, look.fill) && near(mine.ink, look.ink) && near(mine.mini, look.mini), "\(look)")
        }
    }

    @Test func 图案和电脑上画的是同一张() {
        func hex(_ text: String?) -> UInt32? { text.map { UInt32($0.dropFirst(), radix: 16)! } }
        func near(_ a: [Double], _ b: [Double]) -> Bool { a.count == b.count && zip(a, b).allSatisfy { abs($0 - $1) < 1e-9 } }
        func numbers(_ rect: CGRect) -> [Double] { [rect.minX, rect.minY, rect.width, rect.height] }
        for sample in rules.patterns {
            let mine = AvatarArt(sample.pattern, seed: sample.seed), theirs = sample.drawing, what = "\(sample.pattern) \(sample.seed)"
            #expect(mine.background == hex(theirs.background) && mine.blur == theirs.blur && mine.shapes.count == theirs.shapes.count, "\(what)")
            for (a, b) in zip(mine.shapes, theirs.shapes) {
                #expect(a.fill == hex(b.fill) && a.opacity == b.opacity ?? 1 && abs(a.rotate - (b.rotate ?? 0)) < 1e-9, "\(what)")
                switch a.form {
                case .rect(let rect): #expect(b.kind == "rect" && near(numbers(rect), [b.x!, b.y!, b.width!, b.height!]), "\(what)")
                case .ellipse(let rect): #expect(b.kind == "ellipse" && near(numbers(rect), [b.cx! - b.rx!, b.cy! - b.ry!, b.rx! * 2, b.ry! * 2]), "\(what)")
                case .polygon(let points): #expect(b.kind == "polygon" && near(points.flatMap { [$0.x, $0.y] }, b.points!.flatMap(\.self)), "\(what)")
                }
            }
        }
    }

    @Test func 有事没事和收起哪些() throws {
        let sample = rules.board, now = try #require(Instant.parse(sample.now))
        let board = ProjectBoard(sample.projects, sample.tasks, keeping: nil, now: now)
        #expect(board.quiet.map(\.id) == sample.quiet)
        #expect(board.loose.map(\.id) == sample.projects.map(\.id).filter { !sample.quiet.contains($0) })
        for count in sample.counts {
            let signal = board.signal(sample.projects.first { $0.id == count.id }!)
            #expect((signal?.waiting ?? 0) == count.waiting && (signal?.moving != nil) == count.moving, "\(count.id)")
            // 没事的不摆记号。
            #expect((signal == nil) == (count.waiting == 0 && !count.moving), "\(count.id)")
        }
        func signal(_ id: String) -> ProjectBoard.Signal? { board.signal(sample.projects.first { $0.id == id }!) }
        #expect(signal("只在排队")?.moving == .queued && signal("等审核")?.moving == .active)
        #expect(signal("各种等你")?.tone == .ask && signal("旧的-攒着没验收")?.tone == .open)
        #expect(board.quietSignal == ProjectBoard.Signal(waiting: 2, tone: .open) && board.quietSignal?.spoken == "2 条等你处理")
        // 正看着的那个留在外面，还在它自己的位置上。
        let kept = ProjectBoard(sample.projects, sample.tasks, keeping: "空的-旧", now: now)
        #expect(kept.quiet.map(\.id) == ["旧的-攒着没验收"] && kept.loose.map(\.id).prefix(2) == ["空的-新", "空的-旧"])
        #expect(ProjectBoard([], [], keeping: nil).loose.isEmpty)
    }
}

/// 电脑那一头：每张图回什么，记下要过几次。
private actor Pictures {
    var replies: [String: HTTPReply] = [:]
    var down = false
    private(set) var asked: [URLRequest] = []
    private var gates: [CheckedContinuation<Void, Never>] = []
    private var holding = false

    func put(_ project: String, _ status: Int = 200, _ data: Data = Data()) { replies[project] = HTTPReply(status: status, data: data) }
    func cut(_ on: Bool) { down = on }
    func hold() { holding = true }
    func waiting(_ count: Int = 1) async { while gates.count < count { await Task.yield() } }
    func release() { holding = false; gates.forEach { $0.resume() }; gates = [] }
    var count: Int { asked.count }

    func answer(_ request: URLRequest) async throws -> HTTPReply {
        asked.append(request)
        if down { throw URLError(.cannotConnectToHost) }
        if holding { await withCheckedContinuation { gates.append($0) } }
        return replies[request.url!.pathComponents[3]] ?? HTTPReply(status: 404, data: Data())
    }
}

/// 交给画的都有哪些。
private actor Drawn {
    private(set) var all: [Data] = []
    func add(_ data: Data) { all.append(data) }
}

@MainActor
struct AvatarAlbumTests {
    private let shelf = URL.temporaryDirectory.appending(path: "navi-avatars-\(UUID().uuidString)")
    private let desk = Pictures()

    private func account(_ key: String = "key") -> Account { Account(url: "https://hub.test", credential: key, viaHub: true) }
    private func api(_ machine: String? = nil, key: String = "key") -> API {
        let desk = desk
        return API(client: Client(base: "https://hub.test", credential: key, machineId: machine, transport: { try await desk.answer($0) }))
    }
    private func album(key: String = "key") -> AvatarAlbum { AvatarAlbum(account: account(key), shelf: shelf) { data in AvatarRaster.square(data).map { .init(light: $0) } } }
    private func project(_ id: String, icon: String) throws -> Project {
        try JSONDecoder().decode(Project.self, from: Data(#"{"id":"\#(id)","name":"x","avatar":{"kind":"repo"},"repoIcon":{"path":"a.png","version":"\#(icon)"}}"#.utf8))
    }
    private var files: [String] { FileManager.default.enumerator(atPath: shelf.path)?.compactMap { $0 as? String }.filter { $0.hasSuffix(".png") } ?? [] }

    nonisolated static func picture(_ width: Int, _ height: Int, _ color: CGColor = CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1), band: Int = 0) -> CGImage {
        let canvas = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        canvas.setFillColor(color)
        canvas.fill(CGRect(x: band, y: 0, width: width - band * 2, height: height))
        return canvas.makeImage()!
    }
    nonisolated static func file(_ type: UTType, _ images: [CGImage]) -> Data {
        let data = NSMutableData(), out = CGImageDestinationCreateWithData(data, type.identifier as CFString, images.count, nil)!
        images.forEach { CGImageDestinationAddImage(out, $0, nil) }
        precondition(CGImageDestinationFinalize(out))
        return data as Data
    }
    /// 正中间那个点的颜色。
    nonisolated static func middle(_ image: CGImage) -> [UInt8] {
        var pixel = [UInt8](repeating: 0, count: 4)
        pixel.withUnsafeMutableBytes { bytes in
            let canvas = CGContext(data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            canvas.draw(image, in: CGRect(x: -image.width / 2, y: -image.height / 2, width: image.width, height: image.height))
        }
        return pixel
    }

    @Test func 按版本拉一次_换了版本再拉_旧的扔掉() async throws {
        defer { try? FileManager.default.removeItem(at: shelf) }
        await desk.put("a", 200, Self.file(.png, [Self.picture(64, 64)]))
        let first = album(), old = try project("a", icon: "v1"), new = try project("a", icon: "v2")
        #expect(first.picture(old, on: api()) == nil)
        for _ in 0..<3 { await first.fetch([old], from: api()) }
        #expect(await desk.count == 1 && first.picture(old, on: api()) != nil)
        let request = await desk.asked[0]
        #expect(request.url?.absoluteString == "https://hub.test/api/projects/a/avatar-image?src=repo&v=v1")
        #expect(request.value(forHTTPHeaderField: "authorization") == "Bearer key")
        // 关掉再开：手机上有，一条请求都不用发，头一眼就是图。
        let again = album()
        #expect(again.picture(old, on: api()) != nil)
        await again.fetch([old], from: api())
        #expect(await desk.count == 1)
        await again.fetch([new], from: api())
        #expect(await desk.count == 2 && again.picture(new, on: api()) != nil && files.count == 1)
    }

    @Test func 换一台电脑不串图() async throws {
        defer { try? FileManager.default.removeItem(at: shelf) }
        await desk.put("a", 200, Self.file(.png, [Self.picture(64, 64)]))
        let album = album(), same = try project("a", icon: "v1")
        await album.fetch([same], from: api("mac"))
        #expect(album.picture(same, on: api("mac")) != nil && album.picture(same, on: api("win")) == nil)
        #expect(await desk.asked[0].url?.query()?.contains("machine=mac") == true)
        await album.fetch([], from: api("win"))
        #expect(album.picture(same, on: api("mac")) != nil && files.count == 1)
    }

    /// 同时在途的只有 4 张，后面排着的、整批晚到的，都不能算到下一次连接头上。
    @Test func 断开以后不再拉也不再存() async throws {
        defer { try? FileManager.default.removeItem(at: shelf) }
        let projects = try (0..<9).map { try project("p\($0)", icon: "v1") }, api = api()
        for project in projects { await desk.put(project.id, 200, Self.file(.png, [Self.picture(64, 64)])) }
        let album = album()
        await desk.hold()
        let going = Task { await album.fetch(projects, from: api) }
        await desk.waiting(4)
        album.close()
        AvatarAlbum.clear(shelf)
        // 重新连上的那本这时已经在用了。
        let next = self.album()
        await desk.release()
        await going.value
        await album.fetch(projects, from: api)
        #expect(await desk.count == 4 && files.isEmpty)
        #expect(projects.allSatisfy { album.picture($0, on: api) == nil && next.picture($0, on: api) == nil })
        await next.fetch(projects, from: api)
        #expect(await desk.count == 4 + 9 && files.count == 9)
        #expect(projects.allSatisfy { next.picture($0, on: api) != nil && album.picture($0, on: api) == nil })
    }

    @Test func 连接收场图册就合上() async throws {
        await desk.put("a", 200, Self.file(.png, [Self.picture(64, 64)]))
        let desk = desk, project = try project("a", icon: "v1")
        let connection = Connection(account: account(), remembered: nil, shelf: Shelf(), transport: { try await desk.answer($0) })
        connection.retire()
        await connection.avatars.fetch([project], from: api())
        #expect(await desk.count == 0)
    }

    @Test func 同一个网址换了账号不串图() async throws {
        defer { try? FileManager.default.removeItem(at: shelf) }
        await desk.put("a", 200, Self.file(.png, [Self.picture(64, 64)]))
        let mine = album(key: "mine"), project = try project("a", icon: "v1")
        await mine.fetch([project], from: api("mac", key: "mine"))
        #expect(mine.picture(project, on: api("mac", key: "mine")) != nil)
        // 手机上那份还在，换个账号也认不到它。
        let other = album(key: "other"), theirs = api("mac", key: "other")
        #expect(other.picture(project, on: theirs) == nil && files.count == 1)
        await other.fetch([project], from: theirs)
        #expect(await desk.asked.map { $0.value(forHTTPHeaderField: "authorization") } == ["Bearer mine", "Bearer other"])
        #expect(files.count == 2 && files.allSatisfy { !$0.contains("mine") && !$0.contains("other") })
    }

    @Test func 坏图和没有的不反复要_网断了的接着要() async throws {
        defer { try? FileManager.default.removeItem(at: shelf) }
        await desk.put("bad", 200, Data("这不是图".utf8))
        await desk.put("ok", 200, Self.file(.png, [Self.picture(8, 8)]))
        await desk.put("denied", 401)
        let album = album(), all = try ["bad", "gone", "ok", "denied"].map { try project($0, icon: "v") }, api = api()
        await desk.cut(true)
        await album.fetch(all, from: api)
        #expect(all.allSatisfy { album.picture($0, on: api) == nil })
        await desk.cut(false)
        for _ in 0..<3 { await album.fetch(all, from: api) }
        #expect(all.map { album.picture($0, on: api) != nil } == [false, false, true, false])
        // 断着一轮 4 条；通了以后坏的、没有的、好的各 1 条，凭证不对的每轮都再试。
        #expect(await desk.count == 4 + 3 + 3)
    }

    @Test func 各种位图都裁成一方() throws {
        let red: [UInt8] = [255, 0, 0, 255]
        // 两边各留 60 透明的长图：居中裁掉，正好剩下红的。
        for (type, image) in [(UTType.png, Self.picture(220, 100, band: 60)), (.png, Self.picture(3, 3)), (.gif, Self.picture(40, 20)), (.jpeg, Self.picture(500, 900))] {
            let square = try #require(AvatarRaster.square(Self.file(type, [image])), "\(type)")
            #expect(square.width == AvatarRaster.side && square.height == AvatarRaster.side)
            #expect(zip(Self.middle(square), red).allSatisfy { abs(Int($0) - Int($1)) < 6 }, "\(type)")
        }
        // ICO 里好几张，要最大的那张。
        let ico = Self.file(.ico, [Self.picture(16, 16, CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1)), Self.picture(48, 48), Self.picture(32, 32, CGColor(srgbRed: 0, green: 1, blue: 0, alpha: 1))])
        #expect(Self.middle(try #require(AvatarRaster.square(ico))) == red)
        // 总像素不多、可是长得离谱的：缩完还是一大条，不画。
        #expect(AvatarRaster.square(Self.file(.png, [Self.picture(6400, 100)])) != nil && AvatarRaster.square(Self.file(.png, [Self.picture(6500, 100)])) == nil)
        #expect(AvatarRaster.square(Data()) == nil && AvatarRaster.square(Data("<svg/>".utf8)) == nil)
        #expect(AvatarRaster.square(Self.file(.png, [Self.picture(200, 200)]).prefix(60)) == nil)
    }

    @Test func Bot的脸自己画_传上去的才问电脑() async throws {
        defer { try? FileManager.default.removeItem(at: shelf) }
        // 传上来的那张在 /api/uploads/<file>，第三段就是文件名。
        await desk.put("脸.png", 200, Self.file(.png, [Self.picture(64, 64)]))
        let drawn = Drawn(), draw: AvatarAlbum.Draw = { data in await drawn.add(data); return .init(light: Self.picture(4, 4)) }
        let seed = BotAvatar.seed("小助手"), sent = BotAvatar.upload(file: "脸.png"), one = try project("a", icon: "v1")
        await desk.put("a", 200, Self.file(.png, [Self.picture(64, 64)]))
        let album = AvatarAlbum(account: account(), shelf: shelf, draw: draw)
        for _ in 0..<2 { await album.fetch([one], bots: [seed, sent], from: api("mac")) }
        #expect(album.picture(seed, on: api("mac")) != nil && album.picture(sent, on: api("mac")) != nil && album.picture(sent, on: api("win")) == nil)
        #expect(await drawn.all.contains(Data(BotFaces.svg(seed: "小助手").utf8)))
        let asked = await desk.asked.filter { $0.url!.path().contains("uploads") }
        #expect(await desk.count == 2 && asked.count == 1)
        #expect(asked[0].value(forHTTPHeaderField: "authorization") == "Bearer key" && asked[0].url?.query()?.contains("machine=mac") == true)
        // 名单还没问到，先不扔；问到了没有它，才扔。
        await album.fetch([one], bots: nil, from: api("mac"))
        #expect(files.count == 3)
        await album.fetch([one], bots: [seed], from: api("mac"))
        #expect(files.count == 2 && album.picture(sent, on: api("mac")) == nil)
    }

    @Test func 自己分深浅色的两张都存() async throws {
        defer { try? FileManager.default.removeItem(at: shelf) }
        await desk.put("a", 200, Data([1]))
        let draw: AvatarAlbum.Draw = { _ in .init(light: Self.picture(4, 4), dark: Self.picture(4, 4, CGColor(srgbRed: 0, green: 1, blue: 0, alpha: 1))) }
        let project = try project("a", icon: "v1")
        await AvatarAlbum(account: account(), shelf: shelf, draw: draw).fetch([project], from: api())
        let again = try #require(AvatarAlbum(account: account(), shelf: shelf, draw: draw).picture(project, on: api()))
        #expect(Self.middle(again.shown(dark: false)) == [255, 0, 0, 255] && Self.middle(again.shown(dark: true)) == [0, 255, 0, 255])
    }
}
