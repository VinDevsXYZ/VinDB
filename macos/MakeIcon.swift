import AppKit
import Foundation

// Run separately, not as part of the application target:
// swift macos/MakeIcon.swift /tmp/VDON.iconset
// iconutil -c icns /tmp/VDON.iconset -o /tmp/VDON.icns
guard CommandLine.arguments.count == 2, CommandLine.arguments[1].hasSuffix(".iconset") else {
    FileHandle.standardError.write(Data("Usage: swift MakeIcon.swift OUTPUT.iconset\n".utf8))
    exit(2)
}
let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

func fill(_ hex: Int, _ context: CGContext) {
    context.setFillColor(red: CGFloat((hex >> 16) & 255) / 255,
                         green: CGFloat((hex >> 8) & 255) / 255,
                         blue: CGFloat(hex & 255) / 255, alpha: 1)
}
func drawIcon(_ size: Int) throws -> Data {
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let cg = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                             bytesPerRow: size * 4, space: space,
                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { throw CocoaError(.fileWriteUnknown) }
    let scale = CGFloat(size) / 1024
    cg.scaleBy(x: scale, y: scale)
    cg.translateBy(x: 0, y: 1024)
    cg.scaleBy(x: 1, y: -1)
    fill(0x15161c, cg)
    cg.addPath(CGPath(roundedRect: CGRect(x: 76, y: 76, width: 872, height: 872),
                      cornerWidth: 196, cornerHeight: 196, transform: nil))
    cg.fillPath()
    // Original 32×32 VinDB Explorer mark, exactly as in explorer/index.html.
    cg.translateBy(x: 192, y: 192)
    cg.scaleBy(x: 20, y: 20)
    func polygon(_ color: Int, _ points: [(Int, Int)]) {
        fill(color, cg)
        cg.beginPath()
        for (i, p) in points.enumerated() {
            let point = CGPoint(x: p.0, y: p.1)
            if i == 0 { cg.move(to: point) } else { cg.addLine(to: point) }
        }
        cg.closePath()
        cg.fillPath()
    }
    polygon(0xb19aff, [(2,7), (16,1), (30,7), (16,13)])
    polygon(0x8668ef, [(2,10), (16,16), (30,10), (30,15), (16,21), (2,15)])
    polygon(0xb19aff, [(2,18), (16,24), (30,18), (30,23), (16,29), (2,23)])
    guard let image = cg.makeImage(),
          let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
    else { throw CocoaError(.fileWriteUnknown) }
    return png
}
for size in [16, 32, 128, 256, 512] {
    for density in [1, 2] {
        let file = "icon_\(size)x\(size)" + (density == 1 ? "" : "@2x") + ".png"
        try drawIcon(size * density).write(to: output.appendingPathComponent(file), options: .atomic)
    }
}
