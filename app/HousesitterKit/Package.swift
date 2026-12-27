// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "HousesitterKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [.library(name: "HousesitterKit", targets: ["HousesitterKit"])],
    targets: [
        .target(name: "HousesitterKit"),
        .testTarget(name: "HousesitterKitTests", dependencies: ["HousesitterKit"]),
        .testTarget(name: "NoticeTests"),
    ]
)
