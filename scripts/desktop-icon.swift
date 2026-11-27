import AppKit

func capsule(_ x: CGFloat, _ y: CGFloat, color: NSColor) {
    NSGraphicsContext.saveGraphicsState()
    let transform = NSAffineTransform()
    transform.translateX(by: x, yBy: y)
    transform.rotate(byDegrees: 46)
    transform.concat()
    color.setFill()
    NSBezierPath(roundedRect: CGRect(x: -21, y: -5.5, width: 42, height: 11),
                 xRadius: 5.5, yRadius: 5.5).fill()
    NSGraphicsContext.restoreGraphicsState()
}

func icon(_ size: Int) throws -> Data {
    let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let scale = NSAffineTransform()
    scale.scale(by: CGFloat(size) / 100)
    scale.concat()
    NSGraphicsContext.current?.cgContext.clear(CGRect(x: 0, y: 0, width: 100, height: 100))
    NSColor(srgbRed: 92 / 255, green: 74 / 255, blue: 198 / 255, alpha: 1).setFill()
    NSBezierPath(roundedRect: CGRect(x: 8, y: 8, width: 84, height: 84), xRadius: 21, yRadius: 21).fill()
    capsule(43, 55, color: .white)
    capsule(57, 43, color: NSColor(srgbRed: 198 / 255, green: 185 / 255, blue: 1, alpha: 1))
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])!
}

let directory = URL(fileURLWithPath: CommandLine.arguments[1])
for size in [16, 32, 128, 256, 512] {
    try icon(size).write(to: directory.appendingPathComponent("icon_\(size)x\(size).png"))
    try icon(size * 2).write(to: directory.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
}
try icon(512).write(to: URL(fileURLWithPath: CommandLine.arguments[2]))
