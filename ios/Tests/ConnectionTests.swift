import Foundation
import Testing
@testable import NaviCore

/// 假的 Hub：名单、每台在不在线、记下每条请求。答案在收到时就定了，`hold` 时扣着不给。
actor FakeHub {
    struct Machine: Sendable {
        var id: String; var name: String; var online = true; var tasks: [String: String] = [:]
        /// 一个 Bot，和跟它的对话。
        var bot: (id: String, talk: String)?
    }
    var machines: [Machine]
    var tooOld = false, denied = false, down = false
    private(set) var seen: [String] = []
    private var gates: [CheckedContinuation<Void, Never>] = []
    private var holding = false

    init(_ machines: [Machine]) { self.machines = machines }
    func set(_ change: @Sendable (isolated FakeHub) -> Void) { change(self) }
    func hold() { holding = true }
    func release() { holding = false; gates.forEach { $0.resume() }; gates = [] }
    func waiting(_ count: Int) async { while gates.count < count { await Task.yield() } }
    /// 除了问名单以外的请求。
    var business: [String] { seen.filter { !$0.hasPrefix("/api/hub/") } }
    func forget() { seen = [] }

    func answer(_ request: URLRequest) async throws -> HTTPReply {
        let url = request.url!
        seen.append(url.path() + (url.query().map { "?\($0)" } ?? ""))
        let reply = try reply(url)
        if holding { await withCheckedContinuation { gates.append($0) } }
        return reply
    }

    private func reply(_ url: URL) throws -> HTTPReply {
        func make(_ status: Int, _ text: String) -> HTTPReply { HTTPReply(status: status, data: Data(text.utf8)) }
        if down { throw URLError(.cannotConnectToHost) }
        if denied { return make(401, #"{"error":"请先登录"}"#) }
        if url.path() == "/api/hub/machines" {
            return tooOld ? make(404, "{}") : make(200, "[" + machines.map { #"{"id":"\#($0.id)","name":"\#($0.name)","online":\#($0.online),"lastSeenAt":"2026-12-21T08:07:00.000Z"}"# }.joined(separator: ",") + "]")
        }
        let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "machine" }?.value
        guard let machine = machines.first(where: { $0.id == id }) else { return make(409, #"{"error":"…","hubMachine":"\#(id == nil ? "unspecified" : "unknown")"}"#) }
        if !machine.online { return make(503, #"{"hubOffline":true,"bound":true,"lastSeen":{"at":"2026-12-21T08:07:00.000Z","version":"0.3.12"}}"#) }
        // 单取一条任务：`tasks` 里写着它在哪个项目。
        if url.path().contains("/api/tasks/") {
            let task = url.lastPathComponent
            if let bot = machine.bot, bot.talk == task { return make(200, #"{"id":"\#(task)","projectId":"hidden","botId":"\#(bot.id)","title":"小助手","status":"done"}"#) }
            return machine.tasks[task].map { make(200, #"{"id":"\#(task)","projectId":"\#($0)","title":"x","status":"done","body":"正文"}"#) } ?? make(404, #"{"error":"not found"}"#)
        }
        if url.path() == "/api/bots", let bot = machine.bot { return make(200, #"[{"id":"\#(bot.id)","name":"小助手","taskId":"\#(bot.talk)","conversationStatus":"done","lastReplyAt":null}]"#) }
        if url.lastPathComponent == "projects" { return make(200, #"[{"id":"p1-\#(machine.id)","name":"一"},{"id":"p2-\#(machine.id)","name":"二"}]"#) }
        return make(200, url.lastPathComponent == "tasks" ? #"[{"id":"t-\#(machine.id)","projectId":"p","title":"x","status":"done"},{"broken":1}]"# : "[]")
    }
}

@MainActor
struct ConnectionTests {
    @MainActor final class Phone {
        var stored: MachineRef?
        let shelf = Shelf()
        let hub: FakeHub
        init(_ hub: FakeHub, stored: MachineRef? = nil) { self.hub = hub; self.stored = stored }
        func open(viaHub: Bool = true) -> Connection {
            let hub = hub
            return Connection(account: Account(url: "https://hub.test", credential: "k", viaHub: viaHub), remembered: stored, shelf: shelf, transport: { try await hub.answer($0) }, remember: { self.stored = $0 })
        }
    }

    let mac = FakeHub.Machine(id: "aaaa1111", name: "书房 Mac"), win = FakeHub.Machine(id: "bbbb2222", name: "台式机")
    private func ids(_ connection: Connection) -> [String]? { connection.desk?.tasks.map(\.id) }

    @Test func 一台直接用编号照带不点名() async {
        let hub = FakeHub([mac]), connection = Phone(hub).open()
        #expect(connection.desk == nil, "还没问到名单：不挂任何东西")
        await connection.refresh()
        #expect(ids(connection) == ["t-aaaa1111"], "坏的那条跳过")
        #expect(connection.spokenName == nil && connection.choosing == nil)
        #expect(await hub.business.allSatisfy { $0.hasSuffix("?machine=aaaa1111") })
        await hub.set { $0.machines[0].online = false }
        await connection.refresh()
        guard case .offline(let body) = connection.desk?.trouble else { Issue.record("该说不在线"); return }
        #expect(body.text(name: connection.spokenName, now: Instant.parse("2026-12-30T00:00:00Z")!).hasPrefix("你的 Navi 不在线，上次在线是 12-21 16:07（版本 0.3.12）"))
        #expect(ids(connection) == ["t-aaaa1111"], "断了也留着上次的列表")
    }

    @Test func 多台先选选过记住() async {
        let hub = FakeHub([mac, win]), phone = Phone(hub), connection = phone.open()
        await connection.refresh()
        #expect(connection.choosing == .init(gone: nil) && connection.desk == nil && connection.machines?.count == 2)
        #expect(await hub.business.isEmpty, "没选之前一条业务请求都不发")
        connection.use(MachineRef(id: win.id, name: win.name))
        await connection.refresh()
        #expect(ids(connection) == ["t-bbbb2222"] && phone.stored?.id == win.id && connection.spokenName == "台式机")

        await hub.forget()
        let again = phone.open()
        await again.refresh()
        #expect(again.desk?.machine?.id == win.id, "再打开还是那台")
        await hub.set { $0.machines[1].name = "书房 Mac" }
        let desk = again.desk
        await again.refresh()
        #expect(again.desk === desk && phone.stored?.name == "书房 Mac", "改名不算换电脑")
        #expect(again.spokenName == "书房 Mac · bbbb2222", "重名靠编号分清")
    }

    @Test func 每台电脑各记着上次看的项目() async {
        let hub = FakeHub([mac, win]), phone = Phone(hub, stored: MachineRef(id: mac.id, name: mac.name)), connection = phone.open()
        await connection.refresh()
        #expect(connection.desk?.projectId == "p1-aaaa1111", "头一回落在第一个")
        connection.desk?.projectId = "p2-aaaa1111"
        let again = phone.open()
        await again.refresh()
        #expect(again.desk?.project?.id == "p2-aaaa1111", "关掉再开还是它")
        again.use(MachineRef(id: win.id, name: win.name))
        await again.refresh()
        #expect(again.desk?.projectId == "p1-bbbb2222")
        phone.shelf.projects[mac.id] = "删掉的"
        let later = phone.open()
        later.use(MachineRef(id: mac.id, name: mac.name))
        await later.refresh()
        #expect(later.desk?.projectId == "p1-aaaa1111", "那个项目没了就回到第一个")
    }

    @Test func 切走以后旧那台的应答不串过来() async {
        let hub = FakeHub([mac, win]), connection = Phone(hub, stored: MachineRef(id: mac.id, name: mac.name)).open()
        await connection.refresh()
        let first = connection.desk
        first?.drafts["reply/x"] = "写了一半"
        await hub.hold()
        let late = Task { await connection.refresh() }
        await hub.waiting(4)
        connection.use(MachineRef(id: win.id, name: win.name))
        #expect(ids(connection) == [] && connection.desk?.drafts["reply/x"] == "", "切过去当场不留旧那台的东西")
        await hub.release()
        await late.value
        #expect(connection.desk?.machine?.id == win.id && !(ids(connection) ?? []).contains("t-aaaa1111"))
        connection.use(MachineRef(id: mac.id, name: mac.name))
        #expect(connection.desk === first && connection.desk?.drafts["reply/x"] == "写了一半", "切回来还在")
    }

    @Test func 当前这台解绑了就停下来等人选() async {
        for remaining in [[win], []] {
            let hub = FakeHub([mac, win]), connection = Phone(hub, stored: MachineRef(id: mac.id, name: mac.name)).open()
            await connection.refresh()
            await hub.set { $0.machines = remaining }
            await connection.refresh()
            #expect(connection.desk == nil && connection.choosing == .init(gone: "书房 Mac"), "剩一台也不自己换")
            await connection.refresh()
            #expect(connection.choosing == .init(gone: "书房 Mac"), "再问一轮，名字还在")
        }
    }

    @Test func 名单问不到就停住说原因() async {
        let hub = FakeHub([mac]), connection = Phone(hub).open()
        await hub.set { $0.tooOld = true }
        await connection.refresh()
        #expect(connection.problem?.contains("版本太旧") == true)
        #expect(await hub.business.isEmpty)
        await hub.set { $0.tooOld = false }
        await connection.refresh()
        #expect(connection.problem == nil && ids(connection) == ["t-aaaa1111"], "升级好了自己接上")
        await hub.set { $0.down = true }
        await connection.refresh()
        #expect(connection.desk != nil && connection.problem == nil, "一时连不上不收走眼前的内容")
        await hub.set { $0.down = false; $0.denied = true }
        await connection.refresh()
        #expect(connection.desk == nil && connection.problem?.contains("换一把") == true)
    }

    @Test func 直连不问名单也不带编号() async {
        let hub = FakeHub([]), connection = Phone(hub).open(viaHub: false)
        await connection.refresh()
        #expect(await Set(hub.seen).subtracting(["/api/bots"]) == ["/api/projects", "/api/tasks", "/api/groups"])
        #expect(connection.desk?.trouble != nil)
    }

    @Test func 刚办成的不会被更早发出的拉取盖掉() async {
        let hub = FakeHub([mac]), connection = Phone(hub).open()
        await connection.refresh()
        await hub.hold()
        let late = Task { await connection.desk?.refresh() }
        await hub.waiting(3)
        connection.desk?.drop(task: "t-aaaa1111")
        await hub.release()
        _ = await late.value
        #expect(ids(connection) == [], "这一轮发出去的时候还没删")
        await connection.refresh()
        #expect(ids(connection) == ["t-aaaa1111"], "之后发的照常认")
    }

    @Test func 发成了只扔发出去的那一版草稿() {
        let drafts = Drafts()
        drafts["a"] = "甲"
        drafts.sent("a", "甲")
        #expect(drafts["a"] == "")
        drafts["a"] = "乙"
        drafts.sent("a", "甲")
        #expect(drafts["a"] == "乙")
    }

    @Test func 重新连一次草稿还在_自己断开就清掉() {
        let shelf = Shelf(), mac = Account(url: "http://mac", credential: "k", viaHub: false, user: "甲")
        shelf.drafts(mac, nil)["new-task"] = "写了一半"
        let renewed = Account(url: "http://mac", credential: "k2", viaHub: false, user: "甲"), other = Account(url: "http://mac", credential: "k3", viaHub: false, user: "乙")
        #expect(shelf.drafts(renewed, nil)["new-task"] == "写了一半" && renewed.isSame(mac), "换了把 key 还是这个人")
        #expect(shelf.drafts(other, nil)["new-task"] == "" && !other.isSame(mac) && !mac.isSame(nil), "换了个人")
        #expect(shelf.drafts(mac, nil)["new-task"] == "写了一半")
        shelf.forgetDrafts()
        #expect(shelf.drafts(mac, nil)["new-task"] == "", "下一个连进来的可能是别人")
    }

    @Test func 查询串里的加号不会变成空格() throws {
        let request = try Client(base: "https://hub.test", credential: "k", machineId: "m").request("GET", "/x", query: ["name": "a+b&c 图.png", "none": nil])
        #expect(request.url?.absoluteString == "https://hub.test/api/x?name=a%2Bb%26c%20%E5%9B%BE.png&machine=m")
        #expect(request.value(forHTTPHeaderField: "authorization") == "Bearer k")
    }
}
