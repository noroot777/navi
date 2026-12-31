import CoreGraphics
import Foundation

/// 按种子算一张 34×34 的图案。规则同 web/src/workspace/projectAvatarRules.ts：同一个种子两边画出来是同一张。
struct AvatarArt: Sendable, Equatable {
    /// `fill` 是 nil 的用项目色画。
    struct Shape: Sendable, Equatable {
        enum Form: Sendable, Equatable { case rect(CGRect), ellipse(CGRect), polygon([CGPoint]) }
        var form: Form
        /// 度数，绕格子中心转。
        var rotate = 0.0
        var opacity = 1.0
        var fill: UInt32?
    }

    static let side = 34.0

    /// nil = 不铺底，露出方块自己的浅底。
    var background: UInt32?
    /// 所有块画在一起再模糊（高斯标准差）；0 = 不模糊。
    var blur = 0.0
    var shapes: [Shape]

    private static let palettes: [[UInt32]] = [
        [0x264653, 0x2A9D8F, 0xE9C46A, 0xF4A261, 0xE76F51],
        [0x3D405B, 0x81B29A, 0xF2CC8F, 0xE07A5F, 0xF4F1DE],
        [0x22223B, 0x4A4E69, 0x9A8C98, 0xC9ADA7, 0xF2E9E4],
        [0x003049, 0x669BBC, 0xFDF0D5, 0xC1121F, 0x780000],
        [0x2B2D42, 0x8D99AE, 0xEDF2F4, 0xEF233C, 0xD90429],
        [0x606C38, 0x283618, 0xFEFAE0, 0xDDA15E, 0xBC6C25],
        [0x0B3954, 0x087E8B, 0xBFD7EA, 0xFF5A5F, 0xC81D25],
    ]

    /// 种子掷出来的一串数（mulberry32）。Bot 的脸也照它挑。
    struct Dice {
        var state: UInt32
        mutating func next() -> Double {
            state &+= 0x6D2B_79F5
            var t = state
            t = (t ^ (t >> 15)) &* (t | 1)
            t ^= t &+ (t ^ (t >> 7)) &* (t | 61)
            return Double(t ^ (t >> 14)) / 4_294_967_296
        }
    }

    private static func luminance(_ hex: UInt32) -> Double {
        0.299 * Double(hex >> 16) + 0.587 * Double(hex >> 8 & 255) + 0.114 * Double(hex & 255)
    }

    private static func ellipse(_ cx: Double, _ cy: Double, _ rx: Double, _ ry: Double) -> Shape.Form {
        .ellipse(CGRect(x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2))
    }

    // 掷骰子的先后就是规则的一部分，下面每一行的次序不能换。
    init(_ pattern: ProjectAvatar.Pattern, seed: UInt32) {
        var dice = Dice(state: seed)
        let palette = Self.palettes[Int(seed) % Self.palettes.count]
        switch pattern {
        case .bauhaus:
            let sorted = palette.sorted { Self.luminance($0) > Self.luminance($1) }, rest = sorted.dropFirst()
            func pick() -> UInt32 { rest[rest.startIndex + Int(dice.next() * Double(rest.count))] }
            let bar = pick(), disc = pick(), wedge = pick()
            let barX = 4 + dice.next() * 10, barY = 12 + dice.next() * 8, turn = (dice.next() * 4).rounded(.down) * 45
            let cx = 6 + dice.next() * 22, cy = 6 + dice.next() * 22, r = 8 + dice.next() * 7
            let ax = dice.next() * 14, bx = 17 + dice.next() * 6, by = 16 + dice.next() * 8
            background = sorted[0]
            shapes = [
                Shape(form: .rect(CGRect(x: barX, y: barY, width: 26, height: 7)), rotate: turn, fill: bar),
                Shape(form: Self.ellipse(cx, cy, r, r), fill: disc),
                Shape(form: .polygon([CGPoint(x: ax, y: 34), CGPoint(x: bx, y: by), CGPoint(x: 34, y: 34)]), opacity: 0.95, fill: wedge),
            ]
        case .marble:
            background = palette[1 + Int(seed % 3)]
            blur = 4.5
            shapes = [palette[3], palette[2], palette[4]].map { fill in
                let cx = dice.next() * 34, cy = dice.next() * 34, rx = 10 + dice.next() * 14, ry = 7 + dice.next() * 10
                return Shape(form: Self.ellipse(cx, cy, rx, ry), rotate: dice.next() * 180, fill: fill)
            }
        case .pixel:
            shapes = []
            for y in 0..<5 {
                for x in 0..<3 where dice.next() > 0.5 {
                    for column in x < 2 ? [x, 4 - x] : [x] {
                        shapes.append(Shape(form: .rect(CGRect(x: 5 + Double(column) * 4.8, y: 5 + Double(y) * 4.8, width: 4.8, height: 4.8))))
                    }
                }
            }
        case .ring:
            let cx = 10 + dice.next() * 14, cy = 10 + dice.next() * 14
            background = palette[4]
            shapes = zip([30.0, 22, 14, 7], palette).map { Shape(form: Self.ellipse(cx, cy, $0, $0), fill: $1) }
        }
    }
}

/// 头像的颜色，数字同 web/src/styles/project-switcher.css：浅底、同色的字、一圈很淡的同色描边。
struct AvatarTone: Sendable, Equatable {
    static let light: [UInt32] = [0x5E6AD2, 0x168466, 0xB16B28, 0x8250B6, 0x3078A8, 0xA84B68, 0x6B6F76]
    /// 深色主题里只有主色换了一档，别的靠掺白提亮。
    static let dark: [UInt32] = [0x7480E0] + light.dropFirst()
    static func panel(dark: Bool) -> UInt32 { dark ? 0x202023 : 0xFFFFFF }

    var fill: UInt32
    var ink: UInt32
    var base: UInt32
    /// 描边是 `base` 的这个不透明度。
    static let ring = 0.16
    /// 小到写不下字的那一档，只留颜色。
    var mini: UInt32

    init(_ tone: Int, dark: Bool) {
        base = (dark ? Self.dark : Self.light)[tone]
        let panel = Self.panel(dark: dark)
        fill = OKLab.mix(base, dark ? 0.22 : 0.14, panel)
        ink = dark ? OKLab.mix(base, 0.6, 0xFFFFFF) : base
        mini = OKLab.mix(base, 0.34, panel)
    }
}

/// CSS 的 `color-mix(in oklab, …)`。
enum OKLab {
    static func mix(_ a: UInt32, _ share: Double, _ b: UInt32) -> UInt32 {
        rgb(lab(a) * share + lab(b) * (1 - share))
    }

    private static func lab(_ hex: UInt32) -> SIMD3<Double> {
        let c = SIMD3(linear(hex >> 16 & 255), linear(hex >> 8 & 255), linear(hex & 255))
        let l = cbrt(0.4122214708 * c.x + 0.5363325363 * c.y + 0.0514459929 * c.z)
        let m = cbrt(0.2119034982 * c.x + 0.6806995451 * c.y + 0.1073969566 * c.z)
        let s = cbrt(0.0883024619 * c.x + 0.2817188376 * c.y + 0.6299787005 * c.z)
        return SIMD3(0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
                     1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                     0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)
    }

    private static func rgb(_ c: SIMD3<Double>) -> UInt32 {
        let l = pow(c.x + 0.3963377774 * c.y + 0.2158037573 * c.z, 3)
        let m = pow(c.x - 0.1055613458 * c.y - 0.0638541728 * c.z, 3)
        let s = pow(c.x - 0.0894841775 * c.y - 1.2914855480 * c.z, 3)
        return byte(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s) << 16
            | byte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s) << 8
            | byte(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
    }

    private static func linear(_ byte: UInt32) -> Double {
        let c = Double(byte) / 255
        return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
    }

    private static func byte(_ linear: Double) -> UInt32 {
        let c = linear <= 0.0031308 ? linear * 12.92 : 1.055 * pow(linear, 1 / 2.4) - 0.055
        return UInt32((min(1, max(0, c)) * 255).rounded())
    }
}
