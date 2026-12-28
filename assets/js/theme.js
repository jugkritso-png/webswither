/* ธีมของแอป (มืด / สว่าง) — ใส่ก่อนวาดหน้า กันหน้าจอกะพริบ · หน้าต่าง CG ตามหน้าหลักทันทีผ่าน storage event */
(function () {
  const KEY = 'webmix:theme';
  function read() { try { return JSON.parse(localStorage.getItem(KEY)) === 'light' ? 'light' : 'dark'; } catch (e) { return 'dark'; } }
  function apply(t) {
    const root = document.documentElement;
    if (t === 'light') root.dataset.theme = 'light'; else delete root.dataset.theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = t === 'light' ? '#efeff2' : '#121213';
  }
  apply(read());
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(read()); });
  window.WebMixTheme = {
    get: read,
    set: function (t) { t = t === 'light' ? 'light' : 'dark'; try { localStorage.setItem(KEY, JSON.stringify(t)); } catch (e) {} apply(t); }
  };
})();
