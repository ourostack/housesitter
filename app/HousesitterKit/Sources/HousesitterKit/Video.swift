import CoreMedia
import Foundation
import Observation

/// One H.264 frame as the KVM sends it (units after 00 00 01), made into what Apple's decoder takes (units after their length).
public struct VideoFrame: Sendable {
    public var isKey: Bool
    var units: [Data] = []

    public init?(_ bytes: Data) {
        let bytes = [UInt8](bytes)
        guard bytes.count > 6, bytes[0] == 1 else { return nil }
        isKey = bytes[1] == 1
        var starts: [Int] = []
        var i = 2
        while i + 2 < bytes.count {
            if bytes[i + 2] > 1 { i += 3 } else if bytes[i] == 0, bytes[i + 1] == 0, bytes[i + 2] == 1 { starts.append(i + 3); i += 3 } else { i += 1 }
        }
        for (n, start) in starts.enumerated() {
            var end = n + 1 < starts.count ? starts[n + 1] - 3 : bytes.count
            while end > start, bytes[end - 1] == 0 { end -= 1 } // the fourth zero of the next start code
            if end > start { units.append(Data(bytes[start..<end])) }
        }
        if units.isEmpty { return nil }
    }

    private func first(_ type: UInt8) -> Data? { units.first { $0[0] & 31 == type } }

    /// What a key frame says of the video: its size and profile. Nil when it has none.
    public func format() -> CMVideoFormatDescription? {
        guard let sps = first(7), let pps = first(8) else { return nil }
        var format: CMVideoFormatDescription?
        sps.withUnsafeBytes { s in
            pps.withUnsafeBytes { p in
                let sets = [s.bindMemory(to: UInt8.self).baseAddress!, p.bindMemory(to: UInt8.self).baseAddress!]
                _ = CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: nil, parameterSetCount: 2, parameterSetPointers: sets, parameterSetSizes: [sps.count, pps.count], nalUnitHeaderLength: 4, formatDescriptionOut: &format)
            }
        }
        return format
    }

    /// The frame, to be shown as soon as it is decoded.
    public func sample(_ format: CMVideoFormatDescription) -> CMSampleBuffer? {
        var data = Data()
        for unit in units where !(7...9).contains(unit[0] & 31) {
            withUnsafeBytes(of: UInt32(unit.count).bigEndian) { data.append(contentsOf: $0) }
            data.append(unit)
        }
        guard !data.isEmpty else { return nil }
        var block: CMBlockBuffer?, sample: CMSampleBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: data.count, blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: data.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr, let block,
              data.withUnsafeBytes({ CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: data.count) }) == noErr else { return nil }
        var size = data.count
        guard CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 0, sampleTimingArray: nil, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr, let sample else { return nil }
        if let all = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true), CFArrayGetCount(all) > 0 {
            let first = unsafeBitCast(CFArrayGetValueAtIndex(all, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(first, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        return sample
    }
}

/// A Mac's screen as it is now.
@MainActor @Observable public final class LiveScreen {
    public enum State: Sendable { case waiting, live, dark, lost }
    public private(set) var state = State.waiting
    /// Why there is no picture, when it's known and isn't the Mac's doing. Shown in place of what ``state`` would say.
    public private(set) var trouble: String?
    public private(set) var size = CGSize(width: 16, height: 9)
    /// Takes each frame, and says whether it could.
    @ObservationIgnored public var show: ((CMSampleBuffer) -> Bool)?
    @ObservationIgnored private var line: Line?
    @ObservationIgnored private var format: CMVideoFormatDescription?
    /// How many key frames in a row had one after them that couldn't be shown, and how many frames were since.
    @ObservationIgnored private var unshown = 0
    @ObservationIgnored private var shown = 0
    @ObservationIgnored private var missed = false
    @ObservationIgnored private var quiet: Task<Void, Never>?

    public init() {}

    public func open(_ kvm: KVM) {
        close()
        (state, trouble, unshown, shown, missed) = (.waiting, nil, 0, 0, false)
        expect()
        line = Line(kvm, "/api/screen") { [weak self] in self?.hear($0) }
    }

    func hear(_ heard: Line.Heard) {
        switch heard {
        case .opened: trouble = nil; expect()
        case .lost, .refused:
            quiet?.cancel()
            format = nil
            state = .lost
            if case .refused = heard { trouble = "It shows its screen only to its owner’s phone, and doesn’t take this one for that." } else { trouble = nil }
        case .text(let text):
            struct Event: Decodable { var event_type: String }
            if (try? JSONDecoder().decode(Event.self, from: text))?.event_type == "media" { line?.send("start", ["type": "video", "format": "h264"]) }
        case .bytes(let data):
            guard let frame = VideoFrame(data) else { return }
            if frame.isKey { missed = false }
            if frame.isKey, let new = frame.format() {
                format = new
                let d = CMVideoFormatDescriptionGetDimensions(new)
                size = CGSize(width: Int(d.width), height: Int(d.height))
            }
            guard let format, let sample = frame.sample(format) else { return }
            guard show?(sample) == true else {
                // The next is offered all the same: this only ever changes the words.
                (unshown, shown, missed) = (missed ? unshown : unshown + 1, 0, true)
                // Frames keep coming and can't be shown. The Mac is fine.
                if unshown > 3 { quiet?.cancel(); state = .dark; trouble = "Its picture arrives, but this phone can’t show it. Trying again…" }
                return
            }
            // A frame taken is no proof: a decoder that fails says so a few frames later. A second of them is.
            shown += 1
            if shown == 30 { (unshown, trouble) = (0, nil) }
            guard trouble == nil else { return }
            state = .live
            expect()
        }
    }

    /// Connected with no picture for a while: the Mac is off, or its display asleep.
    private func expect() {
        quiet?.cancel()
        quiet = Task { [weak self] in
            try? await Task.sleep(for: .seconds(6))
            if !Task.isCancelled { self?.state = .dark }
        }
    }

    public func close() {
        quiet?.cancel()
        line?.close()
        line = nil
        format = nil
    }
}
