import { utf8Data } from "./scripting-data";
import { isPlainObject, positiveFiniteTime as validTime } from "./value-guards";

/**
 * 每行一份的持久化台账（用户 2026-10-03 逐条决定，docs/EXPRESS_OPTIMIZATION_REVIEW_20261003.md 第四节）：
 * - 优化 1「这轮就统一」：签收后的一次性放行合成每行一份「签收后台账」，按完成时间 T 分代（T 变了就是新的一代）。iOS 的
 *   一次性放行只有京东签收缺口那一次京粉页（shipment-policy jingDongSignedHistoryGap），「拿到回答就算用掉」：有回答但没
 *   轨迹、只抓到部分包也算；网络失败、超时、风控、冷却跳过不算。三态冻结的「放行先用掉」（signedTripleReached）读这里。
 * - Alignment attempts share this ledger; the 2026-10-08 revision completes only on newer node/status evidence.
 *   Legacy `pipi_deliveries_status_alignment_v1` keys migrate as an unfinished first attempt.
 * - 优化 3「四端都持久化、不因暂时消失删除」：台账只在行真正删除（上一次存盘有这一行、这一次没有）或运单号被承运商重用、
 *   新件接管这一行时清掉（storage saveStateAndPrune 调 pruneRowLedgerForState）；行暂时隐藏、冻结、某轮没报都不清。从没
 *   落过盘的行（比如列表这一轮先识别承运商、后落库的新件）记下的条目保留 24 小时等它落库，过期仍没有这一行才清。
 * - 优化 5 续（用户 2026-10-03「第一次识别时记下锚点，之后不变」）：这一行第一次向 /api/express/classify 发锚点时，按当时
 *   的历史算出 parcelAnchorAtMs 记在这里，之后一律发记下的这个，历史变多变少都不漂；真实删除清掉，运单号被新件接管时从头
 *   再记；还没有行的手动加件照旧不发。
 *
 * 实现口径（跨宿主共享存储约定）：按行 id 的哈希存，不存运单号、订单号；存在 App Group 共享存储里，App、小组件与
 * App Intent 宿主读到的是同一份（签收三态冻结在后台宿主里也要读放行用没用掉）。Signed releases and classification keep
 * their existing best-effort storage behavior. Alignment must reserve its bounded attempt successfully before asking.
 */

const LEDGER_KEY = "pipi_deliveries_row_ledger_v1";
/** The status alignment's own record before it moved into this ledger (2026-10-03); read once, never written again. */
const LEGACY_ALIGNMENT_KEY = "pipi_deliveries_status_alignment_v1";

/** The one-time releases of a signed generation (iOS has one: the JD signed-history union page). */
export type SignedRelease = "jingDongUnionGap";

export type SignedGeneration = Readonly<{
  /** The completion time T the generation belongs to. */
  completedAtMs: number;
  /** When the JD union page answered for this generation (the release is then used). */
  jingDongUnionGapAtMs?: number;
}>;

export type RowLedgerEntry = Readonly<{
  /** Serialized attempt state for the latest S/H/D group, or its legacy three-time key. */
  alignment?: string;
  signed?: SignedGeneration;
  /** The parcelAnchorAtMs this row first sent with the paid carrier classification (优化 5 续). */
  classifyAnchorAtMs?: number;
  signingHold?: SigningHoldProgress;
  /**
   * 4039 review (2026-12-08), C1: this row posted its signing card (the status clock it showed then is kept for the
   * log only). While the row stays signed, a signing card that another row's takeover moves here is retired with a log
   * line, not posted again (storage's withAbsorbedSigningsReleased); a save that finds the row not signed clears it.
   */
  signingPosted?: SigningPosted;
  /** When this entry was last written (an entry of a row never saved expires on it). */
  updatedAtMs?: number;
}>;

export type RowLedger = Record<string, RowLedgerEntry>;

/** The row's last posted signing card (RowLedgerEntry.signingPosted). */
export type SigningPosted = Readonly<{ statusAtMs: number; postedAtMs: number }>;

/**
 * 4039 (the 3-refresh fallback, owner 2026-12-08, `四端一起改`, and the background 3-round fallback, owner 2026-12-08,
 * `后台按 3 轮兜底`; the Bot's `unsent_sweeps` and `completed_refreshes`): the fallback progress of the row's held
 * signing of one signing episode (`episode`, signingEpisode: its baseline and the time its hold was created; 4039
 * review (2026-12-08): a re-signing never inherits used counters). Cleared when that card is released or retired.
 * - `rounds`: rounds that had it waiting and sent no forced request for the row (foreground alignment passes, widget
 *   and App Intent drains), at most one per row interval after `lastAtMs`.
 * - `refreshes`: forced refreshes that dispatched a request, finished, and started after the hold was created (the
 *   refresh that delivered the signing started before it). `lastRefreshAtMs` is the start of the last one counted, so
 *   one attempt counts once.
 */
export type SigningHoldProgress = Readonly<{
  episode: string;
  rounds: number;
  lastAtMs?: number;
  refreshes: number;
  lastRefreshAtMs?: number;
}>;

/** One alignment group's progress: its key (S|H|D, plus `|clock:<status>` for a 4039 R1 group) and its attempts. */
export type AlignmentGroupRecord = Readonly<{
  times: string;
  attempts: number;
  lastAttemptAtMs: number;
  complete: boolean;
  finished: boolean;
  completionStatus?: string;
  completionHeadline?: string;
}>;

export type AlignmentAttempt = AlignmentGroupRecord & Readonly<{
  /**
   * 4039 review (2026-12-08), keeping the owner's `不增加任何后台网络请求` (2026-12-08, `后台按 3 轮兜底`): the other
   * groups of the same S|H|D, each kept with its own progress while another one owns the slot. The plain group (HEAD's
   * key) is the row's total for its S|H|D. Every write of an R1 group is also written to it (alignmentRecordWith) and a
   * finished R1 attempt finishes it too, so background request decisions, which read the plain group, see every
   * foreground attempt of the same times exactly as HEAD's single group did. Each R1 group (one per status that changed
   * at those times) keeps its own count for its three foreground attempts, so a status that flips back does not regain
   * attempts. At most one group per key, so at most the plain group and one per distinct status.
   */
  groups?: readonly AlignmentGroupRecord[];
}>;

/** More groups than statuses at one S|H|D only come from a damaged record. */
const MAX_ALIGNMENT_GROUPS = 24;

function parseGroupRecord(parsed: unknown): AlignmentGroupRecord | null {
  if (!isPlainObject(parsed) || typeof parsed.times !== "string" || !Number.isInteger(parsed.attempts) ||
      (parsed.attempts as number) < 0 || !Number.isFinite(parsed.lastAttemptAtMs)) return null;
  return { times: parsed.times, attempts: parsed.attempts as number, lastAttemptAtMs: parsed.lastAttemptAtMs as number,
    complete: parsed.complete === true, finished: parsed.finished === true,
    ...(typeof parsed.completionStatus === "string" ? { completionStatus: parsed.completionStatus } : {}),
    ...(typeof parsed.completionHeadline === "string" ? { completionHeadline: parsed.completionHeadline } : {}) };
}

/** The S|H|D part of a group key, without the 4039 `|clock:<status>` suffix. */
export function alignmentGroupBase(times: string): string {
  return times.replace(/\|clock:[^|]*$/, "");
}

/** Old start-only records prove an attempt, never that it returned newer evidence. */
export function parseAlignmentAttempt(value: string | undefined): AlignmentAttempt | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    const record = parseGroupRecord(parsed);
    if (record) {
      const base = alignmentGroupBase(record.times);
      const seen = new Set([record.times]);
      const groups: AlignmentGroupRecord[] = [];
      for (const item of Array.isArray(parsed.groups) ? parsed.groups : []) {
        const group = parseGroupRecord(item);
        if (!group || seen.has(group.times) || alignmentGroupBase(group.times) !== base ||
            groups.length >= MAX_ALIGNMENT_GROUPS) continue;
        seen.add(group.times);
        groups.push(group);
      }
      return groups.length ? { ...record, groups } : record;
    }
  } catch { /* legacy three-time key */ }
  return { times: value, attempts: 1, lastAttemptAtMs: 0, complete: false, finished: false };
}

/** Every group in the row's record (4039): the one that owns the slot first, then the others of its S|H|D. */
function recordGroups(record: AlignmentAttempt | null | undefined): AlignmentGroupRecord[] {
  if (!record) return [];
  const { groups, ...own } = record;
  return [own, ...(groups || [])];
}

/** The progress of group `times` in the row's record: the record itself or another group of its S|H|D, else none. */
export function alignmentGroupRecord(record: AlignmentAttempt | null | undefined,
  times: string): AlignmentGroupRecord | null {
  return recordGroups(record).find(group => group.times === times) ?? null;
}

/**
 * The record a write of group `times` leaves over `old` (4039 review (2026-12-08)). `write` builds a group's new progress from that group's
 * previous progress (null for none). The written group owns the slot; the other groups of its S|H|D stay with their own
 * progress, and a record of other times is replaced, as on HEAD.
 * - An R1 group's write (`|clock:<status>`) is also applied to the plain group of its S|H|D, which
 *   holds the row's total for those times: foreground and background share one budget per S|H|D, as on HEAD.
 * - A plain group's write leaves the R1 groups as they are.
 * - Every R1 group of those times keeps its progress (one per status), so a status that comes back at the same times
 *   finds the attempts it already used.
 */
export function alignmentRecordWith(old: AlignmentAttempt | null | undefined, times: string,
  write: (group: AlignmentGroupRecord | null) => Omit<AlignmentGroupRecord, "times">): AlignmentAttempt {
  const base = alignmentGroupBase(times);
  const kept = recordGroups(old).filter(group => alignmentGroupBase(group.times) === base);
  const next: AlignmentGroupRecord = { ...write(kept.find(group => group.times === times) ?? null), times };
  const groups = kept.filter(group => group.times !== times).map(group =>
    times !== base && group.times === base ? { ...write(group), times: base } : group);
  if (times !== base && !groups.some(group => group.times === base)) groups.unshift({ ...write(null), times: base });
  return groups.length ? { ...next, groups } : next;
}

/**
 * 4039 review (2026-12-08), in-flight covers every claim path: the durable lease that marks a row's alignment claim in
 * flight where no reserved attempt shows it (the Home supplement claims its attempt finished as it dispatches). While it
 * is held, the row's held signing is not released.
 */
export function alignmentClaimLeaseKey(rowId: string): string {
  return `alignment-claim:${rowId}`;
}

/**
 * Whether an attempt of the row's S|H|D (`times` without its 4039 status key) has finished, in either group: the plain
 * one or the one keyed by a status that changed at its unchanged clock. A marked and an unmarked reading of the row
 * give the same answer, so the marker never changes what the SF coarse fallback shows (4039 review (2026-12-08): display stays put).
 */
export function alignmentAttemptFinished(rowId: string, times: string): boolean {
  const record = parseAlignmentAttempt(loadRowLedger()[rowLedgerKey(rowId)]?.alignment);
  const base = alignmentGroupBase(times);
  return recordGroups(record).some(group => group.finished === true && alignmentGroupBase(group.times) === base);
}

type RowLedgerStore = Readonly<{
  load: () => RowLedger;
  save: (ledger: RowLedger) => void;
}>;

const RELEASE_FIELD: Record<SignedRelease, "jingDongUnionGapAtMs"> = {
  jingDongUnionGap: "jingDongUnionGapAtMs",
};

function parseEntry(value: unknown): RowLedgerEntry | null {
  if (!isPlainObject(value)) return null;
  const raw = value;
  const alignment = typeof raw.alignment === "string" && raw.alignment ? raw.alignment : undefined;
  let signed: SignedGeneration | undefined;
  if (isPlainObject(raw.signed)) {
    const generation = raw.signed;
    const completedAtMs = validTime(generation.completedAtMs);
    const gapAtMs = validTime(generation.jingDongUnionGapAtMs);
    if (completedAtMs) signed = { completedAtMs, ...(gapAtMs ? { jingDongUnionGapAtMs: gapAtMs } : {}) };
  }
  const classifyAnchorAtMs = validTime(raw.classifyAnchorAtMs);
  const signingHold = parseSigningHold(raw.signingHold);
  const signingPosted = parseSigningPosted(raw.signingPosted);
  const updatedAtMs = validTime(raw.updatedAtMs);
  if (!alignment && !signed && !classifyAnchorAtMs && !signingHold && !signingPosted) return null;
  return {
    ...(alignment ? { alignment } : {}),
    ...(signed ? { signed } : {}),
    ...(classifyAnchorAtMs ? { classifyAnchorAtMs } : {}),
    ...(signingHold ? { signingHold } : {}),
    ...(signingPosted ? { signingPosted } : {}),
    ...(updatedAtMs ? { updatedAtMs } : {}),
  };
}

/** A malformed record reads as absent: it needs the time it was posted; a status clock that is not one reads as 0. */
function parseSigningPosted(value: unknown): SigningPosted | undefined {
  if (!isPlainObject(value)) return undefined;
  const postedAtMs = validTime(value.postedAtMs);
  return postedAtMs ? { statusAtMs: validTime(value.statusAtMs), postedAtMs } : undefined;
}

/** A malformed hold record reads as absent (4039 robustness); each count needs the time it was last raised. */
function parseSigningHold(value: unknown): SigningHoldProgress | undefined {
  if (!isPlainObject(value)) return undefined;
  const episode = typeof value.episode === "string" ? value.episode : "";
  const count = (raw: unknown, at: number) => {
    const n = Number(raw);
    return at && Number.isInteger(n) && n > 0 ? Math.min(3, n) : 0;
  };
  const lastAtMs = validTime(value.lastAtMs), lastRefreshAtMs = validTime(value.lastRefreshAtMs);
  const rounds = count(value.rounds, lastAtMs), refreshes = count(value.refreshes, lastRefreshAtMs);
  if (!episode || (!rounds && !refreshes)) return undefined;
  return { episode, rounds, ...(rounds ? { lastAtMs } : {}),
    refreshes, ...(refreshes ? { lastRefreshAtMs } : {}) };
}

/** An entry of a row no saved state has carried is kept this long, waiting for its row to land (优化 5 续). */
const UNSAVED_ROW_ENTRY_TTL_MS = 24 * 60 * 60_000;

/** Parses a stored ledger; anything unreadable is left out. */
function parseRowLedger(value: unknown): RowLedger {
  let parsed: unknown = value;
  try {
    if (typeof value === "string") parsed = JSON.parse(value);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const rows = (parsed as Record<string, unknown>).rows;
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return {};
  const ledger: RowLedger = {};
  for (const [key, entry] of Object.entries(rows as Record<string, unknown>)) {
    const valid = parseEntry(entry);
    if (valid) ledger[key] = valid;
  }
  return ledger;
}

/** The separate alignment record of earlier versions (row key → times key), as ledger entries. */
function migratedAlignmentRecords(value: unknown): RowLedger {
  let parsed: unknown = value;
  try {
    if (typeof value === "string") parsed = JSON.parse(value);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const ledger: RowLedger = {};
  for (const [key, times] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof times === "string" && times) ledger[key] = { alignment: times };
  }
  return ledger;
}

let parsedLedgerMemo: { raw: string; ledger: RowLedger } | undefined;
let rowLedgerInTurn: { get: unknown; ledger: RowLedger } | undefined;
let rowLedgerResetScheduled = false;
const rowKeyMemo = new Map<string, string>();
const ROW_KEY_MEMO_LIMIT = 256;

function forgetRowLedgerInTurn(): void {
  rowLedgerInTurn = undefined;
}

const storageStore: RowLedgerStore = {
  load: () => {
    try {
      const stored = Storage.get<string>(LEDGER_KEY, { shared: true });
      if (typeof stored === "string") {
        if (parsedLedgerMemo?.raw === stored) return { ...parsedLedgerMemo.ledger };
        const parsed = parseRowLedger(stored);
        parsedLedgerMemo = { raw: stored, ledger: parsed };
        return { ...parsed };
      }
    } catch {
      return {};
    }
    // Never written yet: the alignment's own record of earlier versions comes along (it was kept per script).
    try {
      return migratedAlignmentRecords(Storage.get<string>(LEGACY_ALIGNMENT_KEY));
    } catch {
      return {};
    }
  },
  save: (ledger) => {
    forgetRowLedgerInTurn();
    try {
      const serialized = JSON.stringify({ version: 1, rows: ledger });
      if (Storage.set(LEDGER_KEY, serialized, { shared: true }) !== false) {
        parsedLedgerMemo = { raw: serialized, ledger: { ...ledger } };
      } else {
        parsedLedgerMemo = undefined;
      }
    } catch {
      parsedLedgerMemo = undefined;
      /* Signed releases and classification retain their best-effort storage contract. */
    }
  },
};

export function loadRowLedger(): RowLedger {
  const storageGet = typeof Storage !== "undefined" ? Storage.get : undefined;
  if (rowLedgerInTurn && rowLedgerInTurn.get === storageGet) {
    return { ...rowLedgerInTurn.ledger };
  }
  try {
    const loaded = storageStore.load();
    rowLedgerInTurn = { get: storageGet, ledger: loaded };
    if (!rowLedgerResetScheduled) {
      rowLedgerResetScheduled = true;
      void Promise.resolve().then(() => {
        rowLedgerResetScheduled = false;
        rowLedgerInTurn = undefined;
      });
    }
    return { ...loaded };
  } catch {
    return {};
  }
}

function saveRowLedger(ledger: RowLedger): void {
  forgetRowLedgerInTurn();
  try {
    storageStore.save(ledger);
  } catch {
    /* best effort, as above */
  }
}

/** The ledger key of a row: a hash of its id (the key the status alignment record always used). */
export function rowLedgerKey(rowId: string): string {
  const input = String(rowId || "");
  const remembered = rowKeyMemo.get(input);
  if (remembered !== undefined) {
    rowKeyMemo.delete(input);
    rowKeyMemo.set(input, remembered);
    return remembered;
  }
  const hash = Crypto.sha256(utf8Data(input)).toHexString().toLowerCase();
  const key = `row:${hash.slice(0, 24)}`;
  rowKeyMemo.set(input, key);
  if (rowKeyMemo.size > ROW_KEY_MEMO_LIMIT) {
    rowKeyMemo.delete(rowKeyMemo.keys().next().value!);
  }
  return key;
}

/** Applies `change` to one row's entry and saves the ledger when it changed. */
function updateEntry(
  rowId: string,
  change: (entry: RowLedgerEntry | undefined) => RowLedgerEntry | undefined,
  now = Date.now(),
): void {
  const ledger = loadRowLedger();
  const key = rowLedgerKey(rowId);
  const before = ledger[key];
  const after = change(before);
  if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return;
  if (after && (after.alignment || after.signed || after.classifyAnchorAtMs || after.signingHold ||
      after.signingPosted)) {
    ledger[key] = { ...after, updatedAtMs: now };
  }
  else delete ledger[key];
  saveRowLedger(ledger);
}

/**
 * Whether the row's one-time release of generation `completedAtMs` was already used (it answered). A different T is a
 * new generation, whose releases are all still open.
 */
export function signedReleaseUsed(rowId: string, completedAtMs: number, release: SignedRelease): boolean {
  const completed = validTime(completedAtMs);
  if (!completed) return false;
  const generation = loadRowLedger()[rowLedgerKey(rowId)]?.signed;
  return Boolean(generation && generation.completedAtMs === completed && validTime(generation[RELEASE_FIELD[release]]));
}

/** Records that the release of generation `completedAtMs` answered (only an answer uses it up; the caller decides). */
export function recordSignedRelease(
  rowId: string,
  completedAtMs: number,
  release: SignedRelease,
  answeredAtMs = Date.now(),
): void {
  const completed = validTime(completedAtMs);
  if (!completed) return;
  const at = validTime(answeredAtMs) || Date.now();
  updateEntry(rowId, (entry) => {
    const generation = entry?.signed?.completedAtMs === completed ? entry.signed : { completedAtMs: completed };
    if (validTime(generation[RELEASE_FIELD[release]])) return entry;
    return { ...(entry || {}), signed: { ...generation, [RELEASE_FIELD[release]]: at } };
  });
}

/** 4039 review (2026-12-08), C1: records that the row's signing card, at status clock `statusAtMs`, went out. */
export function recordSigningPosted(rowId: string, statusAtMs: number, now = Date.now()): void {
  const posted: SigningPosted = { statusAtMs: validTime(statusAtMs), postedAtMs: validTime(now) || Date.now() };
  updateEntry(rowId, (entry) => ({ ...(entry || {}), signingPosted: posted }), now);
}

/**
 * 4039 review (2026-12-08), C1: whether the row posted its signing card and has stayed signed since. The record holds
 * for as long as the row shows 已签收, however its status clock moves; a save that finds the row not signed clears it
 * (clearSigningPostedUnlessSigned), and deletion or waybill reuse drops the row's entry (pruneRowLedgerForState).
 */
export function signingPostedFor(rowId: string): boolean {
  return Boolean(loadRowLedger()[rowLedgerKey(rowId)]?.signingPosted);
}

/**
 * 4039 review (2026-12-08), C1: drops the posted signing record of each row that is gone or not signed now
 * (`signed(rowId)` false). Reads nothing more while no row has one.
 */
export function clearSigningPostedUnlessSigned(
  rowIds: readonly string[],
  signed: (rowId: string) => boolean,
  now = Date.now(),
): void {
  const ledger = loadRowLedger();
  const posted = Object.keys(ledger).filter((key) => ledger[key]!.signingPosted);
  if (!posted.length) return;
  const rowOf = new Map(rowIds.map((rowId) => [rowLedgerKey(rowId), rowId]));
  let changed = false;
  for (const key of posted) {
    const rowId = rowOf.get(key);
    if (rowId !== undefined && signed(rowId)) continue;
    const { signingPosted: _posted, ...rest } = ledger[key]!;
    if (rest.alignment || rest.signed || rest.classifyAnchorAtMs || rest.signingHold) {
      ledger[key] = { ...rest, updatedAtMs: now };
    } else {
      delete ledger[key];
    }
    changed = true;
  }
  if (changed) saveRowLedger(ledger);
}

/**
 * 优化 5 续（用户 2026-10-03「第一次识别时记下锚点，之后不变」）：the parcelAnchorAtMs this row sends with the paid carrier
 * classification. Asked right before the request goes out: the first time, `compute` gives the row's reuse anchor from
 * its history as it is now, and a valid one (positive, not in the future) is recorded; every later request sends the
 * recorded one, however the history grows or shrinks. Undefined (nothing sent) without a valid anchor.
 */
export function firstClassifyAnchor(
  rowId: string,
  compute: () => number,
  now = Date.now(),
): number | undefined {
  if (!rowId) return undefined;
  const stored = validTime(loadRowLedger()[rowLedgerKey(rowId)]?.classifyAnchorAtMs);
  if (stored && stored <= now) return stored;
  let anchor = 0;
  try {
    anchor = validTime(compute());
  } catch {
    return undefined;
  }
  if (!anchor || anchor > now) return undefined;
  updateEntry(rowId, (entry) => ({ ...(entry || {}), classifyAnchorAtMs: anchor }), now);
  return anchor;
}

/** The fallback progress of the row's held signing of `episode` (4039). */
function signingHoldProgress(rowId: string, episode: string): SigningHoldProgress | undefined {
  const record = loadRowLedger()[rowLedgerKey(rowId)]?.signingHold;
  return record && record.episode === episode ? record : undefined;
}

/** 4039: how many rounds without a forced request the row's held signing of `episode` has had. */
export function signingUnsentRounds(rowId: string, episode: string): number {
  return signingHoldProgress(rowId, episode)?.rounds ?? 0;
}

/** 4039: how many forced refreshes that started after the hold was created have finished for the held signing. */
export function signingHoldRefreshes(rowId: string, episode: string): number {
  return signingHoldProgress(rowId, episode)?.refreshes ?? 0;
}

function emptySigningHold(episode: string): SigningHoldProgress {
  return { episode, rounds: 0, refreshes: 0 };
}

/**
 * 4039: counts one round that had the held signing waiting and sent no forced request: a foreground alignment pass that
 * had it due and asked nothing, or a widget or App Intent drain (owner 2026-12-08, `后台按 3 轮兜底`). A round within
 * `interval` of the last counted one is not counted (the app re-checks every few seconds while a retry is pending).
 * Returns the count after this round. Another episode's progress is replaced.
 */
export function recordSigningUnsentRound(rowId: string, episode: string, now: number, interval: number): number {
  if (!episode) return 0;
  let rounds = 0;
  updateEntry(rowId, (entry) => {
    const record = entry?.signingHold?.episode === episode ? entry.signingHold : emptySigningHold(episode);
    if (record.rounds >= 3 || (record.lastAtMs !== undefined && now - record.lastAtMs < interval)) {
      rounds = record.rounds;
      return entry;
    }
    rounds = record.rounds + 1;
    return { ...(entry || {}), signingHold: { ...record, rounds, lastAtMs: now } };
  }, now);
  return rounds;
}

/**
 * 4039 count-after-hold (4039 review (2026-12-08)): counts one forced refresh of the row that dispatched a request
 * and finished, for the held signing of `episode`, when the caller found it started after the hold was created.
 * `startedAtMs` is the attempt's reservation at the dispatch boundary; an attempt already counted is not counted again.
 * Returns the count.
 */
export function recordSigningHoldRefresh(rowId: string, episode: string, startedAtMs: number, now: number): number {
  if (!episode || !validTime(startedAtMs)) return 0;
  let refreshes = 0;
  updateEntry(rowId, (entry) => {
    const record = entry?.signingHold?.episode === episode ? entry.signingHold : emptySigningHold(episode);
    if (record.refreshes >= 3 || (record.lastRefreshAtMs !== undefined && startedAtMs <= record.lastRefreshAtMs)) {
      refreshes = record.refreshes;
      return entry;
    }
    refreshes = record.refreshes + 1;
    return { ...(entry || {}), signingHold: { ...record, refreshes, lastRefreshAtMs: startedAtMs } };
  }, now);
  return refreshes;
}

/**
 * 4039 review (2026-12-08): the held signing of `episode` was released or retired, so its fallback
 * progress goes; another episode's stays. Best effort.
 */
export function clearSigningHold(rowId: string, episode: string, now = Date.now()): void {
  try {
    updateEntry(rowId, (entry) => {
      if (!entry?.signingHold || entry.signingHold.episode !== episode) return entry;
      const { signingHold: _cleared, ...rest } = entry;
      return rest;
    }, now);
  } catch { /* best effort: a stale record only belongs to an episode no event carries any more */ }
}

/**
 * Owner 2026-12-09 (「按建议」: a held card carried to the row that now shows the parcel keeps waiting there with the
 * progress it has used): moves the row's held-signing progress from `fromRowId` to `toRowId`. A row holds one signing
 * card, so the record on `fromRowId` is the moved card's; reads match the episode, so a stale one is never counted.
 * Progress `toRowId` already has for the same episode keeps the larger of each count. Best effort.
 */
export function carrySigningHold(fromRowId: string, toRowId: string, now = Date.now()): void {
  if (!fromRowId || !toRowId || fromRowId === toRowId) return;
  try {
    const record = loadRowLedger()[rowLedgerKey(fromRowId)]?.signingHold;
    if (!record) return;
    updateEntry(toRowId, (entry) => {
      const own = entry?.signingHold?.episode === record.episode ? entry.signingHold : undefined;
      return { ...(entry || {}), signingHold: own ? mergedSigningHold(record, own) : record };
    }, now);
    clearSigningHold(fromRowId, record.episode, now);
  } catch { /* best effort: the card still waits on its new row, with the counts that row has */ }
}

function mergedSigningHold(a: SigningHoldProgress, b: SigningHoldProgress): SigningHoldProgress {
  const rounds = Math.max(a.rounds, b.rounds), refreshes = Math.max(a.refreshes, b.refreshes);
  const lastAtMs = Math.max(a.lastAtMs ?? 0, b.lastAtMs ?? 0);
  const lastRefreshAtMs = Math.max(a.lastRefreshAtMs ?? 0, b.lastRefreshAtMs ?? 0);
  return { episode: a.episode, rounds, ...(rounds && lastAtMs ? { lastAtMs } : {}),
    refreshes, ...(refreshes && lastRefreshAtMs ? { lastRefreshAtMs } : {}) };
}

/** A failed read cannot become an empty mixed ledger and erase another row or its signed/classification fields. */
function loadAlignmentLedger(): RowLedger {
  const stored = Storage.get<string>(LEDGER_KEY, { shared: true });
  if (stored != null) {
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        !parsed.rows || typeof parsed.rows !== "object" || Array.isArray(parsed.rows)) {
      throw new Error("Invalid alignment row ledger");
    }
    return parseRowLedger(parsed);
  }
  const legacy = Storage.get<string>(LEGACY_ALIGNMENT_KEY);
  if (legacy == null) return {};
  const parsed = JSON.parse(legacy);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid legacy alignment records");
  }
  return migratedAlignmentRecords(parsed);
}

/** Status alignment records (row key → times key); storage failures propagate before an attempt is sent. */
export function loadAlignmentRecords(): Record<string, string> {
  const records: Record<string, string> = {};
  for (const [key, entry] of Object.entries(loadAlignmentLedger())) {
    if (entry.alignment) records[key] = entry.alignment;
  }
  return records;
}

/**
 * Writes the alignment records the pass set. A row the pass does not mention keeps its record (优化 3: records go only
 * with the row itself or when its times change, which overwrites them).
 */
export function saveAlignmentRecords(records: Readonly<Record<string, string>>): void {
  forgetRowLedgerInTurn();
  const ledger = loadAlignmentLedger();
  let changed = false;
  for (const [key, times] of Object.entries(records)) {
    if (typeof times !== "string" || !times || ledger[key]?.alignment === times) continue;
    ledger[key] = { ...(ledger[key] || {}), alignment: times, updatedAtMs: Date.now() };
    changed = true;
  }
  if (changed) {
    const serialized = JSON.stringify({ version: 1, rows: ledger });
    if (!Storage.set(LEDGER_KEY, serialized, { shared: true })) {
      parsedLedgerMemo = undefined;
      throw new Error("Failed to save alignment row ledger");
    }
    parsedLedgerMemo = { raw: serialized, ledger: { ...ledger } };
  }
}

/**
 * After a durable state save: the entries of rows the previous state had and the saved state no longer has (a real
 * deletion) go, and so do the entries of rows a new parcel took over on a reused waybill number (user 2026-10-01/02:
 * nothing of the old parcel stays; its next classification records a fresh anchor). Rows in the saved state keep
 * theirs, hidden or frozen ones included. An entry of a row neither state has — written before its row first landed,
 * or left behind by a save that could not prune — waits UNSAVED_ROW_ENTRY_TTL_MS from its last write.
 */
export function pruneRowLedgerForState(
  previousRowIds: readonly string[],
  rowIds: readonly string[],
  reusedRowIds: ReadonlySet<string> = new Set(),
  now = Date.now(),
): void {
  const ledger = loadRowLedger();
  forgetRowLedgerInTurn();
  const keys = Object.keys(ledger);
  if (!keys.length) return;
  const reused = new Set([...reusedRowIds].map(rowLedgerKey));
  const live = new Set(rowIds.map(rowLedgerKey));
  const before = new Set(previousRowIds.map(rowLedgerKey));
  let changed = false;
  for (const key of keys) {
    const deleted = reused.has(key) || (!live.has(key) && (before.has(key) ||
      !(validTime(ledger[key]!.updatedAtMs) > now - UNSAVED_ROW_ENTRY_TTL_MS)));
    if (!deleted) continue;
    delete ledger[key];
    changed = true;
  }
  if (changed) saveRowLedger(ledger);
}
