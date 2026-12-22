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
        match = re.search(rb"Tomcat started on port (\d+)", log.read())
        if match:
            return "http://127.0.0.1:" + match[1].decode()
        time.sleep(0.1)
    log.seek(0)
    raise RuntimeError(log.read().decode(errors="replace")[-3000:])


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


def run_race(base, product_id, same_key):
    barrier = threading.Barrier(BUYERS)
    shared = uuid.uuid4()

    def buyer(_):
        key = shared if same_key else uuid.uuid4()
        request = checkout_request(base, product_id, 1, key)
        barrier.wait(timeout=10)
        try:
            response = loopback.open(request, timeout=20)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    before = product(base, product_id)["stock"]
    if not same_key:
        require(before == 1, "The last-unit fixture must have stock=1")
    with ThreadPoolExecutor(max_workers=BUYERS) as pool:
        results = list(pool.map(buyer, range(BUYERS)))
    counts = Counter(status for status, _ in results)
    expected = {201: 1, (200 if same_key else 409): BUYERS - 1}
    require(counts == expected, f"Expected {expected}, received {counts}")
    orders = [body for status, body in results if status != 409]
    require(all(body == orders[0] for body in orders), "Receipts differ")
    with loopback.open(base + "/api/orders/" + orders[0]["id"], timeout=5) as response:
        require(json.load(response) == orders[0], "Receipt lookup failed")
    after = product(base, product_id)["stock"]
    require(before - after == 1, f"Expected one deduction, got {before - after}")
    print("Same key" if same_key else "Last unit", dict(sorted(counts.items())), f"stock {before} -> {after}")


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
            ], cwd=directory, stdout=output, stderr=subprocess.STDOUT)
            try:
                base = start_server(process, log)
                with loopback.open(base, timeout=5) as page:
                    require(b"store.js" in page.read(), "Missing storefront")
                if args.browser:
                    subprocess.run(["node", str(ROOT / "src/test/browser/storefront.mjs"), base],
                                   check=True, timeout=60)
                run_race(base, 6, same_key=False)
                run_race(base, 1, same_key=True)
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
