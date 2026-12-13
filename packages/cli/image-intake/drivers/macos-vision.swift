import CoreGraphics
import Darwin
import Foundation
import ImageIO
import Vision

private let maximumPixels: UInt64 = 50_000_000

private enum HelperError: String, Error {
    case invalidArguments = "invalid_arguments"
    case inputUnreadable = "input_unreadable"
    case unsupportedImage = "unsupported_image"
    case imageTooLarge = "image_too_large"
    case visionFailed = "vision_failed"
    case outputFailed = "output_failed"
}

private struct Configuration {
    let inputPath: String?
    let stdinMime: String?
    let languages: [String]
}

private struct Region: Codable {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

private struct TextBlock: Codable {
    let text: String
    let confidence: Double
    let region: Region
}

private struct Output: Codable {
    let width: Int
    let height: Int
    let durationMs: Double
    let blocks: [TextBlock]
}

private func parseArguments() throws -> Configuration {
    let arguments = Array(CommandLine.arguments.dropFirst())
    var inputPath: String?
    var stdinMime: String?
    var languages: [String] = []
    var index = 0

    while index < arguments.count {
        switch arguments[index] {
        case "--input":
            index += 1
            guard index < arguments.count, inputPath == nil, !arguments[index].isEmpty else {
                throw HelperError.invalidArguments
            }
            inputPath = arguments[index]
        case "--stdin-mime":
            index += 1
            guard
                index < arguments.count,
                stdinMime == nil,
                arguments[index] == "image/png" || arguments[index] == "image/jpeg"
            else {
                throw HelperError.invalidArguments
            }
            stdinMime = arguments[index]
        case "--language":
            index += 1
            guard index < arguments.count, !arguments[index].isEmpty else {
                throw HelperError.invalidArguments
            }
            languages.append(arguments[index])
        default:
            throw HelperError.invalidArguments
        }
        index += 1
    }

    guard (inputPath == nil) != (stdinMime == nil) else {
        throw HelperError.invalidArguments
    }
    return Configuration(
        inputPath: inputPath,
        stdinMime: stdinMime,
        languages: languages
    )
}

private func imageProperties(source: CGImageSource) throws -> (width: Int, height: Int) {
    guard
        let type = CGImageSourceGetType(source) as String?,
        type == "public.png" || type == "public.jpeg"
    else {
        throw HelperError.unsupportedImage
    }
    guard
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
        let widthNumber = properties[kCGImagePropertyPixelWidth] as? NSNumber,
        let heightNumber = properties[kCGImagePropertyPixelHeight] as? NSNumber
    else {
        throw HelperError.unsupportedImage
    }

    let width = widthNumber.intValue
    let height = heightNumber.intValue
    guard width > 0, height > 0 else { throw HelperError.unsupportedImage }
    let pixels = UInt64(width) * UInt64(height)
    guard pixels <= maximumPixels else { throw HelperError.imageTooLarge }
    return (width, height)
}

private func normalizedRegion(_ rectangle: CGRect) -> Region {
    let x = min(max(Double(rectangle.origin.x), 0), 1)
    let rawY = 1 - Double(rectangle.origin.y) - Double(rectangle.height)
    let y = min(max(rawY, 0), 1)
    let width = min(max(Double(rectangle.width), 0), 1 - x)
    let height = min(max(Double(rectangle.height), 0), 1 - y)
    return Region(x: x, y: y, w: width, h: height)
}

private func recognize(configuration: Configuration) throws -> Output {
    let source: CGImageSource
    if let inputPath = configuration.inputPath {
        let url = URL(fileURLWithPath: inputPath)
        guard let fileSource = CGImageSourceCreateWithURL(url as CFURL, nil) else {
            throw HelperError.inputUnreadable
        }
        source = fileSource
    } else {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard
            !data.isEmpty,
            let dataSource = CGImageSourceCreateWithData(data as CFData, nil)
        else {
            throw HelperError.inputUnreadable
        }
        source = dataSource
    }
    let properties = try imageProperties(source: source)
    guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw HelperError.unsupportedImage
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if !configuration.languages.isEmpty {
        request.recognitionLanguages = configuration.languages
    }

    let startedAt = DispatchTime.now().uptimeNanoseconds
    do {
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        try handler.perform([request])
    } catch {
        throw HelperError.visionFailed
    }
    let endedAt = DispatchTime.now().uptimeNanoseconds

    let blocks = (request.results ?? []).compactMap { observation -> TextBlock? in
        guard let candidate = observation.topCandidates(1).first, !candidate.string.isEmpty else {
            return nil
        }
        return TextBlock(
            text: candidate.string,
            confidence: Double(candidate.confidence),
            region: normalizedRegion(observation.boundingBox)
        )
    }.sorted { first, second in
        if first.region.y == second.region.y {
            return first.region.x < second.region.x
        }
        return first.region.y < second.region.y
    }

    return Output(
        width: properties.width,
        height: properties.height,
        durationMs: Double(endedAt - startedAt) / 1_000_000,
        blocks: blocks
    )
}

private func emit(_ output: Output) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let data: Data
    do {
        data = try encoder.encode(output)
    } catch {
        throw HelperError.outputFailed
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

private func fail(_ code: String) -> Never {
    FileHandle.standardError.write(Data("\(code)\n".utf8))
    exit(1)
}

do {
    try emit(recognize(configuration: try parseArguments()))
} catch let error as HelperError {
    fail(error.rawValue)
} catch {
    fail(HelperError.visionFailed.rawValue)
}
