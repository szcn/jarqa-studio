-- FAZ 8 S11 (K-321): an environment's identity-provider origins. JSON array of origins
-- (each also the base address or an extra origin); a login form or token request (POST) to them
-- is allowed even where the environment does not allow writes. null = none. Only adds a column.
ALTER TABLE environments ADD COLUMN auth_origins_json TEXT;
