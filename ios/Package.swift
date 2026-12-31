// swift-tools-version: 6.0
// 只用来在 Mac 上直接跑 Core 和 Shared 的测试（node ios/scripts/test-core.mjs）。App 自己把它们编进去，不走这个包。
import PackageDescription

let package = Package(
    name: "NaviCore",
    platforms: [.iOS(.v18), .macOS(.v14)],
    targets: [
        .target(name: "NaviCore", path: "Core"),
        .target(name: "NaviShared", path: "Shared"),
        .testTarget(name: "NaviCoreTests", dependencies: ["NaviCore", "NaviShared"], path: "Tests"),
    ]
)
