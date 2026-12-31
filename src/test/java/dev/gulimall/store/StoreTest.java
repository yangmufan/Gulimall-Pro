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
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.jdbc.Sql;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.tuple;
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

    private record Attempt(UUID key, String items) {}

    @Test
    void onlyOneBuyerGetsLastUnit() throws Exception {
        var responses = raceForLastUnit(new Attempt(UUID.randomUUID(), LAST), new Attempt(UUID.randomUUID(), LAST));
        assertThat(responses).extracting(MockHttpServletResponse::getStatus).containsExactlyInAnyOrder(201, 409);
    }

    @Test
    void simultaneousRetriesProduceOneReceipt() throws Exception {
        var attempt = new Attempt(UUID.randomUUID(), LAST);
        var responses = raceForLastUnit(attempt, attempt);
        assertThat(responses).extracting(MockHttpServletResponse::getStatus).containsExactlyInAnyOrder(201, 200);
        assertThat(json.readTree(responses.get(0).getContentAsByteArray()))
                .isEqualTo(json.readTree(responses.get(1).getContentAsByteArray()));
    }

    @Test
    void competingReversedCartsRollBackTheEntireLosingOrder() throws Exception {
        // Product 1 has enough stock for both buyers. Only product 6 can cause a conflict.
        var first = new Attempt(UUID.randomUUID(),
                "[{\"productId\":1,\"quantity\":1},{\"productId\":6,\"quantity\":1}]");
        var second = new Attempt(UUID.randomUUID(),
                "[{\"productId\":6,\"quantity\":1},{\"productId\":1,\"quantity\":2}]");
        var responses = raceForLastUnit(first, second);
        assertThat(responses).extracting(MockHttpServletResponse::getStatus).containsExactlyInAnyOrder(201, 409);

        boolean firstWon = responses.get(0).getStatus() == 201;
        int sold = firstWon ? 1 : 2;
        var created = responses.get(firstWon ? 0 : 1);
        var receipt = json.readValue(created.getContentAsByteArray(), StoreService.Receipt.class);
        assertThat(receipt.lines()).extracting(StoreService.Line::productId, StoreService.Line::quantity)
                .containsExactlyInAnyOrder(tuple(1, sold), tuple(6, 1));
        assertThat(receipt.totalCents()).isEqualTo(8800L * sold + 5900L);
        assertThat(stock(1)).isEqualTo(12 - sold);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM order_lines", Integer.class)).isEqualTo(2);

        // The losing buyer can remove the sold-out product and reuse the rolled-back key.
        UUID released = firstWon ? second.key() : first.key();
        int remainingQuantity = firstWon ? 2 : 1;
        order(released, "[{\"productId\":1,\"quantity\":%d}]".formatted(remainingQuantity))
                .andExpect(status().isCreated());
        assertThat(stock(1)).isEqualTo(9);
        assertThat(stock(6)).isZero();
    }

    private List<MockHttpServletResponse> raceForLastUnit(Attempt first, Attempt second) throws Exception {
        var gate = new CyclicBarrier(2);
        var pool = Executors.newFixedThreadPool(2);
        try {
            var futures = List.of(first, second).stream().map(attempt -> pool.submit(() -> {
                gate.await(5, TimeUnit.SECONDS);
                return order(attempt.key(), attempt.items()).andReturn().getResponse();
            })).toList();
            var a = futures.get(0).get(15, TimeUnit.SECONDS);
            var b = futures.get(1).get(15, TimeUnit.SECONDS);
            assertThat(stock(6)).isZero();
            assertThat(db.queryForObject("SELECT COUNT(*) FROM orders", Integer.class)).isOne();
            return List.of(a, b);
        } finally {
            pool.shutdownNow();
        }
    }
}
