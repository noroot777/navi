import Foundation

/// 时刻怎么读、怎么写给人看。
enum Instant {
    private static let precise = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let plain = Date.ISO8601FormatStyle()

    static func parse(_ text: String) -> Date? {
        (try? precise.parse(text)) ?? (try? plain.parse(text))
    }

    static func iso(_ date: Date) -> String { precise.format(date) }

    /// 「06/13 15:35」。
    static func short(_ date: Date, calendar: Calendar = .current) -> String {
        let c = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
        return String(format: "%02d/%02d %02d:%02d", c.month!, c.day!, c.hour!, c.minute!)
    }

    /// 「12-21 16:07」，跨年才带年份。
    static func seen(_ date: Date, now: Date = .now, calendar: Calendar = .current) -> String {
        let c = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let day = String(format: "%02d-%02d %02d:%02d", c.month!, c.day!, c.hour!, c.minute!)
        return c.year == calendar.component(.year, from: now) ? day : "\(c.year!)-\(day)"
    }

    /// 多久以前：列表里一眼看新旧用。过了昨天就给日期，跨年才带年份。
    static func ago(_ date: Date, now: Date = .now, calendar: Calendar = .current) -> String {
        let minutes = Int((now.timeIntervalSince(date) / 60).rounded(.down))
        if minutes < 1 { return "刚刚" }
        if minutes < 60 { return "\(minutes) 分钟前" }
        if minutes < 24 * 60 { return "\(minutes / 60) 小时前" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: calendar.startOfDay(for: now)), date >= yesterday { return "昨天" }
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        let day = "\(c.month!)月\(c.day!)日"
        return c.year == calendar.component(.year, from: now) ? day : "\(c.year!)年\(day)"
    }

    static func duration(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        let (d, h, m) = (s / 86400, s % 86400 / 3600, s % 3600 / 60)
        if d > 0 { return "\(d)d \(h)h \(m)m" }
        if h > 0 { return "\(h)h \(m)m" }
        if m > 0 { return "\(m)m \(s % 60)s" }
        return "\(s)s"
    }
}
