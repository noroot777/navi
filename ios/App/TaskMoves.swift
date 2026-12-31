import Foundation

/// 列表和任务页都能做的那几个动作。做成了拉一轮，列表照电脑上的变。
@MainActor
enum TaskMoves {
    /// 归档会按电脑上的设置顺手清掉工作区和分支，清了什么当场说。
    static func archive(_ task: TaskItem, _ desk: Desk) async -> (done: Bool, notice: Notice?) {
        do {
            let result = try await desk.archive(task.id)
            return (true, result.cleanup?.summary.map { Notice("任务已归档", $0) })
        } catch { return (false, Notice("归档失败", error)) }
    }

    static func unarchive(_ task: TaskItem, _ desk: Desk) async -> Notice? {
        do {
            let result = try await desk.unarchive(task.id)
            return result.restoreNote.flatMap { $0.isEmpty ? nil : Notice("任务已取回", $0) }
        } catch { return Notice("取消归档失败", error) }
    }

    static func make(_ move: TaskItem.Move, _ task: TaskItem, _ desk: Desk) async -> Notice? {
        do {
            switch move {
            case .run: try await desk.api.run(task.id); desk.ran()
            case .retry: try await desk.api.retry(task.id); desk.ran()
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
