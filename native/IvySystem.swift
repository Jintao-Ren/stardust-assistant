// 系统小工具（本机，不需要权限）：读写内建屏幕亮度。
//   用法：ivy-system brightness            读当前亮度
//         ivy-system brightness <0..1>     设定亮度，再读回
//   输出一行 JSON：{"ok":true,"level":0.55} 或 {"ok":false,"error":"…"}
// 亮度经系统私有框架 DisplayServices（键盘亮度键用的同一套），只对内建屏幕有效；外接显示器要走 DDC，这里不做。
import Foundation
import CoreGraphics

typealias GetBrightness = @convention(c) (CGDirectDisplayID, UnsafeMutablePointer<Float>) -> Int32
typealias SetBrightness = @convention(c) (CGDirectDisplayID, Float) -> Int32
typealias CanChange = @convention(c) (CGDirectDisplayID) -> Bool

func reply(_ o: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(0)
}

let args = Array(CommandLine.arguments.dropFirst())
guard args.first == "brightness" else { reply(["ok": false, "error": "用法：ivy-system brightness [0..1]"]) }
guard let ds = dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_NOW),
      let g = dlsym(ds, "DisplayServicesGetBrightness"), let s = dlsym(ds, "DisplayServicesSetBrightness") else {
  reply(["ok": false, "error": "这台电脑上找不到调亮度的系统接口"])
}
let get = unsafeBitCast(g, to: GetBrightness.self), set = unsafeBitCast(s, to: SetBrightness.self)
let display = CGMainDisplayID()
if let c = dlsym(ds, "DisplayServicesCanChangeBrightness"), !unsafeBitCast(c, to: CanChange.self)(display) {
  reply(["ok": false, "error": "主显示器不支持调亮度（外接显示器要在显示器上调）", "builtin": CGDisplayIsBuiltin(display) != 0])
}
if args.count > 1 {
  guard let v = Float(args[1]), v >= 0, v <= 1 else { reply(["ok": false, "error": "亮度要在 0 到 1 之间"]) }
  if set(display, v) != 0 { reply(["ok": false, "error": "系统没有接受新的亮度"]) }
  usleep(150_000)
}
var level: Float = 0
if get(display, &level) != 0 { reply(["ok": false, "error": "读不到当前亮度"]) }
reply(["ok": true, "level": (Double(level) * 1000).rounded() / 1000, "builtin": CGDisplayIsBuiltin(display) != 0])
