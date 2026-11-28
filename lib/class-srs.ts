import { supabase } from './supabase';
import { localDateStr } from './storage';
import { pickByStage } from './srs';
import { selectInChunks, fetchAllPages } from './fetch-in-chunks';
import type { WordCollection } from './types';

const INTERVALS = [1, 3, 7, 14, 30]; // days, same as personal SRS

// At most this many never-reviewed words enter one review session, so a
// freshly-learned batch of 40 doesn't land as one wall. Genuine spaced
// repetitions (last_reviewed set) are never capped. Keep in sync with Flutter's
// _newWordsPerSession.
export const NEW_WORDS_PER_SESSION = 10;

// The student can pick their own per-session cap (0 = no cap) on the review
// page. Stored per device, not synced. Keep in sync with Flutter's
// getClassReviewNewCap.
export const NEW_WORDS_CAP_OPTIONS = [10, 20, 30, 0];
const NEW_WORDS_CAP_KEY = 'lexivo_class_review_new_cap';

export function getClassReviewNewCap(): number {
  try {
    const raw = localStorage.getItem(NEW_WORDS_CAP_KEY);
    const v = Number(raw);
    return raw !== null && NEW_WORDS_CAP_OPTIONS.includes(v) ? v : NEW_WORDS_PER_SESSION;
  } catch { return NEW_WORDS_PER_SESSION; }
}

export function setClassReviewNewCap(cap: number): void {
  try { localStorage.setItem(NEW_WORDS_CAP_KEY, String(cap)); } catch { /* storage blocked — choice just won't persist */ }
}

// Grace period (days overdue) a word gets at each stage before it demotes one
// stage — indexed by stage 0-4. Rule: a week off never costs a stage, and the
// long stages get as much patience as their own interval. Stage 5
// (graduated) is never scheduled again, so it's exempt entirely. Keep in sync
// with Flutter's _unlearnGraceDays.
const UNLEARN_GRACE_DAYS = [7, 7, 7, 14, 30];

export interface ClassSRSEntry {
  id: string;
  user_id: string;
  class_id: string;
  word: string;
  translation: string;
  stage: number; // 0=new … 4=last interval … 5=graduated
  next_due: string; // YYYY-MM-DD
  last_reviewed: string | null;
  created_at: string;
  fail_streak: number;
}

function addDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return localDateStr(d);
}

function todayStr(): string {
  return localDateStr(new Date());
}

function addDaysToDateStr(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + days);
  return localDateStr(d);
}

function daysBetween(fromDateStr: string, toDateStr: string): number {
  const a = new Date(fromDateStr + 'T00:00:00');
  const b = new Date(toDateStr + 'T00:00:00');
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

// Called when a student marks a class word as learned. Inserts the SRS row
// and awards XP atomically server-side via the record_class_word_learned
// RPC (see supabase/migrations), so a tampered client can't split "insert
// the SRS row" and "award XP" into two requests and replay just the XP one
// against an already-learned word. Returns true if the word was newly
// learned (not already in class_srs_states) — same semantics as the old
// ignoreDuplicates upsert's "did this insert happen" check, but decided by
// Postgres instead of asserted by the client. Mirrors Flutter's
// recordClassWordLearned in class_srs_service.dart — keep both in sync.
export async function recordClassWordLearned(
  userId: string,
  classId: string,
  word: string,
  translation: string,
  xp: number,
): Promise<boolean> {
  const { data, error } = await supabase.rpc('record_class_word_learned', {
    p_student_id: userId,
    p_class_id: classId,
    p_word: word,
    p_translation: translation,
    p_next_due: addDays(INTERVALS[0]),
    p_xp: xp,
    p_reason: 'Learn',
  });
  if (error) throw error;
  return data as boolean;
}

// Cascades every overdue, non-graduated word for this student down through
// UNLEARN_GRACE_DAYS one stage at a time, resolving a long absence in a single
// pass rather than needing a check every day the gap grows. A word that falls
// all the way through Stage 0's grace window is NOT deleted (unlike personal
// SRS's checkAndUnlearn) — class words are curriculum, so it's just reset to
// Stage 0 and made due now.
export async function checkAndDemoteClassSRS(
  userId: string,
  classId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('class_srs_states')
    .select('id, stage, next_due')
    .eq('user_id', userId)
    .eq('class_id', classId)
    .lt('stage', 5);
  if (error) console.error('[checkAndDemoteClassSRS]', error);
  const rows = (data ?? []) as { id: string; stage: number; next_due: string }[];
  if (rows.length === 0) return;

  const today = todayStr();
  const toUpdate: { id: string; stage: number; next_due: string }[] = [];

  for (const row of rows) {
    let stage = row.stage;
    let nextDue = row.next_due;
    let changed = false;

    while (stage > 0 && daysBetween(nextDue, today) >= UNLEARN_GRACE_DAYS[stage]) {
      nextDue = addDaysToDateStr(nextDue, UNLEARN_GRACE_DAYS[stage]);
      stage -= 1;
      changed = true;
    }
    if (stage === 0 && daysBetween(nextDue, today) >= UNLEARN_GRACE_DAYS[0]) {
      // Fell through Stage 0's window — keep the word, just make it due now.
      toUpdate.push({ id: row.id, stage: 0, next_due: today });
      continue;
    }
    if (changed) toUpdate.push({ id: row.id, stage, next_due: nextDue });
  }

  await Promise.all(
    toUpdate.map(u => supabase.from('class_srs_states').update({ stage: u.stage, next_due: u.next_due, fail_streak: 0 }).eq('id', u.id)),
  );
}

// Returns the words to review now: every due spaced repetition, plus at most
// newCap never-reviewed words (oldest first; 0 = no cap) so a big fresh batch
// is paced instead of dumped all at once.
export async function getClassDueWords(
  userId: string,
  classId: string,
  newCap: number = NEW_WORDS_PER_SESSION,
): Promise<ClassSRSEntry[]> {
  await checkAndDemoteClassSRS(userId, classId);
  const { data, error } = await supabase
    .from('class_srs_states')
    .select('*')
    .eq('user_id', userId)
    .eq('class_id', classId)
    .lte('next_due', todayStr())
    .lt('stage', 5)
    .order('created_at', { ascending: true });
  if (error) console.error('[getClassDueWords]', error);
  const rows = (data ?? []) as ClassSRSEntry[];
  const review = rows.filter(r => r.last_reviewed !== null);
  const fresh  = rows.filter(r => r.last_reviewed === null);
  return [...review, ...(newCap > 0 ? fresh.slice(0, newCap) : fresh)];
}

// True count of words due right now, ignoring getClassDueWords' per-session
// cap on never-reviewed words. That cap paces one review session so a big
// learn-day doesn't dump as one wall — it's not meant to hide from the
// student (or a due-count badge) how many words are actually waiting, or a
// 31-word learning day looks like it silently lost 21 words instead of
// spreading them over a few more rounds. Mirrors Flutter's
// countDueClassWords in class_srs_service.dart — keep both in sync.
export function countDueClassWords(all: ClassSRSEntry[]): number {
  const today = todayStr();
  return all.filter(e => e.stage < 5 && e.next_due <= today).length;
}

// Returns every SRS entry for the student in this class (all stages).
export async function getClassSRSAll(
  userId: string,
  classId: string,
): Promise<ClassSRSEntry[]> {
  const { data, error } = await supabase
    .from('class_srs_states')
    .select('*')
    .eq('user_id', userId)
    .eq('class_id', classId)
    .order('created_at', { ascending: true });
  if (error) console.error('[getClassSRSAll]', error);
  return (data ?? []) as ClassSRSEntry[];
}

// Called after the student answers a review card.
// knew=true → advance stage; knew=false → drop stage (min 0).
//
// Atomic server-side read-modify-write (advance_class_srs_word RPC) — a
// client-side select-then-update let two near-simultaneous calls (a
// double-tap) both read the same starting stage and silently lose one
// advance. See supabase/migrations/20260820_advance_class_srs_word.sql.
export async function advanceClassSRSWord(
  userId: string,
  classId: string,
  word: string,
  knew: boolean,
): Promise<void> {
  // supabase.rpc resolves (never rejects) on a Postgres error — it comes back
  // in `error`. The review page fires this without awaiting, so an unchecked
  // error here is doubly invisible; that's how a text/date type mismatch in
  // the function body (fixed by migration 20260827) silently broke class SRS
  // advancement in production. Surface it.
  const { error } = await supabase.rpc('advance_class_srs_word', {
    p_user_id: userId,
    p_class_id: classId,
    p_word: word,
    p_knew: knew,
    p_today: todayStr(), // schedule next_due on the device's local date, matching getClassDueWords
  });
  if (error) {
    console.error('[advanceClassSRSWord] failed', { word, knew, error });
    throw error;
  }
}

// One row per graded review card — reveal->grade time for pacing analytics.
// Fire-and-forget; a failed insert must never disrupt the review session.
export async function recordClassReviewEvent(
  userId: string,
  classId: string,
  word: string,
  knew: boolean,
  responseMs: number | null,
): Promise<void> {
  const { error } = await supabase.from('class_review_events').insert({
    user_id: userId, class_id: classId, word, knew, response_ms: responseMs,
  });
  if (error) console.error('[recordClassReviewEvent] failed', error);
}

// Teacher view: all students' SRS states for a class.
export async function getClassSRSForTeacher(
  classId: string,
): Promise<ClassSRSEntry[]> {
  const { data, error } = await supabase
    .from('class_srs_states')
    .select('*')
    .eq('class_id', classId);
  if (error) console.error('[getClassSRSForTeacher]', error);
  return (data ?? []) as ClassSRSEntry[];
}

// ── Starred words ─────────────────────────────────────────────────────────────

export async function getClassStarredWordIds(userId: string, classId: string): Promise<Set<string>> {
  const { data, error } = await supabase
    .from('class_starred_words')
    .select('word')
    .eq('user_id', userId)
    .eq('class_id', classId);
  if (error) console.error('[getClassStarredWordIds]', error);
  return new Set((data ?? []).map((r: { word: string }) => r.word));
}

export async function addClassStarredWord(userId: string, classId: string, word: string): Promise<void> {
  const { error } = await supabase.from('class_starred_words').upsert(
    { user_id: userId, class_id: classId, word },
    { onConflict: 'user_id,class_id,word', ignoreDuplicates: true },
  );
  if (error) throw error;
}

export async function removeClassStarredWord(userId: string, classId: string, word: string): Promise<void> {
  const { error } = await supabase.from('class_starred_words').delete()
    .eq('user_id', userId).eq('class_id', classId).eq('word', word);
  if (error) throw error;
}

// ── Hard words ────────────────────────────────────────────────────────────────

export async function getClassHardWordIds(userId: string, classId: string): Promise<Set<string>> {
  const { data, error } = await supabase
    .from('class_hard_words')
    .select('word')
    .eq('user_id', userId)
    .eq('class_id', classId);
  if (error) console.error('[getClassHardWordIds]', error);
  return new Set((data ?? []).map((r: { word: string }) => r.word));
}

export async function addClassHardWord(userId: string, classId: string, word: string): Promise<void> {
  await supabase.from('class_hard_words').upsert(
    { user_id: userId, class_id: classId, word },
    { onConflict: 'user_id,class_id,word', ignoreDuplicates: true },
  );
}

// A student taking a word off their class Hard list once it's no longer hard
// — it then also drops off the teacher's class Hard words page.
export async function removeClassHardWord(userId: string, classId: string, word: string): Promise<void> {
  const { error } = await supabase.from('class_hard_words').delete()
    .eq('user_id', userId).eq('class_id', classId).eq('word', word);
  if (error) throw error;
}

// ── Raw class word shape returned from Supabase (used by study-mode pages) ───
export interface ClassWordRaw {
  id: string;
  word: string;
  translation: string;
  definition: string | null;
  example1: string | null;
  example1_translation: string | null;
  example2: string | null;
  example2_translation: string | null;
  examples: Array<{ sentence: string; translation: string }> | null;
}

export async function getClassWordsFull(classId: string): Promise<ClassWordRaw[]> {
  const { data, error } = await supabase
    .from('class_words')
    .select('id, word, translation, definition, example1, example1_translation, example2, example2_translation, examples')
    .eq('class_id', classId)
    .order('created_at', { ascending: true });
  if (error) console.error('[getClassWordsFull]', error);
  return (data ?? []) as ClassWordRaw[];
}

export interface ReviewExample { sentence: string; translation: string }

/** Example sentences per word, for the class Review sentence shown after
 *  answering. A class's review words come from three places — its own
 *  class_words, teacher-folder units, and built-in collections (Phrases,
 *  A1…, Advanced) assigned as homework — so each is tried in turn for the
 *  words still missing. `loadCollection` is homework/_shared's
 *  fetchCollectionByName. Mirrors Flutter getClassWordExamples. */
export async function getClassWordExamples(
  classId: string,
  words: string[],
  loadCollection: (name: string) => Promise<WordCollection | null>,
): Promise<Record<string, ReviewExample[]>> {
  const out: Record<string, ReviewExample[]> = {};
  const wanted = new Set(words);
  const add = (word: string, exs: ReviewExample[]) => {
    if (!wanted.has(word) || out[word]?.length) return;
    const clean = exs.filter(e => e?.sentence?.trim());
    if (clean.length) out[word] = clean;
  };
  const missing = () => words.some(w => !out[w]);
  if (!words.length) return out;

  // 1. The class's own words.
  const { data, error } = await selectInChunks<ClassWordRaw>(words, chunk => supabase
    .from('class_words')
    .select('word, example1, example1_translation, example2, example2_translation, examples')
    .eq('class_id', classId)
    .in('word', chunk)
    .order('created_at', { ascending: true }));
  if (error) console.error('[getClassWordExamples]', error);
  for (const r of data) {
    add(r.word, r.examples?.length ? r.examples : [
      { sentence: r.example1 ?? '', translation: r.example1_translation ?? '' },
      { sentence: r.example2 ?? '', translation: r.example2_translation ?? '' },
    ]);
  }
  if (!missing()) return out;

  // 2 + 3. Whatever the class was assigned as homework.
  const { data: hw } = await fetchAllPages<{ unit_id: string | null; collection_name: string | null }>(() => supabase
    .from('class_homework').select('unit_id, collection_name').eq('class_id', classId).order('created_at'));
  const unitIds = [...new Set(hw.map(h => h.unit_id).filter((u): u is string => !!u))];
  if (unitIds.length) {
    const { data: tw } = await selectInChunks<{ word: string; examples: ReviewExample[] | null }>(unitIds, chunk => supabase
      .from('teacher_unit_words').select('word, examples').in('unit_id', chunk).order('created_at'));
    for (const r of tw) add(r.word, r.examples ?? []);
  }
  for (const name of new Set(hw.map(h => h.collection_name).filter((n): n is string => !!n))) {
    if (!missing()) break;
    const col = await loadCollection(name).catch(() => null);
    for (const day of col?.days ?? []) for (const w of day.words) {
      add(w.word, [
        { sentence: w.example1, translation: w.example1Translation ?? '' },
        { sentence: w.example2, translation: w.example2Translation ?? '' },
        { sentence: w.example3, translation: w.example3Translation ?? '' },
        ...(w.extraExamples ?? []).map((s, i) => ({ sentence: s, translation: w.extraExampleTranslations?.[i] ?? '' })),
      ]);
    }
  }
  return out;
}

/** A different sentence at each review stage: stage 0 → example 1, stage 1 →
 *  example 2, … wrapping round when the word has fewer examples. */
export function reviewExampleForStage(exs: ReviewExample[] | undefined, stage: number): ReviewExample | null {
  if (!exs?.length) return null;
  return exs[Math.max(0, stage) % exs.length];
}

// Re-exported from lib/srs.ts rather than duplicated — both surfaces use
// identical wording for these labels.
export { stageLabel } from './srs';

// Deliberately a different palette from lib/srs.ts's personal-SRS
// stageColor (which uses the app's shared ACCENT colors) — class review
// keeps its own fixed palette. Only the duplicated clamp-and-index logic
// (pickByStage) is shared; the color choices themselves are not.
export function stageColor(stage: number): string {
  return pickByStage(stage, ['#9CA3AF', '#F59E0B', '#3B82F6', '#8B5CF6', '#EC4899', '#10B981']);
}
