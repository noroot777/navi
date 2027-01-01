import Testing
@testable import NaviCore

/// 点了通知，去找那条任务。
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
        #expect(await connection.reach(note) == .there)
        await poll
        #expect(connection.desk?.machine?.id == win.id && connection.desk?.projectId == "p2-bbbb2222" && connection.desk?.task(note.taskId) != nil)
        #expect(phone.stored?.id == win.id, "下次打开也在这台")
    }

    @Test func 还没选过电脑也直接进去() async {
        let hub = FakeHub([mac, win]), connection = ConnectionTests.Phone(hub).open()
        await connection.refresh()
        #expect(connection.choosing != nil)
        #expect(await connection.reach(PushNote(taskId: "t-aaaa1111", machineId: mac.id)) == .there)
        #expect(connection.desk?.machine?.id == mac.id && connection.choosing == nil)
    }

    @Test func 同一台上切到那个项目_列表里没有就单问那一条() async {
        let hub = FakeHub([mac, win]), connection = await at(hub, mac)
        connection.desk?.projectId = "p1-aaaa1111"
        let desk = connection.desk
        await hub.forget()
        #expect(await connection.reach(PushNote(taskId: "旧", machineId: mac.id)) == .there)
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
        #expect(await connection.reach(PushNote(taskId: "t-bbbb2222", machineId: win.id)) == .there)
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

    @Test func Bot说完了的_切到它那台电脑进它的对话() async {
        var far = win
        far.bot = ("b1", "talk")
        let hub = FakeHub([mac, far]), connection = await at(hub, mac)
        connection.desk?.projectId = "p2-aaaa1111"
        let note = PushNote(taskId: "talk", machineId: win.id, fromBot: true)
        #expect(!connection.finds(note))
        #expect(await connection.reach(note) == .there)
        #expect(connection.desk?.machine?.id == win.id && connection.bot(of: note) == "b1" && connection.desk?.projectId != "hidden", "它的对话不在哪个项目里")
        await connection.refresh()
        #expect(connection.finds(note), "名单里有它了，不用再问")
        #expect(await !connection.lost(note))
        #expect(connection.bot(of: PushNote(taskId: "t-bbbb2222", machineId: win.id)) == nil)

        await hub.set { $0.machines[1].bot = nil }
        #expect(await connection.lost(note), "名单还是刚才那份，其实已经删了")
        await connection.refresh()
        #expect(!connection.finds(note))
        #expect(await connection.reach(note) == .gone, "不报错")
        await hub.set { $0.down = true }
        #expect(await connection.reach(note) == .missed(Notice("打不开这个对话", "连不上 Hub：网络不通")))
        #expect(await !connection.lost(note), "问不到不算删了")
    }

    @Test func 打不开的都停在原处说清楚() async {
        let hub = FakeHub([mac, win]), connection = await at(hub, mac), desk = connection.desk
        func why(_ task: String, _ machine: String) async -> String { if case .missed(let notice) = await connection.reach(PushNote(taskId: task, machineId: machine)) { notice.message } else { "开了" } }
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
