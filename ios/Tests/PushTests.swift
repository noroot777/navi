import Foundation
import Testing
@testable import NaviCore

@MainActor
struct NotifierTests {
    let hub = PushHub(), relay = FakeRelay(), phone = FakePhone()
    final class Kept { var record: PushRecord?; var debts: [RelayDebt] = []; var later: TimeInterval = 0 }
    let kept = Kept()
    let account = Account(url: "https://hub.test", credential: "k1", viaHub: true)

    /// 打开一次应用。
    private func open(_ account: Account? = nil) async -> Notifier {
        let notifier = Notifier(phone: phone, saved: kept.record, debts: kept.debts, transport: { [hub, relay] in try await $0.url!.host() == "hub.test" || $0.url!.host() == "else.test" || $0.url!.host() == "mac" ? hub.answer($0) : relay.answer($0) }, keep: { [kept] in kept.record = $0 }, keepDebts: { [kept] in kept.debts = $0 }, clock: { [kept] in .now.addingTimeInterval(kept.later) })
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

    @Test(arguments: [("unconfigured", "关掉了", false), ("unconfigured", "升级 Hub", true), ("key_rejected", "不认", true), ("relay_refused", "停用了这台 Hub", false)])
    func Hub发不出时说找谁(reason: String, says: String, old: Bool) async {
        await hub.set { $0.reason = reason; $0.old = old; $0.detail = reason == "relay_refused" ? "推送中转停用了这台 Hub" : nil }
        let notifier = await open()
        await notifier.check().value
        #expect(!notifier.canTurn && notifier.hint?.contains(says) == true && notifier.hint?.contains("管理员") == true)
        await hub.set { $0.reason = nil }
        await notifier.turn(true).value
        await hub.set { $0.reason = reason }
        await notifier.check().value
        #expect(!notifier.isOn && notifier.isWaiting && notifier.hint?.contains(says) == true, "收不到就不画成开着")
    }

    // MARK: 经中转

    private func viaRelay(_ url: String? = "https://push.test") async {
        await hub.set { $0.relay = url }
        phone.mail = { [relay] in await relay.code($0) }
    }

    @Test func 经中转_令牌只给中转_凭证给Hub() async {
        await viaRelay()
        let notifier = await turnedOn()
        #expect(notifier.isOn && notifier.hint == nil)
        let row = await relay.rows[0]
        #expect(row == .init(grant: "g2", secret: "s2", token: "aa", hub: "hub-key", host: "push.test"))
        #expect(await hub.rows == [.init(id: "d1", token: "g2", user: "me", environment: "development", grant: "g2")], "Hub 手上没有苹果的令牌")
        #expect(kept.record?.relay?.secret == "s2")
        await relay.forget()
        #expect(await open().isOn)
        #expect(await relay.seen.isEmpty, "刚登记过，打开应用不用再去")
        kept.record?.relay?.renewed = .now.addingTimeInterval(-8 * 24 * 60 * 60)
        #expect(await open().isOn)
        #expect(await relay.seen == [""], "隔一周续一次，不用再验证")
        #expect(abs(kept.record!.relay!.renewed!.timeIntervalSinceNow) < 60)
        #expect(await relay.rows == [row])
    }

    @Test func 换了中转地址_回到前台就登记到新的() async {
        await viaRelay()
        let notifier = await turnedOn()
        await viaRelay("https://push.new")
        await notifier.refresh().value
        #expect(notifier.isOn && phone.asked == 1)
        #expect(await relay.rows.map(\.host) == ["push.new"], "旧的那份作废")
        #expect(await hub.rows.count == 1)
        #expect(await hub.rows[0].token == relay.rows[0].grant)

        // 换的时候没连上：老的登记还收得到，下次接着换。
        await viaRelay("https://push.newer")
        await relay.set { $0.down = true }
        await notifier.refresh().value
        #expect(notifier.isOn && notifier.hint?.contains("连不上推送中转") == true)
        await relay.set { $0.down = false }
        await hub.set { $0.keys = [:] }
        await notifier.refresh().value
        await hub.set { $0.keys = ["k1": "me"] }
        notifier.attach(account)
        await notifier.refresh().value
        #expect(await hub.rows[0].token == relay.rows.last?.grant)
        #expect(await relay.rows.last?.host == "push.newer")

        // Hub 自己配了密钥：改成直接登记，中转上的不要了。
        await hub.set { $0.relay = nil }
        await notifier.refresh().value
        #expect(notifier.isOn && kept.record?.relay == nil)
        #expect(await hub.rows == [.init(id: "d1", token: "aa", user: "me", environment: "development")])
        #expect(await !relay.rows.contains { $0.host == "push.newer" })
    }

    @Test func 中转那边没了_补上() async {
        await viaRelay()
        let notifier = await turnedOn()
        // 中转说凭证没了，Hub 就删登记。
        await relay.set { $0.rows = [] }
        await hub.set { $0.rows = [] }
        await notifier.refresh().value
        #expect(notifier.isOn)
        #expect(await hub.rows[0].token == relay.rows[0].grant)
        // Hub 重装过，换了身份：原来的凭证它用不了。
        await hub.set { $0.publicKey = "new-key" }
        await notifier.refresh().value
        #expect(await relay.rows.map(\.hub) == ["new-key"])
        #expect(await hub.rows[0].token == relay.rows[0].grant)
        // 解内容的私钥换过：按新的登记。
        phone.key = "pk2"
        await notifier.refresh().value
        #expect(await hub.rows[0].sealKey == "pk2")
    }

    @Test func 关掉_离开都在两边作废_没成的下次接着() async {
        await viaRelay()
        let notifier = await turnedOn()
        await relay.set { $0.down = true }
        await notifier.turn(false).value
        #expect(await tokens == [])
        #expect(await relay.rows.count == 1)
        #expect(kept.record?.relay == nil && kept.debts.map(\.pass.grant) == ["g2"], "还没作废成，记着")
        await relay.set { $0.down = false }
        _ = await open()
        #expect(await relay.rows == [])
        #expect(kept.record == PushRecord(hub: account.url, wanted: false) && kept.debts.isEmpty)

        let again = await turnedOn()
        #expect(await relay.rows.count == 1)
        await hub.set { $0.down = true }
        await again.leave().value
        #expect(await relay.rows == [], "Hub 连不上，也断得掉")
        #expect(kept.record == nil)
    }

    /// 断开时中转连不上：手机已经不连任何 Hub 了，恢复以后、重开以后也要去作废。
    @Test(arguments: [false, true])
    func 离开时没作废成_恢复后接着(restarted: Bool) async {
        await viaRelay()
        let notifier = await turnedOn()
        await relay.set { $0.down = true }
        await notifier.leave().value
        #expect(kept.record == nil && kept.debts.count == 1)
        await notifier.refresh().value
        #expect(kept.debts.count == 1)
        await relay.set { $0.down = false }
        if restarted { _ = await open(Account(url: "https://else.test", credential: "other", viaHub: true)) } else { await notifier.refresh().value }
        #expect(await relay.rows == [])
        #expect(kept.debts.isEmpty)
    }

    @Test func 换Hub_不要的那份记着作废() async {
        await viaRelay()
        _ = await turnedOn()
        await relay.set { $0.down = true }
        // 应用没了的时候换的：记着的登记不是这台 Hub 的。
        let other = await open(Account(url: "https://else.test", credential: "other", viaHub: true))
        #expect(kept.record == nil && kept.debts.count == 1)
        await relay.set { $0.down = false }
        await other.refresh().value
        #expect(await relay.rows == [])
    }

    /// 关掉没作废成又打开：晚到的那一声作废，伤不到新的登记。
    @Test func 关了又开_换一份新的() async {
        await viaRelay()
        let notifier = await turnedOn()
        let first = await relay.rows[0].grant
        await relay.set { $0.down = true }
        await hub.set { $0.down = true }
        await notifier.turn(false).value
        await relay.set { $0.down = false }
        await hub.set { $0.down = false }
        await notifier.turn(true).value
        await notifier.refresh().value
        #expect(notifier.isOn && kept.debts.isEmpty)
        #expect(await relay.rows.map(\.grant) == [kept.record!.relay!.grant])
        #expect(kept.record!.relay!.grant != first)
        #expect(await hub.rows.map(\.token) == [kept.record!.relay!.grant])
    }

    /// 登记的应答还没回来，关掉又打开：关掉时不要了的那一份不捡回来用。
    @Test func 登记在路上时关了又开() async {
        await viaRelay()
        let notifier = await open()
        await notifier.check().value
        await hub.hold("POST")
        let on = notifier.turn(true)
        await hub.held()
        notifier.turn(false)
        let back = notifier.turn(true)
        await hub.release()
        await on.value
        await back.value
        await notifier.refresh().value
        #expect(notifier.isOn && kept.debts.isEmpty)
        #expect(await relay.rows.map(\.grant) == [kept.record!.relay!.grant])
        #expect(await hub.rows.map(\.token) == [kept.record!.relay!.grant])
    }

    /// 注销的答复没收到、账号停用过：Hub 不再收那一份，手机当场换新的。
    @Test func Hub放弃过的那份_换新的登记() async {
        await viaRelay()
        let notifier = await turnedOn()
        let first = kept.record!.relay!.grant
        await hub.set { $0.drop { _ in true } }
        await notifier.refresh().value
        #expect(notifier.isOn && notifier.hint == nil)
        #expect(kept.record!.relay!.grant != first)
        #expect(await hub.rows.map(\.token) == [kept.record!.relay!.grant])
        #expect(await relay.rows.map(\.grant) == [kept.record!.relay!.grant])
    }

    /// 换中转：Hub 认了新的之前，原来的留着收；认了就作废，这一下没成也记着。
    @Test func 换中转_原来的那份不会丢() async {
        await viaRelay()
        let notifier = await turnedOn()
        let first = kept.record!.relay!
        await viaRelay("https://push.new")
        await hub.hold("POST")
        let change = notifier.refresh()
        await hub.held()
        #expect(kept.record?.older == [first], "这时应用没了，下次还知道有它")
        #expect(await relay.rows.count == 2)
        await relay.set { $0.down = true }
        await hub.release()
        await change.value
        #expect(notifier.isOn && kept.record?.older == nil && kept.debts.map(\.pass) == [first])
        await relay.set { $0.down = false }
        _ = await open()
        #expect(await relay.rows.map(\.host) == ["push.new"])
        #expect(kept.debts.isEmpty)
    }

    @Test func 一直开着的应用_也隔一周续一次() async {
        await viaRelay()
        let notifier = await turnedOn()
        await notifier.refresh().value
        await relay.forget()
        await notifier.refresh().value
        #expect(await relay.seen == [])
        kept.later = 8 * 24 * 60 * 60
        await notifier.refresh().value
        #expect(await relay.seen == [""])
        #expect(notifier.isOn && abs(kept.record!.relay!.renewed!.timeIntervalSinceNow - kept.later) < 60)
        await notifier.refresh().value
        #expect(await relay.seen == [""])
    }

    @Test func 记到一半应用没了_旧版存的也读得出() async throws {
        let pass = RelayPass(url: "https://push.test", hub: "hub-key", grant: "g", secret: "s", renewed: .now)
        let half = Notifier(phone: phone, saved: PushRecord(hub: account.url, wanted: true, relay: pass, older: [pass]), debts: [RelayDebt(pass: pass, since: .now)])
        #expect(half.record?.passes == [], "不要了的不再拿来用")
        let old = try JSONDecoder().decode(PushRecord.self, from: Data(#"{"hub":"https://hub.test","wanted":true,"deviceId":"d1","token":"aa"}"#.utf8))
        #expect(old.wanted && old.deviceId == "d1" && old.passes == [])
        kept.debts = [RelayDebt(pass: pass, since: .now.addingTimeInterval(-91 * 24 * 60 * 60))]
        await relay.set { $0.down = true }
        _ = await open()
        #expect(kept.debts.isEmpty, "中转自己早清掉了")
        #expect(await relay.seen == [])
    }

    @Test func 等验证码时关掉() async {
        await viaRelay()
        let notifier = await open()
        await notifier.check().value
        phone.mail = { [relay, notifier] in
            await MainActor.run { _ = notifier.turn(false) }
            return await relay.code($0)
        }
        await notifier.turn(true).value
        await notifier.refresh().value
        #expect(!notifier.isOn && !phone.listening)
        #expect(await relay.rows == [])
        #expect(await hub.rows == [])
        #expect(kept.record == PushRecord(hub: account.url, wanted: false))
    }

    @Test(arguments: ["停用", "收不到", "http"])
    func 中转登记不上_说清为什么(why: String) async {
        await viaRelay(why == "http" ? "http://push.test" : "https://push.test")
        if why == "停用" { await relay.set { $0.refuse = "推送中转停用了这台 Hub" } }
        if why == "收不到" { await relay.set { $0.mute = true } }
        let notifier = await turnedOn()
        #expect(!notifier.isOn && notifier.isWaiting && notifier.canTurn)
        #expect(notifier.hint?.contains(["停用": "停用了这台 Hub", "收不到": "验证通知", "http": "地址不对"][why]!) == true, "\(notifier.hint ?? "")")
        #expect(await tokens == [])
        if why == "http" { #expect(await relay.seen == [], "不是 https 的，令牌不送过去") }
        await viaRelay()
        await relay.set { $0.refuse = nil; $0.mute = false }
        await notifier.refresh().value
        #expect(notifier.isOn && notifier.hint == nil)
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
        #expect(!PushNote.rings(PushNote(taskId: "t", machineId: "m", fromBot: true), receiving: true, watching: note), "正开着跟这个 Bot 的对话")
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
