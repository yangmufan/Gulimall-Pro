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
    await Promise.all([page.waitForResponse(catalog), refresh.click()]);
    await page.route(catalog, route => route.abort("connectionreset"), { times: 1 });
  } else {
    await page.reload();
  }
  await retry.waitFor();
  assert.equal(await page.locator("#count").innerText(), String(quantity));
  if (sellOut) assert.ok(await add.isDisabled());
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
