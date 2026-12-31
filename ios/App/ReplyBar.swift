import SwiftUI

/// 任务页底下接着说的那一块：约着的审查、还在盯的哨兵、待发送的、技能候选、输入框。
struct ReplyBar: View {
    @Environment(AppModel.self) private var app
    var task: TaskItem
    var model: TaskModel
    var sent: () -> Void
    var editReview: () -> Void = {}
    @Environment(\.talkingTo) private var bot

    @State private var skills: [Skill] = []
    @State private var timing = false
    @State private var stopping: Monitor?
    @State private var discarding: PendingMessage?
    @State private var unscheduling = false
    @State private var unreserving = false
    /// 等着的收成一行时，点开了没有。
    @State private var open = false
    @State private var pileHeight: CGFloat = 0
    @FocusState private var typing: Bool

    private var text: Binding<String> { Binding { model.draft } set: { model.draft = $0 } }
    private var ready: Bool { model.ready }
    private var queues: Bool { task.status == .running || task.status == .queued }

    var body: some View {
        VStack(spacing: 8) {
            if task.archived { hint("取消归档后可以继续对话") }
            else if !task.canContinueHere { hint(task.mode == .duet ? "讨论模式已经停用，分轮记录和结论请到电脑上看" : "团队模式已经停用，执行者各自的输出请到电脑上看") }
            else {
                if pileCount > 2 { folded } else if pileCount > 0 { pile }
                suggestions
                TrayStrip(tray: model.tray, desk: model.desk)
                input
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Theme.background)
        .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
        // 这里的键都贴着键盘：先收了键盘，它们就从手指底下挪走了。
        .keepsTyping()
        .task(id: SlashQuery(model.draft) != nil) { if SlashQuery(model.draft) != nil { await loadSkills() } }
        .sheet(isPresented: $timing) { TimingSheet { at in say(at) } }
        .alert("停掉哨兵？", isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }), presenting: stopping) { monitor in
            Button("停掉", role: .destructive) { Task { app.notice = await model.stop(monitor) } }
            Button("取消", role: .cancel) {}
        } message: { Text("「\($0.description)」\n停掉以后不会再叫醒\(bot == nil ? "这个任务" : "它")。") }
        .alert("取消定时？", isPresented: $unscheduling) {
            Button("取消定时", role: .destructive) { Task { app.notice = await model.unschedule() } }
            Button("留着", role: .cancel) {}
        } message: { Text("到点不会再跑，任务还在。") }
        .alert("取消预约？", isPresented: $unreserving) {
            Button("取消预约", role: .destructive) { Task { await model.review.cancelReservation() } }
            Button("留着", role: .cancel) {}
        } message: { Text("这一轮跑完不会自动开审。") }
        .alert("丢弃这条待发送消息？", isPresented: Binding(get: { discarding != nil }, set: { if !$0 { discarding = nil } }), presenting: discarding) { message in
            Button("丢弃", role: .destructive) { Task { app.notice = await model.cancel(message, keep: false) } }
            Button("取消", role: .cancel) {}
        } message: { Text(!$0.attachments.isEmpty ? "正文和 \($0.attachments.count) 个附件都不保留。" : "正文不保留，也不会放回输入框。") }
    }

    private func hint(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(Theme.faint).frame(maxWidth: .infinity, minHeight: 32)
    }

    private var input: some View {
        HStack(alignment: .bottom, spacing: 8) {
            AttachButton(tray: model.tray, desk: model.desk).padding(.leading, -8).padding(.trailing, -4)
            TextField(queues ? bot == nil ? "正在跑，发送后排队等它" : "正在回答，发送后排队等它" : bot == nil ? "回复" : "发消息", text: text, axis: .vertical)
                .lineLimit(1...6)
                .font(.callout)
                .focused($typing)
                .padding(.horizontal, 16).padding(.vertical, 11)
                .background(Theme.raised, in: .rect(cornerRadius: 21))
                .accessibilityLabel(bot.map { "发给 \($0.name)" } ?? "回复这个任务")
            if ready {
                Button("定时发送", systemImage: "clock") { timing = true }
                    .labelStyle(.iconOnly).font(.title3).foregroundStyle(Theme.muted).frame(width: 36, height: 42)
            }
            Button { say(nil) } label: {
                Image(systemName: "arrow.up").font(.body.weight(.semibold)).foregroundStyle(ready ? Theme.onInk : Theme.faint)
                    .frame(width: 42, height: 42).background(ready ? Theme.ink : Theme.raised, in: .circle)
            }
            .disabled(!ready)
            .accessibilityLabel(queues ? "排队发送" : "发送回复")
        }
    }

    private func say(_ at: Date?) {
        Task {
            async let result = model.send(at: at)
            sent()
            if let notice = await result { app.notice = notice }
        }
    }

    // MARK: 技能

    @ViewBuilder private var suggestions: some View {
        if let query = SlashQuery(model.draft), case let found = query.matches(skills), !found.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(found.prefix(40)) { skill in
                        Button { model.draft = query.apply(skill) } label: {
                            Text(skill.command).font(.footnote.weight(.medium)).lineLimit(1)
                                .padding(.horizontal, 12).frame(minHeight: 36).background(Theme.raised, in: .capsule)
                        }
                        .accessibilityHint(skill.description)
                    }
                }
            }
            .scrollIndicators(.hidden)
        }
    }

    private func loadSkills() async {
        let agent = task.agentType ?? "claude"
        let key = "\(agent)\n\(task.projectId)"
        if let known = model.desk.skills[key] { skills = known; return }
        // 拉不到就当没有：补全坏了不该让输入框看起来出事。
        guard let found = try? await model.desk.api.skills(agent: agent, projectId: task.projectId) else { return }
        model.desk.skills[key] = found
        skills = found
    }

    // MARK: 等着的那几条

    private var reserved: ReviewEntry? { model.review.entry.flatMap { $0.armed ? $0 : nil } }
    private var pileCount: Int { (model.schedule == nil ? 0 : 1) + (reserved == nil ? 0 : 1) + model.monitors.count + model.waiting.count }

    private var pile: some View {
        VStack(spacing: 8) {
            if let schedule = model.schedule {
                strip("clock.arrow.circlepath") {
                    Text("\(schedule.words) 运行").monospacedDigit().lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    small("取消定时", "xmark") { unscheduling = true }
                }
            }
            if let reserved { reservation(reserved) }
            ForEach(model.monitors) { monitor($0) }
            ForEach(model.waiting) { waiting($0) }
        }
    }

    /// 多了就收成一行，点开在里面滚：排得再多，会话和输入框都还在。打字时地方更少，点开就先收键盘，一打字又合上。
    @ViewBuilder private var folded: some View {
        let parts = [model.waiting.isEmpty ? nil : "\(model.waiting.count) 条待发送", model.monitors.isEmpty ? nil : "\(model.monitors.count) 个哨兵", model.schedule == nil ? nil : "定时", reserved == nil ? nil : "预约审查"]
        let words = parts.compactMap { $0 }.joined(separator: " · ")
        Button { typing = false; open.toggle() } label: {
            strip("tray.full") {
                Text(words).monospacedDigit().lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: open ? "chevron.down" : "chevron.up").font(.caption2).foregroundStyle(Theme.faint).padding(.trailing, 14)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(words).accessibilityValue(open ? "已展开" : "已收起")
        .onChange(of: typing) { if typing { open = false } }
        if open {
            ScrollView { pile.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { pileHeight = $0 } }
                .frame(height: min(pileHeight, 230))
        }
    }

    private func strip(_ icon: String, @ViewBuilder _ content: () -> some View) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon).font(.caption).foregroundStyle(Theme.faint)
            content()
        }
        .font(.footnote)
        .padding(.leading, 12).frame(minHeight: 44)
        .background(Theme.raised, in: .rect(cornerRadius: 10))
    }

    private func small(_ label: String, _ icon: String, _ action: @escaping () -> Void) -> some View {
        Button(label, systemImage: icon, action: action).labelStyle(.iconOnly).font(.subheadline).foregroundStyle(Theme.muted).frame(width: 40, height: 44)
    }

    private func reservation(_ entry: ReviewEntry) -> some View {
        strip("magnifyingglass") {
            Button(action: editReview) {
                Text(model.review.runs?.reservation.followsUp == true ? "改完自动复审" : "跑完自动审查").lineLimit(1).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
            }
            .buttonStyle(.plain).disabled(!entry.enabled).accessibilityHint("调整预约审查")
            small("取消预约", "xmark") { unreserving = true }
        }
        .disabled(model.review.sending != nil)
    }

    private func monitor(_ monitor: Monitor) -> some View {
        strip("eye") {
            Text(monitor.description).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            if monitor.canStop { small("停掉哨兵：\(monitor.description)", "stop.circle") { stopping = monitor } }
            else { Text("智能体自带").foregroundStyle(Theme.faint).padding(.trailing, 12) }
        }
    }

    private func waiting(_ message: PendingMessage) -> some View {
        strip(message.mode == "queued" ? "square.stack" : message.mode == "after" ? "hourglass" : "clock") {
            Text(message.waitText).foregroundStyle(Theme.muted).monospacedDigit()
            Text(message.shown).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            if !message.attachments.isEmpty { Label("\(message.attachments.count)", systemImage: "paperclip").labelStyle(.titleAndIcon).font(.caption2).foregroundStyle(Theme.faint) }
            if message.forBot {
                small("不送了", "xmark") { Task { app.notice = await model.cancel(message, keep: false) } }
            } else if message.fromMonitor {
                small("取消这次唤醒，哨兵还在盯", "xmark") { Task { app.notice = await model.cancel(message, keep: false) } }
            } else if message.forReview {
                Text("给审查的").foregroundStyle(Theme.faint).padding(.trailing, 12)
            } else {
                HStack(spacing: 0) {
                    small("撤回，放回输入框", "arrow.uturn.backward") { Task { app.notice = await model.cancel(message, keep: true) } }
                    small("丢弃", "trash") { discarding = message }
                }
            }
        }
    }
}

/// 挑一个时刻再发。
private struct TimingSheet: View {
    var pick: (Date) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var at = Date.now.addingTimeInterval(3600)

    var body: some View {
        NavigationStack {
            VStack {
                DatePicker("发送时间", selection: $at, in: Date.now..., displayedComponents: [.date, .hourAndMinute]).datePickerStyle(.wheel).labelsHidden()
                Button("\(Instant.short(at)) 发送") { dismiss(); pick(at) }.buttonStyle(.primary).monospacedDigit()
            }
            .padding(16)
            .navigationTitle("定时发送")
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.height(380)])
        .presentationBackground(Theme.background)
    }
}
