import AppKit
import WebKit

struct ComputerPreviewRequest: Equatable {
  let id: String
  let taskId: String
  let sessionId: String
  let turnStartedAt: String

  init?(_ body: [String: Any]) {
    guard let id = body["id"] as? String, let task = body["taskId"] as? String,
          let session = body["sessionId"] as? String, let turn = body["turnStartedAt"] as? String,
          [id, task, session, turn].allSatisfy({ !$0.isEmpty && $0.count <= 256 }),
          task.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
    self.id = id; taskId = task; sessionId = session; turnStartedAt = turn
  }

  func target(in data: Data) -> ComputerCaptureTarget? {
    guard let runtime = try? JSONDecoder().decode(Runtime.self, from: data), let frame = runtime.computer,
          frame.sessionId == sessionId, frame.turnStartedAt == turnStartedAt,
          let target = frame.target, !target.application.isEmpty else { return nil }
    return target
  }

  private struct Runtime: Decodable {
    let computer: Frame?
    struct Frame: Decodable {
      let sessionId: String
      let turnStartedAt: String
      let target: ComputerCaptureTarget?
    }
  }
}

@MainActor
final class ComputerPreviewBridge: NSObject, WKScriptMessageHandler {
  static let messageName = "naviComputerPreview"
  private weak var webView: WKWebView?
  private let origin: URL
  private let local: Bool
  private var request: ComputerPreviewRequest?
  private var runner: Task<Void, Never>?
  private var capture: ComputerPreviewCapturing?
  private var captureGeneration: UUID?
  private let hasPermission: () -> Bool
  private let askPermission: @MainActor () async -> String?
  /// 上一次要权限没办成的原因；页面重连、刷新后仍要看得到，所以记在这里，由 run 每轮带上。
  private var permissionProblem: String?
  private let makeCapture: () -> ComputerPreviewCapturing
  private var heartbeat = Date.distantPast
  private var validated = Date.distantPast
  private var sending = false
  private let network = URLSession(configuration: .ephemeral, delegate: NoPreviewRedirect(), delegateQueue: nil)

  init(webView: WKWebView, origin: URL, local: Bool,
       hasPermission: @escaping () -> Bool = { CGPreflightScreenCaptureAccess() },
       askPermission: @escaping @MainActor () async -> String? = { await ScreenRecordingAccess.shared.ask() },
       makeCapture: @escaping () -> ComputerPreviewCapturing = { ComputerPreviewStream() }) {
    self.webView = webView; self.origin = origin; self.local = local
    self.hasPermission = hasPermission; self.askPermission = askPermission; self.makeCapture = makeCapture
    super.init()
    webView.configuration.userContentController.add(WeakComputerPreviewHandler(self), name: Self.messageName)
  }

  func stop() {
    request = nil
    runner?.cancel(); runner = nil
    capture?.stop(); capture = nil
    captureGeneration = nil
    sending = false
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, sameOrigin(message.frameInfo.request.url), sameOrigin(webView?.url),
          let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    if !local {
      if action == "start", let id = body["id"] as? String {
        webView?.callAsyncJavaScript(Self.deliver, arguments: ["payload": ["id": id, "state": "error", "error": "远程实例不支持本机实时画面"]], in: nil, in: .page, completionHandler: nil)
      }
      return
    }
    if action == "stop", body["id"] as? String == request?.id { stop(); return }
    if action == "heartbeat", body["id"] as? String == request?.id { heartbeat = Date(); return }
    if action == "permission", body["id"] as? String == request?.id {
      Task { [weak self] in
        guard let ask = self?.askPermission else { return }
        let problem = await ask()
        self?.permissionProblem = problem
      }
      return
    }
    guard action == "start", let next = ComputerPreviewRequest(body) else { return }
    stop(); request = next; heartbeat = Date()
    runner = Task { [weak self] in await self?.run(next) }
  }

  private func run(_ current: ComputerPreviewRequest) async {
    var previous: ComputerCaptureTarget?
    while alive(current) {
      do {
        guard let target = try await loadTarget(current), alive(current) else {
          finish(current, state: "ended"); return
        }
        validated = Date()
        if !hasPermission() {
          capture?.stop(); capture = nil; captureGeneration = nil
          publish(current, ["state": "permission", "error": permissionProblem ?? "允许 Navi 录制屏幕后，才能连续显示操作画面"])
        } else if target != previous || capture == nil {
          capture?.stop()
          let stream = makeCapture()
          let generation = UUID()
          captureGeneration = generation
          capture = stream; previous = target
          stream.onFrame = { [weak self] data in
            DispatchQueue.main.async {
              if self?.captureGeneration == generation { self?.publishFrame(current, data: data) }
            }
          }
          stream.onFailure = { [weak self] message in
            DispatchQueue.main.async {
              if self?.captureGeneration == generation { self?.finish(current, state: "error", error: message) }
            }
          }
          try await stream.start(target)
          guard alive(current) else { stream.stop(); return }
        }
      } catch {
        finish(current, state: "error", error: error.localizedDescription); return
      }
      try? await Task.sleep(nanoseconds: 1_000_000_000)
    }
    if request?.id == current.id { finish(current, state: "ended") }
  }

  private func alive(_ current: ComputerPreviewRequest) -> Bool {
    request?.id == current.id && !Task.isCancelled && Date().timeIntervalSince(heartbeat) < 4 && sameOrigin(webView?.url)
  }

  private func loadTarget(_ current: ComputerPreviewRequest) async throws -> ComputerCaptureTarget? {
    guard let webView else { return nil }
    let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
    guard alive(current) else { return nil }
    var call = URLRequest(url: origin.appendingPathComponent("api/tasks/\(current.taskId)/runtime"), timeoutInterval: 2)
    call.cachePolicy = .reloadIgnoringLocalCacheData
    let matching = cookies.filter { $0.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")) == origin.host
      && (!$0.isSecure || origin.scheme == "https") }
    call.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: matching)
    let (data, response) = try await network.data(for: call)
    guard let response = response as? HTTPURLResponse, response.statusCode == 200, sameOrigin(response.url) else {
      throw NSError(domain: "NaviComputerPreview", code: 2, userInfo: [NSLocalizedDescriptionKey: "实时画面连接已失效，请重新连接"])
    }
    return current.target(in: data)
  }

  private func publishFrame(_ current: ComputerPreviewRequest, data: Data) {
    guard alive(current), Date().timeIntervalSince(validated) < 3, !sending, let webView else { return }
    sending = true
    let payload: [String: Any] = ["id": current.id, "state": "frame", "image": "data:image/jpeg;base64,\(data.base64EncodedString())"]
    webView.callAsyncJavaScript(Self.deliver, arguments: ["payload": payload], in: nil, in: .page) { [weak self] _ in
      if self?.request?.id == current.id { self?.sending = false }
    }
  }

  private func publish(_ current: ComputerPreviewRequest, _ value: [String: Any]) {
    guard request?.id == current.id, sameOrigin(webView?.url) else { return }
    var payload = value; payload["id"] = current.id
    webView?.callAsyncJavaScript(Self.deliver, arguments: ["payload": payload], in: nil, in: .page, completionHandler: nil)
  }

  private func finish(_ current: ComputerPreviewRequest, state: String, error: String = "") {
    guard request?.id == current.id else { return }
    publish(current, ["state": state, "error": error])
    stop()
  }

  private func sameOrigin(_ url: URL?) -> Bool {
    guard let url else { return false }
    return url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
  }

  private static let deliver = "window.dispatchEvent(new CustomEvent('navi:computer-preview', {detail: payload}));"
}

/// 向系统要录屏权限。
///
/// 系统把授权记在授权那一刻的签名上。0.4.1 及以前的签名每一版都变（见 scripts/sign-app.sh），那时留下的
/// 记录在系统设置里开关仍开着，对现在这一版却不作数；有它占着，系统既不再弹窗，拨开关也看不出要拨什么。
/// 所以没有权限时先清掉这个包标识的旧记录再要。每次打开 app 只清成一次：再往后的记录就是这一版自己的了；
/// 没清成不算数，下次点还会再清。
@MainActor
final class ScreenRecordingAccess {
  static let shared = ScreenRecordingAccess()
  static let forgetFailed = "旧的录屏授权没能清掉，请再点一次；仍不行就在系统设置里删掉 Navi 再重新添加"
  private let granted: () -> Bool
  private let request: () -> Bool
  private let forget: () async -> Bool
  private let openSettings: @MainActor () -> Void
  private var forgotten = false
  private var asking: Task<String?, Never>?

  init(granted: @escaping () -> Bool = { CGPreflightScreenCaptureAccess() },
       request: @escaping () -> Bool = { CGRequestScreenCaptureAccess() },
       forget: @escaping () async -> Bool = ScreenRecordingAccess.forgetRecord,
       openSettings: @escaping @MainActor () -> Void = ScreenRecordingAccess.openPrivacySettings) {
    self.granted = granted; self.request = request; self.forget = forget; self.openSettings = openSettings
  }

  /// 返回没办成的原因；nil = 已有权限，或已经向系统要了。正在要的时候再点，等同一次的结果。
  func ask() async -> String? {
    if let asking { return await asking.value }
    if granted() { return nil }
    let task = Task { () -> String? in
      if !forgotten { forgotten = await forget() }
      if !request() { openSettings() }
      return forgotten ? nil : Self.forgetFailed
    }
    asking = task
    defer { asking = nil }
    return await task.value
  }

  private static func forgetRecord() async -> Bool {
    // 没有包标识（裸可执行文件）就没有按包标识记的授权可清。
    guard let id = Bundle.main.bundleIdentifier else { return true }
    return await succeeds("/usr/bin/tccutil", ["reset", "ScreenCapture", id], within: 5)
  }

  /// 命令在时限内正常退出且退出码为 0。到点杀掉：隐私服务卡住时不能让按钮一直没反应。
  nonisolated static func succeeds(_ command: String, _ arguments: [String], within seconds: TimeInterval) async -> Bool {
    await withCheckedContinuation { (done: CheckedContinuation<Bool, Never>) in
      let process = Process()
      process.executableURL = URL(fileURLWithPath: command)
      process.arguments = arguments
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      process.terminationHandler = { done.resume(returning: $0.terminationReason == .exit && $0.terminationStatus == 0) }
      do { try process.run() } catch {
        process.terminationHandler = nil
        done.resume(returning: false)
        return
      }
      DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
      }
    }
  }

  private static func openPrivacySettings() {
    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
      NSWorkspace.shared.open(url)
    }
  }
}

private final class WeakComputerPreviewHandler: NSObject, WKScriptMessageHandler {
  private weak var target: ComputerPreviewBridge?
  init(_ target: ComputerPreviewBridge) { self.target = target }
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    target?.userContentController(controller, didReceive: message)
  }
}

private final class NoPreviewRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}
