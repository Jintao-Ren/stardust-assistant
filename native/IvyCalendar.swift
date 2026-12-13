// 艾薇日程助手：读写系统「提醒事项」和「日历」（EventKit）。
// 做成独立的小应用（npm run setup:native 构建为 bin/IvyCalendar.app），有自己的权限身份：
// 用户授权一次后，不管艾薇是从终端 / VS Code 启动还是打包运行都能用。由艾薇通过 `open -W -g --stdout` 调用。
//   用法：IvyCalendar <命令> '<JSON 参数>'，输出一行 JSON：{"ok":true,"data":...} 或 {"ok":false,"error":"...","code":"..."}
//   时间一律用本地时间字符串 "yyyy-MM-dd HH:mm"（只有日期时 "yyyy-MM-dd"）
import EventKit
import Foundation

var store = EKEventStore()

let minuteFmt: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd HH:mm"; return f }()
let dayFmt: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd"; return f }()

func emit(_ obj: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: obj, options: [])) ?? Data("{\"ok\":false,\"error\":\"输出编码失败\"}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(0)
}
func ok(_ data: Any) -> Never { emit(["ok": true, "data": data]) }
func fail(_ msg: String, _ code: String = "error") -> Never { emit(["ok": false, "error": msg, "code": code]) }

/// 解析 "yyyy-MM-dd HH:mm" 或 "yyyy-MM-dd"；返回日期和是否带时间
func parseDate(_ s: String?) -> (Date, Bool)? {
  guard let s = s?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { return nil }
  if let d = minuteFmt.date(from: s) { return (d, true) }
  if let d = dayFmt.date(from: s) { return (d, false) }
  return nil
}

func statusName(_ t: EKEntityType) -> String {
  switch EKEventStore.authorizationStatus(for: t) {
  case .fullAccess: return "full"
  case .writeOnly: return "writeOnly"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "notDetermined"
  @unknown default: return "unknown"
  }
}

/// 确保有完整权限；没决定过就请求（弹系统授权框）
func ensure(_ t: EKEntityType) {
  let s = EKEventStore.authorizationStatus(for: t)
  if s == .fullAccess { return }
  if s == .notDetermined {
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    let done: (Bool, Error?) -> Void = { g, _ in granted = g; sem.signal() }
    if t == .event { store.requestFullAccessToEvents(completion: done) } else { store.requestFullAccessToReminders(completion: done) }
    sem.wait()
    if granted { store = EKEventStore(); return }
  }
  fail(t == .event ? "没有日历的访问权限：请在 系统设置 → 隐私与安全性 → 日历 里允许“艾薇日程助手”" : "没有提醒事项的访问权限：请在 系统设置 → 隐私与安全性 → 提醒事项 里允许“艾薇日程助手”", "denied")
}

func fetchReminders(_ p: NSPredicate) -> [EKReminder] {
  let sem = DispatchSemaphore(value: 0)
  var out: [EKReminder] = []
  store.fetchReminders(matching: p) { r in out = r ?? []; sem.signal() }
  sem.wait()
  return out
}

func dueString(_ r: EKReminder) -> String? {
  guard let c = r.dueDateComponents, let d = Calendar.current.date(from: c) else { return nil }
  return c.hour == nil ? dayFmt.string(from: d) : minuteFmt.string(from: d)
}
func dueDate(_ r: EKReminder) -> Date? { r.dueDateComponents.flatMap { Calendar.current.date(from: $0) } }

func reminderJSON(_ r: EKReminder) -> [String: Any] {
  var o: [String: Any] = ["id": r.calendarItemIdentifier, "title": r.title ?? "", "list": r.calendar?.title ?? "", "completed": r.isCompleted]
  if let d = dueString(r) { o["due"] = d }
  if let n = r.notes, !n.isEmpty { o["notes"] = String(n.prefix(200)) }
  if r.priority > 0 { o["priority"] = r.priority }
  return o
}

func eventJSON(_ e: EKEvent) -> [String: Any] {
  var o: [String: Any] = [
    "id": e.eventIdentifier ?? e.calendarItemIdentifier, "title": e.title ?? "", "calendar": e.calendar?.title ?? "",
    "allDay": e.isAllDay, "start": minuteFmt.string(from: e.startDate), "end": minuteFmt.string(from: e.endDate),
  ]
  if let l = e.location, !l.isEmpty { o["location"] = l }
  if let n = e.notes, !n.isEmpty { o["notes"] = String(n.prefix(200)) }
  return o
}

/// 设定提醒时间：带时间的同时加一个到点通知（手机上也会响）
func setDue(_ r: EKReminder, _ due: String?) {
  for a in r.alarms ?? [] { r.removeAlarm(a) }
  guard let (d, hasTime) = parseDate(due) else { r.dueDateComponents = nil; return }
  let comps: Set<Calendar.Component> = hasTime ? [.year, .month, .day, .hour, .minute] : [.year, .month, .day]
  r.dueDateComponents = Calendar.current.dateComponents(comps, from: d)
  if hasTime { r.addAlarm(EKAlarm(absoluteDate: d)) }
}

let argv = CommandLine.arguments
let cmd = argv.count > 1 ? argv[1] : "status"
let args: [String: Any] = argv.count > 2 ? ((try? JSONSerialization.jsonObject(with: Data(argv[2].utf8))) as? [String: Any] ?? [:]) : [:]
func str(_ k: String) -> String? { (args[k] as? String).flatMap { $0.isEmpty ? nil : $0 } }

switch cmd {
case "status":
  ok(["events": statusName(.event), "reminders": statusName(.reminder)])

case "request":
  ensure(.reminder)
  ensure(.event)
  ok(["events": statusName(.event), "reminders": statusName(.reminder)])

case "agenda":
  // 一段时间内的日程 + 到期的待办；可选附带逾期未完成、没有日期的待办
  guard let (from, _) = parseDate(str("from")), let (to, _) = parseDate(str("to")) else { fail("agenda 需要 from / to") }
  var data: [String: Any] = [:]
  if args["events"] as? Bool != false {
    ensure(.event)
    let cals = store.calendars(for: .event)
    let evs = store.events(matching: store.predicateForEvents(withStart: from, end: to, calendars: cals)).sorted { $0.startDate < $1.startDate }
    data["events"] = evs.prefix(60).map(eventJSON)
  }
  if args["reminders"] as? Bool != false {
    ensure(.reminder)
    let all = fetchReminders(store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil))
    let dated = all.filter { dueDate($0) != nil }.sorted { dueDate($0)! < dueDate($1)! }
    data["reminders"] = dated.filter { let d = dueDate($0)!; return d >= from && d < to }.prefix(60).map(reminderJSON)
    if args["overdue"] as? Bool == true { data["overdue"] = dated.filter { dueDate($0)! < from }.suffix(30).map(reminderJSON) }
    if args["undated"] as? Bool == true { data["undated"] = all.filter { dueDate($0) == nil }.prefix(30).map(reminderJSON) }
  }
  ok(data)

case "search-reminders":
  ensure(.reminder)
  let q = (str("query") ?? "").lowercased()
  let all = fetchReminders(store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil))
  ok(all.filter { q.isEmpty || ($0.title ?? "").lowercased().contains(q) || ($0.notes ?? "").lowercased().contains(q) }.prefix(30).map(reminderJSON))

case "lists":
  ensure(.reminder)
  ensure(.event)
  ok([
    "reminderLists": store.calendars(for: .reminder).map { $0.title },
    "calendars": store.calendars(for: .event).filter { $0.allowsContentModifications }.map { $0.title },
    "defaultReminderList": store.defaultCalendarForNewReminders()?.title ?? "",
    "defaultCalendar": store.defaultCalendarForNewEvents?.title ?? "",
  ])

case "add-reminder":
  ensure(.reminder)
  guard let title = str("title") else { fail("缺少 title") }
  let r = EKReminder(eventStore: store)
  r.title = title
  r.notes = str("notes")
  if let list = str("list") { r.calendar = store.calendars(for: .reminder).first { $0.title == list } }
  if r.calendar == nil { r.calendar = store.defaultCalendarForNewReminders() }
  if let due = str("due"), parseDate(due) == nil { fail("时间格式不对：\(due)，要用 yyyy-MM-dd HH:mm") }
  setDue(r, str("due"))
  do { try store.save(r, commit: true) } catch { fail("保存提醒失败：\(error.localizedDescription)") }
  ok(reminderJSON(r))

case "update-reminder":
  ensure(.reminder)
  guard let id = str("id"), let r = store.calendarItem(withIdentifier: id) as? EKReminder else { fail("找不到这条提醒（可能已被删除）", "not-found") }
  if let t = str("title") { r.title = t }
  if let n = args["notes"] as? String { r.notes = n }
  if let due = args["due"] as? String {
    if !due.isEmpty && parseDate(due) == nil { fail("时间格式不对：\(due)") }
    setDue(r, due)
  }
  if let c = args["completed"] as? Bool { r.isCompleted = c }
  do { try store.save(r, commit: true) } catch { fail("保存提醒失败：\(error.localizedDescription)") }
  ok(reminderJSON(r))

case "delete-reminder":
  ensure(.reminder)
  guard let id = str("id"), let r = store.calendarItem(withIdentifier: id) as? EKReminder else { fail("找不到这条提醒", "not-found") }
  let snapshot = reminderJSON(r)
  do { try store.remove(r, commit: true) } catch { fail("删除失败：\(error.localizedDescription)") }
  ok(snapshot)

case "add-event":
  ensure(.event)
  guard let title = str("title"), let (start, hasTime) = parseDate(str("start")) else { fail("需要 title 和 start") }
  let e = EKEvent(eventStore: store)
  e.title = title
  e.isAllDay = !hasTime
  e.startDate = start
  if let (end, _) = parseDate(str("end")) { e.endDate = end } else { e.endDate = hasTime ? start.addingTimeInterval(Double((args["durationMinutes"] as? Int) ?? 60) * 60) : start }
  e.location = str("location")
  e.notes = str("notes")
  if let cal = str("calendar") { e.calendar = store.calendars(for: .event).first { $0.title == cal && $0.allowsContentModifications } }
  if e.calendar == nil { e.calendar = store.defaultCalendarForNewEvents }
  if let m = args["alertMinutes"] as? Int, m >= 0 { e.addAlarm(EKAlarm(relativeOffset: Double(-m * 60))) }
  do { try store.save(e, span: .thisEvent, commit: true) } catch { fail("保存日程失败：\(error.localizedDescription)") }
  ok(eventJSON(e))

case "delete-event":
  ensure(.event)
  guard let id = str("id"), let e = store.event(withIdentifier: id) else { fail("找不到这个日程", "not-found") }
  let snapshot = eventJSON(e)
  do { try store.remove(e, span: .thisEvent, commit: true) } catch { fail("删除失败：\(error.localizedDescription)") }
  ok(snapshot)

default:
  fail("未知命令：\(cmd)")
}
