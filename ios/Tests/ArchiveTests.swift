import Foundation
import Testing
@testable import NaviCore

/// 归档、取回之后眼前改哪几条：只听电脑说这一下动到了谁。
@MainActor @Suite(.timeLimit(.minutes(1)))
struct ArchiveTests {
    private static func row(_ id: String, _ more: String = "") -> String { #"{"id":"\#(id)","projectId":"p","title":"\#(id)","status":"done"\#(more)}"# }
    private static let parent = row("t"), child = row("c", #","dispatchedBy":"t","question":"选哪个？""#), other = row("d", #","dispatchedBy":"t""#)
    private static func gone(_ id: String) -> String { row(id, #","dispatchedBy":"t","archived":true,"archivedAt":"2026-12-30T10:00:00.000Z""#) }

    private func open(_ tasks: String...) async -> (mac: FakeMac, desk: Desk) {
        let mac = FakeMac(["/tasks": "[\(tasks.joined(separator: ","))]"])
        let desk = Desk(api: API(client: Client(base: "http://mac", transport: { try await mac.answer($0) })), projectId: "p")
        await desk.refresh()
        return (mac, desk)
    }
    private func archived(_ desk: Desk) -> [String] { desk.tasks.filter(\.archived).map(\.id).sorted() }

    @Test func 电脑没说动到的子任务不藏() async throws {
        // 电脑上早已归档过父任务、又单独取回了子任务，手机还不知道；再归档一次是空跑，接着刷新也没成。老电脑干脆不说。
        for said in [#"{"changed":[]}"#, "{}"] {
            let (mac, desk) = await open(Self.parent, Self.child)
            await mac.put("POST /tasks/t/archive", said)
            await mac.fail("/tasks", 503)
            _ = try await desk.archive(desk.task("t")!)
            #expect(archived(desk) == ["t"])
            #expect(TaskTree(desk.tasks, project: "p").byRecency.flatMap(\.all).map(\.id) == ["c"], "等答复的那条还在列表里")
        }
    }

    @Test func 说了的一起改刷新没成也对() async throws {
        let (mac, desk) = await open(Self.parent, Self.child, Self.other)
        await mac.put("POST /tasks/t/archive", #"{"changed":["t","d","没见过的"]}"#)
        await mac.put("POST /tasks/t/unarchive", #"{"changed":["t","d"],"restoreNote":"会重建"}"#)
        await mac.fail("/tasks", 503)
        _ = try await desk.archive(desk.task("t")!)
        #expect(archived(desk) == ["d", "t"] && desk.task("d")?.archivedAt != nil && desk.tasks.count == 3)
        #expect(try await desk.unarchive(desk.task("t")!).restoreNote == "会重建")
        #expect(archived(desk) == [] && desk.task("d")?.archivedAt == nil)
    }

    @Test func 等应答时读到的更新不盖() async throws {
        let (mac, desk) = await open(Self.parent, Self.child, Self.other)
        await mac.put("POST /tasks/t/archive", #"{"changed":["t","c","d"]}"#)
        await mac.hold("POST /tasks/t/archive")
        let going = Task { try await desk.archive(desk.task("t")!) }
        await mac.arrived("POST /tasks/t/archive")
        // 归档写完、还在清工作区：有人在电脑上把子任务单独取回了，手机这时又拉到一轮。
        await mac.put("/tasks", "[\(Self.gone("t")),\(Self.child),\(Self.gone("d"))]")
        await desk.refresh()
        await mac.fail("/tasks", 503)
        await mac.release("POST /tasks/t/archive")
        _ = try await going.value
        #expect(archived(desk) == ["d", "t"])
    }

    @Test func 没归档成什么都不改() async {
        let (mac, desk) = await open(Self.parent, Self.child)
        await mac.fail("POST /tasks/t/archive", 409)
        await #expect(throws: (any Error).self) { _ = try await desk.archive(desk.task("t")!) }
        #expect(archived(desk) == [])
    }
}
