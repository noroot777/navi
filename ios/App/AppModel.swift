import Observation
import UIKit

enum Route: Hashable {
    case task(String), subtasks(String), bot(String), botTasks(String), batches, settings, connect
}

@MainActor @Observable
final class AppModel {
    private(set) var connection: Connection?
    var path: [Route] = []
    var notice: Notice?
    let notifier: Notifier
    /// 点了通知，正去找那条任务。
    private(set) var reaching: Task<Void, Never>?
    /// 已经进了 Bot 的对话，在后面问一声它是不是已经删了。
    @ObservationIgnored private var checking: Task<Void, Never>?
    /// 加一，整棵界面重来一遍：开着的弹出页都收掉。
    private(set) var sweep = 0

    @ObservationIgnored private let shelf: Shelf
    @ObservationIgnored private let settings = UserDefaults.standard
    private static let machineKey = "machine", projectsKey = "projects", installedKey = "installed"

    init() {
        shelf = Shelf(projects: settings.dictionary(forKey: Self.projectsKey) as? [String: String] ?? [:], keep: { [settings] in settings.set($0, forKey: Self.projectsKey) })
        // 删掉应用，钥匙串里的东西还在：新装的不接着用上次安装留下的凭证。
        // 只有中转上的登记要留个底，好去作废。
        var debts = Vault.debts.load() ?? []
        if !settings.bool(forKey: Self.installedKey) {
            debts += (Vault.push.load()?.passes ?? []).map { RelayDebt(pass: $0, since: .now) }
            Vault.debts.keep(debts.isEmpty ? nil : debts)
            Vault.clear()
            settings.set(true, forKey: Self.installedKey)
        }
        notifier = Notifier(phone: ApplePhone.shared, saved: Vault.push.load(), debts: debts, keep: Vault.push.keep, keepDebts: { Vault.debts.keep($0.isEmpty ? nil : $0) })
        ReviewRounds.forgetShots()
        AttachmentFiles.forget()
        if let account: Account = Vault.connection.load() { open(account) }
    }

    private func open(_ account: Account) {
        let remembered = settings.data(forKey: Self.machineKey).flatMap { try? JSONDecoder().decode(MachineRef.self, from: $0) }
        connection?.retire()
        connection = Connection(account: account, remembered: remembered, shelf: shelf, remember: { [settings] machine in
            settings.set(try? JSONEncoder().encode(machine), forKey: Self.machineKey)
        }, moved: { [weak self] in self?.leavePages() }, ran: { [weak self] in self?.notifier.ran() }, draw: AvatarPainter.draw)
        notifier.attach(account)
    }

    /// 换了一台电脑：开着的任务是上一台的，退回列表。设置和连接页留着，换连接就发生在那里。
    private func leavePages() {
        if path.first != .settings && path.first != .connect { path = [] }
    }

    /// 连上了。存不进手机也照常用，只是下次要重连。
    func connect(_ account: Account) {
        stopReaching()
        if !account.isSame(connection?.account) { forget() }
        if connection?.account.url != account.url { seeOff(notifier.leave()) }
        // 同一个网址也可能换了账号。旧的先停，它在途的图才不会又存回来。
        if connection?.account != account { connection?.retire(); AvatarAlbum.clear() }
        if !Vault.connection.save(account) { notice = Notice("已经连上，但没能存进手机", "这次照常用，下次打开要重新连接。") }
        open(account)
        path = []
    }

    /// 换了个地方，或者换了个人，上回看到哪儿就不作数了。那边写了一半的草稿和附件留着，回去还能接着发。
    private func forget() {
        settings.removeObject(forKey: Self.machineKey)
        shelf.projects = [:]
        ReviewRounds.forgetShots()
    }

    /// 断开，手机上当场就断了。从电脑的设备名册里退出、在 Hub 上注销通知随后去办，退不成（连不上）就算了。
    func disconnect() {
        stopReaching()
        let farewell = notifier.leave()
        let api = connection?.account.viaHub == false && connection?.account.credential.isEmpty == false ? connection?.desk?.api : nil
        connection?.retire()
        connection = nil
        Vault.clear()
        forget()
        AvatarAlbum.clear()
        shelf.forgetDrafts()
        AttachmentFiles.forget()
        path = []
        seeOff(Task { await farewell.value; try? await api?.leave() })
    }

    /// 跟上一个连接道别：不等它，切到别的应用去了也让它办完（系统最多给几十秒）。
    private func seeOff(_ farewell: Task<Void, Never>) {
        @MainActor final class Pass {
            var id = UIBackgroundTaskIdentifier.invalid
            func end() { UIApplication.shared.endBackgroundTask(id); id = .invalid }
        }
        let pass = Pass()
        pass.id = UIApplication.shared.beginBackgroundTask { pass.end() }
        Task { await farewell.value; pass.end() }
    }

    /// 去一个 Bot 的对话。就是从那儿一路点进来的，退回去，不再叠一层。
    func open(bot id: String) {
        if let at = path.lastIndex(of: .bot(id)) { path.removeSubrange((at + 1)...) } else { path.append(.bot(id)) }
    }

    // MARK: 系统通知

    /// 眼前开着的那条任务，或者跟 Bot 的对话。
    var watching: PushNote? {
        guard let desk = connection?.desk, let machine = desk.machine else { return nil }
        let task: String? = switch path.last { case .task(let id): id; case .bot(let id): desk.bots.bot(id)?.taskId; default: nil }
        return task.map { PushNote(taskId: $0, machineId: machine.id) }
    }

    /// 点了一条通知：进那条任务，手上开着什么页面都让开。Bot 说完了的进它的对话，Bot 已经删了就回到首页。
    func open(_ note: PushNote) {
        stopReaching()
        notice = nil
        if ApplePhone.isCovered { sweep += 1 }
        guard let connection, connection.account.viaHub else { notice = Notice(note.fromBot ? "打不开这个对话" : "打不开这条任务", "它来自一台 Hub，这部手机现在没有连着它。"); return }
        if connection.finds(note) {
            path = [page(of: note, on: connection)]
            guard let bot = connection.bot(of: note) else { return }
            checking = Task {
                let lost = await connection.lost(note)
                guard !Task.isCancelled else { return }
                // 等答复的这一会儿人可能已经点到别处去了，只退还停在它对话上的。
                if lost, self.connection === connection, path == [.bot(bot)] { path = [] }
            }
            return
        }
        reaching = Task {
            let found = await connection.reach(note)
            guard !Task.isCancelled else { return }
            reaching = nil
            switch found {
            case .there: path = [page(of: note, on: connection)]
            case .gone: path = []
            case .missed(let why): notice = why
            }
        }
    }

    private func page(of note: PushNote, on connection: Connection) -> Route { connection.bot(of: note).map(Route.bot) ?? .task(note.taskId) }

    private func stopReaching() {
        reaching?.cancel()
        reaching = nil
        checking?.cancel()
        checking = nil
    }
}
