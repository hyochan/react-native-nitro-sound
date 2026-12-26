import AVFoundation

// Reads the microphone next to AVAudioRecorder, which does not give out its
// samples. Every method runs on `queue`, and samples are delivered there.
final class RecordDataCapture {
    typealias Handler = (_ capture: RecordDataCapture, _ samples: [Float], _ sampleRate: Double) -> Void

    private let queue: DispatchQueue
    private let handler: Handler
    private var engine: AVAudioEngine?
    private var observer: NSObjectProtocol?

    init(queue: DispatchQueue, handler: @escaping Handler) {
        self.queue = queue
        self.handler = handler
    }

    // A new engine each time, since one keeps the input format it started with
    // and the route can change.
    func start() throws {
        self.stop()
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        // Installing a tap without a usable input raises an exception that
        // Swift cannot catch.
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw RecordDataCaptureError.noInput
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
            guard let self = self, let channels = buffer.floatChannelData else { return }
            let samples = Array(UnsafeBufferPointer(start: channels[0], count: Int(buffer.frameLength)))
            self.queue.async {
                if self.engine === engine { self.handler(self, samples, format.sampleRate) }
            }
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            throw error
        }
        self.engine = engine
        // The engine stops itself when the route changes, such as when a
        // headset is connected.
        self.observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in
            self?.queue.async {
                guard let self = self, self.engine === engine else { return }
                do {
                    try self.start()
                } catch {
                    print("🎙️ Record data stopped after a route change: \(error)")
                }
            }
        }
    }

    func stop() {
        if let observer = self.observer {
            NotificationCenter.default.removeObserver(observer)
            self.observer = nil
        }
        guard let engine = self.engine else { return }
        self.engine = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

private enum RecordDataCaptureError: Error {
    case noInput
}
