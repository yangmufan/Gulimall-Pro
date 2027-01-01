import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { verifyRecovery, verifyLateReceipt } from "./receipt-recovery.mjs";

const base = process.argv[2];
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(5000);
    await page.goto(base);
    const button = name => page.getByRole("button", { name, exact: true });
    const focused = async target => {
      assert.equal(await target.and(page.locator(":focus")).count(), 1, "Expected focus on " + target);
    };
    const add = button("加入购物袋 暖阳 · 云南");
    const minus = button("减少 暖阳 · 云南");
    const plus = button("增加 暖阳 · 云南");
    const heading = page.getByRole("heading", { name: "购物袋", exact: true });

    await verifyBlockedStorage(page, button);
    await verifyIncompleteCatalog(page, button);
    await button("挂耳包").press("Enter");
    await add.press("Enter");
    await focused(add);
    await page.keyboard.press("Enter");
    await plus.press("Space");
    await focused(plus);
    assert.equal(await page.locator("#sum").innerText(), "¥118.50");
    await minus.press("Enter");
    await focused(minus);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await focused(heading);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("guli-cart-v1")), null);
    assert.equal(await page.locator("#count").innerText(), "0");

    await button("加入购物袋 远山 · 花魁").press("Enter");
    await focused(page.getByRole("heading", { name: "远山 · 花魁" }));
    await button("清空").press("Enter");
    await focused(heading);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("guli-cart-v1")), null);
    await button("咖啡豆").press("Enter");
    await button("加入购物袋 暮色 · 曼特宁").press("Enter");
    const receipt = page.getByRole("dialog");
    await checkoutWithStorageFailure(page, button, receipt);
    const original = await receipt.innerText();
    assert.match(original, /合计 ¥79\.00/);
    await page.keyboard.press("Escape");
    await receipt.waitFor({ state: "hidden" });
    await focused(heading);

    // Tab from the empty cart to the recent order button without restarting at the page header.
    const recent = button("查看最近订单");
    await page.keyboard.press("Tab");
    await focused(recent);
    await page.keyboard.press("Enter");
    await receipt.waitFor();
    assert.equal(await receipt.innerText(), original);
    await focused(button("关闭"));
    await page.keyboard.press("Enter");
    await receipt.waitFor({ state: "hidden" });
    await focused(recent);
    await verifyLateReceipt(page, base);
    await page.close();
    console.log("Cart keyboard and checkout passed at width", width);

    for (const scenario of [{ sellOut: width === 390 }, { sellOut: false, offlineRefresh: true }]) {
      const recovery = await browser.newPage({ viewport: { width, height: 844 } });
      recovery.setDefaultTimeout(5000);
      await verifyRecovery(recovery, base, scenario);
      await recovery.close();
    }
  }
} finally {
  await browser.close();
}

async function checkoutWithStorageFailure(page, button, receipt) {
  const submissions = [];
  const record = request => {
    if (request.method() === "POST" && request.url() === base + "/api/orders") submissions.push(request);
  };
  page.on("request", record);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    window.failedKey = "guli-cart-v1";
    window.restoreStorage = () => {
      Storage.prototype.setItem = original;
      delete window.failedKey;
      delete window.restoreStorage;
    };
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage && key === window.failedKey) throw new DOMException("Storage full", "QuotaExceededError");
      return original.call(this, key, value);
    };
  });
  try {
    const checkout = button("提交演示订单");
    await checkout.press("Enter");
    assert.ok(await page.locator("#checkout").isEnabled(), "A failed save must not lock checkout");
    assert.match(await page.locator("#message").innerText(), /未提交订单/);
    await button("增加 暮色 · 曼特宁").press("Enter");
    assert.match(await page.locator("#message").innerText(), /购物袋未更改/);
    await button("全部").click();
    assert.equal(await page.locator("#count").innerText(), "1");
    assert.equal(await page.locator("#sum").innerText(), "¥79.00");
    assert.ok(await checkout.isEnabled());
    assert.equal(submissions.length, 0);

    // The server can confirm an order even when saving its receipt ID fails.
    await page.evaluate(() => { window.failedKey = "guli-receipt"; });
    await checkout.press("Enter");
    await receipt.waitFor();
    assert.equal(submissions.length, 1);
    assert.equal(await page.locator("#count").innerText(), "0");
    assert.match(await page.locator("#message").textContent(), /订单已创建/);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("guli-cart-v1")), null);
  } finally {
    await page.evaluate(() => window.restoreStorage());
    page.off("request", record);
  }
}

async function verifyBlockedStorage(page, button) {
  const add = button("加入购物袋 暖阳 · 云南");
  await add.click();
  // Deny access to the storage getter for one reload without touching the saved cart.
  await page.evaluate(() => { window.name = "block-storage-once"; });
  await page.addInitScript(() => {
    if (window.name !== "block-storage-once") return;
    window.name = "";
    Object.defineProperty(window, "sessionStorage", {
      get() { throw new DOMException("Storage blocked", "SecurityError"); }
    });
  });
  await page.reload();
  await add.waitFor();
  const warning = page.getByRole("status").filter({ hasText: /允许.*存储.*刷新/ });
  await warning.waitFor();
  assert.ok(await add.isDisabled());
  await button("咖啡豆").click();
  assert.equal(await add.count(), 0);
  assert.ok(await button("加入购物袋 暮色 · 曼特宁").isDisabled());
  assert.ok(await button("提交演示订单").isDisabled());

  await page.reload();
  await button("减少 暖阳 · 云南").waitFor();
  assert.ok(await warning.isHidden());
  assert.equal(await page.locator("#count").innerText(), "1");
  assert.ok(await button("提交演示订单").isEnabled());
  await button("清空").click();
}

async function verifyIncompleteCatalog(page, button) {
  const catalog = base + "/api/products";
  const checkout = button("提交演示订单");
  const refresh = button("重新加载商品");
  await button("加入购物袋 晨雾 · 耶加雪菲").click();
  await button("加入购物袋 晨雾 · 耶加雪菲").click();
  await button("加入购物袋 暖阳 · 云南").click();
  assert.equal(await page.locator("#sum").innerText(), "¥215.50");

  // Restore the saved cart with a missing product, then with no catalog at all.
  const products = await (await page.request.get(catalog)).json();
  await page.route(catalog, route => route.fulfill({ json: products.filter(p => p.id !== 5) }), { times: 1 });
  await page.reload();
  await button("减少 晨雾 · 耶加雪菲").waitFor();
  assert.ok(await checkout.isDisabled(), "Do not submit a cart with a partial total");
  assert.match(await page.locator("#items").innerText(), /商品 #5 × 1/);
  assert.equal(await page.locator("#count").innerText(), "3");
  assert.equal(await page.locator("#sum").innerText(), "—");
  await refresh.waitFor();

  await page.route(catalog, route => route.abort("connectionreset"), { times: 1 });
  await page.reload();
  await refresh.waitFor();
  await button("挂耳包").click();
  assert.match(await page.locator("#items").innerText(), /商品 #1 × 2/);
  assert.equal(await page.locator("#count").innerText(), "3");
  assert.equal(await page.locator("#sum").innerText(), "—");
  assert.ok(await checkout.isDisabled());

  await refresh.click();
  await refresh.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#count").innerText(), "3");
  assert.equal(await page.locator("#sum").innerText(), "¥215.50");
  assert.ok(await checkout.isEnabled());
  await button("清空").click();
}
