import SwiftUI

/// 颜色和电脑上的界面是同一套（web/src/index.css）：中性灰的底，实心键用墨色，彩色只用来说状态。
enum Theme {
    static let background = color(0xF9F9FA, 0x1A1A1D)
    static let panel = color(0xFFFFFF, 0x202023)
    static let raised = color(0xF1F1F2, 0x262729)
    static let selected = color(0xE1E1E2, 0x323237)
    /// Emoji 头像的底：卡片色里掺一点最外层的灰。
    static let emojiPlate = color(0xF8F9F9, 0x1C1C1F)
    static let line = color(0xE4E4E4, 0x313134)
    static let ink = color(0x1B1B1B, 0xE8E8EA)
    static let muted = color(0x5C5C5E, 0xA2A3A8)
    static let faint = color(0x8E8F92, 0x717277)
    /// 墨色实心键上的字。
    static let onInk = color(0xFFFFFF, 0x1A1A1D)
    static let danger = color(0xD93D4C, 0xEF6B7B)
    static let ok = color(0x168466, 0x3FBA8C)
    static let warn = color(0xB57B00, 0xDEA43C)
    static let run = color(0x5E6AD2, 0x7480E0)
    /// 做完了、还等着你验收。
    static let unaccepted = color(0x858AA8, 0xA0A6C5)

    private static func color(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        })
    }
}

struct SolidButton: ButtonStyle {
    var prominent = true
    var wide = true
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(wide ? .callout.weight(.semibold) : .subheadline.weight(.semibold))
            .frame(maxWidth: wide ? .infinity : nil, minHeight: wide ? 50 : 38)
            .padding(.horizontal, 16)
            .foregroundStyle(prominent ? Theme.onInk : Theme.ink)
            .background(prominent ? Theme.ink : Theme.raised, in: .rect(cornerRadius: wide ? 14 : 10))
            .opacity(!isEnabled ? 0.4 : configuration.isPressed ? 0.7 : 1)
            .contentShape(.rect)
    }
}

extension ButtonStyle where Self == SolidButton {
    static var primary: SolidButton { SolidButton() }
    static var secondary: SolidButton { SolidButton(prominent: false) }
}

extension View {
    /// 列表和表单共用的底。滑到标题栏底下的内容不透上来：分节标题停在那儿时，后面跟着一层糊字很乱。
    @ViewBuilder func paper() -> some View {
        let page = scrollContentBackground(.hidden).background(Theme.background)
        if #available(iOS 26, *) { page.scrollEdgeEffectStyle(.hard, for: .top) } else { page }
    }

    /// 单独成行的输入框。
    func field() -> some View {
        padding(.horizontal, 14).frame(minHeight: 50).background(Theme.raised, in: .rect(cornerRadius: 14))
    }
}

/// 出了什么问题，写在那件事旁边。
struct Problem: View {
    var text: String
    var body: some View { Text(text).font(.subheadline).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true) }
}

/// 任务前面那颗记号，画法同电脑上的侧栏：琥珀 = 轮到你；主色 = 机器的事，在跑的会跳；红 = 出事了；做完没验收是蓝灰；
/// 还没轮到是灰环。没有记号时位置留着，标题照样对齐。
struct StatusDot: View {
    var mark: StatusMark?

    var body: some View {
        Group {
            switch mark {
            case .active: Circle().fill(Theme.run).beating()
            case .working: Circle().fill(Theme.run)
            case .queued, .waiting: Circle().strokeBorder(Theme.faint, lineWidth: 1.5)
            case .stalled: Circle().fill(Theme.danger.opacity(0.16)).strokeBorder(Theme.danger, lineWidth: 1.5)
            case .attention: Circle().fill(Theme.warn)
            case .unaccepted: Circle().fill(Theme.unaccepted)
            case .error: Circle().fill(Theme.danger)
            case .pending, nil: Color.clear
            }
        }
        .frame(width: 8, height: 8)
        .accessibilityHidden(true)
    }
}

extension View {
    /// 机器在动的那几颗记号一跳一跳；手机设了减少动效就停着。
    func beating(_ on: Bool = true) -> some View { modifier(Beating(on: on)) }
}

private struct Beating: ViewModifier {
    var on: Bool
    @Environment(\.accessibilityReduceMotion) private var still

    func body(content: Content) -> some View {
        if on && !still {
            content.phaseAnimator([1.0, 0.0]) { mark, beat in
                mark.opacity(0.35 + 0.65 * beat).scaleEffect(0.8 + 0.2 * beat)
            } animation: { _ in .easeInOut(duration: 0.675) }
        } else { content }
    }
}

/// 几个状态词排成一行，中间点隔开。
struct StatusWords: View {
    var words: [StatusWord]

    var body: some View {
        words.enumerated().reduce(Text("")) { line, item in
            let word = Text(item.element.text).foregroundStyle(item.element.tone == .ask ? Theme.warn : item.element.tone == .bad ? Theme.danger : Theme.muted)
            return item.offset == 0 ? word : Text("\(line)\(Text(" · ").foregroundStyle(Theme.faint))\(word)")
        }
    }
}
