package dev.gulimall.store;

import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import dev.gulimall.store.StoreService.Item;
import dev.gulimall.store.StoreService.Product;
import dev.gulimall.store.StoreService.Receipt;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api")
public class StoreController {
    public record Checkout(List<Item> items) {}
    private final StoreService store;

    public StoreController(StoreService store) {
        this.store = store;
    }

    @GetMapping("/products")
    public List<Product> products() {
        return store.products();
    }

    @PostMapping("/orders")
    public ResponseEntity<Receipt> checkout(@RequestHeader("Idempotency-Key") List<UUID> keys,
                                            @RequestBody Checkout body) {
        if (keys.size() != 1 || keys.get(0) == null) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请只提供一个有效的订单请求编号");
        }
        UUID key = keys.get(0);
        try {
            Receipt receipt = store.checkout(key, body.items());
            return ResponseEntity.created(URI.create("/api/orders/" + receipt.id())).body(receipt);
        } catch (DuplicateKeyException duplicate) {
            return ResponseEntity.ok(store.replay(key, body.items()));
        }
    }

    @GetMapping("/orders/{id}")
    public Receipt receipt(@PathVariable UUID id) {
        return store.receipt(id);
    }

    @ExceptionHandler(ResponseStatusException.class)
    ResponseEntity<Map<String, String>> error(ResponseStatusException error) {
        return ResponseEntity.status(error.getStatusCode()).body(Map.of("message", error.getReason()));
    }
}
