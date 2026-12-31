import Foundation
import Testing
@testable import NaviCore

/// 假的一端：照地址答话，记下每一条是谁发的、带没带凭证。
actor World {
    struct Host { var state: String; var keys: [String] = []; var codes: [String] = []; var failures = 0 }
    private var hosts: [String: Host]
    private(set) var asked: [String] = []

    init(_ hosts: [String: Host]) { self.hosts = hosts }

    func answer(_ request: URLRequest) throws -> HTTPReply {
        let url = request.url!
        let base = "\(url.scheme!)://\(url.host()!)\(url.port.map { ":\($0)" } ?? "")"
        let key = request.value(forHTTPHeaderField: "authorization")?.replacing("Bearer ", with: "")
        asked.append("\(base) \(url.lastPathComponent)\(key == nil ? "" : " +key")")
        guard var host = hosts[base] else { throw URLError(.cannotConnectToHost) }
        if host.failures > 0 { host.failures -= 1; hosts[base] = host; throw URLError(.cannotConnectToHost) }
        func reply(_ status: Int, _ text: String) -> HTTPReply { HTTPReply(status: status, data: Data(text.utf8)) }
        let body = request.httpBody.flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
        switch url.lastPathComponent {
        case "pair": return reply(200, #"{"id":"t1","secret":"s","code":"0667","expiresAt":""}"#)
        case "redeem": return host.codes.contains(body["code"] ?? "") ? reply(200, #"{"token":"tok"}"#) : reply(410, #"{"error":"码已经用过了"}"#)
        default:
            guard let key, host.keys.contains(key) else { return reply(200, host.state) }
            return reply(200, host.state.replacing(#""user":null"#, with: host.state.contains("multi") ? #""user":{"id":"u","name":"我","role":"admin"}"# : #""user":null"#)
                .replacing(#""needsAccessKey":true"#, with: #""needsAccessKey":false"#))
        }
    }
}

private let single = #"{"mode":"single","workplace":"server","needsSetup":false,"needsAccessKey":true,"user":null}"#
private let multi = #"{"mode":"multi","workplace":"server","needsSetup":false,"needsAccessKey":false,"user":null}"#
private let hub = #"{"mode":"multi","workplace":"local","needsSetup":false,"needsAccessKey":false,"user":null}"#
private let mac = "http://192.168.1.5:4317", hubURL = "https://navi.example.com"
private let ticket = PairTicket(id: "t1", secret: "s", code: "0667")

struct ConnectingTests {
    private func via(_ world: World, patience: Duration = .zero) -> Connecting {
        Connecting(transport: { try await world.answer($0) }, patience: patience, retryEvery: .milliseconds(5))
    }
    private func knock(_ hosts: [String: World.Host], _ text: String, saved: Account? = nil) async throws -> Connecting.Step {
        try await via(World(hosts)).knock(#require(Address(text)), saved: saved)
    }
    private func says(_ pattern: String, _ work: () async throws -> Connecting.Step) async {
        do { Issue.record("本该说「\(pattern)」，却走到了 \(try await work())") } catch { #expect(error is Said && error.said.contains(pattern), "\(error.said)") }
    }

    @Test(arguments: [
        ("192.168.1.5", ["http://192.168.1.5:4317"]),
        (" 100.92.1.2 ", ["http://100.92.1.2:4317"]),
        ("mac-mini", ["http://mac-mini:4317"]),
        ("mac.local", ["http://mac.local:4317"]),
        ("192.168.1.5:8080", ["http://192.168.1.5:8080", "https://192.168.1.5:8080"]),
        ("192。168。1。5：8080", ["http://192.168.1.5:8080", "https://192.168.1.5:8080"]),
        ("mac.tail1234.ts.net", ["https://mac.tail1234.ts.net", "http://mac.tail1234.ts.net:4317"]),
        ("navi.example.com", ["https://navi.example.com"]),
        ("HTTPS://Navi.Example.com/some/page?x=1", ["https://navi.example.com"]),
        ("http://192.168.1.5", ["http://192.168.1.5", "http://192.168.1.5:4317"]),
        ("http://192.168.1.5:4317/?pair=abc", ["http://192.168.1.5:4317"]),
        ("[fd7a::1]:4317", ["http://[fd7a::1]:4317", "https://[fd7a::1]:4317"]),
    ])
    func 随手写的地址认得出(_ text: String, _ urls: [String]) { #expect(Address(text)?.urls == urls) }

    @Test func 地址的零碎() {
        #expect(Address("http://192.168.1.5:4317/?pair=abc")?.pairCode == "abc")
        for bad in ["", "   ", "你好 世界", "ftp://192.168.1.5", "http://", "WIFI:S:home;;"] { #expect(Address(bad) == nil, "「\(bad)」不是地址") }
        #expect(mac.hostLabel == "192.168.1.5")
        #expect("http://192.168.1.5:8080".hostLabel == "192.168.1.5:8080")
        for host in ["10.0.0.1", "172.16.0.1", "172.31.9.9", "192.168.0.1", "100.64.0.1", "100.127.0.1", "mac", "mac.local", "mac.tail1.ts.net", "[::1]", "[fd7a::1]"] { #expect(Host.isPrivate(host), "\(host)") }
        for host in ["8.8.8.8", "172.32.0.1", "100.128.0.1", "navi.example.com", "[2001:db8::1]"] { #expect(!Host.isPrivate(host), "\(host)") }
        #expect("http://navi.example.com".sendsInClear && !hubURL.sendsInClear && !"http://100.92.1.2:4317".sendsInClear)
        #expect("http://127.0.0.1:4317".unreachableText.contains("手机自己"))
        #expect("http://100.92.1.2:4317".unreachableText.contains("Tailscale"))
        #expect(mac.unreachableText.contains("本地网络"))
        #expect(!hubURL.unreachableText.contains("Tailscale"))
    }

    @Test func 自用的电脑走配对多人的和Hub走key() async throws {
        #expect(try await knock([mac: .init(state: single)], "192.168.1.5") == .pair(url: mac, ticket: ticket))
        #expect(try await knock([mac: .init(state: single.replacing("Key\":true", with: "Key\":false"))], "192.168.1.5") == .connected(Account(url: mac, credential: "", viaHub: false)))
        #expect(try await knock([mac: .init(state: multi)], "192.168.1.5") == .key(url: mac, ask: .user))
        #expect(try await knock([hubURL: .init(state: hub)], "navi.example.com") == .key(url: hubURL, ask: .hub))
        #expect(try await knock(["http://mac.tail1.ts.net:4317": .init(state: single)], "mac.tail1.ts.net") == .pair(url: "http://mac.tail1.ts.net:4317", ticket: ticket), "一个网址连不上不碍着另一个")
    }

    @Test func 二维码的码用过了就退回递申请() async throws {
        #expect(try await knock([mac: .init(state: single, codes: ["abc"])], "\(mac)/?pair=abc") == .connected(Account(url: mac, credential: "tok", viaHub: false)))
        #expect(try await knock([mac: .init(state: single)], "\(mac)/?pair=old") == .pair(url: mac, ticket: ticket))
    }

    @Test func 存着的凭证只回给原来的地址() async throws {
        let saved = Account(url: mac, credential: "tok", viaHub: false)
        #expect(try await knock([mac: .init(state: single, keys: ["tok"])], "192.168.1.5", saved: saved) == .connected(saved))
        #expect(try await knock([mac: .init(state: single)], "192.168.1.5", saved: saved) == .pair(url: mac, ticket: ticket), "被移除了：重新配对")
        let old = Account(url: mac, credential: "k", viaHub: false)
        #expect(try await knock([mac: .init(state: multi, keys: ["k"])], "192.168.1.5", saved: old) == .connected(Account(url: mac, credential: "k", viaHub: false, user: "u")))
        let other = World(["http://192.168.1.6:4317": .init(state: single, keys: ["tok"])])
        _ = try await via(other).knock(#require(Address("192.168.1.6")), saved: saved)
        #expect(await !other.asked.contains { $0.hasSuffix("+key") })
    }

    @Test func 公网明文的Hub拿不到key() async throws {
        let plain = "http://navi.example.com:4400"
        let world = World([plain: .init(state: hub, keys: ["k"])])
        await says("https") { try await via(world).knock(Address(plain)!, saved: Account(url: plain, credential: "k", viaHub: true)) }
        await says("https") { try await via(world).submit(key: "k", to: plain, ask: .hub) }
        #expect(await world.asked == ["\(plain) state"], "一次都没带 key")
    }

    @Test func 说不清的几种各说各的() async {
        await says("连不上 192.168.1.5") { try await knock([:], "192.168.1.5") }
        await says("不是 Navi") { try await knock([mac: .init(state: "<html>")], "192.168.1.5") }
        await says("不是 Navi") { try await knock([mac: .init(state: #"{"hello":"world"}"#)], "192.168.1.5") }
        await says("不是 Navi") { try await knock([mac: .init(state: #"{"mode":"别的"}"#)], "192.168.1.5") }
        await says("还没设置好") { try await knock([mac: .init(state: single.replacing("Setup\":false", with: "Setup\":true"))], "192.168.1.5") }
    }

    @Test func 局域网头一次被系统拦着时等一会儿() async throws {
        let world = World([mac: .init(state: single, failures: 2)])
        #expect(try await via(world, patience: .seconds(5)).knock(#require(Address("192.168.1.5")), saved: nil) == .pair(url: mac, ticket: ticket))
        for text in ["navi.example.com", "100.92.1.2"] {
            let clock = ContinuousClock(), start = clock.now
            await says("连不上") { try await via(World([:]), patience: .seconds(5)).knock(Address(text)!, saved: nil) }
            #expect(clock.now - start < .milliseconds(800), "\(text) 当场说")
        }
    }

    @Test func 填了key() async throws {
        #expect(try await via(World([hubURL: .init(state: hub, keys: ["k"])])).submit(key: "k", to: hubURL, ask: .hub) == .connected(Account(url: hubURL, credential: "k", viaHub: true, user: "u")), "记下这把 key 是谁的")
        #expect(try await via(World([mac: .init(state: single, keys: ["k"])])).submit(key: "k", to: mac, ask: .access) == .connected(Account(url: mac, credential: "k", viaHub: false)))
        await says("Hub 的管理员") { try await via(World([hubURL: .init(state: hub)])).submit(key: "bad", to: hubURL, ask: .hub) }
        await says("访问密钥不对") { try await via(World([mac: .init(state: single)])).submit(key: "bad", to: mac, ask: .access) }
        await says("连不上") { try await via(World([:])).submit(key: "k", to: mac, ask: .user) }
    }
}
