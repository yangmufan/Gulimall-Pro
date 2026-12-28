# Gulimall Pro checkout guide

This project demonstrates stock contention and safe checkout retries in a single Spring Boot application. The Chinese storefront serves six sample products. Use the API directly to try the same flows without reading Chinese.

## Run locally

With JDK 17 installed, run `./mvnw spring-boot:run` (PowerShell: `.\mvnw.cmd spring-boot:run`). The wrapper downloads Maven and dependencies on first use. Open [the shop](http://127.0.0.1:8080) or use the following requests.

~~~sh
curl http://127.0.0.1:8080/api/products
curl -i http://127.0.0.1:8080/api/orders \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: 5e4d1d15-87b6-4d86-a717-5860ca82563f' \
  -d '{"items":[{"productId":6,"quantity":1}]}'
~~~

Product 6 starts with one unit. The first order returns 201 and a receipt with a total of 5900 cents (CNY 59.00). Fetch the path in the Location header to view it again. Repeat the POST with the same key and body to receive the original receipt with status 200. Change the key to a fresh UUID and the next buyer sees 409 because the item is sold out.

Send exactly one `Idempotency-Key` header containing one UUID. Repeated headers or comma-separated keys return 400 before any order is created or stock is deducted.

An order accepts 1–50 distinct product IDs, each with an integer quantity from 1 to 99. Send one JSON object with unique field names. Multiple JSON values, duplicate fields and extra fields such as a client-supplied price return 400 without changing stock or reserving the request key. You can reuse that key after correcting the request.

The server snapshots names and prices at checkout and rolls back the entire transaction if any line fails. A unique key prevents duplicate orders, and the service checks the original quantities before replaying a receipt.

## Verify the behavior

Run `./mvnw clean verify` and then `python3 scripts/race.py` (Python 3.9+, no extra packages). The script starts the packaged app on a private loopback port. It checks three races of 16 simultaneous requests each and exits with an error on any unexpected status, receipt or stock count.

In the third race, all 16 requests share one key for product 2. Eight request one unit each and eight request two. Either quantity can win the 201 response. The seven matching requests must return 200 with the same receipt, and the eight conflicting requests must return 409 even though stock is sufficient. Only the winning quantity is deducted.

The script also buys the remaining stock of product 3 and closes the first response without reading its body. It retries with the same key and cart after the product sells out. The retry must return 200 and the order identified by the original `Location` header. The script checks the total, stored receipt and final stock.

For optional browser coverage, install Chrome and Node.js 20 or later. Run `npm ci --prefix src/test/browser --ignore-scripts` followed by `python3 scripts/race.py --browser`. The tests exercise keyboard controls and drop the first checkout response after the server creates the order. After a reload, Chrome must reuse the same key and cart and show the original receipt, even when stock reaches zero.

The [integration suite](../src/test/java/dev/gulimall/store/StoreTest.java) also exercises rollback, validation, price changes and conflicting retries.

## Limits

This demo has no authentication, payment or shipping. Anyone with the order ID can read the receipt. Keep it on loopback. Restarting resets the in-memory H2 database, including idempotency records.

Browser cart state survives a reload in the same tab. If the browser blocks session storage, you can still browse and filter products. Allow site storage and reload the same tab to access your cart and check out.

These tests cover one JVM with H2. Repeat them on the target database before adapting this design for another environment.

For a bug report, include the JDK version, steps, expected behavior and actual output. Use synthetic fixtures and omit credentials and personal data. Contributions should include a failing regression test and the corresponding fix. See [Apache-2.0](../LICENSE).
