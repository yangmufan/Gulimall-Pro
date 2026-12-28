# Gulimall Pro · 谷粒商城

[![Verify storefront](https://github.com/yangmufan/Gulimall-Pro/actions/workflows/verify.yml/badge.svg?branch=main)](https://github.com/yangmufan/Gulimall-Pro/actions/workflows/verify.yml)

一个可以在本机运行的咖啡商店，演示两个常见的下单问题。多人同时买最后一件商品时，库存如何只扣一次？提交成功却没收到响应时，浏览器如何找回原订单？

**Java 17 · Spring Boot · JDBC · H2 · 原生 JavaScript · Apache-2.0**

A small, runnable checkout reference for Java developers. Start the store with `./mvnw spring-boot:run`, or run `./mvnw clean verify` followed by `python3 scripts/race.py` to test concurrent checkout and receipt recovery over HTTP. See the [English guide](docs/english.md).

## 在本机试一次

安装 JDK 17，首次构建需要联网下载 Maven 及依赖。无需单独安装数据库、Redis 或前端工具。

~~~sh
git clone https://github.com/yangmufan/Gulimall-Pro.git
cd Gulimall-Pro
./mvnw spring-boot:run
~~~

Windows PowerShell 使用 `.\mvnw.cmd spring-boot:run`。打开 [本地店铺](http://127.0.0.1:8080)，按 Ctrl+C 停止服务。

1. 加入两袋「晨雾」和一盒「暖阳」。合计应为 **¥215.50**。刷新同一标签页，商品数量应保留。
2. 提交演示订单，确认购物袋清空、库存分别从 12 和 9 变为 10 和 8。点击「查看最近订单」核对订单号。
3. 打开两个独立的浏览器窗口，分别加入库存为 1 的「远山」。两个窗口先后提交，后一个会提示库存不足。

> 这是本地教学项目。默认只监听 127.0.0.1，订单和库存保存在内存中，重启会重置。购物袋与最近订单号保存在当前标签页。没有用户鉴权、真实支付和物流，请勿直接部署在公网或输入个人资料。

浏览器如果禁止读取网站存储，仍可浏览和筛选商品，但无法加购或结算。允许本地店铺使用网站存储后，在原标签页刷新即可重新读取购物袋。

## 用真实请求验证并发下单和回执丢失后的重试

~~~sh
./mvnw clean verify
python3 scripts/race.py
~~~

第一条命令运行 Spring 集成测试并生成可执行 JAR。第二条命令需要 Python 3.9+，仅使用标准库。脚本在随机本机端口启动独立的 JAR 进程和内存数据库，执行断言后关闭进程，不消耗正在浏览的店铺库存。

| 16 个请求同时发出 | 预期 HTTP 响应 | 最终库存 |
| --- | --- | --- |
| 每个买家使用独立请求编号，争抢最后一件 | 1 次 201，15 次 409 | 1 → 0 |
| 同一个购物袋使用相同编号重试 | 1 次 201，15 次 200，所有回执相同 | 12 → 11 |
| 同一编号购买「暮色」，8 个请求买 1 袋，8 个请求买 2 袋 | 1 次 201，数量相同的另 7 次返回 200，数量不同的 8 次返回 409 | 8 → 7 或 8 → 6 |

表中库存对应默认命令。加上 `--browser` 时，浏览器测试会先购买两袋「暮色」，第三组的初始库存为 6 袋，仍足够满足两种购买数量。以返回 201 的请求为准，脚本逐个核对其他请求的状态码，确认成功回执一致、金额正确，库存只扣除这一单的数量。

脚本还会买完「山谷」的剩余库存，在读取首笔订单的响应正文前关闭连接，再用相同的请求编号和购物袋重试。即使商品已售罄，服务也应返回 200。脚本会将订单号与第一次响应的 `Location` 对照，核对金额、回执和库存。

这组断言只覆盖示例数据和单实例 H2 环境。它验证订单结果与库存变化，不能据此推断生产环境吞吐量。[脚本](scripts/race.py)和[集成测试](src/test/java/dev/gulimall/store/StoreTest.java)均由 [GitHub Actions](.github/workflows/verify.yml) 在推送及拉取请求时执行。

## 交易如何完成

~~~mermaid
sequenceDiagram
    participant B as 浏览器
    participant S as 订单服务
    participant D as H2
    B->>S: 商品 ID、数量、请求编号
    S->>D: 事务内插入订单，编号唯一
    alt 首次请求
        S->>D: 按商品 ID 升序尝试扣减
        alt 每项都有库存
            S->>D: 保存价格快照，提交事务
            S-->>B: 201 订单回执
        else 任一商品库存不足
            S->>D: 回滚整单和已扣库存
            S-->>B: 409 库存冲突
        end
    else 请求编号重复
        S->>D: 退出写事务，读取原订单
        S-->>B: 购物袋相同返回 200，否则返回 409
    end
~~~

- **库存**由一条带 `stock >= quantity` 条件的更新语句扣减。检查受影响行数，避免先读后写的竞争。多商品按固定顺序加锁。
- **价格**由服务端读取。金额用整数分表示，下单时记录商品名和单价快照。修改商品价格不会影响历史订单。
- **重试**沿用同一个 `Idempotency-Key`。浏览器在发送前保存编号，网络中断后保留它，购物袋变动时再换新编号。服务端对每个编号只允许生成一张订单。

参阅[订单实现](src/main/java/dev/gulimall/store/StoreService.java)、[建表脚本](src/main/resources/schema.sql)和[示例商品](src/main/resources/data.sql)。

## 直接调用 API

~~~sh
curl -i http://127.0.0.1:8080/api/orders \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: c4410d23-8b72-4246-97df-f4ecad666900' \
  -d '{"items":[{"productId":1,"quantity":2},{"productId":5,"quantity":1}]}'
~~~

连续执行两次，第一次应返回 201 和 `Location`，第二次应返回 200 与相同订单号。合计字段 `totalCents` 为 `21550`。保留相同编号并改变数量，应返回 409。

| 接口 | 说明 |
| --- | --- |
| `GET /api/products` | 商品、分为单位的价格和可售库存 |
| `POST /api/orders` | `Idempotency-Key` 请求头必须恰好出现一次，值为单个 UUID。重复传入或用逗号拼接多个编号会返回 400。购物袋可包含 1–50 种商品，每种数量为 1–99 的整数。请求体只接受一个 JSON 对象。重复字段、重复商品、额外价格字段和格式错误均返回 400，不扣库存，修正后可沿用原请求编号 |
| `GET /api/orders/{id}` | 使用订单回执中的 UUID 查询明细，订单不存在返回 404 |

## 参与维护

欢迎提交可以重现的缺陷和测试用例。开始前请阅读[贡献指南](CONTRIBUTING.md)。代码遵循 [Apache License 2.0](LICENSE)。
