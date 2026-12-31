/**
 * K-330b (skill mode, `STUDIO_GUARDS=off`): a conversation message that asks to RUN a named
 * skill ("KLM-7222 işini qa-test-akisi skill'iyle test et") goes straight to an executor, the
 * way the same sentence starts a skill in Claude: the user's text verbatim, that skill in the
 * workspace, no orchestrator turn, no questions, no rewritten task.
 */

/** Words that ask to run something ("test et", "çalıştır", "koş", "uygula", "kullan…"). */
const RUN_INTENT =
  /(^|[^\p{L}])(test\s+et|testini\s+yap|test\s+yap|çalıştır|koş|yürüt|uygula|kullan|qa\s+yap|run|execute)/iu;

/** Words that ask to work ON the skill instead (edit, write, review, show, delete it). */
const EDIT_INTENT =
  /(^|[^\p{L}])(güncelle|düzenle|oluştur|yeniden\s+yaz|değiştir|incele|gözden\s+geçir|göster|açıkla|sil|kaydet|taslak)/iu;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The skill a message asks to run, or null. The name must stand as a word, followed by the word
 * "skill" (`X skill'iyle`, `X skill ile`, `X skill'ini kullanarak`) or preceded by it
 * (`skill: X`), and the message must ask to run, not to edit. The longest matching name wins.
 */
export function namedSkill(text: string, names: readonly string[]): string | null {
  if (!RUN_INTENT.test(text) || EDIT_INTENT.test(text)) return null;
  const found = [...names]
    .filter((name) => name.length >= 3)
    .sort((a, b) => b.length - a.length)
    .find((name) => {
      const n = escape(name);
      return (
        new RegExp(`(^|[^\\p{L}\\p{N}_-])${n}[\\s'’"\`]*(skill|beceri)`, 'iu').test(text) ||
        new RegExp(`(skill|beceri)\\S*[\\s:'’"\`]+${n}($|[^\\p{L}\\p{N}_-])`, 'iu').test(text)
      );
    });
  return found ?? null;
}
