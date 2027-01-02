"""Verify the packaged app on an isolated loopback port. Requires Python 3.9+ and Java 17+."""
import argparse
import json
import re
import subprocess
import tempfile
import threading
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
BUYERS = 16

# All requests target the test server on 127.0.0.1, even when a proxy is configured.
loopback = build_opener(ProxyHandler({}))


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def start_server(process, log):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline and process.poll() is None:
        log.seek(0)
        match = re.search(rb"Tomcat started on port (\d+)\s", log.read())
        if match:
            return "http://127.0.0.1:" + match[1].decode()
        time.sleep(0.1)
    log.seek(0)
    reason = ("Timed out waiting for the Tomcat port after 45 seconds" if process.returncode is None
              else f"Server exited with code {process.returncode} before reporting its port")
    raise RuntimeError(f"{reason}\n{log.read().decode(errors='replace')[-3000:]}")


def product(base, product_id):
    with loopback.open(base + "/api/products", timeout=5) as response:
        return next(p for p in json.load(response) if p["id"] == product_id)


def checkout_request(base, product_id, quantity, key):
    payload = json.dumps({"items": [{"productId": product_id, "quantity": quantity}]}).encode()
    return Request(base + "/api/orders", data=payload,
                   headers={"Idempotency-Key": str(key), "Content-Type": "application/json"})


def retry_without_receipt(base, product_id):
    item = product(base, product_id)
    quantity = item["stock"]
    require(quantity > 0, "Lost receipt test needs an in-stock product")
    key = uuid.uuid4()

    # Retain the Location header only for verification. Close without reading the receipt.
    with loopback.open(checkout_request(base, product_id, quantity, key), timeout=5) as response:
        require(response.status == 201, "Initial checkout did not create an order")
        location = response.headers["Location"]
    require(product(base, product_id)["stock"] == 0, "Expected a sold-out product before retry")

    with loopback.open(checkout_request(base, product_id, quantity, key), timeout=5) as response:
        require(response.status == 200, "Retry did not replay the order")
        receipt = json.load(response)
    require(location == "/api/orders/" + receipt["id"], "Retry returned a different order")
    require(receipt["totalCents"] == quantity * item["priceCents"], "Incorrect retry total")
    with loopback.open(base + location, timeout=5) as response:
        require(json.load(response) == receipt, "Replay differs from the stored receipt")
    require(product(base, product_id)["stock"] == 0, "Stock changed on retry")
    print(f"Lost receipt: 201 -> 200, same order, stock {quantity} -> 0 -> 0")


def run_race(base, product_id, quantities, *, same_key):
    barrier = threading.Barrier(len(quantities))
    shared = uuid.uuid4()

    def buyer(quantity):
        key = shared if same_key else uuid.uuid4()
        request = checkout_request(base, product_id, quantity, key)
        barrier.wait(timeout=10)
        try:
            response = loopback.open(request, timeout=20)
        except HTTPError as error:
            response = error
        with response:
            return quantity, response.status, json.load(response)

    item = product(base, product_id)
    before = item["stock"]
    if not same_key:
        label = "Last unit"
        require(before == 1, "The last-unit fixture must have stock=1")
    elif len(set(quantities)) > 1:
        label = "Conflicting quantities"
        # Either cart must still fit after the other wins, so a 409 cannot be a shortage.
        require(before >= 2 * max(quantities), "Insufficient stock to isolate conflicting retries")
    else:
        label = "Same key"
    with ThreadPoolExecutor(max_workers=len(quantities)) as pool:
        results = list(pool.map(buyer, quantities))

    counts = Counter(status for _, status, _ in results)
    require(counts[201] == 1, f"Expected one new order, received {counts}")
    winning_quantity, _, receipt = next(result for result in results if result[1] == 201)
    for quantity, status, body in results:
        if status == 201:
            continue
        expected = 200 if same_key and quantity == winning_quantity else 409
        require(status == expected,
                f"Winner ordered {winning_quantity}, request for {quantity} got {status}, expected {expected}")
        if status == 200:
            require(body == receipt, "Receipts differ")

    lines = receipt["lines"]
    require(len(lines) == 1 and lines[0]["productId"] == product_id and lines[0]["quantity"] == winning_quantity,
            "Receipt does not match the winning request")
    require(receipt["totalCents"] == winning_quantity * item["priceCents"], "Incorrect order total")
    with loopback.open(base + "/api/orders/" + receipt["id"], timeout=5) as response:
        require(json.load(response) == receipt, "Receipt lookup failed")
    after = product(base, product_id)["stock"]
    require(before - after == winning_quantity, f"Expected a deduction of {winning_quantity}, got {before - after}")
    print(label, dict(sorted(counts.items())), f"stock {before} -> {after}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", action="store_true", help="Also test cart controls and receipt recovery in Chrome")
    args = parser.parse_args()
    jars = list((ROOT / "target").glob("gulimall-pro-*.jar"))
    require(len(jars) == 1, "Run ./mvnw clean verify before this script")
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "server.log"
        with path.open("wb") as output, path.open("rb") as log:
            process = subprocess.Popen([
                "java", "-jar", str(jars[0]), "--server.port=0", "--server.address=127.0.0.1",
                "--spring.datasource.url=jdbc:h2:mem:race;LOCK_TIMEOUT=10000",
                # The test discovers its random port from this logger, even under a quiet root level.
                "--logging.level.org.springframework.boot.web.embedded.tomcat.TomcatWebServer=INFO",
                "--logging.pattern.console=%msg%n",
            ], cwd=directory, stdout=output, stderr=subprocess.STDOUT)
            try:
                base = start_server(process, log)
                with loopback.open(base, timeout=5) as page:
                    require(b"store.js" in page.read(), "Missing storefront")
                if args.browser:
                    subprocess.run(["node", str(ROOT / "src/test/browser/storefront.mjs"), base],
                                   check=True, timeout=60)
                run_race(base, 6, [1] * BUYERS, same_key=False)
                run_race(base, 1, [1] * BUYERS, same_key=True)
                run_race(base, 2, [1, 2] * (BUYERS // 2), same_key=True)
                retry_without_receipt(base, 3)
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    main()
