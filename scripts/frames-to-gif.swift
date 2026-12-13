// 把演示模式录的帧（out/demo-frames/f00000.png …）做成 GIF：缩到指定宽度，连续一样的帧合并成一帧（GIF 小很多）。
// 只用系统自带的 ImageIO，不用装 ffmpeg。
//
//   swift scripts/frames-to-gif.swift <帧目录> <输出.gif> [fps=10] [宽度=720] [从第几秒开始=0] [到第几秒=末尾]
import Foundation
import ImageIO
import CoreGraphics
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count >= 3 else {
  FileHandle.standardError.write("用法：swift scripts/frames-to-gif.swift <帧目录> <输出.gif> [fps] [宽度] [开始秒] [结束秒]\n".data(using: .utf8)!)
  exit(1)
}
let dir = URL(fileURLWithPath: args[1])
let outURL = URL(fileURLWithPath: args[2])
let fps = args.count > 3 ? Double(args[3]) ?? 10 : 10
let width = args.count > 4 ? Int(args[4]) ?? 720 : 720
let fromSec = args.count > 5 ? Double(args[5]) ?? 0 : 0
let toSec = args.count > 6 ? Double(args[6]) ?? .infinity : .infinity

let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
  .filter { $0.pathExtension == "png" }
  .sorted { $0.lastPathComponent < $1.lastPathComponent }
  .enumerated().filter { Double($0.offset) / fps >= fromSec && Double($0.offset) / fps < toSec }.map { $0.element }
guard !files.isEmpty else { print("没有帧"); exit(1) }

func scaled(_ img: CGImage) -> CGImage {
  let w = min(width, img.width)
  let h = Int((Double(img.height) * Double(w) / Double(img.width)).rounded())
  let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
  ctx.interpolationQuality = .high
  ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
  return ctx.makeImage()!
}
func pixels(_ img: CGImage) -> Data { img.dataProvider?.data as Data? ?? Data() }

guard let dest = CGImageDestinationCreateWithURL(outURL as CFURL, UTType.gif.identifier as CFString, files.count, nil) else { exit(1) }
CGImageDestinationSetProperties(dest, [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]] as CFDictionary)

var pending: (img: CGImage, px: Data, frames: Int)?
var written = 0
func flush() {
  guard let p = pending else { return }
  let delay = Double(p.frames) / fps
  CGImageDestinationAddImage(dest, p.img, [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFUnclampedDelayTime: delay, kCGImagePropertyGIFDelayTime: delay]] as CFDictionary)
  written += 1
}
for f in files {
  guard let src = CGImageSourceCreateWithURL(f as CFURL, nil), let raw = CGImageSourceCreateImageAtIndex(src, 0, nil) else { continue }
  let img = scaled(raw)
  let px = pixels(img)
  if let p = pending, p.px == px { pending!.frames += 1; continue }
  flush()
  pending = (img, px, 1)
}
flush()
guard CGImageDestinationFinalize(dest) else { print("写 GIF 失败"); exit(1) }
let size = (try? FileManager.default.attributesOfItem(atPath: outURL.path)[.size] as? Int) ?? 0
print("已写 \(outURL.path)：\(files.count) 帧合并成 \(written) 帧，\(String(format: "%.1f", Double(size) / 1_048_576)) MB")
