package dev.gulimall.store;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.jdbc.Sql;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.http.MediaType.APPLICATION_JSON;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest
@AutoConfigureMockMvc
@Sql(statements = {"DELETE FROM order_lines", "DELETE FROM orders", "DELETE FROM products"})
@Sql("/data.sql")
class StoreTest {
    static final String LAST = "[{\"productId\":6,\"quantity\":1}]";
    static final String TWO = "[{\"productId\":1,\"quantity\":2},{\"productId\":5,\"quantity\":1}]";
    @Autowired MockMvc http;
    @Autowired JdbcTemplate db;
    @Autowired ObjectMapper json;

    ResultActions order(UUID key, String items) throws Exception {
        return http.perform(post("/api/orders").header("Idempotency-Key", key)
                .contentType(APPLICATION_JSON).content("{\"items\":" + items + "}"));
    }

    int stock(int id) {
        return db.queryForObject("SELECT stock FROM products WHERE id = ?", Integer.class, id);
    }

    @Test
    void calculatesFromCatalogAndKeepsHistoricalPrices() throws Exception {
        http.perform(get("/api/products")).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].stock").value(12));
        var result = order(UUID.randomUUID(), TWO).andExpect(status().isCreated())
                .andExpect(jsonPath("$.totalCents").value(21550)).andReturn().getResponse();
        db.update("UPDATE products SET price_cents = 1 WHERE id = 1");
        http.perform(get(result.getHeader("Location"))).andExpect(status().isOk())
                .andExpect(jsonPath("$.totalCents").value(21550));
        assertThat(stock(1)).isEqualTo(10);
        assertThat(stock(5)).isEqualTo(8);
    }

    @Test
    void partialFailureRestoresInventoryAndReleasesKey() throws Exception {
        UUID key = UUID.randomUUID();
        order(key, "[{\"productId\":1,\"quantity\":2},{\"productId\":6,\"quantity\":2}]")
                .andExpect(status().isConflict());
        assertThat(stock(1)).isEqualTo(12);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM orders", Integer.class)).isZero();
        order(key, TWO).andExpect(status().isCreated());
    }

    @Test
    void retriesIgnoreLineOrderButRejectChanges() throws Exception {
        UUID key = UUID.randomUUID();
        var original = order(key, TWO).andReturn().getResponse();
        order(key, "[{\"productId\":5,\"quantity\":1},{\"productId\":1,\"quantity\":2}]")
                .andExpect(status().isOk()).andExpect(content().bytes(original.getContentAsByteArray()));
        order(key, LAST).andExpect(status().isConflict());
        assertThat(stock(1)).isEqualTo(10);
        assertThat(stock(6)).isEqualTo(1);
    }

    @ParameterizedTest
    @ValueSource(strings = {"null", "[]", "[null]", "[{}]", "[{\"productId\":1,\"quantity\":-1}]",
            "[{\"productId\":1,\"quantity\":1.5}]", "[{\"productId\":1,\"quantity\":100}]",
            "[{\"productId\":1,\"quantity\":1,\"priceCents\":1}]",
            "[{\"productId\":1,\"quantity\":1},{\"productId\":1,\"quantity\":1}]"})
    void invalidCartCannotChangeStock(String items) throws Exception {
        order(UUID.randomUUID(), items).andExpect(status().isBadRequest());
        assertThat(stock(1)).isEqualTo(12);
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "{\"items\":" + LAST + "} {\"items\":" + TWO + "}",
            "{\"items\":" + LAST + ",\"items\":" + TWO + "}",
            "{\"items\":[{\"productId\":1,\"quantity\":1,\"quantity\":2}]}"
    })
    void ambiguousJsonCannotCreateAnOrderOrConsumeItsKey(String body) throws Exception {
        UUID key = UUID.randomUUID();
        http.perform(post("/api/orders").header("Idempotency-Key", key)
                        .contentType(APPLICATION_JSON).content(body))
                .andExpect(status().isBadRequest());
        assertThat(db.queryForObject("SELECT COUNT(*) FROM orders", Integer.class)).isZero();
        assertThat(stock(1)).isEqualTo(12);
        assertThat(stock(5)).isEqualTo(9);
        assertThat(stock(6)).isEqualTo(1);
        order(key, LAST).andExpect(status().isCreated());
    }

    @Test
    void rejectsMultipleRequestKeysBeforeReservingStock() throws Exception {
        UUID first = UUID.randomUUID();
        UUID second = UUID.randomUUID();
        http.perform(post("/api/orders").header("Idempotency-Key", first.toString(), second.toString())
                        .contentType(APPLICATION_JSON).content("{\"items\":" + LAST + "}"))
                .andExpect(status().isBadRequest());
        assertThat(stock(6)).isOne();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM orders", Integer.class)).isZero();
        order(first, LAST).andExpect(status().isCreated());
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "   ", "invalid",
            "00000000-0000-0000-0000-000000000001,00000000-0000-0000-0000-000000000002"})
    void rejectsEmptyMalformedOrCombinedRequestKeys(String header) throws Exception {
        http.perform(post("/api/orders").header("Idempotency-Key", header)
                        .contentType(APPLICATION_JSON).content("{\"items\":" + LAST + "}"))
                .andExpect(status().isBadRequest());
        assertThat(stock(6)).isOne();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM orders", Integer.class)).isZero();
    }

    @Test
    void requiresKeyAndHandlesMissingResources() throws Exception {
        http.perform(post("/api/orders").contentType(APPLICATION_JSON).content("{\"items\":" + LAST + "}"))
                .andExpect(status().isBadRequest());
        http.perform(get("/api/orders/" + UUID.randomUUID())).andExpect(status().isNotFound());
        order(UUID.randomUUID(), "[{\"productId\":999,\"quantity\":1}]").andExpect(status().isConflict());
    }

    @Test
    void onlyOneBuyerGetsLastUnit() throws Exception {
        assertThat(race(UUID.randomUUID(), UUID.randomUUID())).containsExactlyInAnyOrder(201, 409);
    }

    @Test
    void simultaneousRetriesProduceOneReceipt() throws Exception {
        UUID key = UUID.randomUUID();
        assertThat(race(key, key)).containsExactlyInAnyOrder(201, 200);
    }

    List<Integer> race(UUID first, UUID second) throws Exception {
        var gate = new CyclicBarrier(2);
        var pool = Executors.newFixedThreadPool(2);
        try {
            var futures = List.of(first, second).stream().map(key -> pool.submit(() -> {
                gate.await(5, TimeUnit.SECONDS);
                return order(key, LAST).andReturn().getResponse();
            })).toList();
            var a = futures.get(0).get(15, TimeUnit.SECONDS);
            var b = futures.get(1).get(15, TimeUnit.SECONDS);
            assertThat(stock(6)).isZero();
            assertThat(db.queryForObject("SELECT COUNT(*) FROM orders", Integer.class)).isOne();
            if (first.equals(second)) {
                assertThat(json.readTree(a.getContentAsByteArray())).isEqualTo(json.readTree(b.getContentAsByteArray()));
            }
            return List.of(a.getStatus(), b.getStatus());
        } finally {
            pool.shutdownNow();
        }
    }
}
