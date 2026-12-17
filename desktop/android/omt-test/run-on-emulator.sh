#!/bin/bash
# รันบน emulator ผ่าน adb: ไฟล์ทั้งหมดอยู่ใน $1 (libomt.so libvmx.so omttest)
set -x
D=/data/local/tmp/omt
adb shell "rm -rf $D; mkdir -p $D/home"
adb push "$1"/libomt.so "$1"/libvmx.so "$1"/omttest $D/
adb shell "chmod 755 $D/omttest"
adb shell "getprop ro.product.cpu.abi; getprop ro.build.version.release; grep -m1 -o 'avx2' /proc/cpuinfo || echo no-avx2; grep -m1 -oE ' (abm|lzcnt)' /proc/cpuinfo || echo no-lzcnt"
adb shell "cd $D && HOME=$D/home OMT_STORAGE_PATH=$D/home LD_LIBRARY_PATH=$D timeout 60 ./omttest; echo EXIT=\$?" | tee omttest.log
adb logcat -d | grep -iE "omt|DOTNET|crash|DEBUG" | tail -80 > logcat.txt || true
grep -q '^PASS' omttest.log
