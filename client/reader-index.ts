import { checkHistoryPage, HistoryChanged, READER_LIMIT, READER_PAGES, type ReaderQuestion } from "../shared/history.ts";
import { questionPreview } from "../shared/reader-question.ts";
import type { HistorySource, ReaderPosition, ReaderRow } from "./resume-history.ts";

type Block = { position: ReaderPosition; rows: ReaderRow[]; hasPrevious: boolean };
export type QuestionIndex = { items: ReaderQuestion[]; cursor?: { epoch: string; seq: number } };

// Distant jumps can leave a gap between cached blocks. Start at the first
// unknown boundary and merge by sequence, never assume four adjacent hits.
export function questionIndex(current: Block, recent: Block[]): QuestionIndex {
  let latest = current.position;
  while (latest.next) latest = latest.next;
  const cached = new Map<number, Block>();
  for (const block of [...recent, current]) if (block.position.epoch === latest.epoch) cached.set(block.position.seq, block);
  const items = [...cached.values()].sort((a, b) => b.position.seq - a.position.seq).map(({ rows: [prompt] }) =>
    questionPreview(prompt.seq, prompt.timestamp, prompt.text, prompt.images?.length));
  let seq = latest.until;
  for (const { seq: at } of items) {
    const block = cached.get(at)!;
    if (block.position.until !== seq) break;
    if (!block.hasPrevious) return { items };
    seq = at;
  }
  return { items, cursor: { epoch: latest.epoch, seq } };
}

export async function moreQuestions(timeline: HistorySource, agent: string, index: QuestionIndex): Promise<QuestionIndex> {
  const { cursor } = index;
  if (!cursor) return index;
  const page = await timeline.refetch({ direction: "before", cursor, limit: READER_LIMIT, readerPages: READER_PAGES,
    questions: true, projection: "projected" });
  checkHistoryPage(page, agent, cursor);
  if (page.hasOlder && !page.startCursor) throw new HistoryChanged("Missing index cursor");
  const items = new Map(index.items.map(q => [q.seq, q]));
  // During a rolling upgrade the peer may still send an ordinary history page.
  const prompts = page.questions ?? page.entries.flatMap(({ item, seqEnd, timestamp }) => item.type === "user_message"
    ? [questionPreview(seqEnd, timestamp, item.text ?? "", item.images?.length)] : []);
  for (const q of prompts) if (q.seq < cursor.seq) items.set(q.seq, q);
  return { items: [...items.values()].sort((a, b) => b.seq - a.seq), cursor: page.hasOlder ? page.startCursor! : undefined };
}

// The panel creates one of these per snapshot. Only compact question
// previews survive closing the sheet, never another copy of the replies.
export function questionPages(source: () => HistorySource, agent: string) {
  let saved: QuestionIndex | undefined;
  let loading: Promise<QuestionIndex> | undefined;
  return {
    current(block: Block, recent: Block[]) {
      const now = questionIndex(block, recent);
      if (!saved) return now;
      const items = new Map(saved.items.map(item => [item.seq, item]));
      for (const q of now.items) items.set(q.seq, q);
      const cursor = saved.cursor && now.cursor && (saved.cursor.seq < now.cursor.seq ? saved.cursor : now.cursor);
      return { items: [...items.values()].sort((a, b) => b.seq - a.seq), cursor };
    },
    load(page: QuestionIndex) {
      return loading ??= moreQuestions(source(), agent, page).then(result => {
        // Keep at most four full pages between visits. A longer list
        // remains available for as long as the sheet is open.
        if (result.items.length <= 100) saved = result;
        return result;
      }).finally(() => { loading = undefined; });
    },
  };
}
