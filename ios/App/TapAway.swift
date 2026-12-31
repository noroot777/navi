import SwiftUI

extension View {
    /// 点输入框以外的任何地方就收键盘。挂在根上管整个应用：导航栏、弹出来的页都在同一个窗口里。
    func tapAwayEndsTyping() -> some View { background { Installer().accessibilityHidden(true) } }

    /// 这一块算输入框的一部分，点它不收键盘。
    func keepsTyping() -> some View { background { KeptArea().accessibilityHidden(true) } }
}

private struct Installer: UIViewRepresentable {
    func makeUIView(context: Context) -> TapAway { TapAway() }
    func updateUIView(_ view: TapAway, context: Context) {}
}

private struct KeptArea: UIViewRepresentable {
    final class Area: UIView {}
    func makeUIView(context: Context) -> Area {
        let area = Area()
        area.isUserInteractionEnabled = false
        return area
    }
    func updateUIView(_ area: Area, context: Context) {}
}

/// 在窗口上旁听点按。只听不拦：点到的按钮、链接照常收到这一下。
private final class TapAway: UIView, UIGestureRecognizerDelegate {
    private lazy var tap: UITapGestureRecognizer = {
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.cancelsTouchesInView = false
        tap.delaysTouchesEnded = false
        tap.delegate = self
        return tap
    }()
    /// 手指按下时正在写、又没点在它身上的那个输入框。
    private weak var left: UIView?

    override func willMove(toWindow window: UIWindow?) {
        super.willMove(toWindow: window)
        tap.view?.removeGestureRecognizer(tap)
        window?.addGestureRecognizer(tap)
    }

    func gestureRecognizer(_ tap: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        left = Self.input(leftBy: touch)
        return left != nil
    }

    func gestureRecognizer(_ tap: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    /// 点到的东西先办它的事，再收：收键盘会挪动界面，分组改名还会跟着存一笔，都不能抢在前面。
    @objc private func tapped() {
        DispatchQueue.main.async { [left] in _ = left?.resignFirstResponder() }
    }

    private static func input(leftBy touch: UITouch) -> UIView? {
        // 警告框、菜单、拷贝粘贴条各在窗口底下自己的一层里，点它们不算离开输入框。
        guard let touched = touch.view, let layer = touch.window?.subviews.first(where: touched.isDescendant),
              let input = layer.first(where: { $0.isFirstResponder && $0.takesText }) else { return nil }
        // 字的四周是输入框的内边距，选字的手柄也伸在外面。
        if input.bounds.insetBy(dx: -14, dy: -14).contains(touch.location(in: input)) { return nil }
        // 点的是另一个输入框，键盘接着用。
        if sequence(first: touched, next: \.superview).contains(where: \.takesText) { return nil }
        return layer.first { $0 is KeptArea.Area && $0.bounds.contains(touch.location(in: $0)) } == nil ? input : nil
    }
}

private extension UIView {
    var takesText: Bool { self is UITextField || (self as? UITextView)?.isEditable == true }

    func first(where match: (UIView) -> Bool) -> UIView? {
        if match(self) { return self }
        for view in subviews { if let found = view.first(where: match) { return found } }
        return nil
    }
}
