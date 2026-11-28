// "Explain with AI" — the prompt a student copies from a Learn card and pastes
// into any AI chat when the card itself (translation, definitions, examples)
// still hasn't made the word click. The prompt lists everything the student
// already saw so the AI diagnoses the gap instead of repeating it, then quizzes
// them. Uzbek-UI users get answers in Uzbek, everyone else in simple English.
// Same text as the app's lib/explain_prompt.dart — keep in sync.

export interface ExplainWord {
  word: string;
  translation?: string;
  definition?: string;
  definitionUz?: string;
  example1?: string; example1Translation?: string;
  example2?: string; example2Translation?: string;
  example3?: string; example3Translation?: string;
  extraExamples?: string[];
  extraExampleTranslations?: string[];
}

const UZ_LANG = 'Answer in simple, natural Uzbek, the way a good teacher talks to a student. Keep English words and example sentences in English.';
const EN_LANG = 'Answer in simple B1-level English, so the explanation is easier than the word itself.';

function seenBlock(w: ExplainWord): string {
  const lines: string[] = [];
  if (w.translation?.trim()) lines.push(`Translation: ${w.translation.trim()}`);
  if (w.definition?.trim()) lines.push(`Definition: ${w.definition.trim()}`);
  if (w.definitionUz?.trim()) lines.push(`Explanation in my language: ${w.definitionUz.trim()}`);
  const pairs: [string | undefined, string | undefined][] = [
    [w.example1, w.example1Translation],
    [w.example2, w.example2Translation],
    [w.example3, w.example3Translation],
    ...(w.extraExamples ?? []).map((s, i): [string, string | undefined] => [s, w.extraExampleTranslations?.[i]]),
  ];
  const examples = pairs
    .filter(([s]) => s?.trim())
    .map(([s, t], i) => `${i + 1}. ${s!.trim()}${t?.trim() ? ` — ${t.trim()}` : ''}`);
  if (examples.length) lines.push(`Examples:\n${examples.join('\n')}`);
  return lines.join('\n');
}

export function buildExplainPrompt(w: ExplainWord, lang: string): string {
  return `I'm learning the English word/phrase "${w.word}". In my learning app I have already seen this:

${seenBlock(w)}

…and I still don't really get it. Please don't repeat the definition or give me more random examples. Help me find what I'm missing.

${lang === 'uz' ? UZ_LANG : EN_LANG}

1. The core idea: the one picture behind this word, in one or two sentences. What do all my examples have in common?
2. The translation: where the translation fits and where it can mislead me.
3. Similar words: how it differs from 1–2 English words I could confuse it with.
4. Its feel: positive or negative, formal or casual, who says it and where.
5. Its pattern: what usually comes before and after it.
6. My examples: pick 2–3 of the examples above and show what the word is doing in each one.

Keep it short — no long stories. Then ask me 2 quick questions to check I understood, and wait for my answers. If I get one wrong, explain why.`;
}
