import assert from "node:assert/strict";

export async function verifyRecovery(page, base, { sellOut, offlineRefresh = false }) {
  const orders = base + "/api/orders";
  const catalog = base + "/api/products";
  const button = name => page.getByRole("button", { name, exact: true });
  const productId = sellOut ? 4 : 5;
  const product = async () => {
    const response = await page.request.get(catalog);
    return (await response.json()).find(item => item.id === productId);
  };
  const item = await product();
  const quantity = sellOut ? item.stock : 1;
  assert.ok(item.stock >= (sellOut ? 1 : 2), "Insufficient stock for the retry scenario");
  await page.goto(base);
  const add = button("加入购物袋 " + item.name);
  for (let i = 0; i < quantity; i++) await add.press("Enter");

  const refresh = button("重新加载商品");
  if (offlineRefresh) {
    await page.route(catalog, route => route.abort("connectionreset"), { times: 1 });
  }

  // Let the real server commit, then drop only the response to the browser.
  let firstRequest, firstResponse;
  await page.route(orders, async route => {
    firstRequest = route.request();
    firstResponse = await route.fetch();
    await route.abort("connectionreset");
  }, { times: 1 });
  await button("提交演示订单").click();
  const retry = button("重试并确认原订单");
  if (offlineRefresh) {
    await refresh.waitFor();
    assert.ok(await retry.isEnabled(), "Lost receipt must be retrievable even with stale inventory");
    assert.match(await page.locator("#message").innerText(), /未收到确认/);
  } else {
    await page.getByText(/未收到确认/).waitFor();
  }
  assert.equal(firstResponse.status(), 201);
  const original = await firstResponse.json();
  const remaining = item.stock - quantity;
  assert.equal((await product()).stock, remaining);

  if (offlineRefresh) {
    // Delay delivery of the manual refresh until after the retry's automatic update fails.
    await page.evaluate(() => {
      const fetch = window.fetch;
      const delay = new Promise(resolve => { window.releaseRefresh = resolve; });
      window.fetch = async (...args) => {
        window.fetch = fetch;
        const response = await fetch(...args);
        await delay;
        return response;
      };
    });
    const [manual] = await Promise.all([page.waitForResponse(catalog), refresh.click()]);
    // A failed refresh would also keep checkout disabled, masking a stale-response bug.
    assert.equal(manual.status(), 200, "The delayed refresh must return a successful catalog response");
    const snapshot = await manual.json();
    assert.ok(Array.isArray(snapshot), "The delayed refresh must contain a product list");
    assert.equal(snapshot.find(p => p.id === productId)?.stock, remaining,
      "The delayed catalog must include the stock after the first checkout");
    await page.route(catalog, route => route.abort("connectionreset"), { times: 1 });
  } else {
    await page.reload();
  }
  await retry.waitFor();
  assert.equal(await page.locator("#count").innerText(), String(quantity));
  if (sellOut) assert.ok(await add.isDisabled());
  if (!offlineRefresh) {
    // Losing storage access mid-session must not discard the pending checkout key.
    const saved = await page.evaluate(() => sessionStorage.getItem("guli-cart-v1"));
    await page.evaluate(() => {
      const descriptor = Object.getOwnPropertyDescriptor(window, "sessionStorage");
      window.restoreStorage = () => {
        Object.defineProperty(window, "sessionStorage", descriptor);
        delete window.restoreStorage;
      };
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        get() { throw new DOMException("Storage blocked", "SecurityError"); }
      });
    });
    try {
      await button("清空").click();
      await button("挂耳包").click();
      assert.equal(await page.locator("#count").innerText(), String(quantity), "Failed clear lost cart items");
      assert.match(await page.locator("#message").innerText(), /未清空/);
      assert.ok(await retry.isEnabled());
    } finally {
      await page.evaluate(() => window.restoreStorage());
    }
    assert.equal(await page.evaluate(() => sessionStorage.getItem("guli-cart-v1")), saved);
  }
  const [replay] = await Promise.all([
    page.waitForResponse(orders),
    offlineRefresh && page.waitForEvent("requestfailed", request => request.url() === catalog),
    retry.click()
  ]);
  assert.equal(replay.status(), 200);
  assert.equal(replay.request().headers()["idempotency-key"], firstRequest.headers()["idempotency-key"]);
  assert.deepEqual(replay.request().postDataJSON(), firstRequest.postDataJSON());
  assert.deepEqual(await replay.json(), original);
  await page.getByRole("dialog").getByText("订单号 " + original.id, { exact: true }).waitFor();
  assert.equal(await page.locator("#count").innerText(), "0");
  assert.equal((await product()).stock, remaining);
  if (offlineRefresh) {
    await button("关闭").click();
    await refresh.waitFor();
    await page.evaluate(() => window.releaseRefresh());
    await add.click();
    await button("挂耳包").click();
    const checkout = button("提交演示订单");
    assert.ok(await checkout.isDisabled(), "A new order must wait for updated inventory");
    await refresh.click();
    await refresh.waitFor({ state: "hidden" });
    assert.ok(await checkout.isEnabled());
  }
  console.log("Receipt recovered", { width: page.viewportSize().width, offlineRefresh, remaining });
}

export async function verifyLateReceipt(page, base) {
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog");
  const recent = button("查看最近订单");
  await button("挂耳包").click();
  await button("加入购物袋 暖阳 · 云南").click();

  // Hold the previous receipt until checkout has displayed the new one.
  await page.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      window.fetch = fetch;
      const response = await fetch(...args);
      const data = await response.json();
      response.json = () => new Promise(resolve => {
        window.releaseLookup = () => resolve(data);
      });
      return response;
    };
  });
  await recent.click();
  await page.waitForFunction(() => typeof window.releaseLookup === "function");
  const [response] = await Promise.all([
    page.waitForResponse(base + "/api/orders"),
    button("提交演示订单").click()
  ]);
  assert.equal(response.status(), 201);
  const latest = await response.json();
  await dialog.getByText("订单号 " + latest.id, { exact: true }).waitFor();
  const expected = await dialog.innerText();
  await page.evaluate(() => window.releaseLookup());
  assert.equal(await dialog.innerText(), expected, "A delayed lookup replaced the new receipt");
  await button("关闭").click();
  await recent.click();
  await dialog.waitFor();
  assert.equal(await dialog.innerText(), expected);
}
