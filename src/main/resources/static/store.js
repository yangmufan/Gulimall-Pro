"use strict";
const $ = selector => document.querySelector(selector);
const money = cents => "¥" + (cents / 100).toFixed(2);
const colors = [
  ["#ac512e", "#f0daca"], ["#254d42", "#cfddd3"], ["#785337", "#e8dcc5"],
  ["#8c433d", "#ead5d0"], ["#a36a21", "#f1e1b3"], ["#4d5e85", "#d9deec"]
];
const storageKey = "guli-cart-v1";
let products = [], filter = "全部", busy = false;
let inventoryStale = false;
let latestLoad = 0;
let latestLookup = 0;
let cart = {items: {}, key: null};
let lastOrder = null;
let storageBlocked = false;
try {
  const saved = sessionStorage.getItem(storageKey);
  lastOrder = sessionStorage.getItem("guli-receipt");
  if (saved) cart = JSON.parse(saved);
} catch (error) {
  if (error.name !== "SecurityError") throw error;
  // Never overwrite a cart or pending retry key that we could not read.
  storageBlocked = true;
  $("#storage-error").hidden = false;
}

function node(tag, text, className = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = className;
  return el;
}

// Only expose changes that can be recovered after a reload.
function saveCart(next) {
  try {
    if (Object.keys(next.items).length === 0) {
      sessionStorage.removeItem(storageKey);
    } else {
      sessionStorage.setItem(storageKey, JSON.stringify(next));
    }
  } catch (error) {
    if (error.name !== "QuotaExceededError" && error.name !== "SecurityError") throw error;
    return false;
  }
  cart = next;
  return true;
}

function change(id, delta) {
  if (busy) return;
  const items = {...cart.items};
  const quantity = (items[id] || 0) + delta;
  if (quantity > 0) items[id] = quantity;
  else delete items[id];
  if (!saveCart({items, key: null})) {
    $("#message").textContent = "购物袋未更改，请检查浏览器存储空间后重试。";
    return;
  }
  $("#message").textContent = "";
  render();
}

function render() {
  const catalog = $("#products"), list = $("#items");
  // Rebuilding the catalog and cart removes the focused button from the DOM.
  const focused = $("#products button:focus-visible, #items button:focus-visible, #clear:focus-visible");
  catalog.replaceChildren();
  list.replaceChildren();
  // Checkout submits every saved item, even if the catalog response omitted a product.
  const missing = new Set(Object.keys(cart.items));
  const count = Object.values(cart.items).reduce((sum, quantity) => sum + quantity, 0);
  let total = 0, shortage = false;
  for (const p of products) {
    const quantity = cart.items[p.id] || 0;
    const full = quantity >= Math.min(99, p.stock);
    if (filter === "全部" || p.category === filter) {
      const card = $("#product").content.cloneNode(true);
      const pack = card.querySelector(".pack");
      const [color, bg] = colors[(p.id - 1) % colors.length];
      card.querySelector("article").style.setProperty("--color", color);
      card.querySelector("article").style.setProperty("--bg", bg);
      pack.classList.toggle("box", p.category === "挂耳包");
      pack.querySelector("b").textContent = p.name.split(" · ")[0];
      card.querySelector(".stock").textContent = p.stock ? "库存 " + p.stock : "已售罄";
      card.querySelector("h3").textContent = p.name;
      card.querySelector("p").textContent = p.detail;
      card.querySelector("strong").textContent = money(p.priceCents);
      const add = card.querySelector(".add");
      add.id = "add-" + p.id;
      add.setAttribute("aria-label", "加入购物袋 " + p.name);
      add.disabled = storageBlocked || busy || full;
      add.onclick = () => change(p.id, 1);
      catalog.append(card);
    }
    if (!quantity) continue;
    missing.delete(String(p.id));
    total += quantity * p.priceCents;
    const row = node("div", "", "step");
    const minus = node("button", "−"), plus = node("button", "+");
    minus.id = "minus-" + p.id;
    plus.id = "plus-" + p.id;
    minus.setAttribute("aria-label", "减少 " + p.name);
    plus.setAttribute("aria-label", "增加 " + p.name);
    minus.disabled = busy;
    plus.disabled = busy || full;
    minus.onclick = () => change(p.id, -1);
    plus.onclick = () => change(p.id, 1);
    row.append(minus, node("b", quantity), plus, node("span", ""), money(quantity * p.priceCents));
    list.append(node("b", p.name), row);
    if (quantity > p.stock && !cart.key) {
      shortage = true;
      list.append(node("p", "库存仅剩 " + p.stock + " 件，请调整数量", "sub"));
    }
  }
  for (const id of missing) {
    list.append(node("p", "商品 #" + id + " × " + cart.items[id] + "（商品信息未加载）", "sub"));
  }
  const incomplete = missing.size > 0;
  if (storageBlocked) {
    list.textContent = "暂时无法读取购物袋";
  } else if (!count) {
    list.innerHTML = '<div class="empty"><svg width="62" height="60" viewBox="0 0 62 60" fill="none" aria-hidden="true"><circle cx="31" cy="30" r="30" fill="#f3f0e6"/><path d="M17 23h28l2 25H15zM24 28V18a7 7 0 0 1 14 0v10M26 35q5 7 10 0" stroke="#557365" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>选一款喜欢的咖啡吧</div>';
  }
  $("#count").textContent = storageBlocked ? "—" : count;
  $("#sum").textContent = storageBlocked || incomplete ? "—" : money(total);
  // A pending order can be retried with its original key even if the stock refresh failed.
  $("#checkout").disabled = busy || shortage || !count || incomplete || (inventoryStale && !cart.key);
  $("#catalog-error").hidden = !inventoryStale && !incomplete;
  $("#checkout").textContent = busy ? "正在提交…" : cart.key ? "重试并确认原订单" : "提交演示订单";
  $("#clear").disabled = busy || !count;
  $("#recent").hidden = !lastOrder;
  $("#recent").disabled = busy;
  if (focused && !busy) {
    const button = document.getElementById(focused.id);
    // A neutral fallback keeps repeated keystrokes from acting on another item.
    const target = button && !button.disabled ? button
      : button?.closest("article")?.querySelector("h3") ?? $("#cart h2");
    target.focus();
  }
}

async function load() {
  // A manual refresh can finish after the automatic update triggered by a retry.
  const request = ++latestLoad;
  try {
    const response = await fetch("/api/products", {cache: "no-store"});
    if (!response.ok) throw new Error();
    const catalog = await response.json();
    if (!Array.isArray(catalog)) throw new Error();
    if (request !== latestLoad) return;
    products = catalog;
    inventoryStale = false;
  } catch {
    if (request !== latestLoad) return;
    inventoryStale = true;
  }
  render();
}

function receipt(order) {
  const panel = $("#receipt");
  panel.replaceChildren(node("p", "订单号 " + order.id, "sub"));
  for (const line of order.lines) {
    const row = node("div", "", "row");
    row.append(node("span", line.name + " × " + line.quantity), money(line.priceCents * line.quantity));
    panel.append(row);
  }
  panel.append(node("p", "合计 " + money(order.totalCents), "total"),
    node("p", "演示订单已创建，未产生实际扣款。", "sub"));
  $("dialog").showModal();
}

$("#checkout").onclick = async () => {
  if (busy) return;
  // Save the retry key before locking the controls or sending the first request.
  if (!cart.key && !saveCart({...cart, key: crypto.randomUUID()})) {
    $("#message").textContent = "无法保存请求编号，未提交订单。请检查浏览器存储空间后重试。";
    return;
  }
  // Give the dialog a stable focus target before render disables the checkout button.
  if ($("#checkout:focus-visible")) $("#cart h2").focus();
  // A slow lookup of the previous order must not overwrite this checkout.
  latestLookup++;
  busy = true;
  $("#message").textContent = "";
  render();
  const items = Object.entries(cart.items).map(([id, quantity]) => ({productId: Number(id), quantity}));
  try {
    const result = await fetch("/api/orders", {
      method: "POST", headers: {"Content-Type": "application/json", "Idempotency-Key": cart.key},
      body: JSON.stringify({items}), signal: AbortSignal.timeout(15000)
    });
    const data = await result.json();
    if (!result.ok) {
      if (result.status === 409 || result.status === 400) {
        // A rejected order is no longer pending, even if storage is full.
        cart.key = null;
        saveCart(cart);
      }
      $("#message").textContent = data.message || "未能确认订单，请核对商品后重试。";
      return;
    }
    lastOrder = data.id;
    cart = {items: {}, key: null};
    // A local storage failure cannot undo an order the server already confirmed.
    try {
      sessionStorage.removeItem(storageKey);
      sessionStorage.removeItem("guli-receipt");
      sessionStorage.setItem("guli-receipt", lastOrder);
    } catch {
      $("#message").textContent = "订单已创建，但浏览器未能保存最新状态。请记下订单号，勿重复下单。";
    }
    receipt(data);
  } catch {
    $("#message").textContent = "未收到确认，请保持购物袋不变并重试。";
  } finally {
    busy = false;
    render();
    await load();
  }
};

$("#recent").onclick = async () => {
  const lookup = ++latestLookup;
  try {
    const response = await fetch("/api/orders/" + lastOrder, {cache: "no-store"});
    if (!response.ok) throw new Error();
    const order = await response.json();
    if (lookup === latestLookup) receipt(order);
  } catch {
    if (lookup !== latestLookup) return;
    $("#message").textContent = "找不到最近订单，请检查服务是否已重启。";
  }
};
$("#clear").onclick = () => {
  if (!saveCart({items: {}, key: null})) {
    $("#message").textContent = cart.key
      ? "购物袋未清空。请检查浏览器存储权限，保持购物袋不变并确认原订单。"
      : "购物袋未清空，请检查浏览器存储权限后重试。";
    return;
  }
  $("#message").textContent = "";
  render();
};
$("#refresh").onclick = load;
for (const button of document.querySelectorAll("nav button")) {
  button.onclick = () => {
    filter = button.textContent;
    for (const tab of document.querySelectorAll("nav button")) {
      tab.setAttribute("aria-pressed", String(tab === button));
    }
    render();
  };
}
load();
