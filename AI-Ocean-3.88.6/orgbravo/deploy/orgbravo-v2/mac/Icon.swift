import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

func render(size: Int, to url: URL) throws {
  guard let rgb = CGColorSpace(name: CGColorSpace.sRGB),
    let canvas = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
      space: rgb, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
    let gradient = CGGradient(colorSpace: rgb, colorComponents: [
      0.17, 0.25, 0.50, 1,
      0.06, 0.09, 0.23, 1,
    ], locations: [0, 1], count: 2)
  else { throw CocoaError(.fileWriteUnknown) }

  let scale = CGFloat(size) / 16
  canvas.scaleBy(x: scale, y: scale)
  let bounds = size == 16 ? CGRect(x: 1, y: 1, width: 14, height: 14)
    : CGRect(x: 1.5, y: 1.5, width: 13, height: 13)
  let outline = CGPath(roundedRect: bounds, cornerWidth: 3, cornerHeight: 3, transform: nil)
  canvas.addPath(outline)
  canvas.clip()
  canvas.drawLinearGradient(gradient, start: CGPoint(x: 3, y: 15), end: CGPoint(x: 13, y: 1),
    options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
  canvas.setStrokeColor(gray: 1, alpha: 0.22)
  canvas.setLineWidth(0.18)
  canvas.addPath(outline)
  canvas.strokePath()

  for (index, height) in [3.0, 5.5, 8.0].enumerated() {
    let rect = CGRect(x: 4 + 3 * CGFloat(index), y: 4, width: 2, height: height)
    canvas.addPath(CGPath(roundedRect: rect, cornerWidth: 0.65, cornerHeight: 0.65, transform: nil))
    switch index {
    case 0: canvas.setFillColor(red: 0.53, green: 0.63, blue: 1, alpha: 1)
    case 1: canvas.setFillColor(gray: 1, alpha: 1)
    default: canvas.setFillColor(red: 0.28, green: 0.94, blue: 0.82, alpha: 1)
    }
    canvas.fillPath()
  }

  guard let image = canvas.makeImage(),
    let file = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)
  else { throw CocoaError(.fileWriteUnknown) }
  CGImageDestinationAddImage(file, image, nil)
  guard CGImageDestinationFinalize(file) else { throw CocoaError(.fileWriteUnknown) }
}

let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
for size in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let suffix = scale == 2 ? "@2x" : ""
    try render(size: size * scale, to: directory.appendingPathComponent("icon_\(size)x\(size)\(suffix).png"))
  }
}
