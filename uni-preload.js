/* Preload isolato (sandbox + contextIsolation) per la finestra UniMiB:
   - Autocompilazione locale da archivio cifrato (gestito da main.js con safeStorage)
   - Richiesta discreta di salvataggio dopo l'invio di un modulo di login */
const { ipcRenderer } = require('electron');

(function () {
  const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  function setVal(el, val) {
    if (!el || val == null) return;
    nativeSet.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function isVisible(el) {
    if (!el || el.disabled || el.readOnly) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    return el.getClientRects().length > 0;
  }

  function isUserInput(el) {
    if (!el || el.tagName !== 'INPUT') return false;
    const t = (el.type || 'text').toLowerCase();
    return t === 'text' || t === 'email' || t === 'tel' || t === '';
  }

  function findFields(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const pws = Array.from(scope.querySelectorAll('input[type="password"]')).filter(isVisible);
    const pw = pws[0] || null;
    const container = (pw && pw.form) ? pw.form : scope;
    const inputs = Array.from(container.querySelectorAll('input')).filter(el => isVisible(el) && isUserInput(el));

    let candidates = inputs;
    if (pw) {
      candidates = inputs.filter(el => !!(el.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING));
    }
    const preferred = candidates.find(el => {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const key = (el.name || '') + ' ' + (el.id || '');
      return ac === 'username' || ac === 'email' || el.type === 'email' || /user|login|mail|uid|account|ident/i.test(key);
    });
    const user = preferred || candidates[candidates.length - 1] || null;
    return { user, pw };
  }

  let cachedCreds;
  let fetchedOrigin = '';

  function applyFill(creds, force) {
    if (!creds) return;
    const { user, pw } = findFields(document);
    if (user && creds.user && (force || !user.value)) setVal(user, creds.user);
    if (pw && creds.pass && (force || !pw.value)) setVal(pw, creds.pass);
  }

  function checkAndFill(force) {
    if (location.protocol !== 'https:') return;
    const { user, pw } = findFields(document);
    if (!user && !pw) return;
    if (fetchedOrigin === location.origin && cachedCreds !== undefined) {
      applyFill(cachedCreds, force);
      return;
    }
    fetchedOrigin = location.origin;
    ipcRenderer.invoke('uni-vault-get').then((creds) => {
      cachedCreds = creds || null;
      applyFill(cachedCreds, force);
    }).catch(() => {});
  }

  function captureFrom(root) {
    if (location.protocol !== 'https:') return;
    const scope = (root && root.querySelectorAll) ? root : document;
    const pws = Array.from(scope.querySelectorAll('input[type="password"]')).filter(el => el.value);
    const pw = pws[0];
    if (pw) {
      const { user } = findFields(pw.form || scope);
      let u = user ? user.value.trim() : '';
      if (!u) {
        const hiddenUser = (pw.form || document).querySelector('input[type="hidden"][name*="user" i], input[type="hidden"][name*="login" i], input[type="hidden"][name*="mail" i]');
        if (hiddenUser && hiddenUser.value) u = hiddenUser.value.trim();
      }
      ipcRenderer.send('uni-vault-pending', { user: u, pass: pw.value });
      return;
    }
    // Login a due passaggi (prima pagina con sola email/username)
    const { user } = findFields(scope);
    if (user && user.value.trim()) {
      ipcRenderer.send('uni-vault-pending-user', user.value.trim());
    }
  }

  document.addEventListener('submit', (e) => captureFrom(e.target), true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT') {
      captureFrom(e.target.form || document);
    }
  }, true);
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest && e.target.closest('button, input[type="submit"], [role="button"]');
    if (btn) captureFrom(btn.form || document);
  }, true);

  let fillTimer = null;
  function scheduleFill() {
    clearTimeout(fillTimer);
    fillTimer = setTimeout(() => checkAndFill(false), 180);
  }

  window.addEventListener('DOMContentLoaded', () => {
    checkAndFill(false);
    const obs = new MutationObserver(scheduleFill);
    obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  });

  /* Banner discreto per salvare/aggiornare le credenziali dopo l'invio */
  let bannerHost = null;
  let bannerTimer = null;
  function closeBanner() {
    clearTimeout(bannerTimer);
    bannerTimer = null;
    if (bannerHost) { bannerHost.remove(); bannerHost = null; }
  }

  function showBanner(info) {
    if (!info || !info.host) return;
    closeBanner();
    const host = document.createElement('div');
    host.id = '__uni_vault_banner';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .card{position:fixed;top:14px;right:14px;z-index:2147483647;width:min(340px,calc(100vw - 28px));
        background:#141414;color:#ece8dd;border:1px solid #2e2e2e;border-radius:12px;
        padding:14px 16px;box-shadow:0 12px 32px rgba(0,0,0,.65);
        font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;font-size:13px;line-height:1.4}
      .ttl{font-weight:700;font-size:14px;margin-bottom:4px}
      .sub{color:#a8a49a;font-size:12px;margin-bottom:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .row{display:flex;gap:8px;justify-content:flex-end}
      button{font:inherit;font-size:12px;font-weight:600;border-radius:8px;padding:7px 13px;cursor:pointer;border:1px solid #333;background:#222;color:#ddd}
      button:hover{background:#2d2d2d;color:#fff}
      .pri{background:#ece8dd;color:#111;border-color:#ece8dd}
      .pri:hover{background:#fff;color:#000}
    `;
    const card = document.createElement('div');
    card.className = 'card';
    const ttl = document.createElement('div');
    ttl.className = 'ttl';
    ttl.textContent = info.hasExisting ? 'Aggiornare la password salvata?' : 'Salvare la password?';
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = info.user ? (info.host + ' \u00b7 ' + info.user) : info.host;
    const row = document.createElement('div');
    row.className = 'row';
    const noBtn = document.createElement('button');
    noBtn.textContent = 'Non ora';
    noBtn.onclick = () => { closeBanner(); ipcRenderer.send('uni-vault-discard'); };
    const yesBtn = document.createElement('button');
    yesBtn.className = 'pri';
    yesBtn.textContent = info.hasExisting ? 'Aggiorna' : 'Salva';
    yesBtn.onclick = () => {
      yesBtn.disabled = true;
      ipcRenderer.invoke('uni-vault-save').then((res) => {
        if (res && res.ok) { cachedCreds = undefined; fetchedOrigin = ''; }
        closeBanner();
      }).catch(() => closeBanner());
    };
    row.appendChild(noBtn);
    row.appendChild(yesBtn);
    card.appendChild(ttl);
    card.appendChild(sub);
    card.appendChild(row);
    root.appendChild(style);
    root.appendChild(card);
    (document.body || document.documentElement).appendChild(host);
    bannerHost = host;
    bannerTimer = setTimeout(() => { closeBanner(); ipcRenderer.send('uni-vault-discard'); }, 25000);
  }

  ipcRenderer.on('uni-vault-prompt', (e, info) => showBanner(info));
  ipcRenderer.on('uni-vault-fill', () => checkAndFill(true));
})();
