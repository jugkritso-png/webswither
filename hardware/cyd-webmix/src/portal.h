// หน้าตั้งค่า Wi-Fi บนมือถือ (captive portal ของ WiFiManager) — ธีม WebMix Graphite
// ใส่เป็น custom head: CSS ทับหน้าตาเดิมทั้งหมด + สคริปต์แปลข้อความเป็นภาษาไทยและเพิ่มแถบหัว/ขั้นตอน
// ไม่แตะการทำงานของฟอร์ม (ชื่อช่อง s / p / host คงเดิม) จึงอัปเดต WiFiManager ได้โดยหน้าไม่พัง
#pragma once

static const char PORTAL_HEAD[] PROGMEM = R"PH(
<meta name="theme-color" content="#0b0b0c">
<style>
:root{--bg:#0b0b0c;--p1:#151517;--p2:#1f1f22;--ln:#2d2d32;--tx:#e7eaf0;--mu:#94949e;--ac:#e8a33d;--ok:#22c55e;--bad:#ef4444}
*{box-sizing:border-box}
html,body{background:var(--bg)!important;color:var(--tx)!important}
body{margin:0;font:15px/1.5 -apple-system,"Segoe UI",Roboto,"Noto Sans Thai","Sarabun",sans-serif;-webkit-text-size-adjust:100%}
.wrap{display:block!important;max-width:440px;min-width:0!important;margin:0 auto;padding:0 16px 32px;text-align:left!important}
.wm-bar{display:flex;align-items:center;gap:10px;margin:0 -16px 18px;padding:14px 16px;background:var(--p1);border-bottom:1px solid var(--ln);position:sticky;top:0;z-index:5}
.wm-logo{width:30px;height:30px;border-radius:8px;background:var(--ac);color:#111;font-weight:800;display:grid;place-items:center;font-size:14px}
.wm-bar b{font-size:16px}.wm-bar small{display:block;color:var(--mu);font-size:12px;line-height:1.2}
.wm-steps{display:flex;gap:6px;margin:0 0 18px}
.wm-steps span{flex:1;height:4px;border-radius:2px;background:var(--ln)}.wm-steps span.on{background:var(--ac)}
h1{font-size:22px;margin:4px 0 2px;font-weight:700;background:none!important;color:var(--tx)!important}
h3{font-size:13px;margin:0 0 16px;color:var(--mu);font-weight:500}
h4{font-size:12px;color:var(--mu);text-transform:uppercase;letter-spacing:.06em;margin:18px 0 8px}
a{color:var(--ac)}
button,input[type=button],input[type=submit]{display:block;width:100%;min-height:48px;margin:10px 0 0;border:0;border-radius:12px;background:var(--ac);color:#111;font:600 16px/1 inherit;cursor:pointer}
form[action*=info] button,form[action*=restart] button,form[action*=refresh] button,button[name=refresh],button.D,button.danger{background:var(--p2);color:var(--tx);border:1px solid var(--ln)}
button:active{transform:scale(.985)}
form+br,br+br{display:none}
label{display:block;margin:14px 0 6px;font-size:13px;color:var(--mu)}
input:not([type]),input[type=text],input[type=password],input[type=number],select{width:100%;height:48px;padding:0 14px;border:1px solid var(--ln);border-radius:12px;background:var(--p1);color:var(--tx);font:16px inherit;outline:0}
input:focus,select:focus{border-color:var(--ac);box-shadow:0 0 0 3px rgba(232,163,61,.25)}
input[type=checkbox]{width:18px;height:18px;accent-color:var(--ac);vertical-align:middle;margin:10px 8px 0 0}
input[type=checkbox]+label{display:inline-block;margin:10px 0 0;vertical-align:middle;color:var(--tx)}
hr{border:0;border-top:1px solid var(--ln);margin:20px 0}
/* รายการเครือข่าย */
.wrap>div:has(>a[onclick]){position:relative;display:flex;align-items:center;min-height:52px;padding:0 14px;margin:0 0 6px;background:var(--p1);border:1px solid var(--ln);border-radius:12px}
.wrap>div>a[onclick]{flex:1;color:var(--tx);text-decoration:none;font-weight:600;padding:14px 0}
.wrap>div>a[onclick]::after{content:"";position:absolute;inset:0}
.wrap>div:has(>a[onclick]):active{border-color:var(--ac)}
.q{float:none!important;width:22px;height:16px;margin-left:auto;padding:0!important;min-width:0!important;filter:none!important;-webkit-filter:none!important;position:relative;
   --a:var(--ln);--b:var(--ln);--c:var(--ln);--d:var(--ln);
   background-image:linear-gradient(var(--a),var(--a)),linear-gradient(var(--b),var(--b)),linear-gradient(var(--c),var(--c)),linear-gradient(var(--d),var(--d))!important;
   background-size:4px 4px,4px 8px,4px 12px,4px 16px!important;background-position:0 100%,6px 100%,12px 100%,18px 100%!important;background-repeat:no-repeat!important}
.q-0{--a:var(--bad)}.q-1{--a:var(--ac);--b:var(--ac)}.q-2{--a:var(--ok);--b:var(--ok);--c:var(--ok)}.q-3,.q-4{--a:var(--ok);--b:var(--ok);--c:var(--ok);--d:var(--ok)}
.q::after{display:none!important}.q::before{display:none}
.q.l::before{display:block!important;content:"🔒"!important;background:none!important;width:auto!important;height:auto!important;padding:0!important;position:absolute;right:30px;top:-2px;font-size:12px;opacity:.7}
.cl{display:none}
.msg{padding:12px 14px;margin:14px 0;border-radius:12px;background:var(--p1);border:1px solid var(--ln);border-left:4px solid var(--ac)}
.msg.S{border-left-color:var(--ok)}.msg.D{border-left-color:var(--bad)}
.msg.P{border-left-color:var(--ac)}
.wm-help{color:var(--mu);font-size:13px;margin:8px 0 0}
.wm-foot{margin-top:28px;color:var(--mu);font-size:12px;text-align:center}
table,dl{width:100%;font-size:13px}dt{color:var(--mu);margin-top:8px}dd{margin:0 0 4px;font-family:ui-monospace,Menlo,monospace}
.c{text-align:left}
</style>
<script>
(function(){
var T={"Configure WiFi":"ตั้งค่า Wi-Fi","Configure WiFi (No scan)":"ตั้งค่า Wi-Fi (พิมพ์ชื่อเอง)","Info":"ข้อมูลบอร์ด","Exit":"ออก",
"Restart":"รีสตาร์ตบอร์ด","Save":"บันทึกและเชื่อมต่อ","Refresh":"สแกนหาใหม่","SSID":"ชื่อ Wi-Fi","Password":"รหัสผ่าน",
"Show Password":"แสดงรหัสผ่าน","No AP set":"ยังไม่ได้เลือก Wi-Fi","No networks found. Refresh to scan again.":"ไม่พบ Wi-Fi — กดสแกนหาใหม่",
"Saving Credentials":"กำลังบันทึก","Trying to connect ESP to network.":"บอร์ดกำลังเชื่อมต่อ Wi-Fi ที่เลือก",
"If it fails reconnect to AP to try again":"ถ้าไม่สำเร็จ บอร์ดจะกลับมาเปิดหน้านี้ให้ลองใหม่","Not connected to":"ยังไม่ได้เชื่อมต่อกับ",
"Connected to":"เชื่อมต่อแล้วกับ","with IP":"ที่อยู่ IP","Authentication failure":"รหัสผ่านไม่ถูกต้อง","AP not found":"ไม่พบ Wi-Fi นี้",
"Could not connect":"เชื่อมต่อไม่สำเร็จ","Not connected":"ยังไม่ได้เชื่อมต่อ","Connected":"เชื่อมต่อแล้ว","WebMix computer address (optional, e.g. 192.168.1.20:8110)":"ที่อยู่เครื่องที่รัน WebMix (ไม่ต้องใส่ก็ได้ — บอร์ดหาเอง)","Enterprise Wi-Fi name (only for Wi-Fi that asks for a username)":"Wi-Fi องค์กร: ชื่อเครือข่าย (เฉพาะ Wi-Fi ที่ต้องใส่ชื่อผู้ใช้ · ไม่ต้องกรอกรหัสผ่านด้านบน)","Enterprise username":"Wi-Fi องค์กร: ชื่อผู้ใช้","Enterprise password":"Wi-Fi องค์กร: รหัสผ่าน","Enterprise password (leave empty to keep)":"Wi-Fi องค์กร: รหัสผ่าน (เว้นว่าง = ใช้รหัสเดิม)"};
function tr(){
  var w=document.createTreeWalker(document.body,4),n;
  while(n=w.nextNode()){var k=n.nodeValue.trim();if(T[k])n.nodeValue=n.nodeValue.replace(k,T[k]);else if(/^ to /.test(n.nodeValue)&&n.previousSibling&&n.previousSibling.nodeName=='STRONG')n.nodeValue=n.nodeValue.replace(/^ to /,' กับ ');}
  document.querySelectorAll("input[placeholder],button,input[type=submit]").forEach(function(e){
    var p=e.getAttribute("placeholder");if(p&&T[p])e.setAttribute("placeholder",T[p]);
    if(e.value&&T[e.value])e.value=T[e.value];});
  var h=document.querySelector("#host,input[name=host]");if(h)h.setAttribute("placeholder","192.168.1.20:8110");
  var p=location.pathname,wifi=/^\/(wifi|0wifi)/.test(p),saved=/wifisave/.test(p),wrap=document.querySelector(".wrap");
  if(!wrap)return;
  var bar=document.createElement("div");bar.className="wm-bar";
  bar.innerHTML='<div class="wm-logo">W</div><div><b>WebMix</b><small>ตั้งค่า Wi-Fi ของบอร์ด</small></div>';
  wrap.insertBefore(bar,wrap.firstChild);
  var st=document.createElement("div");st.className="wm-steps";
  var n=saved?3:2;st.innerHTML='<span class="on"></span><span'+(n>1?' class="on"':'')+'></span><span'+(n>2?' class="on"':'')+'></span>';
  bar.after(st);
  if(wifi){
    var f=document.querySelector("form[action*=wifisave]");
    if(f){var t=document.createElement("h4");t.textContent="เครือข่ายที่พบ";var first=document.querySelector(".wrap>div:has(>a[onclick])");
      if(first)first.before(t);
      var hp=document.createElement("p");hp.className="wm-help";hp.textContent="แตะชื่อ Wi-Fi ด้านบน แล้วใส่รหัสผ่าน — ใช้ Wi-Fi วงเดียวกับเครื่องที่รัน WebMix (2.4 GHz)";f.before(hp);}
  }else if(!saved&&p=="/"){
    var hp2=document.createElement("p");hp2.className="wm-help";hp2.textContent="ขั้นที่ 2 จาก 3 · เลือก Wi-Fi ของสตูดิโอให้บอร์ด จากนั้นบอร์ดจะหาเครื่อง WebMix และขึ้นรหัสจับคู่บนจอ";
    var h3=document.querySelector("h3");(h3||bar).after(hp2);
  }
  var ft=document.createElement("div");ft.className="wm-foot";ft.textContent="WebMix CYD · รหัสผ่าน Wi-Fi เก็บในบอร์ดเท่านั้น";wrap.appendChild(ft);
}
document.addEventListener("DOMContentLoaded",tr);
})();
</script>
)PH";
