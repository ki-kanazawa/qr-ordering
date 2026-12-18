const appRoot = document.querySelector('#app');
const toastRoot = document.querySelector('#toast');
function formatDateInput(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const state = {
  menu: [],
  settings: null,
  category: 'すべて',
  search: '',
  cart: loadCart(),
  tableId: new URLSearchParams(location.search).get('table') || '',
  tableSession: null,
  lineMiniAppMode: '',
  trackedOrderId: localStorage.getItem('table-order:last-order') || '',
  pendingOrder: null,
  toastTimer: null,
  pollTimer: null,
  tableSessionTimer: null
};

function loadCart() {
  try {
    const saved = JSON.parse(localStorage.getItem('table-order:cart') || '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function loadOrderHistory() {
  try {
    const saved = JSON.parse(localStorage.getItem('table-order:order-history') || '[]');
    return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveCart() {
  localStorage.setItem('table-order:cart', JSON.stringify(state.cart));
}

function clearCustomerSessionData() {
  state.trackedOrderId = '';
  localStorage.removeItem('table-order:last-order');
  localStorage.removeItem('table-order:order-history');
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.cart = {};
  saveCart();
  closeCustomerOverlay();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function money(amount) {
  return `￥${new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 }).format(Number(amount))}`;
}

function showToast(message) {
  toastRoot.textContent = message;
  toastRoot.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toastRoot.classList.remove('show'), 2600);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers
    }
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : null;
  if (!response.ok) throw new Error(payload?.error || 'リクエストに失敗しました。しばらくしてからもう一度お試しください。');
  return payload;
}

function cartQuantity() {
  return Object.values(state.cart).reduce((sum, quantity) => sum + quantity, 0);
}

function cartTotal() {
  return state.menu.reduce((sum, item) => sum + item.price * (state.cart[item.id] || 0), 0);
}

function updateCustomerTableSession(tableSession) {
  const storageKey = `table-order:table-session:${state.tableId}`;
  const previousSessionId = localStorage.getItem(storageKey);
  const sessionChanged = Boolean(previousSessionId && tableSession.id && previousSessionId !== tableSession.id);
  state.tableSession = tableSession;
  if (tableSession.id) localStorage.setItem(storageKey, tableSession.id);
  if (sessionChanged) {
    clearCustomerSessionData();
    showToast('新しいテーブル営業が始まったため、前回の注文履歴とカートをクリアしました。');
  } else if (tableSession.status !== 'open' && cartQuantity() > 0) {
    state.cart = {};
    saveCart();
    showToast('会計手続きに進んだため、未注文のカートをクリアしました。');
  }
  return sessionChanged;
}

async function boot() {
  if (location.pathname === '/admin') {
    await renderAdmin();
    return;
  }
  try {
    const appConfig = await api('/api/app-config');
    if (appConfig.liffId) {
      if (!window.liff) throw new Error('LINE MINI App SDKを読み込めませんでした。通信環境を確認して、もう一度お試しください。');
      await window.liff.init({ liffId: appConfig.liffId });
      state.lineMiniAppMode = appConfig.miniAppMode;
      state.tableId = new URLSearchParams(location.search).get('table') || state.tableId;
    }
    const data = await api(`/api/menu?table=${encodeURIComponent(state.tableId)}`);
    state.menu = data.menu;
    state.settings = data.settings;
    if (!state.tableId || !state.settings.tableIds.includes(state.tableId)) {
      state.tableId = state.settings.tableIds[0] || '';
      if (new URLSearchParams(location.search).has('table')) {
        showToast('テーブル番号が無効なため、初期テーブルに切り替えました。');
      }
    }
    const tableSession = data.tableSession || (await api(`/api/tables/${encodeURIComponent(state.tableId)}/session`)).tableSession;
    updateCustomerTableSession(tableSession);
    renderCustomer();
    startTableSessionPolling();
    if (state.trackedOrderId) {
      trackOrder(state.trackedOrderId, false);
      startOrderPolling();
    }
  } catch (error) {
    appRoot.innerHTML = `<main class="page-width empty-state"><h2>メニューを読み込めません</h2><p>${escapeHtml(error.message)}</p><button class="primary-button" onclick="location.reload()">再読み込み</button></main>`;
  }
}

function renderCustomer() {
  document.title = `${state.settings.restaurantName} · QRコード注文`;
  const categories = ['すべて', ...new Set(state.menu.map((item) => item.category))];
  const filteredMenu = state.menu.filter((item) => {
    const categoryMatches = state.category === 'すべて' || item.category === state.category;
    const query = state.search.trim().toLowerCase();
    return categoryMatches && (!query || `${item.name} ${item.category} ${item.description}`.toLowerCase().includes(query));
  });
  const tableLabel = state.tableId ? `テーブル ${state.tableId}` : 'テーブルを選択';
  const tableIsOpen = state.tableSession?.status === 'open';
  const tableSessionNotice = state.tableSession?.status === 'checkout_requested'
    ? `<div class="table-session-notice" role="status"><strong>お会計をスタッフに依頼しました</strong><span>お支払い確認まで、追加注文はできません。お会計予定額：${money(state.tableSession.total)}</span></div>`
    : state.tableSession?.status === 'closed'
      ? '<div class="table-session-notice closed" role="status"><strong>このテーブルのサービスは終了しました</strong><span>次回のご利用はスタッフにお声がけください。</span></div>'
      : '';
  const checkoutAction = state.tableSession?.status === 'checkout_requested'
    ? '<button class="quiet-button" disabled>会計確認中</button>'
    : tableIsOpen && state.tableSession.orderCount > 0 && cartQuantity() === 0
      ? `<button class="quiet-button" data-action="request-table-checkout">お会計 · ${money(state.tableSession.total)}</button>`
      : '';

  appRoot.innerHTML = `
    <main class="page-width">
      <header class="topbar">
        <a class="brand" href="/" aria-label="${escapeHtml(state.settings.restaurantName)} トップ"><span class="brand-mark">こ</span>${escapeHtml(state.settings.restaurantName)}</a>
        <div class="top-actions">
          <span class="table-pill">▦ ${escapeHtml(tableLabel)}</span>
          ${state.lineMiniAppMode === 'development' ? '<span class="mini-app-badge">LINE MINI App 開発版</span>' : ''}
          ${checkoutAction}
          <button class="quiet-button" data-action="history">注文履歴</button>
        </div>
      </header>
      ${tableSessionNotice}
      <section class="hero">
        <div class="hero-copy">
          <p class="eyebrow">GOOD FOOD, GOOD MOOD</p>
          <h1>今日のごはんを、<br>ゆっくり楽しもう。</h1>
          <p>${escapeHtml(state.settings.announcement || 'お好きなメニューをお選びください。')}</p>
        </div>
        <div class="hero-stamp" aria-hidden="true">☘</div>
      </section>
      <section aria-label="メニュー">
        <div class="menu-heading">
          <div><h2>メニュー</h2><p>旬の食材を、できたてで。</p></div>
          <label class="search-box"><span>⌕</span><input id="menu-search" placeholder="メニューを検索" value="${escapeHtml(state.search)}" aria-label="メニューを検索"></label>
        </div>
        <nav class="category-list" aria-label="カテゴリー">
          ${categories.map((category) => `<button class="category-button ${category === state.category ? 'active' : ''}" data-action="category" data-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`).join('')}
        </nav>
        <div class="menu-grid">
          ${filteredMenu.length ? filteredMenu.map((item) => `
            <article class="dish-card">
              <div class="dish-art" aria-hidden="true">${escapeHtml(item.emoji)}${item.imageUrl ? `<img data-photo src="${escapeHtml(item.imageUrl)}" alt="" loading="lazy">` : ''}</div>
              <div class="dish-info">
                <div><h3>${escapeHtml(item.name)}</h3><p>${escapeHtml(item.description)}</p></div>
                <div class="dish-bottom">
                  <span class="price">${money(item.price)}</span>
                  ${(state.cart[item.id] || 0) ? `
                    <div class="quantity-control menu-quantity-control" aria-label="${escapeHtml(item.name)}の注文数">
                      <button data-action="change-quantity" data-id="${escapeHtml(item.id)}" data-change="-1" aria-label="${escapeHtml(item.name)}の数量を減らす" ${tableIsOpen ? '' : 'disabled'}>−</button>
                      <span aria-live="polite">${state.cart[item.id]}</span>
                      <button data-action="change-quantity" data-id="${escapeHtml(item.id)}" data-change="1" aria-label="${escapeHtml(item.name)}の数量を増やす" ${tableIsOpen ? '' : 'disabled'}>+</button>
                    </div>` : `<button class="add-button" data-action="add" data-id="${escapeHtml(item.id)}" aria-label="${escapeHtml(item.name)}を追加" ${tableIsOpen ? '' : 'disabled'}>+</button>`}
                </div>
              </div>
            </article>`).join('') : '<div class="empty-state">該当するメニューがありません。別のキーワードでお試しください。</div>'}
        </div>
      </section>
      <footer class="footer"><span>おいしい料理を、心を込めて。 · ${escapeHtml(state.settings.restaurantName)}</span><a href="/admin">スタッフログイン ↗</a></footer>
    </main>
    ${cartQuantity() && tableIsOpen ? `
      <div class="cart-bar"><button class="cart-button" data-action="open-cart">
        <span class="cart-icon">🛍<span class="cart-count">${cartQuantity()}</span></span>
        <span>カートを見る</span>
        <span class="cart-total"><strong>${money(cartTotal())}</strong><small>小計</small></span>
        <span class="cart-cta">注文へ →</span>
      </button></div>` : ''}
    <div class="overlay" id="customer-overlay" hidden></div>`;
  bindCustomerEvents();
  handlePhotoErrors(appRoot);
}

function handlePhotoErrors(root) {
  root.querySelectorAll('img[data-photo]').forEach((image) => {
    image.addEventListener('error', () => image.remove(), { once: true });
  });
}

function bindCustomerEvents() {
  appRoot.querySelector('#menu-search')?.addEventListener('input', (event) => {
    state.search = event.target.value;
    const position = event.target.selectionStart;
    renderCustomer();
    const input = appRoot.querySelector('#menu-search');
    input.focus();
    input.setSelectionRange(position, position);
  });
}

function createIdempotencyKey() {
  const bytes = new Uint8Array(16);
  if (window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function customerClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button) {
    if (event.target.id === 'customer-overlay') closeCustomerOverlay();
    return;
  }
  const action = button.dataset.action;
  if (action === 'category') {
    state.category = button.dataset.category;
    renderCustomer();
  } else if (action === 'add') {
    state.cart[button.dataset.id] = (state.cart[button.dataset.id] || 0) + 1;
    saveCart();
    renderCustomer();
    showToast('カートに追加しました');
  } else if (action === 'open-cart') {
    renderCartOverlay();
  } else if (action === 'request-table-checkout') {
    renderTableCheckoutConfirmation();
  } else if (action === 'confirm-table-checkout') {
    requestTableCheckout(button);
  } else if (action === 'close-overlay') {
    closeCustomerOverlay();
  } else if (action === 'change-quantity') {
    const id = button.dataset.id;
    const change = Number(button.dataset.change);
    state.cart[id] = (state.cart[id] || 0) + change;
    if (state.cart[id] <= 0) delete state.cart[id];
    saveCart();
    if (button.closest('.cart-line')) renderCartOverlay();
    else renderCustomer();
  } else if (action === 'submit-order') {
    submitOrder();
  } else if (action === 'history') {
    showOrderHistory();
  } else if (action === 'track-order') {
    trackOrder(button.dataset.id);
  }
}

function closeCustomerOverlay() {
  const overlay = appRoot.querySelector('#customer-overlay');
  if (overlay) {
    overlay.hidden = true;
    overlay.innerHTML = '';
  }
}

function renderTableCheckoutConfirmation() {
  const overlay = appRoot.querySelector('#customer-overlay');
  if (!state.tableSession || state.tableSession.status !== 'open' || state.tableSession.orderCount === 0) return;
  overlay.hidden = false;
  overlay.innerHTML = `
    <section class="drawer" role="dialog" aria-modal="true" aria-labelledby="table-checkout-title">
      <div class="drawer-head"><div><h2 id="table-checkout-title">お会計</h2><p>スタッフがテーブルでお支払いを確認します。</p></div><button class="icon-button" data-action="close-overlay" aria-label="閉じる">×</button></div>
      <div class="table-checkout-summary"><span>テーブル ${escapeHtml(state.tableId)} · ${state.tableSession.orderCount}件のご注文</span><strong>${money(state.tableSession.total)}</strong></div>
      <div class="payment-note">お会計を依頼すると、スタッフがお支払いを確認するまで追加注文ができなくなります。</div>
      <button class="primary-button checkout-submit" data-action="confirm-table-checkout">スタッフにお会計を依頼する</button>
    </section>`;
}

async function requestTableCheckout(button) {
  button.disabled = true;
  button.textContent = '送信中…';
  try {
    const result = await api(`/api/tables/${encodeURIComponent(state.tableId)}/checkout`, { method: 'POST' });
    state.tableSession = result.tableSession;
    renderCustomer();
    showToast('お会計をスタッフに依頼しました');
  } catch (error) {
    button.disabled = false;
    button.textContent = 'スタッフにお会計を依頼する';
    showToast(error.message);
  }
}

async function refreshTableSession(renderWhenChanged = true) {
  try {
    const { tableSession } = await api(`/api/tables/${encodeURIComponent(state.tableId)}/session`);
    const previous = state.tableSession;
    const sessionChanged = updateCustomerTableSession(tableSession);
    if (renderWhenChanged && (
      sessionChanged
      || previous?.id !== tableSession.id
      || previous?.status !== tableSession.status
      || previous?.orderCount !== tableSession.orderCount
      || previous?.total !== tableSession.total
    )) {
      renderCustomer();
    }
  } catch (error) {
    clearInterval(state.tableSessionTimer);
    showToast(`テーブル状況を更新できませんでした：${error.message}`);
  }
}

function startTableSessionPolling() {
  clearInterval(state.tableSessionTimer);
  state.tableSessionTimer = setInterval(() => refreshTableSession(), 5000);
}

function renderCartOverlay() {
  const overlay = appRoot.querySelector('#customer-overlay');
  const items = state.menu.filter((item) => state.cart[item.id]);
  overlay.hidden = false;
  if (!items.length) {
    overlay.innerHTML = `<section class="drawer"><div class="drawer-head"><div><h2>カート</h2><p>メニューがまだ選択されていません</p></div><button class="icon-button" data-action="close-overlay" aria-label="閉じる">×</button></div><button class="primary-button" data-action="close-overlay">メニューを見る</button></section>`;
    return;
  }
  overlay.innerHTML = `
    <section class="drawer" role="dialog" aria-modal="true" aria-labelledby="cart-title">
      <div class="drawer-head"><div><h2 id="cart-title">ご注文内容</h2><p>数量をご確認ください</p></div><button class="icon-button" data-action="close-overlay" aria-label="閉じる">×</button></div>
      <div class="cart-lines">
        ${items.map((item) => `<div class="cart-line">
          <span class="cart-line-emoji">${escapeHtml(item.emoji)}</span>
          <div><h3>${escapeHtml(item.name)}</h3><p>${money(item.price * state.cart[item.id])}</p></div>
          <div class="quantity-control"><button data-action="change-quantity" data-id="${escapeHtml(item.id)}" data-change="-1" aria-label="数量を減らす">−</button><span>${state.cart[item.id]}</span><button data-action="change-quantity" data-id="${escapeHtml(item.id)}" data-change="1" aria-label="数量を増やす">+</button></div>
        </div>`).join('')}
      </div>
      <div class="checkout-fields">
        <div class="field"><span class="field-label">テーブル番号</span><div class="table-number-display" aria-label="注文するテーブル番号">テーブル ${escapeHtml(state.tableId)}</div></div>
        <div class="field"><label for="customer-name">お名前（任意）</label><input id="customer-name" maxlength="40" placeholder="お呼びするお名前"></div>
        <div class="field full"><label for="order-note">ご要望（任意）</label><textarea id="order-note" maxlength="300" placeholder="例：辛さ控えめ、ねぎ抜き"></textarea></div>
      </div>
      <div class="payment-note">💳 お支払い方法：<strong>店頭払い</strong><br>ご注文後、店頭でお支払いください。オンライン決済には対応していません。</div>
      <button class="primary-button checkout-submit" data-action="submit-order">注文を確定 · ${money(cartTotal())}</button>
    </section>`;
}

async function submitOrder() {
  if (state.tableSession?.status !== 'open') {
    showToast('このテーブルでは現在ご注文を受け付けていません。スタッフにお声がけください。');
    return;
  }
  const button = appRoot.querySelector('[data-action="submit-order"]');
  if (!button) return;
  button.disabled = true;
  button.textContent = '送信中…';
  const orderPayload = {
    tableId: state.tableId,
    customerName: appRoot.querySelector('#customer-name').value,
    note: appRoot.querySelector('#order-note').value,
    items: state.menu.filter((item) => state.cart[item.id]).map((item) => ({ id: item.id, quantity: state.cart[item.id] }))
  };
  const fingerprint = JSON.stringify(orderPayload);
  if (!state.pendingOrder || state.pendingOrder.fingerprint !== fingerprint) {
    state.pendingOrder = { fingerprint, key: createIdempotencyKey() };
  }
  try {
    const result = await api('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': state.pendingOrder.key },
      body: JSON.stringify(orderPayload)
    });
    state.pendingOrder = null;
    state.cart = {};
    saveCart();
    state.tableId = result.order.tableId;
    await refreshTableSession(false);
    state.trackedOrderId = result.order.id;
    localStorage.setItem('table-order:last-order', result.order.id);
    const orderIds = loadOrderHistory();
    localStorage.setItem('table-order:order-history', JSON.stringify([result.order.id, ...orderIds.filter((id) => id !== result.order.id)].slice(0, 10)));
    renderCustomer();
    renderOrderStatus(result.order);
    startOrderPolling();
  } catch (error) {
    button.disabled = false;
    button.textContent = `注文を確定 · ${money(cartTotal())}`;
    showToast(error.message);
  }
}

function customerOrderStatus(order) {
  if (order.status === 'cancelled') {
    return {
      label: 'キャンセル',
      title: '注文はキャンセルされました',
      message: 'ご不明な点はスタッフまでお声がけください。'
    };
  }
  if (order.status === 'completed') {
    return {
      label: 'お渡し済み',
      title: 'お料理をお渡ししました',
      message: 'ご利用ありがとうございました。'
    };
  }
  return {
    label: '注文完了',
    title: 'ご注文が完了しました',
    message: 'お料理をお待ちください。'
  };
}

function renderOrderStatus(order) {
  const overlay = appRoot.querySelector('#customer-overlay');
  const status = customerOrderStatus(order);
  overlay.hidden = false;
  overlay.innerHTML = `
    <section class="drawer" role="dialog" aria-modal="true" aria-labelledby="order-title">
      <div class="drawer-head"><span></span><button class="icon-button" data-action="close-overlay" aria-label="閉じる">×</button></div>
      <div class="order-panel">
        <span class="order-success">${order.status === 'cancelled' ? '!' : '✓'}</span>
        <div class="order-number"><h2 id="order-title">${status.title}</h2><p>${status.message}</p><p>テーブル ${escapeHtml(order.tableId)} · 注文番号 ${escapeHtml(order.number)}</p></div>
        <div class="customer-order-status ${order.status === 'completed' ? 'served' : ''}">${status.label}</div>
        <div class="order-summary">
          ${order.items.map((item) => `<div class="order-summary-row"><span>${escapeHtml(item.emoji)} ${escapeHtml(item.name)} × ${item.quantity}</span><span>${money(item.price * item.quantity)}</span></div>`).join('')}
          <div class="order-summary-row total"><span>店頭払い</span><span>${money(order.total)}</span></div>
        </div>
        <button class="primary-button checkout-submit" data-action="close-overlay">メニューに戻る</button>
      </div>
    </section>`;
}

async function trackOrder(orderId, open = true) {
  try {
    const { order } = await api(`/api/orders/${encodeURIComponent(orderId)}`);
    if (order.tableId === state.tableId
      && state.tableSession?.id
      && order.tableSessionId
      && order.tableSessionId !== state.tableSession.id) {
      clearCustomerSessionData();
      renderCustomer();
      showToast('新しいテーブル営業が始まったため、前回の注文履歴とカートをクリアしました。');
      return;
    }
    state.trackedOrderId = order.id;
    localStorage.setItem('table-order:last-order', order.id);
    if (open) renderOrderStatus(order);
  } catch (error) {
    showToast(error.message);
  }
}

function startOrderPolling() {
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    if (!state.trackedOrderId) return;
    try {
      const { order } = await api(`/api/orders/${encodeURIComponent(state.trackedOrderId)}`);
      const overlay = appRoot.querySelector('#customer-overlay');
      if (!overlay.hidden && overlay.querySelector('.order-panel')) renderOrderStatus(order);
      if (['completed', 'cancelled'].includes(order.status)) clearInterval(state.pollTimer);
    } catch (error) {
      clearInterval(state.pollTimer);
      showToast(error.message);
    }
  }, 6000);
}

async function showOrderHistory() {
  const ids = loadOrderHistory();
  const overlay = appRoot.querySelector('#customer-overlay');
  overlay.hidden = false;
  if (!ids.length) {
    overlay.innerHTML = `<section class="drawer"><div class="drawer-head"><div><h2>注文履歴</h2><p>最近の注文をここで確認できます</p></div><button class="icon-button" data-action="close-overlay" aria-label="閉じる">×</button></div><div class="empty-state">注文履歴はありません。</div><button class="primary-button" data-action="close-overlay">メニューを見る</button></section>`;
    return;
  }
  overlay.innerHTML = `<section class="drawer"><div class="drawer-head"><div><h2>注文履歴</h2><p>注文を選択して進行状況を確認できます</p></div><button class="icon-button" data-action="close-overlay" aria-label="閉じる">×</button></div><div class="admin-order-list" id="history-list">注文履歴を読み込んでいます…</div></section>`;
  const history = await Promise.all(ids.slice(0, 10).map(async (id) => {
    try { return (await api(`/api/orders/${encodeURIComponent(id)}`)).order; } catch { return null; }
  }));
  const list = overlay.querySelector('#history-list');
  if (!list) return;
  const orders = history.filter(Boolean);
  list.innerHTML = orders.length ? orders.map((order) => `
    <button class="admin-order" data-action="track-order" data-id="${escapeHtml(order.id)}" style="width:100%;background:white;text-align:left">
      <span><strong>${escapeHtml(order.number)}</strong><p>テーブル ${escapeHtml(order.tableId)} · ${new Date(order.createdAt).toLocaleString('ja-JP')}<br>${order.items.map((item) => `${escapeHtml(item.name)} × ${item.quantity}`).join('、')}</p></span>
      <span class="admin-order-side"><strong>${money(order.total)}</strong><span class="tag">${customerOrderStatus(order).label}</span></span>
    </button>`).join('') : '<div class="empty-state">注文履歴が見つかりません。</div>';
}

async function renderAdmin() {
  document.title = '店舗管理 · こまち食堂';
  appRoot.innerHTML = `<div class="admin-page"><div class="admin-shell"><header class="admin-header"><a class="admin-title" href="/"><span class="brand-mark">こ</span><span><h1>店舗管理</h1><p>QRコード注文 · スタッフ用</p></span></a><a class="quiet-button" href="/">注文ページへ ↗</a></header><main class="admin-main" id="admin-main"><div class="loading-screen">管理画面に接続しています…</div></main></div></div>`;
  try {
    const data = await api('/api/admin/orders');
    renderDashboard(data);
    startAdminPolling();
  } catch (error) {
    renderAdminLogin();
  }
}

function renderAdminLogin(message = '') {
  const main = document.querySelector('#admin-main');
  main.innerHTML = `<div class="login-wrap"><form class="login-card" id="login-form">
    <span class="brand-mark">こ</span><h2>おかえりなさい</h2><p>管理パスワードを入力してください。</p>
    ${message ? `<div class="inline-alert">${escapeHtml(message)}</div>` : ''}
    <div class="field"><label for="admin-password">管理パスワード</label><input id="admin-password" type="password" required autocomplete="current-password" placeholder="パスワードを入力"></div>
    <button class="primary-button" type="submit">ログイン</button>
    <div class="login-hint">初期パスワードは 246810 です。公開前に .env の ADMIN_PASSWORD を変更してください。</div>
  </form></div>`;
  main.querySelector('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('button');
    submit.disabled = true;
    try {
      await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: main.querySelector('#admin-password').value }) });
      await renderAdmin();
    } catch (error) {
      renderAdminLogin(error.message);
    }
  });
}

let adminState = { orders: [], menu: [], settings: null, tableSessions: [], tab: 'orders', orderFilter: 'all', salesDate: formatDateInput(new Date()), editingId: '' };
let adminTimer = null;

function renderDashboard(data) {
  adminState.orders = data.orders;
  adminState.settings = data.settings;
  adminState.tableSessions = data.tableSessions;
  if (adminState.tab === 'menu' && !adminState.menu.length) loadAdminMenu();
  const main = document.querySelector('#admin-main');
  if (!main) return;
  const checkoutRequestCount = adminState.tableSessions.filter((session) => session.status === 'checkout_requested').length;
  main.innerHTML = `
    <nav class="admin-tabs">
      ${[['orders', '📋 注文管理'], ['settlement', '💴 会計・テーブル'], ['sales', '💴 売上・日次流水'], ['menu', '🍽 メニュー管理'], ['tables', '▦ テーブル・QRコード']].map(([tab, label]) => `<button class="admin-tab ${adminState.tab === tab ? 'active' : ''}" data-action="admin-tab" data-tab="${tab}">${label}${tab === 'settlement' && checkoutRequestCount ? `<span class="admin-notification-count" aria-label="${checkoutRequestCount}件の会計依頼">${checkoutRequestCount}</span>` : ''}</button>`).join('')}
      <button class="admin-tab" style="margin-left:auto" data-action="logout">ログアウト</button>
    </nav>
    <div id="admin-checkout-notice" aria-live="polite"></div>
    <section id="admin-panel"></section>`;
  main.querySelector('.admin-tabs').addEventListener('click', adminClick);
  main.querySelector('#admin-checkout-notice').addEventListener('click', (event) => {
    if (!event.target.closest('[data-action="open-checkout-notice"]')) return;
    adminState.tab = 'settlement';
    renderDashboard({ orders: adminState.orders, settings: adminState.settings, tableSessions: adminState.tableSessions });
  });
  renderAdminCheckoutNotice();
  renderAdminPanel();
}

function renderAdminCheckoutNotice() {
  const notice = document.querySelector('#admin-checkout-notice');
  if (!notice) return;
  const pending = adminState.tableSessions.filter((session) => session.status === 'checkout_requested');
  notice.innerHTML = pending.length
    ? `<div class="admin-checkout-notice" role="status"><span><strong>お客様から会計依頼が届いています</strong><span>${pending.map((session) => `テーブル ${escapeHtml(session.tableId)} · ${money(session.total)}`).join('　')}</span></span><button class="primary-button" data-action="open-checkout-notice">会計を確認</button></div>`
    : '';
}

function renderAdminPanel() {
  const panel = document.querySelector('#admin-panel');
  if (!panel) return;
  if (adminState.tab === 'orders') renderOrdersPanel(panel);
  if (adminState.tab === 'settlement') renderSettlementsPanel(panel);
  if (adminState.tab === 'sales') renderSalesPanel(panel);
  if (adminState.tab === 'menu') renderMenuPanel(panel);
  if (adminState.tab === 'tables') renderTablesPanel(panel);
}

function renderOrdersPanel(panel) {
  const now = new Date().toLocaleDateString('en-CA');
  const todaysOrders = adminState.orders.filter((order) => order.createdAt.slice(0, 10) === now && order.status !== 'cancelled');
  const revenue = todaysOrders.filter((order) => order.status !== 'cancelled').reduce((sum, order) => sum + order.total, 0);
  const pending = adminState.orders.filter((order) => order.status === 'pending').length;
  const visibleOrders = adminState.orders.filter((order) => adminState.orderFilter === 'all' || order.status === adminState.orderFilter);
  panel.innerHTML = `
    <div class="stats-grid">
      <div class="stat-card"><span>本日の注文数</span><strong>${todaysOrders.length}</strong></div>
      <div class="stat-card"><span>受付待ち</span><strong>${pending}</strong></div>
      <div class="stat-card"><span>本日の売上</span><strong>${money(revenue)}</strong></div>
    </div>
    <div class="admin-panel">
      <div class="section-title-row"><div><h2>注文一覧</h2><p>注文状況の変更はお客様の画面にも自動で反映されます。</p></div>
        <select id="order-filter" aria-label="注文を絞り込む">
          ${[['all', 'すべて'], ['pending', '受付待ち'], ['preparing', '調理中'], ['ready', 'お渡し準備完了'], ['completed', '受取済み'], ['cancelled', 'キャンセル']].map(([value, label]) => `<option value="${value}" ${adminState.orderFilter === value ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
      </div>
      <div class="admin-order-list">${visibleOrders.length ? visibleOrders.map((order) => renderAdminOrder(order)).join('') : '<div class="empty-state">該当する注文はありません。</div>'}</div>
    </div>`;
  panel.querySelector('#order-filter').addEventListener('change', (event) => {
    adminState.orderFilter = event.target.value;
    renderAdminPanel();
  });
  panel.querySelectorAll('[data-action="set-order-status"]').forEach((button) => {
    button.addEventListener('click', async () => {
      const { id, status } = button.dataset;
      if (status === 'cancelled' && !window.confirm('この注文をキャンセルしますか？')) return;
      button.disabled = true;
      try {
        await api(`/api/admin/orders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) });
        await refreshAdmin();
        showToast(status === 'cancelled' ? '注文をキャンセルしました' : '注文状況を更新しました');
      } catch (error) {
        button.disabled = false;
        showToast(error.message);
      }
    });
  });
}

function renderAdminOrder(order) {
  const date = new Date(order.createdAt).toLocaleString('ja-JP');
  const nextStatus = {
    pending: ['preparing', '調理を開始'],
    preparing: ['ready', '調理完了'],
    ready: ['completed', '受け渡し完了']
  }[order.status];
  const actions = nextStatus
    ? `<button class="order-status-button" data-action="set-order-status" data-id="${escapeHtml(order.id)}" data-status="${nextStatus[0]}">${nextStatus[1]}</button><button class="order-cancel-button" data-action="set-order-status" data-id="${escapeHtml(order.id)}" data-status="cancelled">注文をキャンセル</button>`
    : order.status === 'completed' ? '<span class="order-finished-label">対応完了</span>' : '';
  return `<article class="admin-order">
    <div><h3>${escapeHtml(order.number)} <span class="tag">${escapeHtml(order.statusLabel)}</span></h3>
      <p>テーブル ${escapeHtml(order.tableId)} · ${escapeHtml(order.customerName)} · ${date}<br>
      ${order.items.map((item) => `${escapeHtml(item.emoji)} ${escapeHtml(item.name)} × ${item.quantity}`).join('、')}
      ${order.note ? `<br>ご要望：${escapeHtml(order.note)}` : ''}</p></div>
    <div class="admin-order-side"><strong>${money(order.total)}</strong>
      <div class="admin-order-actions">${actions}</div>
    </div>
  </article>`;
}

function renderSettlementsPanel(panel) {
  panel.innerHTML = `
    <div class="admin-panel">
      <div class="section-title-row"><div><h2>会計・テーブル管理</h2><p>お支払いを確認してテーブルのサービスを終了します。次のお客様のご利用前に、新しい営業を開始してください。</p></div></div>
      <div class="table-session-grid">${adminState.tableSessions.map((session) => {
        const details = session.orders.length
          ? session.orders.map((order) => `<div class="table-session-order"><span>${escapeHtml(order.number)} · ${escapeHtml(order.statusLabel)}</span><strong>${money(order.total)}</strong></div>`).join('')
          : '<p class="table-session-empty">ご注文はありません</p>';
        const actions = session.status === 'closed'
          ? `<button class="small-button" data-action="reopen-table" data-table-id="${escapeHtml(session.tableId)}">次の営業を開始</button>`
          : session.status === 'checkout_requested'
            ? `<div class="table-session-actions"><button class="primary-button" data-action="settle-table" data-table-id="${escapeHtml(session.tableId)}">入金確認・サービス終了</button><button class="small-button" data-action="resume-table" data-table-id="${escapeHtml(session.tableId)}">会計依頼を取り消して注文受付を再開</button></div>`
          : session.orderCount
            ? `<button class="primary-button" data-action="settle-table" data-table-id="${escapeHtml(session.tableId)}">入金確認・サービス終了</button>`
            : '<span class="table-session-waiting">ご注文待ち</span>';
        const stateLabel = session.status === 'checkout_requested' ? 'お客様から会計依頼あり' : session.statusLabel;
        return `<article class="table-session-card ${session.status === 'closed' ? 'closed' : ''}">
          <div class="table-session-heading"><div><h3>テーブル ${escapeHtml(session.tableId)}</h3><span class="tag ${session.status === 'closed' ? 'offline' : ''}">${escapeHtml(stateLabel)}</span></div><strong>${money(session.total)}</strong></div>
          <div class="table-session-orders">${details}</div>
          <div class="table-session-footer"><span>${session.orderCount}件の有効注文</span>${actions}</div>
        </article>`;
      }).join('')}</div>
    </div>`;

  panel.querySelectorAll('[data-action="settle-table"]').forEach((button) => {
    button.addEventListener('click', async () => {
      const tableId = button.dataset.tableId;
      if (!window.confirm(`テーブル ${tableId} のお支払いを受け取ったことを確認し、サービスを終了しますか？`)) return;
      button.disabled = true;
      try {
        await api(`/api/admin/tables/${encodeURIComponent(tableId)}/settle`, { method: 'POST' });
        await refreshAdmin();
        showToast(`テーブル ${tableId} の会計を完了しました`);
      } catch (error) {
        button.disabled = false;
        showToast(error.message);
      }
    });
  });
  panel.querySelectorAll('[data-action="reopen-table"]').forEach((button) => {
    button.addEventListener('click', async () => {
      const tableId = button.dataset.tableId;
      button.disabled = true;
      try {
        await api(`/api/admin/tables/${encodeURIComponent(tableId)}/reopen`, { method: 'POST' });
        await refreshAdmin();
        showToast(`テーブル ${tableId} の次の営業を開始しました`);
      } catch (error) {
        button.disabled = false;
        showToast(error.message);
      }
    });
  });
  panel.querySelectorAll('[data-action="resume-table"]').forEach((button) => {
    button.addEventListener('click', async () => {
      const tableId = button.dataset.tableId;
      if (!window.confirm(`テーブル ${tableId} の会計依頼を取り消し、注文受付を再開しますか？`)) return;
      button.disabled = true;
      try {
        await api(`/api/admin/tables/${encodeURIComponent(tableId)}/resume`, { method: 'POST' });
        await refreshAdmin();
        showToast(`テーブル ${tableId} の注文受付を再開しました`);
      } catch (error) {
        button.disabled = false;
        showToast(error.message);
      }
    });
  });
}

function renderSalesPanel(panel) {
  const dayOrders = adminState.orders
    .filter((order) => formatDateInput(new Date(order.createdAt)) === adminState.salesDate)
    .sort((first, second) => second.createdAt.localeCompare(first.createdAt));
  const salesOrders = dayOrders.filter((order) => order.status !== 'cancelled');
  const revenue = salesOrders.reduce((sum, order) => sum + order.total, 0);
  const itemQuantity = salesOrders.reduce((sum, order) => sum + order.items.reduce((orderSum, item) => orderSum + item.quantity, 0), 0);
  const cancelledCount = dayOrders.length - salesOrders.length;
  const restaurantName = adminState.settings?.restaurantName || '店舗';
  panel.innerHTML = `
    <section class="sales-print-area" id="sales-print-area">
      <header class="sales-print-heading">
        <h1>${escapeHtml(restaurantName)} · 日次売上流水</h1>
        <p>対象日：${escapeHtml(adminState.salesDate)}</p>
      </header>
      <div class="section-title-row sales-toolbar">
        <div><h2>売上管理・日次流水</h2><p>取消注文は明細に表示しますが、売上合計には含めません。</p></div>
        <div class="sales-controls">
          <label class="sales-date-label" for="sales-date">営業日</label>
          <input id="sales-date" type="date" value="${escapeHtml(adminState.salesDate)}">
          <a class="primary-button" href="/api/admin/sales/${encodeURIComponent(adminState.salesDate)}.pdf" download="売上_${adminState.salesDate.replaceAll('-', '')}.pdf">PDFを保存</a>
          <button class="small-button" type="button" data-action="print-sales">印刷プレビュー</button>
        </div>
      </div>
      <div class="stats-grid sales-stats">
        <div class="stat-card"><span>売上合計（取消を除く）</span><strong>${money(revenue)}</strong></div>
        <div class="stat-card"><span>有効注文数</span><strong>${salesOrders.length}</strong></div>
        <div class="stat-card"><span>販売数量 · 取消注文</span><strong>${itemQuantity} · ${cancelledCount}件</strong></div>
      </div>
      <div class="admin-panel sales-ledger">
        <h2>注文流水</h2>
        <div class="sales-table-wrap">
          ${dayOrders.length ? `<table class="sales-table">
            <thead><tr><th>時刻</th><th>注文番号</th><th>テーブル・お名前</th><th>商品明細</th><th>状況</th><th class="sales-amount">金額</th></tr></thead>
            <tbody>${dayOrders.map((order) => `
              <tr class="${order.status === 'cancelled' ? 'sales-cancelled' : ''}">
                <td>${escapeHtml(new Date(order.createdAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }))}</td>
                <td>${escapeHtml(order.number)}</td>
                <td>${escapeHtml(order.tableId)}<br>${escapeHtml(order.customerName)}</td>
                <td>${order.items.map((item) => `${escapeHtml(item.name)} × ${item.quantity}`).join('<br>')}</td>
                <td>${escapeHtml(order.statusLabel)}</td>
                <td class="sales-amount">${money(order.total)}${order.status === 'cancelled' ? '<br><small>売上対象外</small>' : ''}</td>
              </tr>`).join('')}
            </tbody>
            <tfoot><tr><th colspan="5">売上合計（取消を除く）</th><th class="sales-amount">${money(revenue)}</th></tr></tfoot>
          </table>` : '<div class="empty-state sales-empty">選択した日の注文流水はありません。</div>'}
        </div>
      </div>
      <footer class="sales-print-footer">印刷日時：${escapeHtml(new Date().toLocaleString('ja-JP'))}</footer>
    </section>`;

  panel.querySelector('#sales-date').addEventListener('change', (event) => {
    if (!event.target.value) return;
    adminState.salesDate = event.target.value;
    renderAdminPanel();
  });
  panel.querySelector('[data-action="print-sales"]').addEventListener('click', () => {
    document.querySelector('.admin-page')?.classList.add('printing-sales');
    window.addEventListener('afterprint', () => {
      document.querySelector('.admin-page')?.classList.remove('printing-sales');
    }, { once: true });
    window.print();
  });
}

async function loadAdminMenu() {
  try {
    adminState.menu = (await api('/api/admin/menu')).menu;
    renderAdminPanel();
  } catch (error) { showToast(error.message); }
}

let photoPreviewUrl = '';

function renderMenuPanel(panel) {
  if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
  photoPreviewUrl = '';
  panel.innerHTML = `<div class="admin-panel">
    <div class="section-title-row"><div><h2>メニュー管理</h2><p>メニューのカテゴリー、価格、販売状況を管理します。</p></div><button class="primary-button" data-action="new-menu-item">＋ メニューを追加</button></div>
    <form class="menu-form" id="menu-form" hidden>
      <div class="field"><label for="dish-name">メニュー名</label><input id="dish-name" name="name" maxlength="40" required></div>
      <div class="field"><label for="dish-category">カテゴリー</label><input id="dish-category" name="category" maxlength="20" list="categories" required><datalist id="categories">${[...new Set(adminState.menu.map((item) => item.category))].map((category) => `<option value="${escapeHtml(category)}">`).join('')}</datalist></div>
      <div class="field"><label for="dish-price">価格（円）</label><input id="dish-price" name="price" type="number" min="0" step="1" required></div>
      <div class="field"><label for="dish-emoji">アイコン</label><input id="dish-emoji" name="emoji" maxlength="4" value="🍽️"></div>
      <div class="field description-field"><label for="dish-description">説明</label><input id="dish-description" name="description" maxlength="120"></div>
      <div class="field photo-field"><label for="dish-photo">メニュー写真（JPG・PNG・WebP、5MBまで）</label><input id="dish-photo" name="photo" type="file" accept="image/jpeg,image/png,image/webp"><div id="photo-preview" class="photo-preview" aria-live="polite">写真を選択するとプレビューが表示されます</div></div>
      <div class="menu-form-actions"><button type="button" class="small-button" data-action="cancel-menu-edit">キャンセル</button><button type="submit" class="primary-button">保存</button></div>
    </form>
    <div class="admin-menu-list">${adminState.menu.length ? adminState.menu.map((item) => `
      <article class="admin-menu-row"><span class="admin-menu-emoji">${escapeHtml(item.emoji)}${item.imageUrl ? `<img data-photo src="${escapeHtml(item.imageUrl)}" alt="" loading="lazy">` : ''}</span>
        <div><h3>${escapeHtml(item.name)} <span class="tag ${item.available ? '' : 'offline'}">${item.available ? '販売中' : '販売停止'}</span></h3><p>${escapeHtml(item.category)} · ${money(item.price)} · 販売数 ${item.sold || 0}</p></div>
        <div class="admin-actions"><button class="small-button" data-action="edit-menu-item" data-id="${escapeHtml(item.id)}">編集</button><button class="small-button" data-action="toggle-menu-item" data-id="${escapeHtml(item.id)}">${item.available ? '販売停止' : '販売開始'}</button><button class="small-button danger" data-action="delete-menu-item" data-id="${escapeHtml(item.id)}">削除</button></div>
      </article>`).join('') : '<div class="empty-state">メニューがありません。「メニューを追加」から登録してください。</div>'}</div>
  </div>`;
  panel.querySelector('[data-action="new-menu-item"]').addEventListener('click', () => openMenuForm());
  panel.querySelector('[data-action="cancel-menu-edit"]').addEventListener('click', () => openMenuForm(null, false));
  panel.querySelector('#menu-form').addEventListener('submit', saveMenuItem);
  panel.querySelector('#dish-photo').addEventListener('change', previewMenuPhoto);
  panel.querySelectorAll('[data-action="edit-menu-item"]').forEach((button) => button.addEventListener('click', () => openMenuForm(button.dataset.id)));
  panel.querySelectorAll('[data-action="toggle-menu-item"]').forEach((button) => button.addEventListener('click', () => toggleMenuItem(button.dataset.id)));
  panel.querySelectorAll('[data-action="delete-menu-item"]').forEach((button) => button.addEventListener('click', () => deleteMenuItem(button.dataset.id)));
  handlePhotoErrors(panel);
}

function openMenuForm(id = null, show = true) {
  const form = document.querySelector('#menu-form');
  if (!form) return;
  form.hidden = !show;
  adminState.editingId = id || '';
  form.reset();
  if (id) {
    const item = adminState.menu.find((entry) => entry.id === id);
    if (!item) return;
    for (const key of ['name', 'category', 'price', 'emoji', 'description']) form.elements[key].value = item[key];
    if (item.imageUrl) {
      form.querySelector('#photo-preview').innerHTML = `<img src="${escapeHtml(item.imageUrl)}" alt="現在のメニュー写真">`;
      handlePhotoErrors(form);
    } else {
      form.querySelector('#photo-preview').textContent = '写真を選択するとプレビューが表示されます';
    }
  } else {
    form.querySelector('#photo-preview').textContent = '写真を選択するとプレビューが表示されます';
  }
  if (show) form.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function previewMenuPhoto(event) {
  const file = event.currentTarget.files[0];
  const preview = document.querySelector('#photo-preview');
  if (!preview) return;
  if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
  photoPreviewUrl = '';
  if (!file) {
    preview.textContent = '写真を選択するとプレビューが表示されます';
    return;
  }
  photoPreviewUrl = URL.createObjectURL(file);
  preview.innerHTML = `<img src="${photoPreviewUrl}" alt="選択したメニュー写真のプレビュー">`;
}

async function saveMenuItem(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const photo = form.elements.photo.files[0];
  const data = Object.fromEntries(new FormData(form).entries());
  delete data.photo;
  data.price = Number(data.price);
  const id = adminState.editingId;
  let savedId = id;
  try {
    const saved = await api(id ? `/api/admin/menu/${encodeURIComponent(id)}` : '/api/admin/menu', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify({ ...data, available: id ? adminState.menu.find((item) => item.id === id).available : true })
    });
    savedId = savedId || saved.item.id;
    if (photo) {
      const formData = new FormData();
      formData.append('photo', photo);
      await api(`/api/admin/menu/${encodeURIComponent(savedId)}/photo`, { method: 'POST', body: formData });
    }
    adminState.menu = (await api('/api/admin/menu')).menu;
    adminState.editingId = '';
    renderAdminPanel();
    showToast(photo ? 'メニューと写真を保存しました' : 'メニューを保存しました');
  } catch (error) {
    if (savedId) {
      try {
        adminState.menu = (await api('/api/admin/menu')).menu;
        adminState.editingId = '';
        renderAdminPanel();
        showToast(`メニューは保存されましたが、写真をアップロードできませんでした：${error.message}`);
      } catch (refreshError) {
        showToast(`メニューは保存されましたが、写真をアップロードできませんでした：${error.message} メニューの再読み込みにも失敗しました：${refreshError.message}`);
      }
    } else {
      showToast(error.message);
    }
  }
}

async function toggleMenuItem(id) {
  const item = adminState.menu.find((entry) => entry.id === id);
  if (!item) return;
  try {
    await api(`/api/admin/menu/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ ...item, available: !item.available }) });
    adminState.menu = (await api('/api/admin/menu')).menu;
    renderAdminPanel();
    showToast(item.available ? '販売を停止しました' : '販売を開始しました');
  } catch (error) { showToast(error.message); }
}

async function deleteMenuItem(id) {
  const item = adminState.menu.find((entry) => entry.id === id);
  if (!item || !confirm(`「${item.name}」を削除しますか？`)) return;
  try {
    await api(`/api/admin/menu/${encodeURIComponent(id)}`, { method: 'DELETE' });
    adminState.menu = (await api('/api/admin/menu')).menu;
    renderAdminPanel();
    showToast('メニューを削除しました');
  } catch (error) { showToast(error.message); }
}

function renderTablesPanel(panel) {
  const settings = adminState.settings;
  panel.innerHTML = `<div class="admin-panel">
    <h2>店舗・テーブル設定</h2><p>店舗情報とテーブル番号を設定し、QRコードをダウンロードまたは印刷できます。</p>
    <form id="settings-form">
      <div class="table-settings">
        <div class="field"><label for="restaurant-name">店舗名</label><input id="restaurant-name" maxlength="40" required value="${escapeHtml(settings.restaurantName)}"></div>
        <div class="field"><label for="restaurant-announcement">お知らせ</label><input id="restaurant-announcement" maxlength="120" value="${escapeHtml(settings.announcement || '')}"></div>
      </div>
      <div class="field"><label for="table-ids">テーブル番号（カンマまたは改行で区切る）</label><textarea id="table-ids" required>${escapeHtml(settings.tableIds.join(', '))}</textarea></div>
      <div class="menu-form-actions" style="margin-top:12px"><button class="primary-button" type="submit">設定を保存</button></div>
    </form>
    <div class="section-title-row" style="margin-top:28px"><div><h2>テーブル別QRコード</h2><p>読み取るとテーブル番号が自動入力されます。お客様の端末からアクセスできるURLを設定してください。</p></div><button class="small-button" data-action="print-qrs">QRコードを印刷</button></div>
    <div class="qr-grid">${settings.tableIds.map((table) => `<article class="qr-card"><img src="/api/admin/qr/${encodeURIComponent(table)}" alt="テーブル ${escapeHtml(table)} の注文用QRコード"><strong>テーブル ${escapeHtml(table)}</strong><a class="small-button" href="/api/admin/qr/${encodeURIComponent(table)}" download="${escapeHtml(table)}-qr.svg">SVGをダウンロード</a></article>`).join('')}</div>
  </div>`;
  panel.querySelector('#settings-form').addEventListener('submit', saveSettings);
  panel.querySelector('[data-action="print-qrs"]').addEventListener('click', () => window.print());
}

async function saveSettings(event) {
  event.preventDefault();
  const tableIds = document.querySelector('#table-ids').value.split(/[,\n，]+/).map((table) => table.trim()).filter(Boolean);
  try {
    const result = await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        restaurantName: document.querySelector('#restaurant-name').value,
        announcement: document.querySelector('#restaurant-announcement').value,
        tableIds
      })
    });
    adminState.settings = result.settings;
    renderAdminPanel();
    showToast('店舗設定を保存しました');
  } catch (error) { showToast(error.message); }
}

function adminClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  if (button.dataset.action === 'admin-tab') {
    adminState.tab = button.dataset.tab;
    renderDashboard({
      orders: adminState.orders,
      settings: adminState.settings,
      tableSessions: adminState.tableSessions
    });
  } else if (button.dataset.action === 'logout') {
    api('/api/admin/logout', { method: 'POST' }).then(() => {
      clearInterval(adminTimer);
      adminState = { orders: [], menu: [], settings: null, tableSessions: [], tab: 'orders', orderFilter: 'all', salesDate: formatDateInput(new Date()), editingId: '' };
      renderAdminLogin();
    }).catch((error) => showToast(error.message));
  }
}

async function refreshAdmin() {
  try {
    const data = await api('/api/admin/orders');
    const previousRequests = new Map(adminState.tableSessions
      .filter((session) => session.status === 'checkout_requested')
      .map((session) => [session.tableId, session.id]));
    const newRequests = data.tableSessions.filter((session) => (
      session.status === 'checkout_requested' && previousRequests.get(session.tableId) !== session.id
    ));
    adminState.orders = data.orders;
    adminState.settings = data.settings;
    adminState.tableSessions = data.tableSessions;
    const settlementTab = document.querySelector('.admin-tabs [data-tab="settlement"]');
    if (settlementTab) {
      const count = data.tableSessions.filter((session) => session.status === 'checkout_requested').length;
      settlementTab.innerHTML = `💴 会計・テーブル${count ? `<span class="admin-notification-count" aria-label="${count}件の会計依頼">${count}</span>` : ''}`;
    }
    renderAdminCheckoutNotice();
    if (['orders', 'settlement', 'sales'].includes(adminState.tab)) renderAdminPanel();
    if (newRequests.length) {
      showToast(`会計依頼：${newRequests.map((session) => `テーブル ${session.tableId}`).join('、')}`);
    }
  } catch (error) {
    clearInterval(adminTimer);
    renderAdminLogin(error.message);
  }
}

function startAdminPolling() {
  clearInterval(adminTimer);
  adminTimer = setInterval(refreshAdmin, 10000);
}

appRoot.addEventListener('click', customerClick);
boot();
