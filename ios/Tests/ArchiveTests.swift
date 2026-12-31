import Foundation
import Testing
@testable import NaviCore

/// 归档、取回之后列表只照重读到的变，不自己先改。
@MainActor @Suite(.timeLimit(.minutes(1)))
struct ArchiveTests {
    private static func row(_ id: String, archived: Bool = false) -> String {
        #"{"id":"\#(id)","projectId":"p","title":"\#(id)","status":"done"\#(id == "t" ? "" : #","dispatchedBy":"t","question":"选哪个？""#)\#(archived ? #","archived":true,"archivedAt":"2026-12-30T10:00:00.000Z""# : "")}"#
    }
    /// 父任务 t、子任务 c；写明的那几条归档着。
    private static func both(archived: String...) -> String { "[\(["t", "c"].map { row($0, archived: archived.contains($0)) }.joined(separator: ","))]" }

    private func open(_ tasks: String) async -> (mac: FakeMac, desk: Desk) {
        let mac = FakeMac(["/tasks": tasks])
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { try await mac.answer($0) })), projectId: "p")
        await desk.refresh()
        return (mac, desk)
    }
    private func archived(_ desk: Desk) -> [String] { desk.tasks.filter(\.archived).map(\.id).sorted() }
    private func listed(_ desk: Desk) -> [String] { TaskTree(desk.tasks, project: "p").byRecency.flatMap(\.all).map(\.id) }

    @Test func 整棵跟着重读一起变() async throws {
        let (mac, desk) = await open(Self.both())
        await mac.put("/tasks", Self.both(archived: "t", "c"))
        await mac.hold("/tasks")
        let going = Task { try await desk.archive("t") }
        await mac.arrived("/tasks")
        #expect(listed(desk) == ["t"], "等重读时原样，子任务不冒出来")
        await mac.release("/tasks")
        _ = try await going.value
        #expect(archived(desk) == ["c", "t"] && listed(desk) == [])

        await mac.put("/tasks", Self.both())
        await mac.put("POST /tasks/t/unarchive", #"{"restoreNote":"会重建"}"#)
        #expect(try await desk.unarchive("t").restoreNote == "会重建")
        #expect(archived(desk) == [] && listed(desk) == ["t"])
    }

    @Test func 空跑一次不藏单独取回的() async throws {
        // 电脑上早归档过父任务、又单独取回了子任务，手机还不知道；重读没成就先原样，读到了照电脑上的。
        let (mac, desk) = await open(Self.both())
        await mac.put("/tasks", Self.both(archived: "t"))
        await mac.fail("/tasks", 503)
        _ = try await desk.archive("t")
        #expect(archived(desk) == [] && listed(desk) == ["t"] && desk.trouble != nil)
        await mac.fail("/tasks", nil)
        await desk.refresh()
        #expect(archived(desk) == ["t"] && listed(desk) == ["c"])
    }

    /// 应答扣在路上，电脑上又变了、手机已经读到；应答回来、重读却没成：读到的不能被盖掉。
    private func late(_ path: String, from: String, to: String, _ work: @escaping @MainActor (Desk) async throws -> Void) async throws -> Desk {
        let (mac, desk) = await open(from)
        await mac.hold(path)
        let going = Task { try await work(desk) }
        await mac.arrived(path)
        await mac.put("/tasks", to)
        await desk.refresh()
        await mac.fail("/tasks", 503)
        await mac.release(path)
        try await going.value
        return desk
    }

    @Test func 晚到的应答不盖读到的() async throws {
        let archive = "POST /tasks/t/archive", unarchive = "POST /tasks/t/unarchive"
        let restored = try await late(archive, from: Self.both(), to: Self.both()) { _ = try await $0.archive("t") }
        #expect(archived(restored) == [], "又取回了")
        let deleted = try await late(archive, from: Self.both(), to: "[]") { _ = try await $0.archive("t") }
        #expect(deleted.tasks.isEmpty, "删了的不复活")
        let again = try await late(unarchive, from: Self.both(archived: "t", "c"), to: Self.both(archived: "t", "c")) { _ = try await $0.unarchive("t") }
        #expect(archived(again) == ["c", "t"], "又归档了")
    }

    @Test func 没归档成什么都不改() async {
        let (mac, desk) = await open(Self.both())
        await mac.fail("POST /tasks/t/archive", 409)
        await #expect(throws: (any Error).self) { _ = try await desk.archive("t") }
        #expect(archived(desk) == [])
    }
}
