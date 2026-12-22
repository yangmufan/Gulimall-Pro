import assert from "node:assert/strict";

export async function verifyRecovery(page, base, { sellOut }) {
  const orders = base + "/api/orders";
  const button = name => page.getByRole("button", { name, exact: true });
  const productId = sellOut ? 4 : 5;
  const product = async () => {
    const response = await page.request.get(base + "/api/products");
    return (await response.json()).find(item => item.id === productId);
  };
  const item = await product();
  const quantity = sellOut ? item.stock : 1;
  assert.ok(item.stock >= (sellOut ? 1 : 2), "Insufficient stock for the retry scenario");
  await page.goto(base);
  const add = button("加入购物袋 " + item.name);
  for (let i = 0; i < quantity; i++) await add.press("Enter");

  // Let the real server commit, then drop only the response to the browser.
  let firstRequest, firstResponse;
  await page.route(orders, async route => {
    firstRequest = route.request();
    firstResponse = await route.fetch();
    await route.abort("connectionreset");
  }, { times: 1 });
  await button("提交演示订单").click();
  await page.getByText(/未收到确认/).waitFor();
  assert.equal(firstResponse.status(), 201);
  const original = await firstResponse.json();
  const remaining = item.stock - quantity;
  assert.equal((await product()).stock, remaining);

  await page.reload();
  const retry = button("重试并确认原订单");
  await retry.waitFor();
  assert.equal(await page.locator("#count").innerText(), String(quantity));
  if (sellOut) assert.ok(await add.isDisabled());
  const [replay] = await Promise.all([page.waitForResponse(orders), retry.click()]);
  assert.equal(replay.status(), 200);
  assert.equal(replay.request().headers()["idempotency-key"], firstRequest.headers()["idempotency-key"]);
  assert.deepEqual(replay.request().postDataJSON(), firstRequest.postDataJSON());
  assert.deepEqual(await replay.json(), original);
  await page.getByRole("dialog").getByText("订单号 " + original.id, { exact: true }).waitFor();
  assert.equal(await page.locator("#count").innerText(), "0");
  assert.equal((await product()).stock, remaining);
  console.log("Receipt recovered after reload at width", page.viewportSize().width, "stock", remaining);
}
