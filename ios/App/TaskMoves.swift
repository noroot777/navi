import Foundation

/// 列表和任务页都能做的那几个动作。做成了先把眼前的改掉，再拉一轮。
@MainActor
enum TaskMoves {
    /// 归档会按电脑上的设置顺手清掉工作区和分支，清了什么当场说。
    static func archive(_ task: TaskItem, _ desk: Desk) async -> (done: Bool, notice: Notice?) {
        do {
            let result = try await desk.api.archive(task.id)
            // 名下派出去的跟着一起归档：不一起改，它们会先冒到列表顶层闪一下。
            for var gone in [desk.task(task.id) ?? task] + Lineage(desk.tasks).below(task.id) {
                gone.archived = true
                gone.archivedAt = .now
                desk.put(gone)
            }
            await desk.refresh()
            return (true, result.cleanup?.summary.map { Notice("任务已归档", $0) })
        } catch { return (false, Notice("归档失败", error)) }
    }

    static func unarchive(_ task: TaskItem, _ desk: Desk) async -> Notice? {
        do {
            let result = try await desk.api.unarchive(task.id)
            var now = desk.task(task.id) ?? task
            now.archived = false
            desk.put(now)
            await desk.refresh()
            return result.restoreNote.flatMap { $0.isEmpty ? nil : Notice("任务已取回", $0) }
        } catch { return Notice("取消归档失败", error) }
    }

    static func make(_ move: TaskItem.Move, _ task: TaskItem, _ desk: Desk) async -> Notice? {
        do {
            switch move {
            case .run: try await desk.api.run(task.id)
            case .retry: try await desk.api.retry(task.id)
            case .stop: try await desk.api.stop(task.id)
            }
            await desk.refresh()
            return nil
        } catch {
            await desk.refresh()
            return Notice("没能\(move.label)", error)
        }
    }
}
