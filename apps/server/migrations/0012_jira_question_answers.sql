-- FAZ 7.1 (E-02, #141, K-150): kullanıcının Jira açık sorularına verdiği yanıtlar.
-- Bir soru (okumanın, ajanın kaydettiği ya da yorum çelişkisi) konuşma + bağlantı + kayıt
-- içinde kimliğiyle tanınır. Yanıt konuşmaya kullanıcı iletisi olarak gider; ileti kimliği
-- burada durur. İstek kimliği, aynı gönderimin yeniden denenmesini ikinci yanıttan ayırır.
CREATE TABLE jira_question_answers (
  conversation_id   TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  connection_id     TEXT NOT NULL,
  issue_key         TEXT NOT NULL,
  question_id       TEXT NOT NULL,
  answer            TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  user_message_id   TEXT NOT NULL,
  answered_at       TEXT NOT NULL,
  PRIMARY KEY (conversation_id, connection_id, issue_key, question_id)
);
