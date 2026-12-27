-- How the provider-side context of an answer was obtained: 'new', 'native' (the provider's own
-- session continued) or 'reconstructed' (rebuilt from Studio's stored history).
ALTER TABLE messages ADD COLUMN session_mode TEXT;
