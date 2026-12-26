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
    assert.equal(await page.locator("#count").innerText(), "0");

    await button("加入购物袋 远山 · 花魁").press("Enter");
    await focused(page.getByRole("heading", { name: "远山 · 花魁" }));
    await button("清空").press("Enter");
    await focused(heading);
    await button("咖啡豆").press("Enter");
    await button("加入购物袋 暮色 · 曼特宁").press("Enter");
    await button("提交演示订单").press("Enter");
    const receipt = page.getByRole("dialog");
    await receipt.waitFor();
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
