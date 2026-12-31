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

    @Test func 到最顶上放开_在顶上来回轻滑不闪() {
        var page = Page(at: 300)
        page.drag(-200)
        #expect(page.rule.folded)
        page.jump(to: 20)
        #expect(page.rule.folded)
        page.jump(to: 0)
        #expect(!page.rule.folded)
        for by in [-30, 50, -50, 40, -60] as [CGFloat] {
            page.drag(by)
            #expect(!page.rule.folded)
        }
        page.jump(to: 0)
        page.drag(200)
        #expect(page.rule.folded)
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
        for by in [-150, 150] as [CGFloat] { page.drag(by) }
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
