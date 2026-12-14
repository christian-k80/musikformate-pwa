/* Light/dark switch. Without a saved choice the system setting applies. */
(function () {
  var KEY = 'posmf.theme', root = document.documentElement, choice = null;
  try { var v = localStorage.getItem(KEY); if (v === 'light' || v === 'dark') choice = v; } catch (e) { /* storage unavailable */ }
  function current() { return choice || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }
  function apply() {
    var t = current();
    if (choice) root.setAttribute('data-theme', choice); else root.removeAttribute('data-theme');
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', t === 'dark' ? '#0e1721' : '#1266b0');
    var b = document.getElementById('theme-btn');
    if (b) b.textContent = t === 'dark' ? '☀️' : '🌙';
  }
  apply();
  document.addEventListener('DOMContentLoaded', function () {
    apply();
    document.getElementById('theme-btn').addEventListener('click', function () {
      choice = current() === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(KEY, choice); } catch (e) { /* storage unavailable */ }
      apply();
    });
  });
})();
