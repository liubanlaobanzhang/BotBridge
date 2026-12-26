(function () {
  try {
    var saved = localStorage.getItem('color-scheme');
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  } catch (e) {}

  var retryBtn = document.getElementById('btn-retry');
  if (retryBtn) {
    retryBtn.addEventListener('click', function () {
      window.location.reload();
    });
  }

  var box = document.getElementById('auto-retry-box');
  if (!box) return;

  var seconds = 5;
  var remaining = seconds;
  var checking = false;

  function updateText(msg) {
    box.textContent = msg;
  }

  function probe() {
    if (checking) return;
    checking = true;
    updateText('正在探测控制台服务状态...');
    fetch('/api/auth/status', { cache: 'no-store' })
      .then(function (res) {
        if (res.ok) {
          updateText('服务已恢复，正在自动刷新页面...');
          window.location.reload();
          return;
        }
        remaining = seconds;
        checking = false;
      })
      .catch(function () {
        remaining = seconds;
        checking = false;
      });
  }

  updateText('将在 ' + remaining + ' 秒后自动尝试重新连接');
  window.setInterval(function () {
    if (checking) return;
    remaining -= 1;
    if (remaining <= 0) {
      probe();
    } else {
      updateText('将在 ' + remaining + ' 秒后自动尝试重新连接');
    }
  }, 1000);
})();
