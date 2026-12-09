#!/usr/bin/env bash
# กล้องเสมือน "WebMix Camera" บน Windows: สร้าง softcam.dll จาก Softcam (MIT, https://github.com/tshino/softcam)
# เป็นตัวกรอง DirectShow ประเภทกล้อง — Zoom / Teams / Chrome / Edge / OBS เห็นเป็นเว็บแคม
# เปลี่ยนชื่อกล้อง, CLSID และชื่อหน่วยความจำร่วม ไม่ให้ชนกับโปรแกรมอื่นที่ใช้ Softcam เหมือนกัน
# ต้องรันใน Git Bash บน Windows ที่มี msbuild (microsoft/setup-msbuild) · ผลลัพธ์: desktop/src-tauri/vcam/
set -euo pipefail
REV=fa38d892bd931b761588f9b7641ba49f006953f0
HERE="$(cd "$(dirname "$0")/.." && pwd)"
D="${RUNNER_TEMP:-/tmp}/softcam"
rm -rf "$D"
git clone -q https://github.com/tshino/softcam "$D"
git -C "$D" checkout -q "$REV"

patch() { # ไฟล์ เดิม ใหม่ — ต้องพบข้อความเดิม ไม่งั้นหยุด (ซอร์สเปลี่ยน)
  grep -qF "$2" "$D/$1" || { echo "ไม่พบ \"$2\" ใน $1"; exit 1; }
  F="$D/$1" OLD="$2" NEW="$3" perl -0pi -e 's/\Q$ENV{OLD}\E/$ENV{NEW}/g' "$D/$1"
}
patch src/softcam/softcam.cpp 'L"DirectShow Softcam"' 'L"WebMix Camera"'
# {7D3E6A41-5C2B-4F8E-9A61-3B0C52E1D7A9}
patch src/softcam/softcam.cpp '0xaef3b972, 0x5fa5, 0x4647, 0x95, 0x71, 0x35, 0x8e, 0xb4, 0x72, 0xbc, 0x9e' '0x7d3e6a41, 0x5c2b, 0x4f8e, 0x9a, 0x61, 0x3b, 0x0c, 0x52, 0xe1, 0xd7, 0xa9'
patch src/softcamcore/DShowSoftcam.cpp 'L"DirectShow Softcam Stream"' 'L"WebMix Camera Stream"'
patch src/softcamcore/FrameBuffer.cpp '"DirectShow Softcam/NamedMutex"' '"WebMix Camera/NamedMutex"'
patch src/softcamcore/FrameBuffer.cpp '"DirectShow Softcam/SharedMemory"' '"WebMix Camera/SharedMemory"'

(cd "$D" && MSYS_NO_PATHCONV=1 msbuild.exe softcam.sln -m -nologo -v:minimal -p:Configuration=Release -p:Platform=x64 -t:softcam)
DLL=$(find "$D" -iname softcam.dll -path '*x64*' | head -1)
[ -f "$DLL" ] || { echo "ไม่พบ softcam.dll"; exit 1; }
mkdir -p "$HERE/src-tauri/vcam"
cp "$DLL" "$HERE/src-tauri/vcam/webmix-vcam.dll"
cp "$D/LICENSE" "$HERE/src-tauri/vcam/LICENSE-Softcam.txt"
echo "Softcam $REV (MIT) — ชื่อกล้อง WebMix Camera · CLSID {7D3E6A41-5C2B-4F8E-9A61-3B0C52E1D7A9}" > "$HERE/src-tauri/vcam/SOURCES.txt"
ls -la "$HERE/src-tauri/vcam"
