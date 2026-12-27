-- FAZ 8 (K-316): an environment's network proxy. EnvironmentProxy as JSON
-- ({kind: 'socks5', host: loopback, port}); null = direct connection. Only adds a nullable column.
ALTER TABLE environments ADD COLUMN proxy_json TEXT;
