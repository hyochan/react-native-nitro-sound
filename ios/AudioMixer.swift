import AVFoundation

// Mixes audio files into one M4A file.
enum AudioMixer {
    private static let sampleRate = 48_000

    struct Track {
        let url: URL
        let startMs: Double
        let volume: Double
    }

    struct MixError: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { self.errorDescription = message }
    }

    // Blocks its caller while it loads the tracks. `completion` is called once,
    // on any thread.
    static func mix(_ tracks: [Track], to output: URL, completion: @escaping (Result<Void, Error>) -> Void) {
        // Written next to the output and moved there at the end, so a failure
        // keeps an existing file, and a track can be replaced by its own mix.
        let temporary = output.deletingLastPathComponent()
            .appendingPathComponent(".mix-\(UUID().uuidString).m4a")
        let finish = { (result: Result<Void, Error>) in
            defer { try? FileManager.default.removeItem(at: temporary) }
            completion(result.flatMap {
                Result {
                    if FileManager.default.fileExists(atPath: output.path) {
                        _ = try FileManager.default.replaceItemAt(output, withItemAt: temporary)
                    } else {
                        try FileManager.default.moveItem(at: temporary, to: output)
                    }
                }
            })
        }
        do {
            try self.write(tracks, to: temporary, completion: finish)
        } catch {
            finish(.failure(error))
        }
    }

    // AVAssetExportSession would be shorter, but the iOS Simulator can lack its
    // M4A preset.
    private static func write(
        _ tracks: [Track], to url: URL, completion: @escaping (Result<Void, Error>) -> Void
    ) throws {
        let (composition, audioMix) = try self.compose(tracks)
        let reader = try AVAssetReader(asset: composition)
        let mixed = AVAssetReaderAudioMixOutput(
            audioTracks: composition.tracks(withMediaType: .audio),
            audioSettings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: self.sampleRate,
                AVNumberOfChannelsKey: 2,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsNonInterleaved: false
            ]
        )
        mixed.audioMix = audioMix
        reader.add(mixed)

        let writer = try AVAssetWriter(outputURL: url, fileType: .m4a)
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: self.sampleRate,
            AVNumberOfChannelsKey: 2,
            AVEncoderBitRateKey: 192_000
        ])
        input.expectsMediaDataInRealTime = false
        writer.add(input)

        guard reader.startReading() else {
            throw reader.error ?? MixError("Could not read the tracks")
        }
        guard writer.startWriting() else {
            throw writer.error ?? MixError("Could not write the mix")
        }
        writer.startSession(atSourceTime: .zero)

        input.requestMediaDataWhenReady(on: DispatchQueue(label: "sound.mix")) {
            while input.isReadyForMoreMediaData {
                if let samples = mixed.copyNextSampleBuffer(), input.append(samples) { continue }

                // The end of the mix, or a failure of either side.
                input.markAsFinished()
                if reader.status != .completed {
                    let error = writer.error ?? reader.error
                    reader.cancelReading()
                    writer.cancelWriting()
                    completion(.failure(error ?? MixError("The mix was not completed")))
                    return
                }
                writer.finishWriting {
                    completion(writer.status == .completed
                        ? .success(())
                        : .failure(writer.error ?? MixError("The mix was not completed")))
                }
                return
            }
        }
    }

    private static func compose(_ tracks: [Track]) throws -> (AVComposition, AVAudioMix) {
        let composition = AVMutableComposition()
        let audioMix = AVMutableAudioMix()

        for track in tracks {
            let asset = AVURLAsset(url: track.url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
            guard let source = asset.tracks(withMediaType: .audio).first else {
                throw MixError("No audio in \(track.url.lastPathComponent)")
            }
            guard let target = composition.addMutableTrack(
                withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid
            ) else {
                throw MixError("Could not add \(track.url.lastPathComponent)")
            }
            let start = CMTime(seconds: track.startMs / 1000, preferredTimescale: 48_000)
            try target.insertTimeRange(source.timeRange, of: source, at: start)

            let parameters = AVMutableAudioMixInputParameters(track: target)
            parameters.setVolume(Float(track.volume), at: .zero)
            audioMix.inputParameters.append(parameters)
        }
        return (composition, audioMix)
    }
}
