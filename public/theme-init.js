(function () {
  try {
    var saved = localStorage.getItem('color-scheme');
    var scheme = saved === 'light' || saved === 'dark' ? saved : 'light dark';
    document.querySelector('meta[name="color-scheme"]').content = scheme;
    var isDark = scheme === 'dark' || (scheme === 'light dark' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var tc = document.getElementById('meta-theme-color');
    if (tc) tc.content = isDark ? '#0F1512' : '#F6F7F5';
  } catch (e) {}
})();
