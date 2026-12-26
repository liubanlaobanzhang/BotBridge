(function () {
  let pending2fa = null;
  let csrfFallback = '';

  function getCsrfToken() {
    try {
      const parts = (document.cookie || '').split(';');
      for (const part of parts) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        if (part.slice(0, idx).trim() === 'bot_csrf') {
          return decodeURIComponent(part.slice(idx + 1).trim());
        }
      }
    } catch {}
    return csrfFallback;
  }

  function sanitizeNextPath(raw) {
    if (typeof raw !== 'string') return '/';
    const trimmed = raw.trim();
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
    if (trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) return '/';
    const qIdx = trimmed.indexOf('?');
    const pathOnly = (qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed).toLowerCase();
    if (pathOnly === '/login' || pathOnly === '/login.html') return '/';
    return trimmed;
  }

  function getSafeNext() {
    try {
      const sp = new URLSearchParams(window.location.search);
      return sanitizeNextPath(sp.get('next'));
    } catch {
      return '/';
    }
  }

  function b64uToBuf(b64u) {
    const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
    const base64 = (b64u + pad).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const buf = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
    return buf.buffer;
  }

  function bufToB64u(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function setError(msg) {
    const el = document.getElementById('login-error');
    if (el) el.textContent = msg || '';
  }

  function setLoading(btn, busy, label) {
    if (!btn) return;
    btn.disabled = busy;
    if (label) btn.textContent = label;
  }

  function initThemeToggle() {
    const btn = document.getElementById('btn-theme-toggle');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const meta = document.querySelector('meta[name="color-scheme"]');
      const tc = document.getElementById('meta-theme-color');
      const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      const currentMeta = meta ? meta.content : 'light dark';
      const isDarkNow = currentMeta === 'dark' || (currentMeta === 'light dark' && prefersDark);
      const nextDark = !isDarkNow;
      if (nextDark === prefersDark) {
        try { localStorage.removeItem('color-scheme'); } catch {}
        if (meta) meta.content = 'light dark';
      } else {
        const val = nextDark ? 'dark' : 'light';
        try { localStorage.setItem('color-scheme', val); } catch {}
        if (meta) meta.content = val;
      }
      if (tc) tc.content = nextDark ? '#0F1512' : '#F6F7F5';
    });
  }

  async function apiPost(url, body) {
    const headers = { 'Content-Type': 'application/json' };
    const tok = getCsrfToken();
    if (tok) headers['X-CSRF-Token'] = tok;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body || {}),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    return { res, data };
  }

  async function runPasskeyLogin() {
    setError('');
    if (!pending2fa) return;
    const pkBtn = document.getElementById('btn-login-passkey');
    if (!window.PublicKeyCredential || !navigator.credentials) {
      setError('当前浏览器或非 HTTPS 远程环境不支持 Passkey WebAuthn');
      return;
    }
    setLoading(pkBtn, true, '等待 Passkey 验证...');
    try {
      const opts = pending2fa.options;
      const publicKey = {
        ...opts,
        challenge: b64uToBuf(opts.challenge),
        allowCredentials: (opts.allowCredentials || []).map((c) => ({
          ...c,
          id: b64uToBuf(c.id),
        })),
      };
      const cred = await navigator.credentials.get({ publicKey });
      const payload = {
        id: cred.id,
        rawId: bufToB64u(cred.rawId),
        type: cred.type,
        response: {
          authenticatorData: bufToB64u(cred.response.authenticatorData),
          clientDataJSON: bufToB64u(cred.response.clientDataJSON),
          signature: bufToB64u(cred.response.signature),
          userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : undefined,
        },
        clientExtensionResults: cred.getClientExtensionResults?.() || {},
      };
      const { data } = await apiPost('/api/auth/passkey/login/verify', {
        ticket: pending2fa.ticket,
        response: payload,
      });
      if (!data.ok) throw new Error(data.error || 'Passkey 验证失败');
      window.location.replace(getSafeNext());
    } catch (err) {
      setError('Passkey 验证失败: ' + (err && err.message ? err.message : String(err)));
      setLoading(pkBtn, false, '使用 Passkey 完成两步验证');
    }
  }

  async function checkInitialStatus() {
    try {
      const res = await fetch('/api/auth/status', { cache: 'no-store' });
      const data = await res.json();
      if (data.csrfToken) csrfFallback = data.csrfToken;
      if (data.authenticated) {
        window.location.replace(getSafeNext());
        return;
      }
      const srcNote = document.getElementById('login-source-note');
      const ttlNote = document.getElementById('login-ttl-note');
      const desc = document.getElementById('login-desc');
      if (srcNote) {
        srcNote.textContent = data.isLocal ? '本地回环连接' : '远程安全连接';
      }
      if (ttlNote) {
        const hrs = Math.max(1, Math.round((data.tokenTtlSeconds || 10800) / 3600));
        ttlNote.textContent = `Token ${hrs}h`;
      }
      if (desc && data.remoteLoginBlockedNoPasskey) {
        desc.textContent = '当前尚未绑定 Passkey，远程密码登录已拦截，请先从本机隧道绑定 Passkey';
      } else if (desc && data.passkeyCount > 0) {
        desc.textContent = '请输入管理密码并完成 Passkey 两步验证';
      }
    } catch {
      const srcNote = document.getElementById('login-source-note');
      if (srcNote) srcNote.textContent = '无法连接后端鉴权接口';
    }
  }

  function bindEvents() {
    const form = document.getElementById('login-form');
    const pwdInput = document.getElementById('login-password');
    const submitBtn = document.getElementById('btn-login-submit');
    const pkBtn = document.getElementById('btn-login-passkey');
    const backBtn = document.getElementById('btn-login-back');

    if (form) {
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        setError('');
        const password = pwdInput ? pwdInput.value : '';
        if (!password) {
          setError('请输入管理密码');
          return;
        }
        setLoading(submitBtn, true, '验证中...');
        try {
          const { data } = await apiPost('/api/auth/login', { password });
          if (!data.ok) throw new Error(data.error || '登录失败');
          if (data.requiresPasskey) {
            pending2fa = { ticket: data.ticket, options: data.options };
            document.getElementById('login-step-1').style.display = 'none';
            document.getElementById('login-step-2').style.display = 'block';
            setLoading(submitBtn, false, '验证密码');
            await runPasskeyLogin();
            return;
          }
          window.location.replace(getSafeNext());
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
          setLoading(submitBtn, false, '验证密码');
        }
      });
    }

    if (pkBtn) pkBtn.addEventListener('click', runPasskeyLogin);
    if (backBtn) {
      backBtn.addEventListener('click', () => {
        pending2fa = null;
        setError('');
        document.getElementById('login-step-1').style.display = 'block';
        document.getElementById('login-step-2').style.display = 'none';
        if (pwdInput) pwdInput.focus();
      });
    }
  }

  initThemeToggle();
  bindEvents();
  void checkInitialStatus();
})();
