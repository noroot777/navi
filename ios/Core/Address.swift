import Foundation

/// 人填的（或者扫到的）地址变成能拿去试的网址。「100.92.1.2」「mac-mini」「navi.example.com」都收，不要求写 http:// 和端口；
/// 二维码里那条（`http://<地址>/?pair=<码>`）也从这里进。没写协议的公网名字只试 https：key 要过公网。
struct Address: Equatable, Sendable {
    /// 依次可试的网址（只有协议、主机和端口），至少一个。
    var urls: [String]
    /// 二维码里那个一次性的码。
    var pairCode: String?

    static let defaultPort = 4317

    /// 看不出是个地址时回 nil。
    init?(_ input: String) {
        // 中文键盘打出来的冒号、句号、斜杠。
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacing("：", with: ":").replacing("。", with: ".").replacing("．", with: ".").replacing("／", with: "/")
        guard !text.isEmpty, !text.contains(where: \.isWhitespace) else { return nil }
        let scheme = text.firstMatch(of: /^([A-Za-z][A-Za-z0-9+.\-]*):\/\//).map { $0.1.lowercased() }
        if let scheme, scheme != "http", scheme != "https" { return nil }
        guard let parts = URLComponents(string: scheme == nil ? "http://\(text)" : text),
              let host = parts.host?.lowercased(), !host.isEmpty, host.wholeMatch(of: /[a-z0-9.\-_\[\]:]+/) != nil else { return nil }
        // 只写了一半的端口（「mac:」）和没有的一样；写了却不是数字的（「S:home」）不是地址。
        if parts.port == nil, let tail = parts.percentEncodedHost.flatMap({ text.range(of: $0) }).map({ text[$0.upperBound...] }),
           tail.hasPrefix(":"), tail.dropFirst().first.map({ $0 != "/" }) ?? false { return nil }
        func at(_ scheme: String, _ port: Int? = nil) -> String { "\(scheme)://\(host)\(port.map { ":\($0)" } ?? "")" }
        let code = parts.queryItems?.first { $0.name == "pair" }?.value?.trimmingCharacters(in: .whitespaces)
        pairCode = code?.isEmpty == false ? code : nil
        let port = parts.port

        if scheme == "https" || pairCode != nil || (scheme != nil && port != nil) {
            urls = [at(scheme ?? "http", port)]
        } else if scheme != nil {
            urls = [at("http"), at("http", Self.defaultPort)]
        } else if !Host.isPrivate(host) {
            urls = [at("https", port)]
        } else if port != nil {
            urls = [at("http", port), at("https", port)]
        } else {
            // tailscale serve 发的是 https；没开它就是电脑上直接听着的那个端口。
            urls = host.hasSuffix(".ts.net") ? [at("https"), at("http", Self.defaultPort)] : [at("http", Self.defaultPort)]
        }
    }
}

/// 主机名在哪种网里。
enum Host {
    private static func bare(_ host: String) -> String { host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]")) }

    private static func ipv4(_ host: String) -> (Int, Int)? {
        guard let m = bare(host).wholeMatch(of: /(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}/) else { return nil }
        return (Int(m.1)!, Int(m.2)!)
    }

    static func isLoopback(_ host: String) -> Bool {
        let h = bare(host)
        return h == "localhost" || h.hasSuffix(".localhost") || h == "::1" || ipv4(h)?.0 == 127
    }

    /// Tailscale 分的地址（100.64/10、fd7a:115c:a1e0::/48）和它的主机名。走 WireGuard，http 也不是明文。
    static func isTailscale(_ host: String) -> Bool {
        if bare(host).hasSuffix(".ts.net") || bare(host).hasPrefix("fd7a:115c:a1e0:") { return true }
        guard let ip = ipv4(host) else { return false }
        return ip.0 == 100 && (64...127).contains(ip.1)
    }

    /// 回环、私有网段、Tailscale、`.local`、不带点的机器名：这些地址上的 http 不出这张网。
    static func isPrivate(_ host: String) -> Bool {
        if isLoopback(host) || isTailscale(host) { return true }
        let h = bare(host)
        // IPv6 的内网段（fc00::/7）和链路本地（fe80::/10）。
        if h.contains(":") { return h.prefixMatch(of: /f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:/) != nil }
        guard let ip = ipv4(h) else { return h.hasSuffix(".local") || !h.contains(".") }
        return ip.0 == 10 || (ip.0 == 192 && ip.1 == 168) || (ip.0 == 172 && (16...31).contains(ip.1))
    }

    /// 局域网里的：头一次访问时系统会先问「允许访问本地网络」。
    static func isLan(_ host: String) -> Bool { isPrivate(host) && !isLoopback(host) && !isTailscale(host) }
}

extension String {
    /// 网址里的主机名；不是网址时是空串。
    var urlHost: String { URLComponents(string: self)?.host ?? "" }

    /// 给人看的那一段：主机名，端口不是默认的才带。
    var hostLabel: String {
        guard let parts = URLComponents(string: self), let host = parts.host else { return self }
        return parts.port.map { $0 == Address.defaultPort ? host : "\(host):\($0)" } ?? host
    }

    /// 公网上的 http：key 会明文过去。
    var sendsInClear: Bool { hasPrefix("http://") && !Host.isPrivate(urlHost) }

    /// 连不上时说什么：照这个地址是哪一种，给该查的那几样。
    var unreachableText: String {
        let desktop = "电脑上的 Navi 要开着，并打开了「设置 → 桌面应用 → 允许其他设备访问」"
        let host = urlHost
        if !host.isEmpty, Host.isLoopback(host) { return "连不上 \(hostLabel)：在手机上它指的是手机自己，换成电脑的地址" }
        if !host.isEmpty, Host.isTailscale(host) { return "连不上 \(hostLabel)。手机和电脑上的 Tailscale 都要连着；\(desktop)" }
        if !host.isEmpty, Host.isPrivate(host) { return "连不上 \(hostLabel)。手机要和电脑在同一个网络里，并允许 Navi 访问本地网络；\(desktop)" }
        return "连不上 \(hostLabel)。检查网址有没有写错、服务器是不是在运行"
    }

    /// Hub 地址能不能拿来发 key：不能时回一句给人看的原因。
    var hubProblem: String? {
        hasPrefix("https://") || (hasPrefix("http://") && Host.isPrivate(urlHost)) ? nil : "Hub 地址要用 https://：你的 key 会经公网发过去"
    }
}
