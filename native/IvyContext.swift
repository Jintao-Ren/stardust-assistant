// 桌面情境小工具：用户眼前是哪个应用、哪个窗口，选中了什么，窗口里写着什么；需要时截下这个窗口。
//   用法：ivy-context front [--skip-pid N]          最前面的窗口（应用、标题、是否全屏），轻量，定时看一眼用
//         ivy-context look [--skip-pid N] [--limit N] 再加上选中的文字和窗口里的文字（辅助功能读出来的，最多 N 字，默认 8000），用户问“这个”时用
//         ivy-context capture <窗口编号> <输出.png>  截下这个窗口（需要“录屏与系统录音”权限）
//   输出一行 JSON：{"ok":true,…} 或 {"ok":false,"error":"…","code":"…"}
// --skip-pid：跳过这个进程的窗口（她自己的窗口在最前面时，看的是她后面那个）。
// 读标题、选中文字和窗口文字要“辅助功能”权限（和控制播放器的菜单项同一个），没有时 axTrusted=false，只给应用名。
import AppKit
import ApplicationServices
import CoreGraphics

func reply(_ o: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(0)
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? ""
var skipPid: pid_t = -1
if let i = args.firstIndex(of: "--skip-pid"), i + 1 < args.count, let p = Int32(args[i + 1]) { skipPid = p }
var textLimit = 8000
if let i = args.firstIndex(of: "--limit"), i + 1 < args.count, let n = Int(args[i + 1]), n > 0 { textLimit = min(n, 100_000) }

/** 不算“用户在用的窗口”的系统进程 */
let systemOwners: Set<String> = ["Window Server", "Dock", "Control Center", "SystemUIServer", "Notification Center", "Spotlight", "WindowManager", "TextInputMenuAgent", "loginwindow", "Wallpaper", "程序坞", "控制中心", "通知中心"]

/** 从前往后第一个普通窗口（第 0 层、有一定大小、不是系统的、不是 skipPid 的） */
func frontWindow() -> [String: Any]? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  for w in list {
    guard (w[kCGWindowLayer as String] as? Int) == 0,
          let pid = w[kCGWindowOwnerPID as String] as? pid_t, pid != skipPid,
          let owner = w[kCGWindowOwnerName as String] as? String, !systemOwners.contains(owner),
          let b = w[kCGWindowBounds as String] as? [String: Any],
          let bw = b["Width"] as? Double, let bh = b["Height"] as? Double, bw >= 120, bh >= 80 else { continue }
    if let a = w[kCGWindowAlpha as String] as? Double, a < 0.05 { continue }
    return ["pid": pid, "owner": owner, "windowId": w[kCGWindowNumber as String] as? Int ?? 0, "width": Int(bw), "height": Int(bh)]
  }
  return nil
}

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func str(_ el: AXUIElement, _ name: String) -> String? {
  guard let s = attr(el, name) as? String else { return nil }
  let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
  return t.isEmpty ? nil : t
}

/** Electron / Chromium 应用平时不开放界面树，要先告诉它“有辅助工具在看” */
func wakeAccessibility(_ app: AXUIElement) {
  AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

/** 窗口里能读到的文字：按界面树从上往下收集，限深度、限数量、限总长 */
func windowText(_ root: AXUIElement, limit: Int = 8000) -> String {
  var out: [String] = []
  var seen = Set<String>()
  var total = 0
  var visited = 0
  func walk(_ el: AXUIElement, _ depth: Int) {
    if depth > 40 || total >= limit || visited > 12000 { return }
    visited += 1
    let role = str(el, kAXRoleAttribute) ?? ""
    if role == "AXSecureTextField" { return }  // 密码框不读
    var texts: [String] = []
    if let v = attr(el, kAXValueAttribute) as? String { texts.append(v) }
    if ["AXStaticText", "AXHeading", "AXButton", "AXLink", "AXMenuButton", "AXCell", "AXTab", "AXRadioButton", "AXCheckBox"].contains(role) || texts.isEmpty {
      if let t = str(el, kAXTitleAttribute) { texts.append(t) }
      if let d = str(el, kAXDescriptionAttribute), role != "AXGroup" { texts.append(d) }
    }
    for raw in texts {
      let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if t.isEmpty || seen.contains(t) { continue }
      seen.insert(t)
      let cut = String(t.prefix(limit - total))
      out.append(cut)
      total += cut.count + 1
      if total >= limit { return }
    }
    guard let kids = attr(el, kAXChildrenAttribute) as? [AXUIElement] else { return }
    for k in kids { walk(k, depth + 1); if total >= limit { return } }
  }
  walk(root, 0)
  return out.joined(separator: "\n")
}

func describe(withContent: Bool) -> Never {
  let trusted = AXIsProcessTrusted()
  let screenOK = CGPreflightScreenCaptureAccess()
  guard let w = frontWindow(), let pid = w["pid"] as? pid_t else { reply(["ok": true, "axTrusted": trusted, "screenOK": screenOK]) }
  var o: [String: Any] = ["ok": true, "axTrusted": trusted, "screenOK": screenOK, "pid": pid, "windowId": w["windowId"]!, "width": w["width"]!, "height": w["height"]!]
  let ra = NSRunningApplication(processIdentifier: pid)
  o["app"] = ra?.localizedName ?? w["owner"]
  if let b = ra?.bundleIdentifier { o["bundle"] = b }
  if trusted {
    let app = AXUIElementCreateApplication(pid)
    if withContent { wakeAccessibility(app) }
    let win = (attr(app, kAXFocusedWindowAttribute) as! AXUIElement?) ?? (attr(app, kAXMainWindowAttribute) as! AXUIElement?)
    if let win {
      if let t = str(win, kAXTitleAttribute) { o["title"] = t }
      if let f = attr(win, "AXFullScreen") as? Bool { o["fullscreen"] = f }
      if let d = str(win, kAXDocumentAttribute) { o["document"] = d }
    }
    if withContent {
      if let focused = attr(app, kAXFocusedUIElementAttribute) {
        let el = focused as! AXUIElement
        if str(el, kAXRoleAttribute) != "AXSecureTextField", let s = str(el, kAXSelectedTextAttribute) { o["selection"] = String(s.prefix(8000)) }
      }
      if let win { o["text"] = windowText(win, limit: textLimit) }
    }
  }
  reply(o)
}

switch cmd {
case "front": describe(withContent: false)
case "look": describe(withContent: true)
case "capture":
  guard args.count >= 3, let wid = Int(args[1]) else { reply(["ok": false, "error": "用法：ivy-context capture <窗口编号> <输出.png>"]) }
  if !CGPreflightScreenCaptureAccess() {
    _ = CGRequestScreenCaptureAccess()  // 第一次会弹系统的授权框
    reply(["ok": false, "code": "screen_permission", "error": "没有录屏权限"])
  }
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  p.arguments = ["-x", "-o", "-l", String(wid), args[2]]
  do { try p.run(); p.waitUntilExit() } catch { reply(["ok": false, "error": "截图失败：\(error.localizedDescription)"]) }
  if p.terminationStatus != 0 || !FileManager.default.fileExists(atPath: args[2]) { reply(["ok": false, "error": "截图失败（窗口可能刚关掉）"]) }
  reply(["ok": true, "file": args[2]])
default:
  reply(["ok": false, "error": "用法：ivy-context front|look [--skip-pid N] 或 capture <窗口编号> <输出.png>"])
}
