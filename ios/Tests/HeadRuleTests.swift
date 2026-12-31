import CoreGraphics
import Testing
@testable import NaviCore

struct HeadRuleTests {
    /// 一屏 600、标题 60 高的任务页。
    private struct Page {
        var rule = HeadRule()
        var height: CGFloat = 3000
        var y: CGFloat = 0

        init(height: CGFloat = 3000, at y: CGFloat) {
            self.height = height
            jump(to: y)
        }

        mutating func jump(to y: CGFloat) {
            self.y = y
            rule.saw(.init(offset: y, height: height, room: 600), head: 60)
        }

        /// 按住了一点一点拖，手不抬。
        mutating func drag(_ by: CGFloat) {
            rule.grab()
            let from = y
            for step in 1...10 { jump(to: from + by * CGFloat(step) / 10) }
        }

        /// 拖完抬手，停稳；拉过头的弹回来。
        mutating func swipe(_ by: CGFloat) {
            drag(by)
            jump(to: min(max(0, y), max(0, height - 600)))
            rule.rest()
        }
    }

    @Test(arguments: [-120, 120] as [CGFloat]) func 从中间往哪边滑都收(by: CGFloat) {
        var page = Page(at: 1000)
        page.drag(by)
        #expect(page.rule.folded)
        // 停在中间、回到最底下都还收着。
        page.rule.letGo()
        page.jump(to: 2400)
        #expect(page.rule.folded)
    }

    @Test func 从最底下往上翻就收_往下拽过头不算() {
        var page = Page(at: 2400)
        page.drag(80)
        #expect(!page.rule.folded)
        page.jump(to: 2400)
        page.drag(-80)
        #expect(page.rule.folded)
    }

    @Test func 不是手带的不收() {
        var page = Page(at: 1000)
        page.jump(to: 2400)
        page.height = 4000
        page.jump(to: 3400)
        #expect(!page.rule.folded)
    }

    @Test func 手按着时来了新内容不算挪() {
        var page = Page(at: 2400)
        page.rule.grab()
        page.height = 4000
        page.jump(to: 3400)
        #expect(!page.rule.folded)
    }

    @Test func 到最顶上放开_在顶上蹭来蹭去不闪() {
        var page = Page(at: 300)
        page.swipe(-200)
        #expect(page.rule.folded)
        page.jump(to: 20)
        #expect(page.rule.folded)
        page.jump(to: 0)
        #expect(!page.rule.folded)
        for by in [-30, 15, -10, 12, -40] as [CGFloat] {
            page.swipe(by)
            #expect(!page.rule.folded)
        }
        page.swipe(200)
        #expect(page.rule.folded)
    }

    @Test func 从顶上滑开一小段_停下就收() {
        var page = Page(at: 0)
        page.drag(40)
        #expect(!page.rule.folded)
        page.rule.rest()
        #expect(page.rule.folded)
    }

    @Test func 离顶上很近时一把来回_半路不变() {
        var page = Page(at: 50)
        for by in [-50, 45, -45, 50, -50] as [CGFloat] {
            page.drag(by)
            #expect(!page.rule.folded)
        }
        page.rule.rest()
        #expect(!page.rule.folded)
    }

    /// 只比一屏多一点点的：滑得动就收得起来，两头出发都一样。
    @Test(arguments: [2, 5, 23, 59, 60, 61] as [CGFloat]) func 滑得动一点点也收(range: CGFloat) {
        var page = Page(height: 600 + range, at: range)
        page.swipe(-range * 0.6)
        #expect(page.rule.folded)
        page.swipe(-range)
        #expect(!page.rule.folded)
        page.swipe(range)
        #expect(page.rule.folded)
        page.swipe(80)
        #expect(page.rule.folded)
    }

    @Test(arguments: [5, 23, 59] as [CGFloat]) func 滑得动一点点的_从底下一把翻到顶_半路不收(range: CGFloat) {
        var page = Page(height: 600 + range, at: range)
        page.rule.grab()
        for step in 1...10 {
            page.jump(to: range * (1 - CGFloat(step) / 10))
            #expect(!page.rule.folded)
        }
        page.rule.rest()
        #expect(!page.rule.folded)
    }

    @Test func 点标题放开_惯性没停也不马上又收() {
        var page = Page(at: 1000)
        page.drag(-100)
        page.rule.unfold()
        page.jump(to: 700)
        #expect(!page.rule.folded)
        page.drag(-30)
        #expect(page.rule.folded)
    }

    @Test func 不足一屏一直展开() {
        var page = Page(height: 400, at: 0)
        for by in [-150, 150] as [CGFloat] { page.swipe(by) }
        #expect(!page.rule.folded)
    }

    @Test func 内容变短到滑不动就放开() {
        var page = Page(at: 1000)
        page.drag(-100)
        page.height = 400
        page.jump(to: 0)
        #expect(!page.rule.folded)
    }
}
