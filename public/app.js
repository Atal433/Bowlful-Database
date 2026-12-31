/* Bowlful Database — Staff Dashboard (vanilla JS, no external dependencies)
   API: POST /api/<actionName>, JSON body, response {ok:true,...} or {ok:false,error:"..."}
   Auth: staff sign-in sets a session cookie; actorId (staff id) is sent on every staff call. */
'use strict';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = (cents) => '$' + ((cents || 0) / 100).toFixed(2);
const fmtDate = (d) => { if (!d) return '—'; const dt = new Date(d); return isNaN(dt) ? esc(d) : dt.toLocaleDateString('en-CA', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }); };
const fmtDateShort = (d) => { if (!d) return '—'; const dt = new Date(d); return isNaN(dt) ? esc(d) : dt.toLocaleDateString('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }); };
const todayISO = () => new Date().toISOString().slice(0, 10);
const nextMondayISO = () => { const d = new Date(); const add = (8 - d.getDay()) % 7 || 7; d.setDate(d.getDate() + add); return d.toISOString().slice(0, 10); };

const state = {
  staff: null,            // {id,name,email,role}
  bootstrap: null,        // getbootstrap result
  view: 'overview',
  customers: [], menuItems: [], orders: [], subscriptions: [], deliveries: [], payments: [],
  staffList: [], promotions: [], contentBlocks: [], emailCenter: null, production: null,
  deliveryTab: 'runs', selectedDeliveryId: '', labelBoxCount: 1,
  customerSearch: '', menuSearch: '', orderFilter: '',
};

const DELIVERY_LOOP = ['Surrey','Langley','Coquitlam','Burnaby','New Westminster','Vancouver','Richmond','Delta','White Rock'];
const PLANS = [5, 10, 15, 20];
const isOwner = () => state.staff && state.staff.role === 'owner';

/* ---------- API ---------- */
async function api(action, body) {
  const res = await fetch('/api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    credentials: 'same-origin',
  });
  let data;
  try { data = await res.json(); } catch (e) { throw new Error('Server returned a non-JSON response (' + res.status + ').'); }
  if (!data || data.ok === false) throw new Error((data && data.error) || ('Request failed (' + res.status + ').'));
  return data;
}
const staffCall = (action, body) => api(action, Object.assign({ actorId: state.staff && state.staff.id }, body || {}));

function showError(msg) {
  const bar = $('#errorBar');
  if (!msg) { bar.classList.add('hidden'); bar.textContent = ''; return; }
  bar.textContent = msg; bar.classList.remove('hidden');
  bar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
let toastTimer = null;
function showToast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 4000);
}
function handleErr(err) { showError(err && err.message ? err.message : String(err)); }

/* ---------- Auth / bootstrap ---------- */
async function boot() {
  try {
    state.bootstrap = await api('getbootstrap', {});
  } catch (e) {
    // Server unreachable / bootstrap failed: still show sign-in so the error is visible.
    state.bootstrap = { hasStaff: true };
    $('#authScreen').classList.remove('hidden');
    $('#signinBox').classList.remove('hidden');
    const ae = $('#authError'); ae.textContent = 'Could not reach the server: ' + e.message; ae.classList.remove('hidden');
    return;
  }
  const saved = null; // session is cookie-based; do not persist staff in storage beyond this page load
  if (state.bootstrap.hasStaff === false) {
    $('#authScreen').classList.remove('hidden');
    $('#ownerSetup').classList.remove('hidden');
  } else {
    $('#authScreen').classList.remove('hidden');
    $('#signinBox').classList.remove('hidden');
  }
}
function enterApp(staff) {
  state.staff = staff;
  $('#authScreen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderNav(); renderUserBox();
  go('overview');
}
function signOut() {
  state.staff = null; state.view = 'overview';
  $('#app').classList.add('hidden');
  $('#authScreen').classList.remove('hidden');
  $('#signinBox').classList.remove('hidden');
  $('#ownerSetup').classList.add('hidden');
  $('#signPass').value = '';
}

/* ---------- Staff role rules ----------
   Kitchen sees only Orders, Kitchen, Menu.
   Driver sees only Delivery, Orders.
   Support sees everything except Overview, Money, Staff & Roles, Reset Everything.
   Admin sees everything except owner-only items; owner sees everything.
   The server enforces the same rules in src/actions.js — hiding menu
   items here is only cosmetic; it is never the only protection. */
const ROLE_SECTIONS = {
  kitchen: ['orders', 'kitchen', 'menu'],
  driver: ['delivery', 'orders'],
  support: ['customers', 'orders', 'kitchen', 'delivery', 'menu', 'promotions', 'content', 'email'],
  admin: ['overview', 'customers', 'orders', 'kitchen', 'delivery', 'money', 'menu', 'promotions', 'content', 'email', 'staff'],
  owner: ['overview', 'customers', 'orders', 'kitchen', 'delivery', 'money', 'menu', 'promotions', 'content', 'email', 'staff', 'reset'],
};
const DEFAULT_VIEW = { kitchen: 'orders', driver: 'delivery', support: 'customers', admin: 'overview', owner: 'overview' };
function allowedSections() {
  const role = state.staff && state.staff.role;
  return ROLE_SECTIONS[role] || [];
}
function canSee(view) { return allowedSections().includes(view); }

/* ---------- Navigation ---------- */
const NAV = [
  { section: 'Run the business' },
  { id: 'overview', label: 'Overview' },
  { id: 'customers', label: 'Customers' },
  { id: 'orders', label: 'Orders' },
  { id: 'kitchen', label: 'Kitchen' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'money', label: 'Money' },
  { section: 'Menu & website' },
  { id: 'menu', label: 'Menu' },
  { id: 'promotions', label: 'Promotions' },
  { id: 'content', label: 'Website Content' },
  { id: 'email', label: 'Email' },
  { section: 'Admin' },
  { id: 'staff', label: 'Staff & Roles' },
  { id: 'reset', label: 'Reset Everything', ownerOnly: true },
];
function renderNav() {
  const allowed = allowedSections();
  const items = NAV.filter(n => {
    if (n.section) return true;
    if (n.ownerOnly && !isOwner()) return false;
    return allowed.includes(n.id);
  }).filter((n, i, arr) => {
    // Drop a section heading when nothing visible sits under it.
    if (!n.section) return true;
    const next = arr[i + 1];
    return !!next && !next.section;
  });
  $('#nav').innerHTML = items.map(n =>
    n.section ? '<div class="nav-section">' + esc(n.section) + '</div>'
      : '<button type="button" data-view="' + n.id + '" class="' + (state.view === n.id ? 'active' : '') + '">' + esc(n.label) + '</button>'
  ).join('');
  $$('#nav button').forEach(b => b.addEventListener('click', () => go(b.dataset.view)));
}
function renderUserBox() {
  const s = state.staff || {};
  $('#userBox').innerHTML = '<div class="who">' + esc(s.name || '') + '</div><div>' + esc(s.email || '') + '</div><div><span class="badge" style="background:rgba(255,255,255,.18);color:#fff">' + esc(s.role || '') + '</span></div><button type="button" id="signOutBtn">Sign out</button>';
  $('#signOutBtn').addEventListener('click', signOut);
}
function go(view) {
  // Never open a view the signed-in role is not allowed to see: fall back
  // to that role's first section instead.
  if (!canSee(view)) {
    view = DEFAULT_VIEW[(state.staff && state.staff.role) || ''] || 'overview';
  }
  state.view = view; showError(null);
  renderNav();
  const renderers = { overview, customers, menu, orders, kitchen, delivery, money: moneyView, email, promotions, content, staff, reset };
  (renderers[view] || overview)();
  window.scrollTo(0, 0);
}
const viewEl = () => $('#view');
function planPrice(mealsPerWeek, cycle) {
  const p = (state.bootstrap && state.bootstrap.plans || []).find(x => Number(x.mealsPerWeek) === Number(mealsPerWeek));
  if (!p) return '—';
  return cycle === 'fourWeek' ? money(p.fourWeekCents) + ' / 4 weeks' : money(p.weeklyCents) + ' / week';
}
function statusBadge(s) {
  const map = { active: 'green', paid: 'green', delivered: 'green', completed: 'green', confirmed: 'green', pending: 'amber', draft: 'grey', paused: 'amber', cancelled: 'red', failed: 'red', queued: 'amber', sent: 'green', inactive: 'grey' };
  return '<span class="badge ' + (map[String(s || '').toLowerCase()] || 'grey') + '">' + esc(s || '—') + '</span>';
}
function customerName(id) {
  const c = state.customers.find(x => String(x.id) === String(id));
  return c ? c.name : ('#' + id);
}

/* ---------- (1) Overview ---------- */
async function overview() {
  viewEl().innerHTML = '<h1>Overview</h1><p class="sub">Live counts from the Database.</p><div class="cards" id="ovCards"><div class="stat"><div class="n">…</div><div class="l">Loading</div></div></div><div class="card" id="ovNext"></div>';
  try {
    const d = await staffCall('getoverview', {});
    $('#ovCards').innerHTML =
      stat(d.customers, 'Customers') + stat(d.activeSubscriptions, 'Active subscriptions') +
      stat(d.orders, 'Orders') + stat(d.upcomingDeliveries, 'Upcoming deliveries') +
      stat(money(d.moneyReceivedCents), 'Money received');
    $('#ovNext').innerHTML = '<h2>Next steps</h2><p class="muted">Money received counts payments marked paid. Delivery fee is ' +
      money(state.bootstrap ? state.bootstrap.deliveryFeeCents : 250) + ' per delivery — no free delivery anywhere. ' +
      'Use Customers to add a customer, Orders to start a week, and Kitchen to see what to cook.</p>';
  } catch (e) { $('#ovCards').innerHTML = '<div class="card">Could not load overview.</div>'; handleErr(e); }
  function stat(n, l) { return '<div class="stat"><div class="n">' + esc(n == null ? '—' : n) + '</div><div class="l">' + esc(l) + '</div></div>'; }
}

/* ---------- (3) Customers ---------- */
async function customers() {
  viewEl().innerHTML = '<h1>Customers</h1><p class="sub">Add customers, edit their details, and see whether each one has a website login.</p>' +
    '<div class="toolbar"><input id="custSearch" placeholder="Search name or email…" value="' + esc(state.customerSearch) + '"><button class="btn secondary" id="custRefresh">Refresh</button></div>' +
    '<div class="card"><h2 id="custFormTitle">Add customer</h2><form id="custForm">' +
    '<input type="hidden" id="cId">' +
    '<div class="grid2"><div class="field"><label>Name <span class="req">*</span></label><input id="cName" required></div>' +
    '<div class="field"><label>Email</label><input id="cEmail" type="email" placeholder="For their website login"></div></div>' +
    '<div class="grid2"><div class="field"><label>Phone</label><input id="cPhone" type="tel"></div>' +
    '<div class="field"><label>Password (sets / resets their login)</label><input id="cPassword" type="password" autocomplete="new-password" placeholder="Leave blank to keep existing"></div></div>' +
    '<div class="field"><label>Address</label><input id="cAddress"></div>' +
    '<div class="grid3"><div class="field"><label>City</label><input id="cCity" list="cityList" placeholder="e.g. Surrey"></div>' +
    '<div class="field"><label>Postal code</label><input id="cPostalCode"></div>' +
    '<div class="field"><label>Notes</label><input id="cNotes"></div></div>' +
    '<datalist id="cityList">' + DELIVERY_LOOP.map(c => '<option value="' + esc(c) + '">').join('') + '</datalist>' +
    '<div class="btnrow"><button class="btn" type="submit">Save customer</button><button class="btn secondary" type="button" id="custClear">Clear form</button></div>' +
    '<p class="muted" style="margin-top:10px">A customer can sign in on the public website with their email + password once both are set. A customer with no email or no password has no login yet.</p>' +
    '</form></div>' +
    '<div class="tablewrap"><table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>City</th><th>Login</th><th>Joined</th><th></th></tr></thead><tbody id="custRows"><tr><td colspan="7" class="empty">Loading…</td></tr></tbody></table></div>' +
    '<div class="card" id="portalCard" style="margin-top:16px"><h2>Customer portal preview</h2><p class="muted">Pick a customer to see their subscriptions, orders and deliveries exactly as the website portal would show them.</p><div class="form-row"><div class="field"><label>Customer</label><select id="portalCust"></select></div><button class="btn secondary" id="portalLoad" type="button">Load portal</button></div><div id="portalOut" style="margin-top:12px"></div></div>';
  $('#custSearch').addEventListener('input', e => { state.customerSearch = e.target.value; renderCustRows(); });
  $('#custRefresh').addEventListener('click', () => loadCustomers());
  $('#custClear').addEventListener('click', () => { $('#custForm').reset(); $('#cId').value = ''; $('#custFormTitle').textContent = 'Add customer'; });
  $('#custForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    const body = { name: $('#cName').value.trim(), email: $('#cEmail').value.trim() || undefined, phone: $('#cPhone').value.trim() || undefined, address: $('#cAddress').value.trim() || undefined, city: $('#cCity').value.trim() || undefined, postalCode: $('#cPostalCode').value.trim() || undefined, notes: $('#cNotes').value.trim() || undefined };
    if ($('#cId').value) body.id = $('#cId').value;
    if ($('#cPassword').value) body.password = $('#cPassword').value;
    if (!body.name) return showError('Name is required.');
    try { const d = await staffCall('savecustomer', body); showToast('Saved ' + d.customer.name + '.'); $('#custForm').reset(); $('#cId').value = ''; $('#custFormTitle').textContent = 'Add customer'; await loadCustomers(); }
    catch (err) { handleErr(err); }
  });
  $('#portalLoad').addEventListener('click', async () => {
    const id = $('#portalCust').value; if (!id) return;
    try { const d = await api('getcustomerportal', { customerId: id }); renderPortal(d); }
    catch (err) { handleErr(err); }
  });
  await loadCustomers();
}
async function loadCustomers() {
  try {
    const d = await staffCall('listcustomers', {});
    state.customers = d.customers || [];
    renderCustRows();
    const sel = $('#portalCust'); if (sel) sel.innerHTML = state.customers.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name) + ' — ' + esc(c.email || 'no email') + '</option>').join('');
  } catch (e) { const tb = $('#custRows'); if (tb) tb.innerHTML = '<tr><td colspan="7" class="empty">Could not load customers.</td></tr>'; handleErr(e); }
}
function renderCustRows() {
  const tb = $('#custRows'); if (!tb) return;
  const q = state.customerSearch.trim().toLowerCase();
  const list = state.customers.filter(c => !q || (c.name + ' ' + (c.email || '')).toLowerCase().includes(q));
  if (!list.length) { tb.innerHTML = '<tr><td colspan="7" class="empty">No customers yet. Add the first one above.</td></tr>'; return; }
  tb.innerHTML = list.map(c => '<tr><td><strong>' + esc(c.name) + '</strong></td><td>' + esc(c.email || '—') + '</td><td>' + esc(c.phone || '—') + '</td><td>' + esc(c.city || '—') + '</td>' +
    '<td>' + (c.hasPassword ? '<span class="badge green">Has login</span>' : '<span class="badge grey">No login</span>') + '</td>' +
    '<td>' + fmtDateShort(c.createdAt) + '</td>' +
    '<td><button class="btn small secondary" data-edit-cust="' + esc(c.id) + '">Edit</button> <button class="btn small secondary" data-sub-cust="' + esc(c.id) + '">+ Subscription</button></td></tr>').join('');
  $$('[data-edit-cust]', tb).forEach(b => b.addEventListener('click', () => {
    const c = state.customers.find(x => String(x.id) === String(b.dataset.editCust)); if (!c) return;
    $('#cId').value = c.id; $('#cName').value = c.name || ''; $('#cEmail').value = c.email || ''; $('#cPhone').value = c.phone || '';
    $('#cAddress').value = c.address || ''; $('#cCity').value = c.city || ''; $('#cPostalCode').value = c.postalCode || ''; $('#cNotes').value = c.notes || '';
    $('#custFormTitle').textContent = 'Edit customer — ' + c.name;
    $('#custForm').scrollIntoView({ behavior: 'smooth' });
  }));
  $$('[data-sub-cust]', tb).forEach(b => b.addEventListener('click', () => { state.prefillCustomerId = b.dataset.subCust; go('orders'); setTimeout(() => { const s = $('#subCustomer'); if (s) { s.value = state.prefillCustomerId; } }, 50); }));
}
function renderPortal(d) {
  const out = $('#portalOut'); if (!out) return;
  const c = d.customer || {};
  out.innerHTML = '<dl class="kv"><dt>Customer</dt><dd>' + esc(c.name || '') + ' — ' + esc(c.email || '') + '</dd></dl>' +
    '<h3>Subscriptions</h3>' + ((d.subscriptions || []).length ? '<ul>' + d.subscriptions.map(s => '<li>' + esc(s.mealsPerWeek) + ' meals/week · ' + esc(s.cycle || '') + ' · ' + statusBadge(s.status) + '</li>').join('') + '</ul>' : '<p class="muted">No subscriptions.</p>') +
    '<h3>Orders</h3>' + ((d.orders || []).length ? '<ul>' + d.orders.map(o => '<li>Week of ' + fmtDateShort(o.weekStartDate) + ' · ' + esc(o.orderRef || '') + ' · ' + statusBadge(o.status) + '</li>').join('') + '</ul>' : '<p class="muted">No orders.</p>') +
    '<h3>Deliveries</h3>' + ((d.deliveries || []).length ? '<ul>' + d.deliveries.map(x => '<li>' + fmtDate(x.deliveryDate) + ' · ' + esc(x.batch || '') + ' · ' + esc(x.city || '') + ' · ' + statusBadge(x.status) + '</li>').join('') + '</ul>' : '<p class="muted">No deliveries.</p>');
}

/* ---------- (4) Menu ---------- */
async function menu() {
  viewEl().innerHTML = '<h1>Menu</h1><p class="sub">The 28 dishes (24 mains + 4 breakfasts) customers pick from. Photos should match the real dish exactly.</p>' +
    '<div class="toolbar"><input id="menuSearch" placeholder="Search dishes…" value="' + esc(state.menuSearch) + '"><button class="btn secondary" id="menuRefresh">Refresh</button><button class="btn" id="seedMenuBtn">Seed 28-dish menu</button></div>' +
    '<div class="card"><h2 id="dishFormTitle">Add dish</h2><form id="dishForm">' +
    '<input type="hidden" id="dId">' +
    '<div class="grid2"><div class="field"><label>Name <span class="req">*</span></label><input id="dName" required></div>' +
    '<div class="field"><label>Kind <span class="req">*</span></label><select id="dKind"><option value="main">Main</option><option value="breakfast">Breakfast</option></select></div></div>' +
    '<div class="grid3"><div class="field"><label>Dish type</label><select id="dType"><option value="">—</option><option>chicken</option><option>beef</option><option>fish</option><option>vegetarian</option><option>other</option></select></div>' +
    '<div class="field"><label>Week number (1–4)</label><input id="dWeek" type="number" min="1" max="4"></div>' +
    '<div class="field"><label>Active?</label><select id="dActive"><option value="true">Yes</option><option value="false">No</option></select></div></div>' +
    '<div class="grid3"><div class="field"><label>Calories</label><input id="dCal" type="number" min="0"></div>' +
    '<div class="field"><label>Protein (g)</label><input id="dProtein" type="number" min="0" step="0.1"></div>' +
    '<div class="field"><label>Carbs (g)</label><input id="dCarbs" type="number" min="0" step="0.1"></div></div>' +
    '<div class="grid3"><div class="field"><label>Fat (g)</label><input id="dFat" type="number" min="0" step="0.1"></div>' +
    '<div class="field"><label>Ingredients (comma separated)</label><input id="dIng"></div>' +
    '<div class="field"><label>Photo (JPEG / PNG / WebP)</label><input id="dPhoto" type="file" accept="image/jpeg,image/png,image/webp"></div></div>' +
    '<div class="field"><label>Description</label><textarea id="dDesc"></textarea></div>' +
    '<div class="field"><label><input type="checkbox" id="dRemovePhoto" style="width:auto"> Remove existing photo</label></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Save dish</button><button class="btn secondary" type="button" id="dishClear">Clear form</button></div>' +
    '</form></div>' +
    '<div class="tablewrap"><table><thead><tr><th></th><th>Dish</th><th>Kind / Type</th><th>Week</th><th>Macros</th><th>Active</th><th></th></tr></thead><tbody id="menuRows"><tr><td colspan="7" class="empty">Loading…</td></tr></tbody></table></div>';
  $('#menuSearch').addEventListener('input', e => { state.menuSearch = e.target.value; renderMenuRows(); });
  $('#menuRefresh').addEventListener('click', loadMenu);
  $('#seedMenuBtn').addEventListener('click', async () => {
    if (!confirm('Load the standard 28-dish Bowlful menu? Existing dishes are kept unless the server replaces them.')) return;
    try { const d = await staffCall('seedmenu', {}); showToast('Menu seeded: ' + (d.menuItems || []).length + ' dishes.'); await loadMenu(); }
    catch (e) { handleErr(e); }
  });
  $('#dishClear').addEventListener('click', () => { $('#dishForm').reset(); $('#dId').value = ''; $('#dishFormTitle').textContent = 'Add dish'; });
  $('#dishForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    const num = (id) => { const v = $(id).value.trim(); return v === '' ? undefined : Number(v); };
    const body = { name: $('#dName').value.trim(), kind: $('#dKind').value, dishType: $('#dType').value || undefined, weekNumber: num('#dWeek'), calories: num('#dCal'), proteinG: num('#dProtein'), carbsG: num('#dCarbs'), fatG: num('#dFat'), ingredients: $('#dIng').value.trim() || undefined, description: $('#dDesc').value.trim() || undefined, isActive: $('#dActive').value === 'true' };
    if ($('#dId').value) body.id = $('#dId').value;
    if ($('#dRemovePhoto').checked) body.removePhoto = true;
    const file = $('#dPhoto').files[0];
    if (file) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return showError('Photo must be JPEG, PNG or WebP.');
      body.photo = { dataBase64: await fileToBase64(file), mimeType: file.type };
    }
    if (!body.name) return showError('Dish name is required.');
    try { const d = await staffCall('savemenuitem', body); showToast('Saved ' + d.menuItem.name + '.'); $('#dishForm').reset(); $('#dId').value = ''; $('#dishFormTitle').textContent = 'Add dish'; await loadMenu(); }
    catch (err) { handleErr(err); }
  });
  await loadMenu();
}
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('Could not read photo file.'));
    r.readAsDataURL(file);
  });
}
async function loadMenu() {
  try { const d = await staffCall('listmenuitems', {}); state.menuItems = d.menuItems || []; renderMenuRows(); }
  catch (e) { const tb = $('#menuRows'); if (tb) tb.innerHTML = '<tr><td colspan="7" class="empty">Could not load menu.</td></tr>'; handleErr(e); }
}
function renderMenuRows() {
  const tb = $('#menuRows'); if (!tb) return;
  const q = state.menuSearch.trim().toLowerCase();
  const list = state.menuItems.filter(m => !q || (m.name + ' ' + (m.dishType || '') + ' ' + (m.kind || '')).toLowerCase().includes(q));
  if (!list.length) { tb.innerHTML = '<tr><td colspan="7" class="empty">No dishes found. Use “Seed 28-dish menu” to load the standard menu.</td></tr>'; return; }
  tb.innerHTML = list.map(m => '<tr><td>' + (m.photoUrl ? '<img class="thumb" src="' + esc(m.photoUrl) + '" alt="">' : '') + '</td>' +
    '<td><strong>' + esc(m.name) + '</strong><div class="muted">' + esc(m.description || '') + '</div></td>' +
    '<td>' + esc(m.kind || '') + ' · ' + esc(m.dishType || '—') + '</td><td>' + esc(m.weekNumber == null ? '—' : m.weekNumber) + '</td>' +
    '<td>' + (m.calories != null ? esc(m.calories) + ' kcal' : '—') + '<br><span class="muted">' + (m.proteinG != null ? 'P ' + esc(m.proteinG) + 'g · ' : '') + (m.carbsG != null ? 'C ' + esc(m.carbsG) + 'g · ' : '') + (m.fatG != null ? 'F ' + esc(m.fatG) + 'g' : '') + '</span></td>' +
    '<td>' + (m.isActive === false ? '<span class="badge grey">Inactive</span>' : '<span class="badge green">Active</span>') + '</td>' +
    '<td><button class="btn small secondary" data-edit-dish="' + esc(m.id) + '">Edit</button></td></tr>').join('');
  $$('[data-edit-dish]', tb).forEach(b => b.addEventListener('click', () => {
    const m = state.menuItems.find(x => String(x.id) === String(b.dataset.editDish)); if (!m) return;
    $('#dId').value = m.id; $('#dName').value = m.name || ''; $('#dKind').value = m.kind || 'main'; $('#dType').value = m.dishType || '';
    $('#dWeek').value = m.weekNumber == null ? '' : m.weekNumber; $('#dActive').value = m.isActive === false ? 'false' : 'true';
    $('#dCal').value = m.calories == null ? '' : m.calories; $('#dProtein').value = m.proteinG == null ? '' : m.proteinG;
    $('#dCarbs').value = m.carbsG == null ? '' : m.carbsG; $('#dFat').value = m.fatG == null ? '' : m.fatG;
    $('#dIng').value = Array.isArray(m.ingredients) ? m.ingredients.join(', ') : (m.ingredients || '');
    $('#dDesc').value = m.description || ''; $('#dRemovePhoto').checked = false;
    $('#dishFormTitle').textContent = 'Edit dish — ' + m.name;
    $('#dishForm').scrollIntoView({ behavior: 'smooth' });
  }));
}

/* ---------- (5) Orders + subscriptions ---------- */
async function orders() {
  viewEl().innerHTML = '<h1>Orders</h1><p class="sub">One order = one customer’s week. Add meal selections per order, split into Sunday and Wednesday batches.</p>' +
    '<div class="grid2">' +
    '<div class="card"><h2>New subscription</h2><form id="subForm">' +
    '<div class="field"><label>Customer <span class="req">*</span></label><select id="subCustomer" required></select></div>' +
    '<div class="grid2"><div class="field"><label>Meals / week <span class="req">*</span></label><select id="subMeals">' + PLANS.map(p => '<option value="' + p + '">' + p + ' meals/week</option>').join('') + '</select></div>' +
    '<div class="field"><label>Plan <span class="req">*</span></label><select id="subCycle"><option value="weekly">Weekly</option><option value="fourWeek">4 weeks</option></select></div></div>' +
    '<div class="grid2"><div class="field"><label>Breakfasts / week (optional, $5.99 each)</label><input id="subBreakfast" type="number" min="0" max="5" value="0"></div>' +
    '<div class="field"><label>Start date</label><input id="subStart" type="date" value="' + nextMondayISO() + '"></div></div>' +
    '<div class="field"><label>Notes</label><input id="subNotes"></div>' +
    '<div id="subPrice" class="muted"></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Create subscription</button></div></form>' +
    '<h3>Subscriptions</h3><div id="subList"><p class="muted">Loading…</p></div></div>' +
    '<div class="card"><h2>New order</h2><form id="orderForm">' +
    '<div class="field"><label>Customer <span class="req">*</span></label><select id="ordCustomer" required></select></div>' +
    '<div class="field"><label>Subscription (optional)</label><select id="ordSub"><option value="">— No subscription —</option></select></div>' +
    '<div class="field"><label>Week start date (Monday) <span class="req">*</span></label><input id="ordWeek" type="date" required value="' + nextMondayISO() + '"></div>' +
    '<div class="field"><label>Status</label><select id="ordStatus"><option value="pending">Pending</option><option value="confirmed">Confirmed</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option></select></div>' +
    '<div class="field"><label>Notes</label><input id="ordNotes"></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Create order</button></div></form></div>' +
    '</div>' +
    '<h2>Orders</h2><div class="toolbar"><select id="orderFilterSel"><option value="">All statuses</option><option>pending</option><option>confirmed</option><option>completed</option><option>cancelled</option></select><button class="btn secondary" id="ordRefresh">Refresh</button></div>' +
    '<div class="tablewrap"><table><thead><tr><th>Order #</th><th>Customer</th><th>Week of</th><th>Status</th><th></th></tr></thead><tbody id="ordRows"><tr><td colspan="5" class="empty">Loading…</td></tr></tbody></table></div>' +
    '<div class="card" id="selCard" style="margin-top:16px"><h2>Meal selections</h2><p class="muted">Pick an order below to add or change its meals. Sunday batch covers Mon–Wed meals; Wednesday batch covers Thu–Fri. Set quantity to 0 to remove a line.</p><div id="selBody"><p class="muted">No order selected.</p></div></div>';
  const updateSubPrice = () => {
    const meals = Number($('#subMeals').value), cyc = $('#subCycle').value, bf = Number($('#subBreakfast').value || 0);
    const p = (state.bootstrap && state.bootstrap.plans || []).find(x => Number(x.mealsPerWeek) === meals);
    $('#subPrice').textContent = p ? (cyc === 'fourWeek' ? money(p.fourWeekCents) : money(p.weeklyCents)) + ' per ' + (cyc === 'fourWeek' ? '4 weeks' : 'week') + (bf ? ' + ' + bf + ' × $5.99 breakfasts = ' + money(bf * 599) : '') : '';
  };
  $('#subMeals').addEventListener('change', updateSubPrice); $('#subCycle').addEventListener('change', updateSubPrice); $('#subBreakfast').addEventListener('input', updateSubPrice);
  $('#subForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    try {
      const d = await staffCall('createsubscription', { customerId: $('#subCustomer').value, mealsPerWeek: Number($('#subMeals').value), cycle: $('#subCycle').value, breakfastPerWeek: Number($('#subBreakfast').value || 0), startDate: $('#subStart').value || undefined, notes: $('#subNotes').value.trim() || undefined });
      showToast('Subscription created for ' + customerName(d.subscription.customerId) + ' — breakfasts at $5.99 each.');
      await loadSubscriptions();
    } catch (err) { handleErr(err); }
  });
  $('#orderForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    try {
      const d = await staffCall('saveorder', { customerId: $('#ordCustomer').value, weekStartDate: $('#ordWeek').value, subscriptionId: $('#ordSub').value || undefined, status: $('#ordStatus').value, notes: $('#ordNotes').value.trim() || undefined });
      showToast('Order ' + (d.order.orderRef || d.order.id) + ' created.'); await loadOrders();
    } catch (err) { handleErr(err); }
  });
  $('#ordRefresh').addEventListener('click', loadOrders);
  $('#orderFilterSel').addEventListener('change', e => { state.orderFilter = e.target.value; renderOrderRows(); });
  updateSubPrice();
  try { const c = await staffCall('listcustomers', {}); state.customers = c.customers || []; } catch (e) { handleErr(e); }
  const opts = state.customers.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>').join('');
  $('#subCustomer').innerHTML = opts; $('#ordCustomer').innerHTML = opts;
  if (state.prefillCustomerId) { $('#subCustomer').value = state.prefillCustomerId; $('#ordCustomer').value = state.prefillCustomerId; state.prefillCustomerId = null; }
  await Promise.all([loadSubscriptions(), loadOrders(), loadMenu()]);
  $('#ordSub').innerHTML = '<option value="">— No subscription —</option>' + state.subscriptions.map(s => '<option value="' + esc(s.id) + '">' + esc(customerName(s.customerId)) + ' — ' + esc(s.mealsPerWeek) + '/week · ' + esc(s.cycle) + '</option>').join('');
}
async function loadSubscriptions() {
  try { const d = await staffCall('listsubscriptions', {}); state.subscriptions = d.subscriptions || []; }
  catch (e) { state.subscriptions = []; handleErr(e); }
  const el = $('#subList'); if (!el) return;
  if (!state.subscriptions.length) { el.innerHTML = '<p class="muted">No subscriptions yet.</p>'; return; }
  el.innerHTML = '<div class="tablewrap"><table><thead><tr><th>Customer</th><th>Plan</th><th>Breakfast</th><th>Status</th><th></th></tr></thead><tbody>' +
    state.subscriptions.map(s => '<tr><td>' + esc(s.customerName || customerName(s.customerId)) + '</td><td>' + esc(s.mealsPerWeek) + '/week · ' + esc(s.cycle) + '<br><span class="muted">' + planPrice(s.mealsPerWeek, s.cycle) + '</span></td><td>' + esc(s.breakfastPerWeek || 0) + ' × $5.99</td><td>' + statusBadge(s.status) + '</td>' +
    '<td><select data-sub-status="' + esc(s.id) + '"><option value="">Change status…</option><option value="active">Active</option><option value="paused">Paused</option><option value="cancelled">Cancelled</option></select></td></tr>').join('') + '</tbody></table></div>';
  $$('[data-sub-status]').forEach(sel => sel.addEventListener('change', async () => {
    if (!sel.value) return;
    try { await staffCall('updatesubscriptionstatus', { subscriptionId: sel.dataset.subStatus, status: sel.value }); showToast('Subscription updated.'); await loadSubscriptions(); }
    catch (e) { handleErr(e); }
  }));
}
async function loadOrders() {
  try { const d = await staffCall('listorders', {}); state.orders = d.orders || []; renderOrderRows(); }
  catch (e) { const tb = $('#ordRows'); if (tb) tb.innerHTML = '<tr><td colspan="5" class="empty">Could not load orders.</td></tr>'; handleErr(e); }
}
function renderOrderRows() {
  const tb = $('#ordRows'); if (!tb) return;
  const list = state.orders.filter(o => !state.orderFilter || o.status === state.orderFilter);
  if (!list.length) { tb.innerHTML = '<tr><td colspan="5" class="empty">No orders match.</td></tr>'; return; }
  tb.innerHTML = list.map(o => '<tr><td><strong>' + esc(o.orderRef || ('#' + o.id)) + '</strong></td><td>' + esc(o.customerName || customerName(o.customerId)) + '</td><td>' + fmtDate(o.weekStartDate) + '</td><td>' + statusBadge(o.status) + '</td>' +
    '<td><button class="btn small" data-pick-order="' + esc(o.id) + '">Meals</button></td></tr>').join('');
  $$('[data-pick-order]', tb).forEach(b => b.addEventListener('click', () => loadSelections(b.dataset.pickOrder)));
}
async function loadSelections(orderId) {
  const order = state.orders.find(o => String(o.id) === String(orderId));
  const body = $('#selBody'); if (!body) return;
  body.innerHTML = '<p class="muted">Loading selections…</p>';
  try {
    const d = await staffCall('listselections', { orderId });
    const sels = d.selections || [];
    body.innerHTML = '<h3>Order ' + esc(order ? (order.orderRef || order.id) : orderId) + ' — ' + esc(order ? (order.customerName || customerName(order.customerId)) : '') + ' · week of ' + fmtDateShort(order ? order.weekStartDate : '') + '</h3>' +
      '<div class="form-row"><div class="field"><label>Dish</label><select id="selDish">' + state.menuItems.filter(m => m.isActive !== false).map(m => '<option value="' + esc(m.id) + '">' + esc(m.name) + ' (' + esc(m.kind || '') + ')</option>').join('') + '</select></div>' +
      '<div class="field"><label>Batch</label><select id="selBatch"><option value="sunday">Sunday</option><option value="wednesday">Wednesday</option></select></div>' +
      '<div class="field"><label>Quantity</label><input id="selQty" type="number" min="0" value="1"></div>' +
      '<button class="btn" id="selAdd" type="button">Save line</button></div>' +
      '<p class="muted">Quantity 0 removes the dish from that batch.</p>' +
      '<div class="tablewrap"><table><thead><tr><th>Dish</th><th>Batch</th><th>Qty</th><th></th></tr></thead><tbody>' +
      (sels.length ? sels.map(s => '<tr><td>' + esc(s.dishName || s.menuItemId) + '</td><td>' + esc(s.batch) + '</td><td>' + esc(s.quantity) + '</td><td><button class="btn small danger" data-remove-sel="' + esc(s.menuItemId) + '" data-batch="' + esc(s.batch) + '">Remove</button></td></tr>').join('') : '<tr><td colspan="4" class="empty">No meals selected yet.</td></tr>') +
      '</tbody></table></div>';
    $('#selAdd').addEventListener('click', async () => {
      try { await staffCall('setselection', { orderId, menuItemId: $('#selDish').value, quantity: Number($('#selQty').value || 0), batch: $('#selBatch').value }); showToast('Selection saved.'); await loadSelections(orderId); }
      catch (e) { handleErr(e); }
    });
    $$('[data-remove-sel]', body).forEach(b => b.addEventListener('click', async () => {
      try { await staffCall('setselection', { orderId, menuItemId: b.dataset.removeSel, quantity: 0, batch: b.dataset.batch }); showToast('Line removed.'); await loadSelections(orderId); }
      catch (e) { handleErr(e); }
    }));
  } catch (e) { body.innerHTML = '<p class="muted">Could not load selections.</p>'; handleErr(e); }
}

/* ---------- (6) Kitchen ---------- */
async function kitchen() {
  viewEl().innerHTML = '<h1>Kitchen</h1><p class="sub">Production totals — how many of each dish to cook per batch, across all orders.</p>' +
    '<div class="btnrow" style="margin-bottom:14px"><button class="btn" id="prodRefresh">Refresh production</button></div>' +
    '<div id="prodOut"><p class="muted">Loading…</p></div>';
  $('#prodRefresh').addEventListener('click', loadProduction);
  await loadProduction();
}
async function loadProduction() {
  const out = $('#prodOut'); if (!out) return;
  try {
    const d = await staffCall('getproduction', {});
    state.production = d.batches || { sunday: [], wednesday: [] };
    const renderBatch = (label, items) => {
      const total = (items || []).reduce((a, x) => a + Number(x.quantity || 0), 0);
      return '<div class="card"><h2>' + label + ' batch — ' + total + ' meals</h2>' +
        ((items || []).length ? '<div class="tablewrap"><table><thead><tr><th>Dish</th><th>Quantity</th></tr></thead><tbody>' + items.map(x => '<tr><td>' + esc(x.name || x.menuItemId) + '</td><td><strong>' + esc(x.quantity) + '</strong></td></tr>').join('') + '</tbody></table></div>' : '<p class="muted">Nothing to cook in this batch yet.</p>') + '</div>';
    };
    out.innerHTML = renderBatch('Sunday', state.production.sunday) + renderBatch('Wednesday', state.production.wednesday);
  } catch (e) { out.innerHTML = '<p class="muted">Could not load production.</p>'; handleErr(e); }
}

/* ---------- (7) Delivery + Labels ---------- */
async function delivery() {
  viewEl().innerHTML = '<h1>Delivery</h1><p class="sub">Runs follow the Surrey loop order. Delivery is $2.50 per delivery — no free delivery anywhere.</p>' +
    '<div class="tabs"><button type="button" data-dtab="runs" class="' + (state.deliveryTab === 'runs' ? 'active' : '') + '">Delivery runs</button><button type="button" data-dtab="labels" class="' + (state.deliveryTab === 'labels' ? 'active' : '') + '">Labels</button></div>' +
    '<div id="delBody"></div>';
  $$('[data-dtab]').forEach(b => b.addEventListener('click', () => { state.deliveryTab = b.dataset.dtab; delivery(); }));
  if (state.deliveryTab === 'labels') return deliveryLabels();
  $('#delBody').innerHTML = '<div class="card"><h2>Schedule a delivery</h2><form id="delForm">' +
    '<div class="grid2"><div class="field"><label>Customer <span class="req">*</span></label><select id="delCustomer" required></select></div>' +
    '<div class="field"><label>Order (optional)</label><select id="delOrder"><option value="">— No order linked —</option></select></div></div>' +
    '<div class="grid3"><div class="field"><label>Delivery date <span class="req">*</span></label><input id="delDate" type="date" required></div>' +
    '<div class="field"><label>Batch <span class="req">*</span></label><select id="delBatch"><option value="sunday">Sunday</option><option value="wednesday">Wednesday</option></select></div>' +
    '<div class="field"><label>Delivery fee</label><input id="delFee" type="number" min="0" step="1" value="250"><span class="muted">Cents — $2.50 = 250</span></div></div>' +
    '<div class="field"><label>Address</label><input id="delAddress" placeholder="Filled from the customer if left blank"></div>' +
    '<div class="grid2"><div class="field"><label>City</label><input id="delCity" list="cityList2"></div>' +
    '<div class="field"><label>Driver (staff)</label><select id="delDriver"><option value="">— Unassigned —</option></select></div></div>' +
    '<datalist id="cityList2">' + DELIVERY_LOOP.map(c => '<option value="' + esc(c) + '">').join('') + '</datalist>' +
    '<div class="grid2"><div class="field"><label>Status</label><select id="delStatus"><option value="pending">Pending</option><option value="out_for_delivery">Out for delivery</option><option value="delivered">Delivered</option><option value="failed">Failed</option></select></div>' +
    '<div class="field"><label>Notes</label><input id="delNotes"></div></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Save delivery</button></div></form></div>' +
    '<h2>Upcoming deliveries — loop order</h2><p class="muted">Sorted by date, then by the Surrey loop: ' + DELIVERY_LOOP.join(' → ') + '.</p>' +
    '<div class="tablewrap"><table><thead><tr><th>Date</th><th>Customer</th><th>City</th><th>Batch</th><th>Fee</th><th>Status</th><th></th></tr></thead><tbody id="delRows"><tr><td colspan="7" class="empty">Loading…</td></tr></tbody></table></div>';
  try { const c = await staffCall('listcustomers', {}); state.customers = c.customers || []; } catch (e) { handleErr(e); }
  $('#delCustomer').innerHTML = state.customers.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name) + ' — ' + esc(c.city || '') + '</option>').join('');
  try { const o = await staffCall('listorders', {}); state.orders = o.orders || []; } catch (e) { /* orders optional here */ }
  $('#delOrder').innerHTML = '<option value="">— No order linked —</option>' + state.orders.map(o => '<option value="' + esc(o.id) + '">' + esc(o.orderRef || o.id) + ' — ' + esc(o.customerName || customerName(o.customerId)) + '</option>').join('');
  try { const s = await staffCall('liststaff', {}); state.staffList = s.staff || []; } catch (e) { /* drivers optional */ }
  $('#delDriver').innerHTML = '<option value="">— Unassigned —</option>' + state.staffList.filter(s => s.isActive !== false).map(s => '<option value="' + esc(s.id) + '">' + esc(s.name) + ' (' + esc(s.role) + ')</option>').join('');
  $('#delCustomer').addEventListener('change', () => {
    const c = state.customers.find(x => String(x.id) === String($('#delCustomer').value));
    if (c) { if (!$('#delAddress').value) $('#delAddress').value = c.address || ''; if (!$('#delCity').value) $('#delCity').value = c.city || ''; }
  });
  $('#delForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    try {
      await staffCall('savedelivery', { customerId: $('#delCustomer').value, deliveryDate: $('#delDate').value, batch: $('#delBatch').value, address: $('#delAddress').value.trim() || undefined, city: $('#delCity').value.trim() || undefined, orderId: $('#delOrder').value || undefined, status: $('#delStatus').value, driverStaffId: $('#delDriver').value || undefined, deliveryFeeCents: Number($('#delFee').value || 250), notes: $('#delNotes').value.trim() || undefined });
      showToast('Delivery saved.'); await loadDeliveries();
    } catch (err) { handleErr(err); }
  });
  await loadDeliveries();
}
function loopIndex(city) { const i = DELIVERY_LOOP.findIndex(c => c.toLowerCase() === String(city || '').toLowerCase()); return i === -1 ? 99 : i; }
async function loadDeliveries() {
  try { const d = await staffCall('listdeliveries', {}); state.deliveries = d.deliveries || []; renderDeliveryRows(); }
  catch (e) { const tb = $('#delRows'); if (tb) tb.innerHTML = '<tr><td colspan="7" class="empty">Could not load deliveries.</td></tr>'; handleErr(e); }
}
function renderDeliveryRows() {
  const tb = $('#delRows'); if (!tb) return;
  const list = [...state.deliveries].sort((a, b) => String(a.deliveryDate || '').localeCompare(String(b.deliveryDate || '')) || loopIndex(a.city) - loopIndex(b.city));
  if (!list.length) { tb.innerHTML = '<tr><td colspan="7" class="empty">No deliveries scheduled yet.</td></tr>'; return; }
  tb.innerHTML = list.map(d => '<tr><td>' + fmtDate(d.deliveryDate) + '</td><td><strong>' + esc(d.customerName || customerName(d.customerId)) + '</strong><div class="muted">' + esc(d.address || '') + '</div></td><td>' + esc(d.city || '—') + '</td><td>' + esc(d.batch || '—') + '</td><td>' + money(d.deliveryFeeCents == null ? 250 : d.deliveryFeeCents) + '</td><td>' + statusBadge(d.status) + '</td><td><button class="btn small secondary" data-label-del="' + esc(d.id) + '">Label</button></td></tr>').join('');
  $$('[data-label-del]', tb).forEach(b => b.addEventListener('click', () => { state.deliveryTab = 'labels'; state.selectedDeliveryId = b.dataset.labelDel; delivery(); }));
}
function deliveryLabels() {
  const body = $('#delBody');
  body.innerHTML = '<div class="card no-print"><h2>Delivery labels</h2><p class="muted">Pick a delivery, set how many boxes it has, and print or copy the label. Labels are for the driver — they show the customer, the address, and the drop-off note.</p>' +
    '<div class="form-row"><div class="field"><label>Delivery</label><select id="labelDel">' + state.deliveries.map(d => '<option value="' + esc(d.id) + '"' + (String(d.id) === String(state.selectedDeliveryId) ? ' selected' : '') + '">' + fmtDateShort(d.deliveryDate) + ' — ' + esc(d.customerName || customerName(d.customerId)) + ' — ' + esc(d.city || '') + '</option>').join('') + '</select></div>' +
    '<div class="field"><label>Box count</label><input id="labelBoxes" type="number" min="1" value="' + (state.labelBoxCount || 1) + '"></div>' +
    '<div class="field"><label>Show box</label><select id="labelBoxNum"><option value="1">Box 1</option></select></div></div>' +
    '<div class="btnrow"><button class="btn" id="labelPrint" type="button">Print labels</button><button class="btn secondary" id="labelCopy" type="button">Copy label text</button><button class="btn secondary" id="labelDownload" type="button">Download label (.txt)</button></div></div>' +
    '<div id="labelPreview"></div>';
  const render = () => {
    const d = state.deliveries.find(x => String(x.id) === String($('#labelDel').value));
    const boxes = Math.max(1, Number($('#labelBoxes').value || 1)); state.labelBoxCount = boxes;
    const boxSel = $('#labelBoxNum');
    const cur = boxSel.value;
    boxSel.innerHTML = Array.from({ length: boxes }, (_, i) => '<option value="' + (i + 1) + '">Box ' + (i + 1) + ' of ' + boxes + '</option>').join('');
    if (cur && Number(cur) <= boxes) boxSel.value = cur;
    const boxNum = Number(boxSel.value || 1);
    if (!d) { $('#labelPreview').innerHTML = '<p class="muted">No deliveries yet — schedule one first.</p>'; return; }
    const cust = state.customers.find(x => String(x.id) === String(d.customerId));
    const addr = [d.address || (cust && cust.address) || '', [d.city || (cust && cust.city) || '', cust && cust.postalCode || ''].filter(Boolean).join(' ')].filter(Boolean).join('\n');
    const labelText = labelTextFor(d, addr, boxNum, boxes);
    $('#labelPreview').innerHTML = '<div class="label-sheet">' + labelHtml(d, addr, boxNum, boxes) + '</div>' +
      '<div class="card no-print" style="margin-top:14px"><h3>All boxes preview</h3><div class="label-sheet">' + Array.from({ length: boxes }, (_, i) => labelHtml(d, addr, i + 1, boxes)).join('') + '</div></div>';
    $('#labelPreview').dataset.labelText = labelText;
  };
  $('#labelDel').addEventListener('change', render);
  $('#labelBoxes').addEventListener('input', render);
  $('#labelBoxNum').addEventListener('change', render);
  $('#labelPrint').addEventListener('click', () => window.print());
  $('#labelCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#labelPreview').dataset.labelText || ''); showToast('Label text copied.'); }
    catch (e) { showError('Could not copy — select the label text manually.'); }
  });
  $('#labelDownload').addEventListener('click', () => {
    const blob = new Blob([$('#labelPreview').dataset.labelText || ''], { type: 'text/plain' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'bowlful-label.txt'; a.click(); URL.revokeObjectURL(a.href);
  });
  if (!state.deliveries.length) {
    (async () => { try { const d = await staffCall('listdeliveries', {}); state.deliveries = d.deliveries || []; try { const c = await staffCall('listcustomers', {}); state.customers = c.customers || []; } catch (e) {} if (state.deliveries.length) deliveryLabels(); else $('#labelPreview').innerHTML = '<p class="muted">No deliveries yet — schedule one first.</p>'; } catch (e) { handleErr(e); } })();
    return;
  }
  if (!state.selectedDeliveryId && state.deliveries.length) state.selectedDeliveryId = state.deliveries[0].id;
  render();
}
function labelTextFor(d, addr, boxNum, boxes) {
  return ['BOWLFUL', 'EAT WELL. LIVE MORE.', '', (d.customerName || customerName(d.customerId)), addr, '', 'DROP-OFF', 'ORDER ' + (d.orderId ? '#' + d.orderId : '') + ' · BOX ' + boxNum + ' OF ' + boxes, 'PERISHABLE · REFRIGERATE UPON DELIVERY', '', fmtDate(d.deliveryDate) + ' · ' + (d.batch || '') + ' batch'].join('\n');
}
function labelHtml(d, addr, boxNum, boxes) {
  return '<div class="label"><div class="l-brand">BOWLFUL</div><div class="l-tag">EAT WELL. LIVE MORE.</div>' +
    '<div class="l-name">' + esc(d.customerName || customerName(d.customerId)) + '</div><div class="l-addr">' + esc(addr) + '</div>' +
    '<div class="l-meta"><div class="l-drop">DROP-OFF</div><div>ORDER ' + esc(d.orderId ? '#' + d.orderId : '—') + ' &nbsp;·&nbsp; BOX ' + boxNum + ' OF ' + boxes + '</div>' +
    '<div class="l-perish">PERISHABLE · REFRIGERATE UPON DELIVERY</div>' +
    '<div class="l-order">' + fmtDate(d.deliveryDate) + ' · ' + esc(d.batch || '') + ' batch · ' + money(d.deliveryFeeCents == null ? 250 : d.deliveryFeeCents) + ' delivery</div></div></div>';
}

/* ---------- (8) Money ---------- */
async function moneyView() {
  viewEl().innerHTML = '<h1>Money</h1><p class="sub">Record payments and see what has actually been received. Amounts are in Canadian dollars.</p>' +
    '<div class="card"><h2>Record a payment</h2><form id="payForm">' +
    '<div class="grid2"><div class="field"><label>Customer <span class="req">*</span></label><select id="payCustomer" required></select></div>' +
    '<div class="field"><label>Amount (CAD) <span class="req">*</span></label><input id="payAmount" type="number" min="0.01" step="0.01" required placeholder="e.g. 69.99"></div></div>' +
    '<div class="grid3"><div class="field"><label>Method <span class="req">*</span></label><select id="payMethod"><option value="etransfer">E-transfer</option><option value="stripe">Stripe</option><option value="cash">Cash</option><option value="other">Other</option></select></div>' +
    '<div class="field"><label>Status</label><select id="payStatus"><option value="paid">Paid</option><option value="pending">Pending</option><option value="failed">Failed</option><option value="refunded">Refunded</option></select></div>' +
    '<div class="field"><label>Paid date</label><input id="payDate" type="date" value="' + todayISO() + '"></div></div>' +
    '<div class="field"><label>Notes</label><input id="payNotes"></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Save payment</button></div></form></div>' +
    '<div class="cards" id="moneyTotals"></div>' +
    '<div class="tablewrap"><table><thead><tr><th>Date</th><th>Customer</th><th>Amount</th><th>Method</th><th>Status</th></tr></thead><tbody id="payRows"><tr><td colspan="5" class="empty">Loading…</td></tr></tbody></table></div>';
  try { const c = await staffCall('listcustomers', {}); state.customers = c.customers || []; } catch (e) { handleErr(e); }
  $('#payCustomer').innerHTML = state.customers.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>').join('');
  $('#payForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    const dollars = Number($('#payAmount').value);
    if (!dollars || dollars <= 0) return showError('Enter an amount greater than $0.');
    try {
      await staffCall('savepayment', { customerId: $('#payCustomer').value, amountCents: Math.round(dollars * 100), method: $('#payMethod').value, status: $('#payStatus').value, paidDate: $('#payDate').value || undefined, notes: $('#payNotes').value.trim() || undefined });
      showToast('Payment of ' + money(Math.round(dollars * 100)) + ' recorded.'); $('#payForm').reset(); $('#payDate').value = todayISO(); await loadPayments();
    } catch (err) { handleErr(err); }
  });
  await loadPayments();
}
async function loadPayments() {
  try {
    const d = await staffCall('listpayments', {}); state.payments = d.payments || [];
    const paid = state.payments.filter(p => p.status === 'paid').reduce((a, p) => a + Number(p.amountCents || 0), 0);
    const pending = state.payments.filter(p => p.status === 'pending').reduce((a, p) => a + Number(p.amountCents || 0), 0);
    const gst = state.payments.filter(p => p.status === 'received' && p.taxCents != null).reduce((s, p) => s + p.taxCents, 0);
    const mt = $('#moneyTotals'); if (mt) mt.innerHTML = '<div class="stat"><div class="n">' + money(paid) + '</div><div class="l">Received (paid)</div></div><div class="stat"><div class="n">' + money(gst) + '</div><div class="l">GST collected (all time)</div></div><div class="stat"><div class="n">' + money(pending) + '</div><div class="l">Pending</div></div><div class="stat"><div class="n">' + state.payments.length + '</div><div class="l">Payments recorded</div></div>';
    const tb = $('#payRows'); if (!tb) return;
    if (!state.payments.length) { tb.innerHTML = '<tr><td colspan="5" class="empty">No payments recorded yet.</td></tr>'; return; }
    tb.innerHTML = [...state.payments].sort((a, b) => String(b.paidDate || '').localeCompare(String(a.paidDate || ''))).map(p => '<tr><td>' + fmtDateShort(p.paidDate) + '</td><td>' + esc(p.customerName || customerName(p.customerId)) + '</td><td><strong>' + money(p.amountCents) + '</strong></td><td>' + esc(p.method) + '</td><td>' + statusBadge(p.status) + '</td></tr>').join('');
  } catch (e) { const tb = $('#payRows'); if (tb) tb.innerHTML = '<tr><td colspan="5" class="empty">Could not load payments.</td></tr>'; handleErr(e); }
}

/* ---------- (9) Email ---------- */
async function email() {
  viewEl().innerHTML = '<h1>Email</h1><p class="sub">Campaigns and reminders for customers.</p>' +
    '<div class="notice"><strong>Queued only — nothing actually sends yet.</strong> Campaigns you queue here are saved in the Database outbox for staff to review. Real sending needs an email service connected at launch. The Friday meal-pick reminder is also manual for now: load it from the template and queue it by hand each Friday.</div>' +
    '<div class="grid2"><div class="card"><h2>New campaign</h2><form id="campForm">' +
    '<div class="field"><label>Subject <span class="req">*</span></label><input id="campSubject" required></div>' +
    '<div class="field"><label>Audience <span class="req">*</span></label><select id="campAudience"><option value="all_customers">All customers</option><option value="active_subscribers">Active subscribers</option><option value="friday_no_picks">Friday — customers who haven’t picked meals</option></select></div>' +
    '<div class="field"><label>Message</label><textarea id="campBody" placeholder="Write the email body…"></textarea></div>' +
    '<div class="field"><label>Or start from an automation</label><select id="campAutomation"><option value="">— Write my own —</option></select></div>' +
    '<div class="field"><label>Or start from a promotion</label><select id="campPromo"><option value="">— None —</option></select></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Queue campaign</button></div><p class="muted" style="margin-top:8px">Queuing saves the campaign and adds one outbox entry per customer in the audience. Nothing is emailed.</p></form></div>' +
    '<div class="card"><h2>Friday — no picks yet</h2><p class="muted">Customers who still need to pick next week’s meals. Use these for the Friday reminder.</p><div id="fridayList"><p class="muted">Loading…</p></div></div></div>' +
    '<div class="card"><h2>Automations</h2><div id="autoList"><p class="muted">Loading…</p></div></div>' +
    '<div class="card"><h2>Campaigns</h2><div id="campList"><p class="muted">Loading…</p></div></div>' +
    '<div class="card"><h2>Outbox (queued mail)</h2><div id="outboxList"><p class="muted">Loading…</p></div></div>';
  $('#campForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    try {
      const d = await staffCall('queuecampaign', { subject: $('#campSubject').value.trim(), audience: $('#campAudience').value, body: $('#campBody').value.trim() || undefined, automationKey: $('#campAutomation').value || undefined, promotionId: $('#campPromo').value || undefined });
      showToast('Campaign queued for ' + (d.queued != null ? d.queued : '—') + ' customer(s). Nothing was sent.');
      $('#campForm').reset(); await loadEmailCenter();
    } catch (err) { handleErr(err); }
  });
  $('#campAutomation').addEventListener('change', () => {
    const a = (state.emailCenter && state.emailCenter.automations || []).find(x => x.key === $('#campAutomation').value);
    if (a) { if (!$('#campSubject').value) $('#campSubject').value = a.subjectTemplate || ''; if (!$('#campBody').value) $('#campBody').value = a.bodyTemplate || ''; }
  });
  await loadEmailCenter();
  try { const p = await staffCall('listpromotions', {}); state.promotions = p.promotions || []; const sel = $('#campPromo'); if (sel) sel.innerHTML = '<option value="">— None —</option>' + state.promotions.map(x => '<option value="' + esc(x.id) + '">' + esc(x.name) + (x.code ? ' (' + esc(x.code) + ')' : '') + '</option>').join(''); } catch (e) { /* promotions optional here */ }
}
async function loadEmailCenter() {
  try {
    const d = await staffCall('getemailcenter', {});
    state.emailCenter = d;
    const autos = d.automations || [];
    const autoSel = $('#campAutomation'); if (autoSel) autoSel.innerHTML = '<option value="">— Write my own —</option>' + autos.map(a => '<option value="' + esc(a.key) + '">' + esc(a.subjectTemplate || a.key) + '</option>').join('');
    const al = $('#autoList');
    if (al) al.innerHTML = autos.length ? autos.map(a => '<div class="card" style="margin-bottom:10px"><form data-auto-form="' + esc(a.id) + '"><div class="field"><label>Subject template</label><input data-auto-subject value="' + esc(a.subjectTemplate || '') + '"></div><div class="field"><label>Body template</label><textarea data-auto-body>' + esc(a.bodyTemplate || '') + '</textarea></div><div class="form-row"><label style="margin:0"><input type="checkbox" data-auto-active style="width:auto" ' + (a.isActive ? 'checked' : '') + '> Active</label><button class="btn small" type="submit">Save automation</button></div><p class="muted">' + esc(a.key || '') + '</p></form></div>').join('') : '<p class="muted">No automations yet.</p>';
    $$('[data-auto-form]').forEach(f => f.addEventListener('submit', async e => {
      e.preventDefault();
      try { await staffCall('saveautomation', { id: f.dataset.autoForm, subjectTemplate: $('[data-auto-subject]', f).value, bodyTemplate: $('[data-auto-body]', f).value, isActive: $('[data-auto-active]', f).checked }); showToast('Automation saved.'); }
      catch (err) { handleErr(err); }
    }));
    const fl = $('#fridayList');
    if (fl) fl.innerHTML = (d.fridayNoPicks || []).length ? '<ul>' + d.fridayNoPicks.map(c => '<li>' + esc(c.name) + ' — ' + esc(c.email || 'no email') + '</li>').join('') + '</ul>' : '<p class="muted">Everyone has picked — nothing to remind.</p>';
    const cl = $('#campList');
    if (cl) cl.innerHTML = (d.campaigns || []).length ? '<div class="tablewrap"><table><thead><tr><th>Subject</th><th>Audience</th><th>Status</th><th>Created</th></tr></thead><tbody>' + d.campaigns.map(c => '<tr><td><strong>' + esc(c.subject) + '</strong><div class="muted">' + esc((c.body || '').slice(0, 120)) + '</div></td><td>' + esc(c.audience) + '</td><td>' + statusBadge(c.status) + '</td><td>' + fmtDateShort(c.createdAt) + '</td></tr>').join('') + '</tbody></table></div>' : '<p class="muted">No campaigns queued yet.</p>';
    const ol = $('#outboxList');
    if (ol) ol.innerHTML = (d.outbox || []).length ? '<div class="tablewrap"><table><thead><tr><th>To</th><th>Status</th></tr></thead><tbody>' + d.outbox.map(o => '<tr><td>' + esc(o.email || ('customer #' + o.customerId)) + '</td><td>' + statusBadge(o.status) + '</td></tr>').join('') + '</tbody></table></div>' : '<p class="muted">Outbox is empty.</p>';
  } catch (e) { handleErr(e); }
}

/* ---------- (10) Promotions ---------- */
async function promotions() {
  viewEl().innerHTML = '<h1>Promotions</h1><p class="sub">Discount offers customers can use at checkout.</p>' +
    '<div class="card"><h2 id="promoFormTitle">Add promotion</h2><form id="promoForm"><input type="hidden" id="pId">' +
    '<div class="grid2"><div class="field"><label>Name <span class="req">*</span></label><input id="pName" required></div><div class="field"><label>Code</label><input id="pCode" placeholder="e.g. WELCOME50"></div></div>' +
    '<div class="field"><label>Description</label><input id="pDesc"></div>' +
    '<div class="grid3"><div class="field"><label>Discount type</label><select id="pType"><option value="percent">Percent off</option><option value="amount">Amount off (CAD)</option></select></div>' +
    '<div class="field"><label>Discount value</label><input id="pValue" type="number" min="0" step="0.01"></div>' +
    '<div class="field"><label>Active?</label><select id="pActive"><option value="true">Yes</option><option value="false">No</option></select></div></div>' +
    '<div class="grid2"><div class="field"><label>Start date</label><input id="pStart" type="date"></div><div class="field"><label>End date</label><input id="pEnd" type="date"></div></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Save promotion</button><button class="btn secondary" type="button" id="promoClear">Clear form</button></div></form></div>' +
    '<div class="tablewrap"><table><thead><tr><th>Name</th><th>Code</th><th>Discount</th><th>Dates</th><th>Active</th><th></th></tr></thead><tbody id="promoRows"><tr><td colspan="6" class="empty">Loading…</td></tr></tbody></table></div>';
  $('#promoClear').addEventListener('click', () => { $('#promoForm').reset(); $('#pId').value = ''; $('#promoFormTitle').textContent = 'Add promotion'; });
  $('#promoForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    const body = { name: $('#pName').value.trim(), code: $('#pCode').value.trim() || undefined, description: $('#pDesc').value.trim() || undefined, discountType: $('#pType').value, discountValue: $('#pValue').value === '' ? undefined : Number($('#pValue').value), startDate: $('#pStart').value || undefined, endDate: $('#pEnd').value || undefined, isActive: $('#pActive').value === 'true' };
    if ($('#pId').value) body.id = $('#pId').value;
    try { const d = await staffCall('savepromotion', body); showToast('Saved promotion ' + d.promotion.name + '.'); $('#promoForm').reset(); $('#pId').value = ''; $('#promoFormTitle').textContent = 'Add promotion'; await loadPromotions(); }
    catch (err) { handleErr(err); }
  });
  await loadPromotions();
}
async function loadPromotions() {
  try {
    const d = await staffCall('listpromotions', {}); state.promotions = d.promotions || [];
    const tb = $('#promoRows'); if (!tb) return;
    if (!state.promotions.length) { tb.innerHTML = '<tr><td colspan="6" class="empty">No promotions yet.</td></tr>'; return; }
    tb.innerHTML = state.promotions.map(p => '<tr><td><strong>' + esc(p.name) + '</strong><div class="muted">' + esc(p.description || '') + '</div></td><td>' + esc(p.code || '—') + '</td><td>' + (p.discountType === 'percent' ? esc(p.discountValue) + '% off' : p.discountType === 'amount' ? money(Math.round(Number(p.discountValue || 0) * 100)) + ' off' : esc(p.discountValue == null ? '—' : p.discountValue)) + '</td><td>' + fmtDateShort(p.startDate) + ' → ' + fmtDateShort(p.endDate) + '</td><td>' + (p.isActive ? '<span class="badge green">On</span>' : '<span class="badge grey">Off</span>') + '</td><td><button class="btn small secondary" data-toggle-promo="' + esc(p.id) + '" data-active="' + (!p.isActive) + '">' + (p.isActive ? 'Turn off' : 'Turn on') + '</button> <button class="btn small secondary" data-edit-promo="' + esc(p.id) + '">Edit</button></td></tr>').join('');
    $$('[data-toggle-promo]', tb).forEach(b => b.addEventListener('click', async () => {
      try { await staffCall('setpromotionactive', { promotionId: b.dataset.togglePromo, isActive: b.dataset.active === 'true' }); showToast('Promotion updated.'); await loadPromotions(); }
      catch (e) { handleErr(e); }
    }));
    $$('[data-edit-promo]', tb).forEach(b => b.addEventListener('click', () => {
      const p = state.promotions.find(x => String(x.id) === String(b.dataset.editPromo)); if (!p) return;
      $('#pId').value = p.id; $('#pName').value = p.name || ''; $('#pCode').value = p.code || ''; $('#pDesc').value = p.description || '';
      $('#pType').value = p.discountType || 'percent'; $('#pValue').value = p.discountValue == null ? '' : p.discountValue;
      $('#pActive').value = p.isActive ? 'true' : 'false'; $('#pStart').value = p.startDate ? String(p.startDate).slice(0, 10) : ''; $('#pEnd').value = p.endDate ? String(p.endDate).slice(0, 10) : '';
      $('#promoFormTitle').textContent = 'Edit promotion — ' + p.name;
      $('#promoForm').scrollIntoView({ behavior: 'smooth' });
    }));
  } catch (e) { const tb = $('#promoRows'); if (tb) tb.innerHTML = '<tr><td colspan="6" class="empty">Could not load promotions.</td></tr>'; handleErr(e); }
}

/* ---------- (11) Website Content ---------- */
async function content() {
  viewEl().innerHTML = '<h1>Website Content</h1><p class="sub">Words on the public website, as editable blocks. Edits save here; the public site reads them once connected.</p>' +
    '<div class="toolbar"><button class="btn secondary" id="seedContentBtn">Seed content blocks</button><button class="btn secondary" id="contentRefresh">Refresh</button></div>' +
    '<div class="card"><h2 id="blockFormTitle">Edit block</h2><form id="blockForm"><input type="hidden" id="bId"><input type="hidden" id="bKey">' +
    '<div class="grid2"><div class="field"><label>Title <span class="req">*</span></label><input id="bTitle" required></div><div class="field"><label>Section</label><input id="bSection" placeholder="e.g. homepage"></div></div>' +
    '<div class="grid2"><div class="field"><label>Preview area</label><input id="bPreview" placeholder="Where this shows on the site"></div><div class="field"><label>Sort order</label><input id="bSort" type="number" min="0"></div></div>' +
    '<div class="field"><label>Body</label><textarea id="bBody" style="min-height:130px"></textarea></div>' +
    '<div class="field"><label>Image note</label><input id="bImageNote" placeholder="e.g. which photo goes with this block"></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Save block</button><button class="btn secondary" type="button" id="blockClear">Clear form</button></div>' +
    '<p class="muted" style="margin-top:8px">Pick a block from the list below to edit it. The block key is set when a block is first created and cannot be changed here.</p></form></div>' +
    '<div id="blockList"><p class="muted">Loading…</p></div>';
  $('#seedContentBtn').addEventListener('click', async () => {
    try { const d = await staffCall('seedcontentblocks', {}); showToast('Content blocks seeded: ' + (d.contentBlocks != null ? d.contentBlocks : '—') + '.'); await loadContentBlocks(); }
    catch (e) { handleErr(e); }
  });
  $('#contentRefresh').addEventListener('click', loadContentBlocks);
  $('#blockClear').addEventListener('click', () => { $('#blockForm').reset(); $('#bId').value = ''; $('#bKey').value = ''; $('#blockFormTitle').textContent = 'Edit block'; });
  $('#blockForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    if (!$('#bKey').value && !$('#bId').value) return showError('Pick a block from the list below to edit it first.');
    try {
      const d = await staffCall('savecontentblock', { id: $('#bId').value || undefined, blockKey: $('#bKey').value, title: $('#bTitle').value.trim(), body: $('#bBody').value, section: $('#bSection').value.trim() || undefined, imageNote: $('#bImageNote').value.trim() || undefined, previewArea: $('#bPreview').value.trim() || undefined, sortOrder: $('#bSort').value === '' ? undefined : Number($('#bSort').value) });
      showToast('Saved block “' + d.contentBlock.title + '”.'); await loadContentBlocks();
    } catch (err) { handleErr(err); }
  });
  await loadContentBlocks();
}
async function loadContentBlocks() {
  try {
    const d = await staffCall('listcontentblocks', {}); state.contentBlocks = d.contentBlocks || [];
    const el = $('#blockList'); if (!el) return;
    if (!state.contentBlocks.length) { el.innerHTML = '<p class="muted">No content blocks yet. Use “Seed content blocks”.</p>'; return; }
    el.innerHTML = '<div class="tablewrap"><table><thead><tr><th>Title</th><th>Section</th><th>Preview area</th><th>Body</th><th></th></tr></thead><tbody>' +
      state.contentBlocks.map(b => '<tr><td><strong>' + esc(b.title) + '</strong><div class="muted">' + esc(b.blockKey) + '</div></td><td>' + esc(b.section || '—') + '</td><td>' + esc(b.previewArea || '—') + '</td><td>' + esc((b.body || '').slice(0, 140)) + ((b.body || '').length > 140 ? '…' : '') + '</td><td><button class="btn small secondary" data-edit-block="' + esc(b.id) + '">Edit</button></td></tr>').join('') + '</tbody></table></div>';
    $$('[data-edit-block]', el).forEach(btn => btn.addEventListener('click', () => {
      const b = state.contentBlocks.find(x => String(x.id) === String(btn.dataset.editBlock)); if (!b) return;
      $('#bId').value = b.id; $('#bKey').value = b.blockKey; $('#bTitle').value = b.title || ''; $('#bSection').value = b.section || '';
      $('#bPreview').value = b.previewArea || ''; $('#bSort').value = b.sortOrder == null ? '' : b.sortOrder;
      $('#bBody').value = b.body || ''; $('#bImageNote').value = b.imageNote || '';
      $('#blockFormTitle').textContent = 'Edit block — ' + b.title;
      $('#blockForm').scrollIntoView({ behavior: 'smooth' });
    }));
  } catch (e) { const el = $('#blockList'); if (el) el.innerHTML = '<p class="muted">Could not load content blocks.</p>'; handleErr(e); }
}

/* ---------- (12) Staff & Roles ---------- */
async function staff() {
  viewEl().innerHTML = '<h1>Staff &amp; Roles</h1><p class="sub">Who can sign in to this Database, and what they can do. Only the owner can add staff or change roles.</p>' +
    (isOwner() ? '<div class="card"><h2>Add staff</h2><form id="staffForm">' +
    '<div class="grid2"><div class="field"><label>Name <span class="req">*</span></label><input id="sName" required></div><div class="field"><label>Email <span class="req">*</span></label><input id="sEmail" type="email" required></div></div>' +
    '<div class="grid2"><div class="field"><label>Password <span class="req">*</span></label><input id="sPass" type="password" required autocomplete="new-password" minlength="6"></div>' +
    '<div class="field"><label>Role <span class="req">*</span></label><select id="sRole"><option value="admin">Admin</option><option value="kitchen">Kitchen</option><option value="driver">Driver</option><option value="support">Support</option><option value="owner">Owner</option></select></div></div>' +
    '<div class="btnrow"><button class="btn" type="submit">Add staff member</button></div></form></div>' : '<div class="notice">You are signed in as <strong>' + esc(state.staff.role) + '</strong>. Only the owner can add staff or change roles — those controls are hidden for you.</div>') +
    '<div class="tablewrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody id="staffRows"><tr><td colspan="5" class="empty">Loading…</td></tr></tbody></table></div>' +
    (isOwner() ? '<div class="card" style="margin-top:16px"><h2>Finish database setup</h2><p class="muted">Marks setup as finished and sets a new owner password. Only use this once the Database is ready to go live.</p><form id="finishForm"><div class="field"><label>New owner password <span class="req">*</span></label><input id="finishPass" type="password" required autocomplete="new-password" minlength="6"></div><div class="btnrow"><button class="btn" type="submit">Finish database setup</button></div></form></div>' : '');
  if (isOwner()) {
    $('#staffForm').addEventListener('submit', async e => {
      e.preventDefault(); showError(null);
      try { const d = await staffCall('createstaff', { name: $('#sName').value.trim(), email: $('#sEmail').value.trim(), password: $('#sPass').value, role: $('#sRole').value }); showToast('Added ' + d.staff.name + ' (' + d.staff.role + ').'); $('#staffForm').reset(); await loadStaff(); }
      catch (err) { handleErr(err); }
    });
    const ff = $('#finishForm');
    if (ff) ff.addEventListener('submit', async e => {
      e.preventDefault();
      if (!confirm('Finish database setup? This sets a new owner password.')) return;
      try { await staffCall('finishdatabasesetup', { newPassword: $('#finishPass').value }); showToast('Database setup finished.'); }
      catch (err) { handleErr(err); }
    });
  }
  await loadStaff();
}
async function loadStaff() {
  try {
    const d = await staffCall('liststaff', {}); state.staffList = d.staff || [];
    const tb = $('#staffRows'); if (!tb) return;
    if (!state.staffList.length) { tb.innerHTML = '<tr><td colspan="5" class="empty">No staff yet.</td></tr>'; return; }
    tb.innerHTML = state.staffList.map(s => '<tr><td><strong>' + esc(s.name) + '</strong>' + (state.staff && String(s.id) === String(state.staff.id) ? ' <span class="badge">You</span>' : '') + '</td><td>' + esc(s.email) + '</td><td>' + esc(s.role) + '</td><td>' + (s.isActive === false ? '<span class="badge red">Deactivated</span>' : '<span class="badge green">Active</span>') + '</td><td>' +
      (isOwner() && String(s.id) !== String(state.staff.id) ? '<button class="btn small secondary" data-reset-pw="' + esc(s.id) + '">Reset password</button> <button class="btn small ' + (s.isActive === false ? '' : 'danger') + '" data-toggle-staff="' + esc(s.id) + '" data-active="' + (s.isActive === false) + '">' + (s.isActive === false ? 'Reactivate' : 'Deactivate') + '</button> <select data-role-change="' + esc(s.id) + '"><option value="">Change role…</option><option value="admin">Admin</option><option value="kitchen">Kitchen</option><option value="driver">Driver</option><option value="support">Support</option><option value="owner">Owner</option></select>' : '') +
      '</td></tr>').join('');
    $$('[data-reset-pw]', tb).forEach(b => b.addEventListener('click', async () => {
      const pw = prompt('New password for this staff member (min 6 characters):');
      if (!pw) return;
      try { await staffCall('updatestaff', { staffId: b.dataset.resetPw, newPassword: pw }); showToast('Password reset.'); }
      catch (e) { handleErr(e); }
    }));
    $$('[data-toggle-staff]', tb).forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Are you sure?')) return;
      try { await staffCall('updatestaff', { staffId: b.dataset.toggleStaff, isActive: b.dataset.active === 'true' }); showToast('Staff updated.'); await loadStaff(); }
      catch (e) { handleErr(e); }
    }));
    $$('[data-role-change]', tb).forEach(sel => sel.addEventListener('change', async () => {
      if (!sel.value) return;
      try { await staffCall('updatestaff', { staffId: sel.dataset.roleChange, role: sel.value }); showToast('Role updated.'); await loadStaff(); }
      catch (e) { handleErr(e); }
    }));
  } catch (e) { const tb = $('#staffRows'); if (tb) tb.innerHTML = '<tr><td colspan="5" class="empty">Could not load staff.</td></tr>'; handleErr(e); }
}

/* ---------- (13) Reset everything ---------- */
async function reset() {
  if (!isOwner()) { viewEl().innerHTML = '<h1>Reset Everything</h1><p class="sub">Owner only.</p><div class="notice">Only the owner can reset the Database.</div>'; return; }
  viewEl().innerHTML = '<h1>Reset Everything</h1><p class="sub">Owner only. This is permanent.</p>' +
    '<div class="card" style="border-color:#fca5a5"><h2 style="color:var(--red)">Danger zone</h2>' +
    '<p>This wipes <strong>everything</strong> in the Database — customers, subscriptions, orders, deliveries, payments, menu, promotions, content and staff — and cannot be undone. Only do this if you are starting over from scratch.</p>' +
    '<form id="resetForm"><div class="field"><label>Type <strong>RESET EVERYTHING</strong> to confirm <span class="req">*</span></label><input id="resetText" placeholder="RESET EVERYTHING" autocomplete="off"></div>' +
    '<div class="btnrow"><button class="btn danger-solid" type="submit">Reset everything</button></div></form></div>';
  $('#resetForm').addEventListener('submit', async e => {
    e.preventDefault(); showError(null);
    if ($('#resetText').value.trim() !== 'RESET EVERYTHING') return showError('Type RESET EVERYTHING exactly to confirm.');
    if (!confirm('This deletes ALL data. Are you absolutely sure?')) return;
    try { await staffCall('reseteverything', { confirmText: 'RESET EVERYTHING' }); alert('Everything has been reset. You will be signed out.'); signOut(); }
    catch (err) { handleErr(err); }
  });
}

/* ---------- Auth wiring + init ---------- */
document.addEventListener('DOMContentLoaded', () => {
  $('#ownerForm').addEventListener('submit', async e => {
    e.preventDefault();
    const ae = $('#authError'); ae.classList.add('hidden');
    try {
      const d = await api('createowner', { name: $('#ownerName').value.trim(), email: $('#ownerEmail').value.trim(), password: $('#ownerPass').value });
      enterApp(d.staff);
    } catch (err) { ae.textContent = err.message; ae.classList.remove('hidden'); }
  });
  $('#signinForm').addEventListener('submit', async e => {
    e.preventDefault();
    const ae = $('#authError'); ae.classList.add('hidden');
    try {
      const d = await api('signin', { email: $('#signEmail').value.trim(), password: $('#signPass').value });
      enterApp(d.staff);
    } catch (err) { ae.textContent = err.message; ae.classList.remove('hidden'); }
  });
  boot();
});
