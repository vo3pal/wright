/**
 * The questions of an ask_user call, read from the call's arguments.
 *
 * Mirrors `parseQuestions` in src/host/questions.ts: the same arguments must
 * give the same questions and options in the same order here, because an
 * answer names an option by its position. `npm test -- questions` checks the
 * two agree. Null where the host would refuse the call.
 */

export const MAX_QUESTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
const MAX_QUESTION_CHARS = 300;
const MAX_OPTION_CHARS = 80;
const MAX_OPTION_DETAIL_CHARS = 200;
const MAX_HEADER_CHARS = 24;
/** The longest answer the user may type. */
export const MAX_ANSWER_CHARS = 2_000;

export interface AskOption { label: string; description?: string }
export interface AskQuestion { question: string; header?: string; options: AskOption[]; multiSelect: boolean }
/** One question with what the user said, as the call's result records it. */
export interface AskedAnswer { question: string; picked: string[]; text?: string }

const clean = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const cut = (value: string, limit: number): string => value.length > limit ? `${value.slice(0, limit - 1).trimEnd()}…` : value;

export function parseQuestions(raw: unknown): AskQuestion[] | null {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  const list: unknown[] = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  if (list.length === 0 || list.length > MAX_QUESTIONS) return null;
  const questions: AskQuestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    const question = clean(entry.question);
    if (!question || question.length > MAX_QUESTION_CHARS || !Array.isArray(entry.options)) return null;
    const options: AskOption[] = [];
    for (const option of entry.options as unknown[]) {
      const record = option && typeof option === "object" && !Array.isArray(option) ? option as Record<string, unknown> : undefined;
      const label = clean(record ? record.label : option);
      if (!label || label.length > MAX_OPTION_CHARS) return null;
      if (options.some((existing) => existing.label.toLowerCase() === label.toLowerCase())) return null;
      const description = record ? cut(clean(record.description), MAX_OPTION_DETAIL_CHARS) : "";
      options.push(description ? { label, description } : { label });
    }
    if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) return null;
    const header = cut(clean(entry.header), MAX_HEADER_CHARS);
    questions.push({ question, ...(header ? { header } : {}), options, multiSelect: entry.multiSelect === true });
  }
  return questions;
}

/** What the call's result says the user answered, read tolerantly: a saved chat may hold an older shape. */
export function parseAskedAnswers(data: unknown): { skipped: boolean; answers: AskedAnswer[] } {
  const record = data && typeof data === "object" ? data as { skipped?: unknown; answers?: unknown } : {};
  const answers = Array.isArray(record.answers)
    ? record.answers.flatMap((answer): AskedAnswer[] => {
        if (!answer || typeof answer !== "object") return [];
        const entry = answer as { question?: unknown; picked?: unknown; text?: unknown };
        const picked = Array.isArray(entry.picked) ? entry.picked.filter((label): label is string => typeof label === "string") : [];
        const text = typeof entry.text === "string" ? entry.text : "";
        return [{ question: typeof entry.question === "string" ? entry.question : "", picked, ...(text ? { text } : {}) }];
      })
    : [];
  return { skipped: record.skipped === true || answers.every((answer) => answer.picked.length === 0 && !answer.text), answers };
}
