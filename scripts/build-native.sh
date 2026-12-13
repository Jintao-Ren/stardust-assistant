#!/bin/sh
# 构建原生小工具：日程助手（读写「提醒事项」「日历」的独立小应用）、文字识别 ivy-ocr、系统小工具 ivy-system（亮度）、桌面情境 ivy-context：npm run setup:native
# 重新构建后系统可能会重新询问一次权限（签名变了）。
set -e
cd "$(dirname "$0")/.."
APP=bin/IvyCalendar.app
# 源码没变就不重建：重建会换签名，系统会再问一次权限
if [ -x "$APP/Contents/MacOS/IvyCalendar" ] && [ "$APP/Contents/MacOS/IvyCalendar" -nt native/IvyCalendar.swift ]; then
  echo "$APP 已是最新"
else
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
swiftc -O -o "$APP/Contents/MacOS/IvyCalendar" native/IvyCalendar.swift
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.stardust.ivy.calendar</string>
  <key>CFBundleName</key><string>艾薇日程助手</string>
  <key>CFBundleDisplayName</key><string>艾薇日程助手</string>
  <key>CFBundleExecutable</key><string>IvyCalendar</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSRemindersFullAccessUsageDescription</key><string>艾薇需要读写你的提醒事项，帮你记待办、到点提醒、每天早上告诉你今天要做什么。</string>
  <key>NSRemindersUsageDescription</key><string>艾薇需要读写你的提醒事项，帮你记待办和到点提醒。</string>
  <key>NSCalendarsFullAccessUsageDescription</key><string>艾薇需要读写你的日历，告诉你今天有哪些安排，并帮你加日程。</string>
  <key>NSCalendarsUsageDescription</key><string>艾薇需要读写你的日历，告诉你今天有哪些安排。</string>
</dict></plist>
PLIST
codesign --force --sign - --identifier com.stardust.ivy.calendar "$APP"
echo "已构建 $APP"
fi

# 文字识别（Vision，本机离线，不需要权限）：读给我听时识别画在 canvas 上的正文
swiftc -O -o bin/ivy-ocr native/IvyOCR.swift
echo "已构建 bin/ivy-ocr"

# 系统小工具（亮度，不需要权限）
swiftc -O -o bin/ivy-system native/IvySystem.swift
echo "已构建 bin/ivy-system"

# 桌面情境（最前面的窗口、选中的文字、窗口里的字、截窗口）：读标题和文字要“辅助功能”权限，截图要“录屏与系统录音”权限
swiftc -O -o bin/ivy-context native/IvyContext.swift
echo "已构建 bin/ivy-context"
