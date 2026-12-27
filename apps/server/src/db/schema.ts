/** Kysely table types. Mirrors `migrations/*.sql`; keep both in sync. */

export interface AppMetadataTable {
  key: string;
  value: string;
}

export interface PreferencesTable {
  scope: string;
  key: string;
  value_json: string;
  updated_at: string;
}

export interface ComposerDraftsTable {
  id: string;
  text: string;
  updated_at: string;
}

export interface EventsTable {
  sequence: number;
  id: string;
  type: string;
  session_id: string | null;
  timestamp: string;
  event_json: string;
  test_run_id: string | null;
  agent_run_id: string | null;
}

export interface QuestionAnswersTable {
  question_id: string;
  client_request_id: string;
  fingerprint: string;
  user_message_id: string;
  assistant_message_id: string | null;
  created_at: string;
}

export interface ConversationsTable {
  agent_id: string | null;
  id: string;
  title: string;
  title_source: string;
  provider_kind: string;
  model: string | null;
  active_message_id: string | null;
  provider_session_id: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface MessagesTable {
  agent_id: string | null;
  agent_run_id: string | null;
  id: string;
  conversation_id: string;
  ordinal: number;
  role: string;
  status: string;
  parts_json: string;
  reply_to: string | null;
  model: string | null;
  error_json: string | null;
  stop_reason: string | null;
  usage_json: string | null;
  provider_message_id: string | null;
  session_mode: string | null;
  superseded_at: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface ClientRequestsTable {
  client_request_id: string;
  conversation_id: string;
  user_message_id: string;
  assistant_message_id: string;
  created_at: string;
}

export interface ProviderStateTable {
  kind: string;
  last_connected_at: string | null;
  updated_at: string;
}

export interface Database {
  events: EventsTable;
  conversations: ConversationsTable;
  messages: MessagesTable;
  client_requests: ClientRequestsTable;
  question_answers: QuestionAnswersTable;
  provider_state: ProviderStateTable;
  app_metadata: AppMetadataTable;
  preferences: PreferencesTable;
  composer_drafts: ComposerDraftsTable;
}
