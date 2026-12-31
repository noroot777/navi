import Foundation
import Testing
@testable import NaviCore

/// 假的手机系统。
@MainActor final class FakePhone: PushPhone {
    var name = "iPhone", environment = PushEnvironment.development
    var allowed = PushPermission.undecided, answer = PushPermission.allowed
    var tokens = "aa"
    var noToken = false
    /// 苹果那边一直不回。
    var stuck = false
    private var waiting: CheckedContinuation<Void, any Error>?
    private(set) var asked = 0, listening = false, swept = 0

    func permission() async -> PushPermission { allowed }
    func ask() async { asked += 1; allowed = answer }
    func token() async throws -> String {
        if noToken { throw Said("没拿到苹果的推送令牌") }
        listening = true
        if stuck { try await withCheckedThrowingContinuation { waiting = $0 } }
        return tokens
    }
    func waited() async { while waiting == nil { await Task.yield() } }
    func silence() { listening = false; waiting?.resume(throwing: CancellationError()); waiting = nil }
    func sweep() { swept += 1 }
}

/// 假的 Hub 上登记手机的那几条接口，规矩照 server/src/hub/push/store.ts。
actor PushHub {
    struct Row: Equatable { var id: String; var token: String; var user: String; var environment: String }
    var rows: [Row] = []
    var reason: String?
    var status = 200, down = false
    var keys = ["k1": "me", "k2": "me", "other": "you"]
    private(set) var seen: [String] = []
    private var next = 0
    private var gate: CheckedContinuation<Void, Never>?
    private var holding: String?

    func set(_ change: @Sendable (isolated PushHub) -> Void) { change(self) }
    func forget() { seen = [] }
    /// 这一种请求办完了先扣着应答。
    func hold(_ method: String) { holding = method }
    func held() async { while gate == nil { await Task.yield() } }
    func release() { holding = nil; gate?.resume(); gate = nil }

    func answer(_ request: URLRequest) async throws -> HTTPReply {
        let method = request.httpMethod!, path = request.url!.path()
        #expect(request.url!.query() == nil, "Hub 自己的事，不带哪台电脑")
        seen.append("\(method) \(path.replacing("/api/hub/push", with: ""))")
        if down { throw URLError(.cannotConnectToHost) }
        let reply = reply(method, path, request)
        if holding == method { await withCheckedContinuation { gate = $0 } }
        return reply
    }

    private func reply(_ method: String, _ path: String, _ request: URLRequest) -> HTTPReply {
        func make(_ status: Int, _ text: String) -> HTTPReply { HTTPReply(status: status, data: Data(text.utf8)) }
        if status != 200 { return make(status, "{}") }
        guard let user = keys[request.value(forHTTPHeaderField: "authorization")!.replacing("Bearer ", with: "")] else { return make(401, "{}") }
        let mine = rows.filter { $0.user == user }
        switch method {
        case "GET": return make(200, #"{"ready":\#(reason == nil),"reason":\#(reason.map { "\"\($0)\"" } ?? "null"),"devices":[\#(mine.map { #"{"id":"\#($0.id)"}"# }.joined(separator: ","))]}"#)
        case "DELETE":
            rows.removeAll { $0.user == user && $0.id == request.url!.lastPathComponent }
            return make(200, #"{"ok":true}"#)
        default:
            let body = try! JSONDecoder().decode([String: String].self, from: request.httpBody!)
            let keep = mine.first { $0.id == body["replaces"] } ?? mine.first { $0.token == body["token"] }
            if keep == nil { next += 1 }
            let row = Row(id: keep?.id ?? "d\(next)", token: body["token"]!, user: user, environment: body["environment"]!)
            rows.removeAll { $0.id == row.id || $0.token == row.token }
            rows.append(row)
            return make(200, #"{"id":"\#(row.id)","name":"iPhone","environment":"development","registeredAt":""}"#)
        }
    }
}

@MainActor
struct NotifierTests {
    let hub = PushHub(), phone = FakePhone()
    final class Kept { var record: PushRecord? }
    let kept = Kept()
    let account = Account(url: "https://hub.test", credential: "k1", viaHub: true)

    /// 打开一次应用。
    private func open(_ account: Account? = nil) async -> Notifier {
        let notifier = Notifier(phone: phone, saved: kept.record, transport: { [hub] in try await hub.answer($0) }, keep: { [kept] in kept.record = $0 })
        notifier.attach(account ?? self.account)
        await notifier.refresh().value
        return notifier
    }
    private func turnedOn() async -> Notifier {
        let notifier = await open()
        await notifier.check().value
        await notifier.turn(true).value
        return notifier
    }
    private var tokens: [String] { get async { await hub.rows.map(\.token) } }

    @Test func 打开应用不问也不登记_拨开关才问() async {
        let notifier = await open()
        #expect(phone.asked == 0 && !phone.listening && !notifier.isOn)
        #expect(await hub.seen.isEmpty)
        await notifier.check().value
        #expect(notifier.canTurn && notifier.hint == nil && phone.asked == 0)
        await notifier.turn(true).value
        #expect(phone.asked == 1 && notifier.isOn && !notifier.opening)
        #expect(await hub.rows == [.init(id: "d1", token: "aa", user: "me", environment: "development")])
    }

    @Test func 每次打开登记一回_令牌换了就地换掉() async {
        _ = await turnedOn()
        await hub.forget()
        let again = await open()
        #expect(again.isOn && phone.asked == 1)
        #expect(await hub.seen.filter { $0 != "GET " } == ["POST /devices"], "打开一次登记一回")
        await again.refresh().value
        #expect(await hub.seen.filter { $0 != "GET " } == ["POST /devices"], "回到前台不重复登记")
        phone.tokens = "bb"
        await again.refresh().value
        #expect(await hub.rows == [.init(id: "d1", token: "bb", user: "me", environment: "development")])
    }

    @Test func 没登记上下次打开再试() async {
        let notifier = await open()
        await notifier.check().value
        await hub.set { $0.down = true }
        await notifier.turn(true).value
        #expect(!notifier.isOn && !notifier.opening && notifier.hint == "没连上 Hub：网络不通。下次打开应用会再试。", "没登记上就不算开着")
        await hub.set { $0.down = false }
        #expect(await open().isOn && phone.asked == 1)

        phone.tokens = "bb"
        await hub.set { $0.down = true }
        let stale = await open()
        #expect(!stale.isOn && stale.isWanted, "登记着的是旧令牌，收不到了")
        phone.noToken = true
        await hub.set { $0.down = false }
        let stuck = await open()
        #expect(!stuck.isOn && stuck.hint == "没拿到苹果的推送令牌。下次打开应用会再试。")
        phone.noToken = false
        await stuck.refresh().value
        #expect(stuck.isOn)
        #expect(await tokens == ["bb"])
    }

    @Test func 换了个人密钥用新的重新登记() async {
        let notifier = await turnedOn()
        await hub.set { $0.keys["k1"] = nil; $0.rows = [] }
        await notifier.check().value
        #expect(!notifier.isOn && notifier.hint?.contains("key") == true, "旧的作废了，Hub 不会再发")
        notifier.attach(Account(url: account.url, credential: "k2", viaHub: true))
        await notifier.refresh().value
        #expect(notifier.isOn && phone.asked == 1)
        #expect(await tokens == ["aa"])
    }

    @Test func Hub那边没了这份登记_回到前台就补上() async {
        let notifier = await turnedOn()
        await hub.set { $0.rows = [] }
        await notifier.refresh().value
        #expect(notifier.isOn)
        #expect(await tokens == ["aa"])
        await hub.set { $0.rows = []; $0.reason = "unconfigured" }
        await notifier.refresh().value
        #expect(!notifier.isOn && notifier.isWaiting, "登记补上了，可 Hub 发不出")
        #expect(await tokens == ["aa"])
        await hub.set { $0.reason = nil }
        await notifier.refresh().value
        #expect(notifier.isOn && !notifier.isWaiting && notifier.hint == nil)
    }

    @Test func 开着时一时连不上Hub_说一声不算关() async {
        let notifier = await turnedOn()
        await hub.set { $0.down = true }
        await notifier.refresh().value
        #expect(notifier.isOn && notifier.hint == "没连上 Hub：网络不通。")
        await hub.set { $0.down = false }
        await notifier.refresh().value
        #expect(notifier.isOn && notifier.hint == nil)
        await hub.set { $0.status = 503 }
        await notifier.refresh().value
        #expect(notifier.isOn && notifier.hint?.hasPrefix("Hub 没办成：") == true, "答了，只是没办成")
    }

    /// 要了却没成的每一种，都能说不要了；说了以后，什么都好了也不会自己打开。
    @Test(arguments: ["网络", "key", "令牌", "密钥撤了", "密钥不认", "旧 Hub", "系统"])
    func 没成的随时能不等(why: String) async {
        let notifier = await turnedOn()
        switch why {
        case "网络": await hub.set { $0.rows = []; $0.down = true }; await notifier.turn(true).value
        case "key": await hub.set { $0.keys["k1"] = nil; $0.rows = [] }
        case "令牌": phone.noToken = true; await notifier.turn(true).value
        case "密钥撤了": await hub.set { $0.reason = "unconfigured" }
        case "密钥不认": await hub.set { $0.reason = "key_rejected" }
        case "旧 Hub": await hub.set { $0.status = 404; $0.rows = [] }
        default: phone.allowed = .denied
        }
        await notifier.refresh().value
        #expect(!notifier.isOn && notifier.isWaiting && notifier.hint != nil)
        await notifier.turn(false).value
        #expect(!notifier.isWaiting && !notifier.isWanted && !phone.listening)

        await hub.set { $0.down = false; $0.reason = nil; $0.status = 200; $0.keys["k1"] = "me" }
        phone.noToken = false
        phone.allowed = .allowed
        await notifier.refresh().value
        let again = await open()
        #expect(!again.isOn && !again.isWanted)
        #expect(await tokens == [])
    }

    @Test func 等苹果给令牌时关得掉() async {
        let notifier = await open()
        await notifier.check().value
        phone.stuck = true
        let on = notifier.turn(true)
        await phone.waited()
        #expect(notifier.opening && notifier.canTurn && !notifier.isWaiting)
        let off = notifier.turn(false)
        #expect(!notifier.opening && !notifier.isOn, "当场就关")
        phone.stuck = false
        let back = notifier.turn(true)
        await on.value
        await off.value
        #expect(notifier.opening || notifier.isOn, "头一回收尾不动后一回的")
        await back.value
        #expect(notifier.isOn && !notifier.opening && notifier.hint == nil)
    }

    @Test func 关掉就注销_连不上也当场停() async {
        let notifier = await turnedOn()
        await hub.set { $0.down = true }
        let work = notifier.turn(false)
        #expect(!notifier.isOn && !phone.listening, "不等 Hub")
        await work.value
        #expect(await tokens == ["aa"], "这会儿还注销不了")
        await hub.set { $0.down = false }
        let again = await open()
        #expect(!again.isOn && !phone.listening)
        #expect(await tokens == [], "下次打开接着注销")
        #expect(kept.record == PushRecord(hub: account.url, wanted: false))
    }

    @Test func 登记还在路上就关掉() async {
        let notifier = await open()
        await notifier.check().value
        await hub.hold("POST")
        let on = notifier.turn(true)
        await hub.held()
        let off = notifier.turn(false)
        await hub.release()
        await on.value
        await off.value
        #expect(!notifier.isOn && !notifier.opening && !phone.listening)
        #expect(await tokens == [])
    }

    @Test func 断开时注销_在路上的登记也退掉() async {
        let notifier = await turnedOn()
        await notifier.leave().value
        #expect(!notifier.isOn && !phone.listening && phone.swept == 1 && kept.record == nil)
        #expect(await tokens == [])

        notifier.attach(account)
        await notifier.check().value
        await hub.hold("POST")
        let on = notifier.turn(true)
        await hub.held()
        let farewell = notifier.leave()
        await hub.release()
        await on.value
        await farewell.value
        await notifier.refresh().value
        #expect(await tokens == [] && kept.record == nil)
    }

    @Test func 断开以后马上又连回来_晚到的注销不删新登记() async {
        let notifier = await turnedOn()
        await hub.hold("DELETE")
        let farewell = notifier.leave()
        await hub.held()
        notifier.attach(account)
        let on = notifier.turn(true)
        await hub.release()
        await farewell.value
        await on.value
        #expect(notifier.isOn)
        #expect(await tokens == ["aa"])
    }

    @Test func 上一台Hub不应声_不耽误新的这台() async {
        let notifier = await turnedOn()
        await hub.hold("DELETE")
        let farewell = notifier.leave()
        await hub.held()
        notifier.attach(Account(url: "https://else.test", credential: "other", viaHub: true))
        await notifier.check().value
        await notifier.turn(true).value
        #expect(notifier.isOn)
        await hub.release()
        await farewell.value
        #expect(notifier.isOn && kept.record?.hub == "https://else.test")
    }

    @Test func 换到另一台Hub不跟过去() async {
        let notifier = await turnedOn()
        notifier.leave()
        notifier.attach(Account(url: "https://else.test", credential: "other", viaHub: true))
        await notifier.check().value
        #expect(!notifier.isOn && notifier.canTurn && !phone.listening)
        await notifier.ran().value
        #expect(!notifier.isOn, "系统早就准了，没有框可弹：不替人打开")
        #expect(kept.record == nil)
    }

    @Test func 跑起任务头一回才问() async {
        let notifier = await open()
        await hub.set { $0.reason = "unconfigured" }
        await notifier.ran().value
        #expect(phone.asked == 0, "Hub 发不出，问了也白问")
        await hub.set { $0.reason = nil }
        await notifier.ran().value
        #expect(phone.asked == 1 && notifier.isOn)
        await notifier.turn(false).value
        await notifier.ran().value
        #expect(phone.asked == 1 && !notifier.isOn, "自己关掉的不再打开")

        phone.allowed = .undecided
        kept.record = nil
        phone.answer = .denied
        let refused = await open()
        await refused.ran().value
        await refused.ran().value
        #expect(phone.asked == 2 && !refused.isOn && refused.needsSystemSettings)
    }

    @Test func 系统里关掉再打开() async {
        let notifier = await turnedOn()
        phone.allowed = .denied
        await notifier.check().value
        #expect(!notifier.isOn && !notifier.canTurn && notifier.needsSystemSettings)
        #expect(await tokens == [], "系统里关了，内容也不必再送来")
        phone.allowed = .allowed
        await notifier.refresh().value
        #expect(notifier.isOn && !notifier.needsSystemSettings)
        #expect(await tokens == ["aa"])
    }

    @Test(arguments: [("unconfigured", "还没有推送密钥"), ("key_rejected", "不认")])
    func Hub发不出时说找谁(reason: String, says: String) async {
        await hub.set { $0.reason = reason }
        let notifier = await open()
        await notifier.check().value
        #expect(!notifier.canTurn && notifier.hint?.contains(says) == true && notifier.hint?.contains("管理员") == true)
        await hub.set { $0.reason = nil }
        await notifier.turn(true).value
        await hub.set { $0.reason = reason }
        await notifier.check().value
        #expect(!notifier.isOn && notifier.isWaiting && notifier.hint?.contains(says) == true, "收不到就不画成开着")
    }

    @Test func 旧Hub说要升级_直连没有这回事() async {
        await hub.set { $0.status = 404 }
        let notifier = await open()
        await notifier.check().value
        #expect(!notifier.canTurn && notifier.hint?.contains("升级") == true)
        await notifier.ran().value
        #expect(phone.asked == 0)

        await hub.forget()
        let direct = await open(Account(url: "http://mac:4317", credential: "k1", viaHub: false))
        await direct.check().value
        await direct.turn(true).value
        await direct.ran().value
        #expect(await hub.seen.isEmpty && phone.asked == 0)
    }

    @Test func 开着应用时弹不弹() {
        let note = PushNote(taskId: "t", machineId: "m")
        #expect(!PushNote.rings(note, receiving: true, watching: note), "正看着它")
        #expect(PushNote.rings(note, receiving: true, watching: nil))
        #expect(PushNote.rings(note, receiving: true, watching: PushNote(taskId: "other", machineId: "m")))
        #expect(PushNote.rings(note, receiving: true, watching: PushNote(taskId: "t", machineId: "else")), "别的电脑上的")
        #expect(PushNote.rings(nil, receiving: true, watching: note), "测试通知")
        #expect(!PushNote.rings(note, receiving: false, watching: nil), "已经关掉了")
    }

    @Test func 装的是哪一种包() {
        func profile(_ entitlement: String) -> Data {
            Data([0x30, 0x82, 0xFF]) + Data(#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Name</key><string>x</string><key>Entitlements</key><dict>\#(entitlement)</dict></dict></plist>"#.utf8) + Data([0xA0, 0x00])
        }
        #expect(PushEnvironment(profile: profile("<key>aps-environment</key><string>development</string>")) == .development)
        #expect(PushEnvironment(profile: profile("<key>aps-environment</key><string>production</string>")) == .production)
        #expect(PushEnvironment(profile: nil) == .production, "App Store 发下来的包里没有描述文件")
    }
}

@MainActor
struct ReachTests {
    let mac = FakeHub.Machine(id: "aaaa1111", name: "书房 Mac", tasks: ["t-aaaa1111": "p2-aaaa1111", "旧": "p1-aaaa1111"])
    let win = FakeHub.Machine(id: "bbbb2222", name: "台式机", tasks: ["t-bbbb2222": "p2-bbbb2222"])

    private func at(_ hub: FakeHub, _ machine: FakeHub.Machine) async -> Connection {
        let connection = ConnectionTests.Phone(hub, stored: MachineRef(id: machine.id, name: machine.name)).open()
        await connection.refresh()
        return connection
    }

    @Test func 应用没在跑时点开_从名单问起() async {
        let hub = FakeHub([mac, win]), phone = ConnectionTests.Phone(hub, stored: MachineRef(id: mac.id, name: mac.name)), connection = phone.open()
        let note = PushNote(taskId: "t-bbbb2222", machineId: win.id)
        #expect(!connection.finds(note))
        async let poll: Void = connection.refresh()
        #expect(await connection.reach(note) == nil)
        await poll
        #expect(connection.desk?.machine?.id == win.id && connection.desk?.projectId == "p2-bbbb2222" && connection.desk?.task(note.taskId) != nil)
        #expect(phone.stored?.id == win.id, "下次打开也在这台")
    }

    @Test func 还没选过电脑也直接进去() async {
        let hub = FakeHub([mac, win]), connection = ConnectionTests.Phone(hub).open()
        await connection.refresh()
        #expect(connection.choosing != nil)
        #expect(await connection.reach(PushNote(taskId: "t-aaaa1111", machineId: mac.id)) == nil)
        #expect(connection.desk?.machine?.id == mac.id && connection.choosing == nil)
    }

    @Test func 同一台上切到那个项目_列表里没有就单问那一条() async {
        let hub = FakeHub([mac, win]), connection = await at(hub, mac)
        connection.desk?.projectId = "p1-aaaa1111"
        let desk = connection.desk
        await hub.forget()
        #expect(await connection.reach(PushNote(taskId: "旧", machineId: mac.id)) == nil)
        #expect(connection.desk === desk && desk?.projectId == "p1-aaaa1111" && desk?.task("旧") != nil)
        #expect(await hub.seen.count { !$0.contains("/bots") } == 1)
        #expect(connection.finds(PushNote(taskId: "t-aaaa1111", machineId: mac.id)) && desk?.projectId == "p", "在列表里的不用问")
        #expect(!connection.finds(PushNote(taskId: "t-aaaa1111", machineId: win.id)))
    }

    @Test func 换电脑的那一下先叫一声再接着办() async {
        let hub = FakeHub([mac, win])
        var moves = 0
        let connection = Connection(account: Account(url: "https://hub.test", credential: "k", viaHub: true), remembered: MachineRef(id: mac.id, name: mac.name), shelf: Shelf(),
                                    transport: { try await hub.answer($0) }, moved: { moves += 1 })
        await connection.refresh()
        moves = 0
        #expect(await connection.reach(PushNote(taskId: "t-bbbb2222", machineId: win.id)) == nil)
        #expect(moves == 1, "回来的时候已经叫过了：之后打开的页面不会再被它清掉")
        await connection.refresh()
        #expect(moves == 1)
    }

    @Test func 换掉的连接晚到的应答不动外面的() async {
        let hub = FakeHub([mac, win]), shelf = Shelf()
        var moves = 0, runs = 0, kept: [MachineRef] = []
        let connection = Connection(account: Account(url: "https://hub.test", credential: "k", viaHub: true), remembered: MachineRef(id: mac.id, name: mac.name), shelf: shelf,
                                    transport: { try await hub.answer($0) }, remember: { kept.append($0) }, moved: { moves += 1 }, ran: { runs += 1 })
        await connection.refresh()
        let desk = connection.desk
        desk?.ran()
        #expect(moves == 1 && runs == 1 && kept.map(\.id) == [mac.id] && shelf.projects[mac.id] != nil)

        connection.retire()
        shelf.projects = [:]
        desk?.ran()
        desk?.projectId = "p1-aaaa1111"
        connection.use(MachineRef(id: win.id, name: win.name))
        await connection.refresh()
        await hub.set { $0.machines = [] }
        await connection.refresh()
        #expect(connection.desk == nil, "它自己的照常收尾")
        #expect(moves == 1 && runs == 1 && kept.count == 1 && shelf.projects.isEmpty)
    }

    @Test func 打不开的都停在原处说清楚() async {
        let hub = FakeHub([mac, win]), connection = await at(hub, mac), desk = connection.desk
        func why(_ task: String, _ machine: String) async -> String { await connection.reach(PushNote(taskId: task, machineId: machine))?.message ?? "开了" }
        #expect(await why("没有", win.id).contains("已经不在了"))
        #expect(await why("t", "cccc3333").contains("解绑"))
        await hub.set { $0.machines[1].online = false }
        #expect(await why("t-bbbb2222", win.id).hasPrefix("「台式机」不在线，上次在线是"))
        await hub.set { $0.machines.remove(at: 1) }
        #expect(await why("t-bbbb2222", win.id).contains("解绑"), "名单还是刚才那份，Hub 说没有这台了")
        await hub.set { $0.down = true }
        #expect(await why("别的", mac.id) == "连不上 Hub：网络不通")
        #expect(await why("t", "cccc3333") == "连不上 Hub：网络不通")
        #expect(connection.desk === desk, "哪一种都不动眼前的")
    }
}
