import SwiftUI

/// 项目头像：跟电脑窄栏里的同一枚（web/src/workspace/ProjectAvatar.tsx、web/src/styles/project-switcher.css），那边画在
/// 34 的格子里，这里按比例放大缩小。图还没到、或者画不出来，画项目名首字母，占的地方一样大。
struct ProjectAvatarView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var scheme
    var project: Project
    var desk: Desk
    var size: CGFloat

    /// 图标在这以下画粗的，细线在小格子里会糊掉。
    private static let fine: CGFloat = 30
    /// 再小就写不下字了：字和图标只留项目色，图片、图案、Emoji 照画。
    private static let mini: CGFloat = 16
    private var unit: CGFloat { size / AvatarArt.side }
    private var dark: Bool { scheme == .dark }

    var body: some View {
        face.frame(width: size, height: size).clipShape(.rect(cornerRadius: 10 * unit)).accessibilityHidden(true)
    }

    @ViewBuilder private var face: some View {
        let tone = AvatarTone(project.avatar.tone(project.id), dark: dark)
        if let picture = model.connection?.avatars.picture(project, on: desk.api) {
            Image(decorative: picture.shown(dark: dark), scale: 1).resizable().interpolation(.high).background(Theme.panel)
        } else {
            switch project.avatar {
            case .pattern(let pattern, let seed):
                PatternArt(art: AvatarArt(pattern, seed: seed), ink: tone.ink).background(Color(hex: tone.fill))
            case .emoji(let emoji):
                // 同样的字号，手机上的 Emoji 比浏览器里大一圈，这里按画出来一样大定。
                Text(emoji).font(.system(size: 17.7 * unit)).plate(Theme.emojiPlate, ring: Theme.line, unit)
            case .icon where size < Self.mini, .letter where size < Self.mini, .repo where size < Self.mini, .upload where size < Self.mini: Color(hex: tone.mini)
            case .icon(let look, let name, _):
                let glyph = PhosphorIcon(name: name, bold: size < Self.fine).frame(width: 18 * unit, height: 18 * unit)
                if look == .mono { glyph.foregroundStyle(Theme.muted).plate(Theme.panel, ring: Theme.line, unit) }
                else { glyph.foregroundStyle(Color(hex: tone.ink)).tinted(tone, unit) }
            case .letter(.tint, let text, _): letters(text).foregroundStyle(Color(hex: tone.ink)).tinted(tone, unit)
            case .letter(.outline, let text, _): letters(text).foregroundStyle(Theme.ink).plate(.clear, ring: Theme.ink.opacity(0.28), 1.25 * unit)
            case .letter(_, let text, _): serif(text)
            case .repo, .upload: serif(nil)
            }
        }
    }

    private func letters(_ text: String?) -> some View {
        let shown = text ?? ProjectAvatar.initial(project.name)
        return Text(shown).font(.system(size: (shown.unicodeScalars.count > 1 ? 12.5 : 14) * unit, weight: .medium)).fixedSize()
    }

    private func serif(_ text: String?) -> some View {
        let shown = text ?? ProjectAvatar.initial(project.name)
        // 手机上没有宋体，这款衬线里也没有汉字：落到苹方上，照浏览器的办法自己斜过来。
        let han = shown.unicodeScalars.contains { $0.properties.isIdeographic }
        return Text(shown).font(.custom("IowanOldStyle-Italic", fixedSize: (shown.unicodeScalars.count > 1 ? 15 : 20) * unit)).fixedSize()
            .modifier(Slant(lean: han ? 0.25 : 0))
            .foregroundStyle(Theme.ink).plate(Theme.panel, ring: Theme.line, unit)
    }
}

private extension View {
    /// 方块的底和里圈那道细边。
    func plate(_ fill: Color, ring: Color, _ width: CGFloat) -> some View {
        frame(maxWidth: .infinity, maxHeight: .infinity).background(fill)
            .overlay { GeometryReader { box in RoundedRectangle(cornerRadius: box.size.width * 10 / AvatarArt.side).strokeBorder(ring, lineWidth: width) } }
    }

    func tinted(_ tone: AvatarTone, _ width: CGFloat) -> some View { plate(Color(hex: tone.fill), ring: Color(hex: tone.base).opacity(AvatarTone.ring), width) }
}

extension Color {
    init(hex: UInt32) { self.init(.sRGB, red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255) }
}

/// 绕自己的中线斜过去。
private struct Slant: GeometryEffect {
    var lean: CGFloat
    func effectValue(size: CGSize) -> ProjectionTransform { ProjectionTransform(CGAffineTransform(a: 1, b: 0, c: -lean, d: 1, tx: lean * size.height / 2, ty: 0)) }
}

private struct PatternArt: View {
    var art: AvatarArt
    var ink: UInt32

    var body: some View {
        Canvas { canvas, size in
            canvas.scaleBy(x: size.width / AvatarArt.side, y: size.height / AvatarArt.side)
            if let background = art.background { canvas.fill(Path(CGRect(x: 0, y: 0, width: AvatarArt.side, height: AvatarArt.side)), with: .color(Color(hex: background))) }
            if art.blur == 0 { paint(canvas); return }
            // SVG 的模糊按线性光混色，同样的颜色叠出来比默认的亮一些。
            canvas.addFilter(.blur(radius: art.blur * size.width / AvatarArt.side), options: .linearColor)
            canvas.drawLayer { paint($0) }
        }
    }

    private func paint(_ canvas: GraphicsContext) {
        for shape in art.shapes {
            var canvas = canvas
            let middle = AvatarArt.side / 2
            canvas.translateBy(x: middle, y: middle)
            canvas.rotate(by: .degrees(shape.rotate))
            canvas.translateBy(x: -middle, y: -middle)
            canvas.opacity = shape.opacity
            let path = switch shape.form {
            case .rect(let rect): Path(rect)
            case .ellipse(let rect): Path(ellipseIn: rect)
            case .polygon(let points): Path { $0.addLines(points); $0.closeSubpath() }
            }
            canvas.fill(path, with: .color(Color(hex: shape.fill ?? ink)))
        }
    }
}

/// 电脑上选的那个图标（Phosphor）。
struct PhosphorIcon: Shape {
    var name: String
    var bold: Bool

    func path(in rect: CGRect) -> Path {
        guard let drawn = AvatarIcons.paths[name] else { return Path() }
        let scale = min(rect.width, rect.height) / AvatarIcons.side
        return Self.parse(bold ? drawn.bold : drawn.regular).applying(CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: scale, y: scale))
    }

    /// 只认生成脚本写得出来的四种：M、L、C、Z，全是绝对坐标。
    private static func parse(_ text: String) -> Path {
        var path = Path(), rest = text[...]
        while let letter = rest.popFirst() {
            let end = rest.firstIndex(where: \.isLetter) ?? rest.endIndex
            let n = rest[..<end].split(separator: " ").compactMap { Double($0) }
            rest = rest[end...]
            switch letter {
            case "M" where n.count == 2: path.move(to: CGPoint(x: n[0], y: n[1]))
            case "L" where n.count == 2: path.addLine(to: CGPoint(x: n[0], y: n[1]))
            case "C" where n.count == 6: path.addCurve(to: CGPoint(x: n[4], y: n[5]), control1: CGPoint(x: n[0], y: n[1]), control2: CGPoint(x: n[2], y: n[3]))
            default: path.closeSubpath()
            }
        }
        return path
    }
}
