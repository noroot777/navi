import SwiftUI

/// Bot 的头像：圆的，跟电脑上是同一张脸（web/src/bot/BotAvatar.tsx）。还没画好、画不出来，写名字头一个字。
struct BotFace: View {
    @Environment(AppModel.self) private var model
    var avatar: BotAvatar?
    var name: String
    var desk: Desk
    var size: CGFloat

    var body: some View {
        Group {
            if let avatar, let picture = model.connection?.avatars.picture(avatar, on: desk.api) {
                Image(decorative: picture.light, scale: 1).resizable().interpolation(.high)
            } else {
                Text(ProjectAvatar.initial(name)).font(.system(size: size * 0.44, weight: .medium)).foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.raised)
            }
        }
        .frame(width: size, height: size)
        .clipShape(.circle)
        .overlay { Circle().strokeBorder(Theme.ink.opacity(0.07), lineWidth: 1) }
        .accessibilityHidden(true)
    }
}

/// 抽屉里的 Bot，摆在项目上面；一个都没有就什么都不占。在干活的点在右下角，说完了还没看的在右上角，同电脑窄栏。
struct BotRows: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    @Binding var drawer: Bool

    var body: some View {
        let bots = desk.bots
        if !bots.list.isEmpty {
            let busy = bots.busy(among: desk.tasks)
            VStack(spacing: 2) { ForEach(bots.list) { row($0, busy: busy.contains($0.id), unread: bots.isUnread($0)) } }
            Theme.line.frame(height: 0.5).padding(.horizontal, 8).padding(.vertical, 8)
        }
    }

    private func row(_ bot: Bot, busy: Bool, unread: Bool) -> some View {
        Button {
            withAnimation(ProjectDrawer.motion) { drawer = false }
            app.path.append(.bot(bot.id))
        } label: {
            ProjectLine(title: Text(bot.name), signal: busy ? .init(moving: .active) : nil) {
                BotFace(avatar: bot.avatar, name: bot.name, desk: desk, size: AvatarArt.side)
                    .overlay(alignment: .topTrailing) {
                        if unread { Circle().fill(Theme.run).frame(width: 9, height: 9).padding(2.5).background(Theme.panel, in: .circle).offset(x: 3, y: -3) }
                    }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("打开 Bot：\(bot.name)")
        .accessibilityValue([busy ? "在干活" : nil, unread ? "说完了还没看" : nil].compactMap { $0 }.joined(separator: "，"))
    }
}

/// 任务页上：是哪个 Bot 派的，点它到那个 Bot 的对话。删掉了的、不是自己的，只写着。
struct BotLink: View {
    @Environment(AppModel.self) private var app
    var desk: Desk
    var source: BotSource

    var body: some View {
        if !source.deleted, desk.bots.bot(source.botId) != nil {
            Button { app.open(bot: source.botId) } label: {
                face(arrow: true).padding(.vertical, 12).contentShape(.rect).padding(.vertical, -12)
            }
            .accessibilityLabel("\(source.label) 派的，去它的对话")
        } else {
            face(arrow: false).grayscale(source.deleted ? 1 : 0).opacity(source.deleted ? 0.5 : 1)
                .accessibilityElement().accessibilityLabel("\(source.label) 派的" + (source.deleted ? "，这个 Bot 已删除" : ""))
        }
    }

    private func face(arrow: Bool) -> some View {
        HStack(spacing: 5) {
            if arrow { Image(systemName: "arrow.turn.left.up").imageScale(.small) }
            BotFace(avatar: source.avatar, name: source.name, desk: desk, size: 16)
            Text(source.label).lineLimit(1)
        }
        .font(.footnote).foregroundStyle(Theme.muted)
    }
}
