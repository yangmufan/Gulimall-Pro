CREATE TABLE products (
    id INT PRIMARY KEY,
    name VARCHAR(80) NOT NULL,
    category VARCHAR(40) NOT NULL,
    detail VARCHAR(120) NOT NULL,
    price_cents INT NOT NULL CHECK (price_cents > 0),
    stock INT NOT NULL CHECK (stock >= 0)
);

CREATE TABLE orders (
    id UUID PRIMARY KEY,
    checkout_key UUID UNIQUE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE order_lines (
    order_id UUID REFERENCES orders(id),
    product_id INT REFERENCES products(id),
    name VARCHAR(80) NOT NULL,
    price_cents INT NOT NULL CHECK (price_cents > 0),
    quantity INT NOT NULL CHECK (quantity BETWEEN 1 AND 99),
    PRIMARY KEY (order_id, product_id)
);
