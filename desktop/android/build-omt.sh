#!/usr/bin/env bash
# สร้างไลบรารี OMT (Open Media Transport, MIT) สำหรับ Android จากซอร์สทางการ — ทางผู้พัฒนาไม่มีไฟล์สำเร็จรูปให้
#
#   desktop/android/build-omt.sh ABI OUT_DIR      ABI = arm64-v8a | x86_64
#     ได้ OUT_DIR/libomt.so (libomtnet + libomt, .NET NativeAOT linux-bionic) และ OUT_DIR/libvmx.so (ตัวบีบอัดภาพ C++)
#
# ต้องมี: .NET SDK 10 ขึ้นไป, Android NDK (NDK_HOME / ANDROID_NDK_HOME / ANDROID_NDK_LATEST_HOME), git
# แก้ libomtnet หนึ่งจุด: Android ถูกมองเป็น Linux แล้วไปเรียก Avahi (ไม่มีบน Android) → ใช้ OMTDiscovery พื้นฐานแทน
# ผลคือส่ง/รับได้ แต่ไม่ประกาศชื่อด้วย DNS-SD: เครื่องอื่นต่อด้วย omt://IP:พอร์ต หรือผ่าน Discovery Server
set -euo pipefail
ABI=${1:?ABI}
OUT=$(mkdir -p "${2:?OUT_DIR}" && cd "$2" && pwd)
WORK=${WORK:-$(mktemp -d)}
NDK=${NDK_HOME:-${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:?ไม่พบ Android NDK}}}
BIN=$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin

# รุ่นที่ทดสอบแล้ว (ส่ง/รับภาพบน emulator ผ่าน)
LIBVMX=31724bb96530325a989bc157c8e07538d6f1c4db
LIBOMTNET=27aa7ee00ec7cf237a83911c7f9a13e260941e0f
LIBOMT=b573b0d51243bd94034036a1486932a74a9a5243

case "$ABI" in
  arm64-v8a) RID=linux-bionic-arm64; CXX=$BIN/aarch64-linux-android24-clang++ ;;
  x86_64)    RID=linux-bionic-x64;   CXX=$BIN/x86_64-linux-android24-clang++ ;;
  *) echo "ABI ไม่รองรับ: $ABI" >&2; exit 1 ;;
esac

fetch() { # repo sha
  local d=$WORK/$1
  if [ ! -d "$d/.git" ]; then
    git init -q "$d"
    git -C "$d" remote add origin "https://github.com/openmediatransport/$1.git"
  fi
  git -C "$d" fetch -q --depth 1 origin "$2"
  git -C "$d" checkout -q --force FETCH_HEAD
  git -C "$d" clean -qfdx
}
fetch libvmx "$LIBVMX"
fetch libomtnet "$LIBOMTNET"
fetch libomt "$LIBOMT"

# --- libvmx
CXXFLAGS=(-O3 -std=c++17 -fdeclspec -fPIC -Wno-#warnings)
LDFLAGS=(-shared -static-libstdc++ -Wl,-z,max-page-size=16384 -Wl,-soname,libvmx.so)
S=$WORK/libvmx/src
if [ "$ABI" = x86_64 ]; then
  # ตามคอมเมนต์ใน vmxcodec_avx2.cpp: ไฟล์ avx2 เท่านั้นที่คอมไพล์ด้วย AVX2 ที่เหลือ SSE4.2 (เลือกทางตอนรันเอง)
  "$CXX" "${CXXFLAGS[@]}" -mavx2 -mbmi -mbmi2 -mlzcnt -c "$S/vmxcodec_avx2.cpp" -o "$WORK/avx2.o"
  # -mlzcnt ตามสคริปต์ Linux ของ libvmx (vmxcodec_x86.cpp ใช้ lzcnt)
  "$CXX" "${CXXFLAGS[@]}" -msse4.2 -mlzcnt "${LDFLAGS[@]}" "$S/vmxcodec_x86.cpp" "$S/vmxcodec.cpp" "$WORK/avx2.o" -o "$OUT/libvmx.so"
else
  "$CXX" "${CXXFLAGS[@]}" "${LDFLAGS[@]}" "$S/vmxcodec_arm.cpp" "$S/vmxcodec.cpp" -o "$OUT/libvmx.so"
fi

# --- libomtnet (แก้ discovery สำหรับ Android) + libomt (NativeAOT)
F=$WORK/libomtnet/src/OMTDiscovery.cs
grep -q 'instance = new linux.OMTDiscoveryAvahi();' "$F"
sed -i 's|instance = new linux.OMTDiscoveryAvahi();|instance = System.IO.File.Exists("/system/bin/app_process") ? new OMTDiscovery() : new linux.OMTDiscoveryAvahi();|' "$F"
# เพิ่มฟังก์ชัน webmix_omt_send_geturl (omt://เครื่อง:พอร์ต ของตัวส่ง) ให้แอปบอกที่อยู่สำหรับต่อตรงได้
python3 - "$WORK/libomt/src" <<'PY'
import pathlib, sys
d = pathlib.Path(sys.argv[1])
si = d / 'SendInstance.cs'
s = si.read_text()
a = '        public int GetAddress(IntPtr value, int maxLength)'
assert s.count(a) == 1
s = s.replace(a, """        public int GetURL(IntPtr value, int maxLength)
        {
            if (send != null)
            {
                return InstanceHelper.WriteString(send.URL, value, maxLength);
            }
            return 0;
        }

""" + a)
si.write_text(s)
lc = d / 'libomt.cs'
s = lc.read_text()
a = '        [UnmanagedCallersOnly(EntryPoint = "omt_send_getaddress")]'
assert s.count(a) == 1
s = s.replace(a, """        [UnmanagedCallersOnly(EntryPoint = "webmix_omt_send_geturl")]
        public static int WebMixSendGetURL(IntPtr instance, IntPtr address, int maxLength)
        {
            try
            {
                if (instance != IntPtr.Zero)
                {
                    SendInstance? sendInstance = (SendInstance?)InstanceHelper.FromIntPtr(instance);
                    if (sendInstance != null)
                    {
                        return sendInstance.GetURL(address, maxLength);
                    }
                }
            }
            catch (Exception ex)
            {
                OMTLogging.Write(ex.ToString(), "webmix_omt_send_geturl");
            }
            return 0;
        }

""" + a)
lc.write_text(s)
PY
dotnet build "$WORK/libomtnet/libomtnet.csproj" -c Release -v:q -nologo
(
  export PATH="$BIN:$PATH"
  dotnet publish "$WORK/libomt/libomt.csproj" -c Release -r "$RID" -nologo -v:q \
    -p:DisableUnsupportedError=true -p:PublishAotUsingRuntimePack=true -p:ObjCopyName=llvm-objcopy \
    -o "$WORK/aot-$ABI"
)
cp "$WORK/aot-$ABI/libomt.so" "$OUT/libomt.so"

N=$("$BIN/llvm-nm" -D --defined-only "$OUT/libomt.so" | grep -c ' omt_' || true)
[ "$N" -ge 30 ] || { echo "libomt.so ส่งออกฟังก์ชัน omt_ แค่ $N ตัว" >&2; exit 1; }
"$BIN/llvm-nm" -D --defined-only "$OUT/libomt.so" | grep -q ' webmix_omt_send_geturl' || { echo "ไม่มี webmix_omt_send_geturl" >&2; exit 1; }
ls -l "$OUT"
