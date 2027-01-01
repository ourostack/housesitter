import AVFoundation
import CoreVideo
import CryptoKit
import Foundation

enum MovieFailure: Error {
    case invalid(String)
}

// Internal collector adapter: decode the original file, never make a substitute or a poster frame.
do {
    guard CommandLine.arguments.count == 3 else { throw MovieFailure.invalid("Expected the original movie and its digest") }
    let url = URL(fileURLWithPath: CommandLine.arguments[1])
    func digest() throws -> String {
        SHA256.hash(data: try Data(contentsOf: url)).map { String(format: "%02x", $0) }.joined()
    }
    let expectedDigest = CommandLine.arguments[2]
    guard try digest() == expectedDigest else { throw MovieFailure.invalid("The original movie changed before decoding") }
    let asset = AVURLAsset(url: url)
    let duration = try await asset.load(.duration)
    let tracks = try await asset.loadTracks(withMediaType: .video)
    guard !tracks.isEmpty else { throw MovieFailure.invalid("No playable video track") }
    var decoded = [[String: Any]]()
    for track in tracks {
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw MovieFailure.invalid("Video cannot be decoded") }
        reader.add(output)
        guard reader.startReading() else { throw MovieFailure.invalid("Video decoder did not start: \(String(describing: reader.error))") }
        var frames = 0, width = 0, height = 0
        var fingerprints = Set<Data>()
        while try autoreleasepool(invoking: {
            guard let sample = output.copyNextSampleBuffer() else { return false }
            guard CMSampleBufferDataIsReady(sample), let image = CMSampleBufferGetImageBuffer(sample) else {
                throw MovieFailure.invalid("A video sample has no decoded image")
            }
            let nextWidth = CVPixelBufferGetWidth(image), nextHeight = CVPixelBufferGetHeight(image)
            guard nextWidth > 0, nextHeight > 0, frames == 0 || (width == nextWidth && height == nextHeight) else {
                throw MovieFailure.invalid("Invalid/changing decoded video dimensions")
            }
            width = nextWidth
            height = nextHeight
            guard CVPixelBufferLockBaseAddress(image, .readOnly) == kCVReturnSuccess else {
                throw MovieFailure.invalid("A decoded image cannot be read")
            }
            defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
            guard let base = CVPixelBufferGetBaseAddress(image) else { throw MovieFailure.invalid("A decoded image has no pixels") }
            let stride = CVPixelBufferGetBytesPerRow(image)
            guard stride >= width * 4 else { throw MovieFailure.invalid("Invalid decoded pixel stride") }
            var fingerprint = SHA256()
            if stride == width * 4 {
                fingerprint.update(data: Data(bytes: base, count: stride * height))
            } else {
                for row in 0..<height { fingerprint.update(data: Data(bytes: base.advanced(by: row * stride), count: width * 4)) }
            }
            fingerprints.insert(Data(fingerprint.finalize()))
            frames += 1
            return true
        }) {}
        guard reader.status == .completed, frames > 1, fingerprints.count > 1 else {
            throw MovieFailure.invalid("Video did not decode completely: \(String(describing: reader.error))")
        }
        decoded.append(["id": Int(track.trackID), "frames": frames, "width": width, "height": height, "distinctFrames": fingerprints.count])
    }
    guard try digest() == expectedDigest else { throw MovieFailure.invalid("The original movie changed during decoding") }
    let result: [String: Any] = [
        "decoder": "AVFoundation", "status": "completed", "sha256": expectedDigest,
        "seconds": CMTimeGetSeconds(duration), "tracks": decoded
    ]
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
} catch {
    FileHandle.standardError.write(Data("Native movie decode failed: \(error)\n".utf8))
    exit(1)
}
