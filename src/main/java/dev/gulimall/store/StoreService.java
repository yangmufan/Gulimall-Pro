package dev.gulimall.store;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import static org.springframework.http.HttpStatus.*;

@Service
public class StoreService {
    public record Product(int id, String name, String category, String detail, int priceCents, int stock) {}
    public record Item(int productId, int quantity) {}
    public record Line(int productId, String name, int priceCents, int quantity) {}
    public record Receipt(UUID id, OffsetDateTime createdAt, List<Line> lines, long totalCents) {}

    private final JdbcClient db;

    public StoreService(JdbcTemplate jdbc) {
        db = JdbcClient.create(jdbc);
    }

    public List<Product> products() {
        return db.sql("SELECT * FROM products ORDER BY id").query(Product.class).list();
    }

    // All writers acquire product rows in the same order, even for reversed carts.
    private Map<Integer, Integer> cart(List<Item> items) {
        if (items == null || items.isEmpty() || items.size() > 50) {
            throw new ResponseStatusException(BAD_REQUEST, "购物车需要 1 至 50 种商品");
        }
        var quantities = new TreeMap<Integer, Integer>();
        for (Item item : items) {
            if (item == null || item.productId() < 1 || item.quantity() < 1 || item.quantity() > 99
                    || quantities.put(item.productId(), item.quantity()) != null) {
                throw new ResponseStatusException(BAD_REQUEST, "商品不能重复，数量须为 1 到 99 的整数");
            }
        }
        return quantities;
    }

    @Transactional
    public Receipt checkout(UUID key, List<Item> items) {
        var quantities = cart(items);
        UUID id = UUID.randomUUID();
        // Claim the retry key before touching inventory. A failed checkout releases it on rollback.
        db.sql("INSERT INTO orders(id, checkout_key) VALUES (?, ?)").params(id, key).update();
        quantities.forEach((productId, quantity) -> {
            int changed = db.sql("UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?")
                    .params(quantity, productId, quantity).update();
            if (changed == 0) {
                throw new ResponseStatusException(CONFLICT, "商品 #" + productId + " 不存在或库存不足");
            }
            db.sql("""
                    INSERT INTO order_lines(order_id, product_id, name, price_cents, quantity)
                    SELECT ?, id, name, price_cents, ? FROM products WHERE id = ?
                    """).params(id, quantity, productId).update();
        });
        return receipt(id);
    }

    // Duplicate-key failures must leave the write transaction before reading the winning order.
    public Receipt replay(UUID key, List<Item> items) {
        UUID id = db.sql("SELECT id FROM orders WHERE checkout_key = ?").param(key)
                .query(UUID.class).single();
        var original = receipt(id);
        var requested = cart(items);
        if (requested.size() != original.lines().size() || original.lines().stream()
                .anyMatch(line -> requested.getOrDefault(line.productId(), 0) != line.quantity())) {
            throw new ResponseStatusException(CONFLICT, "此请求编号已用于其他购物车");
        }
        return original;
    }

    public Receipt receipt(UUID id) {
        var time = db.sql("SELECT created_at FROM orders WHERE id = ?").param(id)
                .query(OffsetDateTime.class).optional()
                .orElseThrow(() -> new ResponseStatusException(NOT_FOUND, "订单不存在或演示已重置"));
        var lines = db.sql("""
                SELECT product_id, name, price_cents, quantity
                FROM order_lines WHERE order_id = ? ORDER BY product_id
                """).param(id).query(Line.class).list();
        long total = lines.stream().mapToLong(line -> (long) line.priceCents() * line.quantity()).sum();
        return new Receipt(id, time, lines, total);
    }
}
