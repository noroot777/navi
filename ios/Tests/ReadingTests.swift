import Foundation
import Testing
@testable import NaviCore

struct ReadingTests {
    private func plain(_ blocks: [Markdown.Block]) -> [String] {
        func text(_ value: AttributedString) -> String { String(value.characters) }
        return blocks.map { block in
            switch block {
            case .heading(let level, let value): "h\(level) \(text(value))"
            case .paragraph(let value): "p \(text(value))"
            case .code(let value): "code \(value)"
            case .list(let items): "list[" + items.map { "\($0.marker) \(plain($0.blocks).joined(separator: " / "))" }.joined(separator: "; ") + "]"
            case .quote(let inner): "quote(\(plain(inner).joined(separator: " / ")))"
            case .table(let head, let rows): "table \(head.map(text)) \(rows.map { $0.map(text) })"
            case .rule: "rule"
            case .task(let id): "task \(id)"
            }
        }
    }

    /// 行内拆成「文字<样式>」。
    private func runs(_ source: String) -> [String] {
        let value = Markdown.inline(source)
        return value.runs.map { run in
            let intent = run.inlinePresentationIntent ?? []
            let marks = [intent.contains(.stronglyEmphasized) ? "b" : "", intent.contains(.emphasized) ? "i" : "", intent.contains(.code) ? "c" : "",
                         intent.contains(.strikethrough) ? "s" : "", run.link.map { "→\($0.absoluteString)" } ?? ""].joined()
            return String(value[run.range].characters) + (marks.isEmpty ? "" : "<\(marks)>")
        }
    }

    @Test func 段落列表引用代码表格() {
        #expect(plain(Markdown.parse("# 标题\n一段\n还是这段\n\n---\n- 甲\n  - 甲一\n  - 甲二\n\n  甲的第二段\n- 乙\n接着乙\n\n1. 一\n\n2) 二\n\n> 引用\n> - 里面\n\n完")) == [
            "h1 标题", "p 一段\n还是这段", "rule", "list[• p 甲 / list[• p 甲一; • p 甲二] / p 甲的第二段; • p 乙\n接着乙]", "list[1. p 一; 2. p 二]", "quote(p 引用 / list[• p 里面])", "p 完",
        ])
        #expect(plain(Markdown.parse("- 项\n  ```swift\n  let a = 1\n    b\n  ```\n````\n```\n````\n没关上\n~~~\nx")) == ["list[• p 项 / code let a = 1\n  b]", "code ```", "p 没关上", "code x"])
        #expect(plain(Markdown.parse("| 名 | 值 |\n|---|:-:|\n| `a|b` | 1 \\| 2 |\n| 少 |\n后面")) == ["table [\"名\", \"值\"] [[\"a|b\", \"1 | 2\"], [\"少\", \"\"]]", "p 后面"])
        #expect(plain(Markdown.parse("a | b\n不是表")) == ["p a | b\n不是表"])
        #expect(plain(Markdown.parse("#没空格\n-没空格\n一\r\n二")) == ["p #没空格\n-没空格\n一\n二"])
        #expect(Markdown.parse("") == [] && Markdown.parse("\n \n") == [])
        #expect(!Markdown.parse(String(repeating: ">", count: 500) + "深").isEmpty, "套得再深也不崩")
        #expect(!Markdown.parse((0..<200).map { String(repeating: "  ", count: $0) + "- x" }.joined(separator: "\n")).isEmpty)
    }

    @Test(arguments: [
        ("**“这样”**写，*斜*", ["“这样”<b>", "写，", "斜<i>"]),
        ("**粗里`c`和*斜***完", ["粗里<b>", "c<bc>", "和<b>", "斜<bi>", "完"]),
        ("snake_case_name 和 2 * 3 * 4", ["snake_case_name 和 2 * 3 * 4"]),
        ("`**原样**` ``a`b`` ~~删~~ ~一~", ["**原样**<c>", " ", "a`b<c>", " ", "删<s>", " ~一~"]),
        ("没关上的 **粗 和 `码", ["没关上的 **粗 和 `码"]),
        (#"\*不是斜\* C:\Users"#, [#"*不是斜* C:\Users"#]),
        ("看[文档](https://a.b/c_(d))。", ["看", "文档<→https://a.b/c_(d)>", "。"]),
        ("[Address.swift](/Users/me/x.swift)", ["Address.swift"]),
        ("![图](output/a.png)和![](https://a.b/i.png)", ["图和", "https://a.b/i.png<→https://a.b/i.png>"]),
        ("见https://a.b/x?y=1，还有<https://c.d>", ["见", "https://a.b/x?y=1<→https://a.b/x?y=1>", "，还有", "https://c.d<→https://c.d>"]),
        ("数组[0](见下)和[空]", ["数组0和[空]"]),
    ])
    func 行内样式(_ source: String, _ expected: [String]) { #expect(runs(source) == expected) }

    // MARK: 会话排成一行行

    private func session(_ id: String, _ role: String = "single", start: String, end: String? = nil) throws -> Session {
        try JSONDecoder().decode(Session.self, from: Data(#"{"id":"\#(id)","role":"\#(role)","agentType":"claude","startedAt":"\#(start)"\#(end.map { ",\"endedAt\":\"\($0)\"" } ?? "")}"#.utf8))
    }
    private func at(_ minute: Int) -> String { "2026-12-30T10:\(minute < 10 ? "0" : "")\(minute):00.000Z" }
    private func line(_ json: String) -> String { "\u{1e}\(json)" }
    private func sketch(_ rows: [ConversationRow]) -> [String] {
        rows.map { row in
            switch row.content {
            case .agent(let source, _, let speaker, let start, let end):
                "\(speaker) \(start.map { Instant.iso($0).dropFirst(14).prefix(2) } ?? "-")~\(end.map { Instant.iso($0).dropFirst(14).prefix(2) } ?? "") \(source)"
            case .user(let said, _): "我 \(said.text)"
            case .notes(let notes): "注 \(notes.map(\.text).joined(separator: "|"))"
            case .bot: "Bot"
            }
        }
    }

    @Test func 旁注不劈开一段话审查按时间插进来() throws {
        let turn = at(0)
        let main = [
            line(#"{"t":"agent","seq":2,"turnStartedAt":"\#(turn)","at":"\#(at(1))"}"#), "先看", "",
            line(#"{"t":"system","text":"预约了审查","aside":true,"at":"\#(at(2))","seq":3,"turnStartedAt":"\#(turn)"}"#),
            line(#"{"t":"agent","seq":4,"turnStartedAt":"\#(turn)","at":"\#(at(3))"}"#), "再说", "",
            line(#"{"t":"agentEnd","at":"\#(at(4))","seq":5,"turnStartedAt":"\#(turn)"}"#),
            line(#"{"t":"user","text":"【审查没过】照这几条改","by":"system","at":"\#(at(10))","seq":6}"#),
            line(#"{"t":"agent","seq":7,"turnStartedAt":"\#(at(10))","at":"\#(at(11))"}"#), "改好了",
            line(#"{"t":"agentEnd","at":"\#(at(12))","seq":8,"turnStartedAt":"\#(at(10))"}"#),
            line(#"{"t":"user","text":"再看看","at":"\#(at(20))","seq":9}"#),
            line(#"{"t":"agent","seq":10,"turnStartedAt":"\#(at(20))","at":"\#(at(21))"}"#), "正在看",
        ].joined(separator: "\n")
        let review = [line(#"{"t":"agent","seq":1,"turnStartedAt":"\#(at(5))","at":"\#(at(6))"}"#), "有一处要改", line(#"{"t":"agentEnd","at":"\#(at(7))","seq":2}"#)].joined(separator: "\n")
        let rows = Conversation.rows([
            .init(session: try session("a", start: at(0)), output: main, notices: [SessionNotice(at: at(22), text: "上游在重试")]),
            .init(session: try session("b", "reviewer", start: at(5), end: at(7)), output: review, notices: []),
        ], taskEndedAt: nil)
        #expect(sketch(rows) == [
            "claude 00~04 先看\n再说", "注 预约了审查", "审查 · claude 05~07 有一处要改", "注 【审查没过】照这几条改", "claude 10~12 改好了", "我 再看看", "claude 20~ 正在看", "注 上游在重试",
        ])
        #expect(Set(rows.map(\.id)).count == rows.count)
    }

    @Test func 没有记录号的老会话() throws {
        let text = ["第一段", line(#"{"t":"user","text":"继续","at":"\#(at(5))"}"#), "第二段", line(#"{"t":"system","text":"〔系统〕继续（从中断处）","at":"\#(at(8))"}"#), line(#"{"t":"system","text":"又一句","at":"\#(at(9))"}"#), "第三段"].joined(separator: "\n")
        let rows = Conversation.rows([.init(session: try session("a", start: at(1), end: at(30)), output: text, notices: [])], taskEndedAt: nil)
        #expect(sketch(rows) == ["claude 01~05 第一段", "我 继续", "claude 05~08 第二段", "注 继续（从中断处）|又一句", "claude 09~30 第三段"])
    }

    // MARK: 时刻、问答、技能、路径

    @Test func 时刻怎么说() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Asia/Shanghai"))
        let now = try #require(Instant.parse("2026-12-30T12:00:00.000Z"))
        func ago(_ hours: Double) -> String { Instant.ago(now.addingTimeInterval(-hours * 3600), now: now, calendar: calendar) }
        #expect([ago(-1), ago(0.5), ago(20), ago(25), ago(50), ago(24 * 364)] == ["刚刚", "30 分钟前", "20 小时前", "昨天", "12月28日", "2025年12月31日"])
        #expect([5, 65, 3700, 90000].map(Instant.duration) == ["5s", "1m 5s", "1h 1m", "1d 1h 0m"])
        #expect(Instant.parse("2026-12-30T12:00:00Z") == now && Instant.parse("昨天") == nil)
        #expect(Instant.iso(now) == "2026-12-30T12:00:00.000Z")
    }

    @Test func 答案和技能() throws {
        #expect(Answer.toggle("甲", in: "") == "甲" && Answer.toggle("乙", in: "甲\n") == "甲\n乙")
        #expect(Answer.toggle("甲", in: "甲\n乙") == "乙" && Answer.toggle("乙", in: "不要乙") == "不要乙\n乙", "占整行的才算勾上")
        #expect(UserText("【答复】\n1. 甲\n2. 乙").text == "1. 甲\n2. 乙" && UserText("说【答复】").text == "说【答复】")
        let skills = try JSONDecoder().decode(SkillList.self, from: Data(#"{"skills":[{"command":"/compact","native":true},{"command":"/codex:rescue"},{"command":"/commit"},3]}"#.utf8)).skills
        #expect(SlashQuery("/CO")?.matches(skills).map(\.command) == ["/compact", "/codex:rescue", "/commit"])
        #expect(SlashQuery("看看 /res")?.matches(skills).map(\.command) == ["/codex:rescue"])
        #expect(SlashQuery("看看，/")?.matches(skills).map(\.command) == ["/codex:rescue", "/commit"], "命令行自己的只在开头给")
        #expect(SlashQuery("看看 /res")?.apply(skills[1]) == "看看 /codex:rescue ")
        for text in ["a/b", "https:/", "/a b", "看看", ""] { #expect(SlashQuery(text) == nil, "\(text)") }
    }

    @Test func 项目放哪儿() {
        #expect(ProjectPath.directory(for: "a/b: c") == "a-b- c")
        #expect(ProjectPath.full(home: "/srv/me/", tail: "x", free: "") == "/srv/me/x")
        #expect(ProjectPath.full(home: #"D:\navi\me"#, tail: "x", free: "") == #"D:\navi\me\x"#)
        #expect(ProjectPath.full(home: "/srv/me", tail: " ", free: "/etc") == nil && ProjectPath.full(home: nil, tail: "x", free: " ~/c ") == "~/c")
    }

    @Test func 归档顺手清了什么() throws {
        func said(_ json: String) throws -> String? { try JSONDecoder().decode(ArchiveCleanup.self, from: Data(json.utf8)).summary }
        #expect(try said(#"{"mode":"none"}"#) == nil)
        #expect(try said(#"{"mode":"both","items":[{"path":"/w","branch":"navi/x","worktreeRemoved":true,"branchDeleted":false,"branchError":"还没合并"}]}"#) == "已清理 工作区；分支 navi/x 还留着（还没合并）")
    }

    @Test func 执行器在那台电脑上不成立时顺移() throws {
        let profiles = try JSONDecoder().decode([ExecutorProfile].self, from: Data(#"[{"id":"e1","name":"codex@cpa","type":"codex","isDefault":true,"model":"gpt-5.5"}]"#.utf8))
        func roster(_ found: [String]?) -> ExecutorRoster { ExecutorRoster(profiles: profiles, providers: [], detected: found.map { $0.map { DetectedAgent(type: $0, available: true) } }) }
        let claude = ExecutorPick(agentType: "claude")
        #expect(roster(["codex", "claude"]).usable(claude) == claude)
        #expect(roster(["codex"]).usable(claude) == ExecutorPick(agentType: "codex"))
        #expect(roster([]).usable(claude) == ExecutorPick(agentType: "codex", executorId: "e1"), "没探到也还有注册过的")
        #expect(!roster(nil).isEmpty && !roster([]).isEmpty && ExecutorRoster(profiles: [], providers: [], detected: []).isEmpty)
        #expect(roster(["claude"]).options(for: claude).map(\.id) == ["default:claude", "e1"])
        var pick = claude
        pick.model = "opus"
        #expect(pick.switching(to: "codex", "e1").model == nil && pick.switching(to: "claude", nil).model == "opus")
    }
}
