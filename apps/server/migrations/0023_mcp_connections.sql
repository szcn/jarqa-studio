-- FAZ 9 B (K-332): external MCP connections (`sqlreader` and any other MCP server). The row holds
-- the connection's definition as JSON (`SaveMcpConnectionRequest`): command, args, url, the
-- NON-secret env and headers, the NAMES of its secrets (`secretEnv`), scope and tool filter.
-- Secret values never enter this table: they live in the OS keychain (K-320's mechanism).
-- `origin`: 'api' (UI/API) or 'file' (STUDIO_MCP_CONNECTIONS_FILE, upserted by name at startup).
CREATE TABLE mcp_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  definition_json TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('api', 'file')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
