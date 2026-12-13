// 文字识别（macOS Vision，本机离线）：读出图片里的文字行，给“读给我听”用（比如微信读书把正文画在 canvas 上）。
//   用法：ivy-ocr <图片>...   输出一行 JSON：[[{"text":"…","x":0.1,"y":0.2,"w":0.5,"h":0.03}, …], …]
//   每张图一组；坐标归一化到 0..1，原点在左上角。
import Foundation
import Vision

func recognize(_ path: String) -> [[String: Any]] {
  guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
        let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return [] }
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
  req.usesLanguageCorrection = true
  try? VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
  return (req.results ?? []).compactMap { o in
    guard let t = o.topCandidates(1).first?.string else { return nil }
    let b = o.boundingBox
    return ["text": t, "x": b.minX, "y": 1 - b.maxY, "w": b.width, "h": b.height]
  }
}

let out = CommandLine.arguments.dropFirst().map(recognize)
let data = (try? JSONSerialization.data(withJSONObject: out)) ?? Data("[]".utf8)
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data("\n".utf8))
