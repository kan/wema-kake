import { DurableObject } from 'cloudflare:workers';
import { configForPages, isAdmin, withPageNamespace, type WemaKakeEnv, type WemaKakeEnvInput } from './config';
import {
  INDEX_DELAY_MS,
  MAX_TITLE_LENGTH,
  PAGE_COLORS,
  UNSET_PAGE_COLOR,
  type OpSummary,
  type PageSummary,
  type Profile,
  type RevertOutcome,
} from '../shared/api';
import {
  type BoardContent,
  type HistoryDelta,
  invertDeltas,
  type Snapshot,
  type WemaEdge,
  type WemaNote,
} from '../shared/delta';
import { systemSummary } from '../shared/op-summary';
import { emailOfActor, isAgentActor, isReactionKind, nameOrDefault, type Reaction } from '../shared/note-info';
import { canDeletePage, ownerOf } from '../shared/page-owner';
import { DAY_MS, EXPIRE_DAYS_CHOICES, isExpirable, isTrash, TRASH_EXPIRE_DAYS, TRASH_SLUG } from '../shared/trash';
import {
  CLOSE_AUTH_EXPIRED,
  CLOSE_NOT_APPROVED,
  CLOSE_PAGE_DELETED,
  type OpsMsg,
  PING,
  PONG,
  type Presence,
  type PreviewNote,
  REASON_NOT_PAGE_OWNER,
  REASON_PAGE_LOCKED,
  type ServerMsg,
} from '../shared/protocol';
import type { BoardState } from '../shared/tools';
import {
  CHILD_PAGE_KEY,
  type ChildRejectCode,
  childPageOf,
  childRejection,
  MAX_DEPTH,
  placedPages,
  touchesChildren,
} from '../shared/hierarchy';
import {
  applyDeltas,
  type Author,
  readReactions,
  childNoteColors,
  childPages,
  readBoard,
  readBoardWithAuthors,
  readBoardWithInfos,
  readNotes,
  readNotesAmong,
  type Sanitized,
  type TakenNote,
  sanitizeDeltas,
  UNSET_FLAGS,
} from './apply-ops';
import {
  buildLayout,
  buildPageContent,
  contentHash,
  indexedChildren,
  type PageRow,
  removePage,
  touchPage,
  writePage,
} from './indexer';
import { canSendMail, mailText, sendMail, siteUrl, writerList } from './mail';
import { ensureMigrated } from './migrate';
import { noteNoticeOf, profilesOfActors } from './profiles';
import { applyRevert } from './revert';
import { isApproved, isRefused } from './users';
import { SanitizeError } from './sanitize';
import {
  clampLimit,
  exceedsBytes,
  MAX_OP_BYTES,
  parseDeltas,
  parseId,
  parsePresence,
  parsePreviewNotes,
  RejectError,
} from './validate';

const MAX_SUMMARY_LENGTH = 500;
const DEFAULT_LIST_OPS = 50;
const MAX_LIST_OPS = 200;
/** ops を残す期間と件数。どちらかに収まっていれば残す（再接続時の差分、履歴、取り消しに使う） */
const OPS_RETENTION_MS = 30 * DAY_MS;
const OPS_RETENTION_COUNT = 1000;
/** 受信メッセージの上限（文字数）。1 回の ops に入る text の合計の上限より少し大きくしている */
const MAX_MESSAGE_LENGTH = 2_000_000;
/**
 * 1 つの接続から、1 秒に中継する `preview` と `presence` の、それぞれの数。送る側は `preview` を 50ms
 * ごと（1 秒に 20 回）、`presence` を 100ms ごとにまとめて送るので、余裕を持たせてある。超えた分は捨てる
 */
const MAX_RELAYS_PER_SECOND = 30;
/** 再接続時に差分で返す ops の数の上限。これより離れていたらスナップショットを返す */
const MAX_REPLAY_OPS = 500;
/** 同じく、差分の合計の大きさ（文字数）の上限。大きな text の更新が続いた場合に効く */
const MAX_REPLAY_LENGTH = 4_000_000;

/** Worker が WebSocket の接続要求を DO へ転送するときに、認証済みの主体を入れるヘッダー */
export const ACTOR_HEADER = 'X-Wema-Actor';
/** 同じく、認証の期限（UNIX 秒）を入れるヘッダー。期限がなければ付けない */
export const AUTH_EXPIRES_HEADER = 'X-Wema-Auth-Expires';
/**
 * 同じく、承認（設定の `approval`）を接続の間も確かめ直す人の email を入れるヘッダー。承認が無効なとき
 * と、管理者には付けない
 */
export const APPROVAL_CHECK_HEADER = 'X-Wema-Approval-Check';
/** 承認済みと確かめた結果を覚えておく時間。取り消しが届くのは、長くてもこれだけ遅れる */
const APPROVAL_RECHECK_MS = 30_000;

/** 接続ごとに持つ情報。Hibernation から復帰しても残る */
interface Attachment {
  actor: string;
  /**
   * 認証の期限（UNIX 秒）。接続は開いたままになるので、接続時の認証を期限なく使い続けないよう、
   * これを過ぎたら受信も配信もせずに閉じる
   */
  expiresAt?: number;
  /** hello を受けるまで未設定。未設定の接続には配信しない */
  clientId?: string;
  /** 承認を確かめ直す人の email（`APPROVAL_CHECK_HEADER`）。確かめなくてよい接続では未設定 */
  approvalEmail?: string;
  /**
   * 最後に受け取った presence（選んでいる付箋と、編集している付箋）。Hibernation から戻った後に、新しく
   * つながった人へ送る。大きさの上限に入らなければ、選択は空（`PageDO.presences` が先）
   */
  presence?: Presence;
  /**
   * 接続要求の URL のオリジン（Worker は元のリクエストの URL のまま渡す）。`SITE_ORIGIN` が空のときに、
   * 新しい付箋のメールのリンクに使う（alarm にはリクエストが無いため）
   */
  origin?: string;
}

/** 接続の presence を、ほかの接続へ送る形にする */
function presenceJson({ actor, clientId }: Attachment, presence: Presence | undefined): string {
  // editing が undefined なら、JSON から消える
  return JSON.stringify({
    type: 'presence',
    clientId: clientId!,
    actor,
    selection: presence?.selection ?? [],
    editing: presence?.editing,
  } satisfies ServerMsg);
}

const samePresence = (a: Presence | undefined, b: Presence) =>
  a !== undefined && a.editing === b.editing && a.selection.join('\n') === b.selection.join('\n');

function isExpired(attachment: Attachment): boolean {
  return attachment.expiresAt !== undefined && Date.now() >= attachment.expiresAt * 1000;
}

type OpsHead = Omit<OpsMsg, 'deltas' | 'fixups'>;

/** 書き込みの主体と、その委任者（`ApplyInput.delegate`） */
type Writer = Pick<ApplyInput, 'actor' | 'delegate'>;

export interface ApplyInput {
  /** 'user:<email>' / 'agent:<client>'。呼び出し側（Worker）が認証結果から決める */
  actor: string;
  /**
   * agent の操作の委任者（その agent を認可した人の 'user:<email>'）。人の操作と、委任者の分からない
   * 操作では省く。呼び出し側（Worker）が認証結果から決める
   */
  delegate?: string;
  clientId: string;
  opId: string;
  /** 外から来た値をそのまま渡す。検証は applyOps が行う */
  deltas: unknown;
  summary?: string;
  /** ページがまだ作られていなければ、適用せずに断る（MCP の書き込みのツールは、ページを作らない。作るのは create_page だけ） */
  mustExist?: boolean;
}

/** ページがないときの `reason`。Worker は、これを 404 にする */
export const REASON_PAGE_NOT_FOUND = 'page not found';

export { REASON_PAGE_LOCKED };

export interface ReceiveInput extends Pick<ApplyInput, 'actor' | 'delegate' | 'clientId' | 'opId'> {
  /** 置く付箋と、その間の接続線。外から来た値をそのまま渡す。検証は receiveNotes が行う */
  notes: unknown;
  edges: unknown;
  /** 付箋が元あったページ（操作の履歴の要約に出す） */
  from: string;
}

export interface TakeInput extends Pick<ApplyInput, 'actor' | 'delegate' | 'clientId' | 'opId'> {
  /** 付箋が今あるページ */
  from: string;
  /** 移す（写す）付箋の、元のページでの id。呼び出し側（Worker）が検証する */
  noteIds: string[];
  /** 付箋の id から、元のページでの位置の代わりに使う位置。呼び出し側（Worker）が検証する */
  positions: Map<string, { x: number; y: number }>;
  /** 付箋の作成者を引き継ぐ（移すとき）。引き継がなければ、作成者は `actor`（写すとき） */
  keepAuthors: boolean;
  /** 操作の履歴に出す説明。省略すると、元のページを表す符号 */
  summary?: string;
  /**
   * 付箋の id から、置くときの id と位置。指定すると、今ある付箋の下へずらさずに、その位置に置く
   * （ゴミ箱から元のページへ戻すとき）。サーバーが記録した値だけを渡すこと
   */
  placeAs?: Map<string, { id: string; x: number; y: number }>;
}

/** 付箋の id から、最後に変更した時刻（notes.updated_at） */
export type NoteVersions = Record<string, number>;

/**
 * `noteIds` は、置いた付箋の id。`TakeInput.noteIds` と同じ順に並ぶ。`versions` は、読んだときの
 * 元の付箋の版。同じ操作の再送では、読み直さないので null。`notFound` は、このページ、元のページ、
 * 付箋のどれかがなかった
 */
export type TakeResult =
  | { ok: true; seq: number; noteIds: string[]; versions: NoteVersions | null }
  | { ok: false; reason: string; notFound?: true; locked?: true };

export interface RemoveInput extends Pick<ApplyInput, 'actor' | 'delegate' | 'clientId' | 'opId'> {
  noteIds: string[];
  /**
   * takeNotes が読んだときの版。これと違う付箋（読んだ後に変わった、消えた）は消さずに、`kept` で返す
   * （送り先には、変わる前の付箋が置かれている）。null なら、今ある付箋をそのまま消す
   */
  versions: NoteVersions | null;
  /** 付箋を移した先のページ（操作の履歴の要約に出す） */
  to: string;
  /** 操作の履歴に出す説明。省略すると、移した先のページを表す符号 */
  summary?: string;
}

/** `seq` は記録した操作の番号。消した付箋がなければ null。`kept` は、版が違って消さなかった付箋 */
export type RemoveResult = { ok: true; seq: number | null; kept: string[] } | { ok: false; reason: string };

/** 作成のデルタで作る付箋（デルタの順） */
const createdNotes = (deltas: HistoryDelta[]) => deltas.flatMap((d) => (d.type === 'note:create' ? [d.note] : []));
const createdNoteIds = (deltas: HistoryDelta[]) => createdNotes(deltas).map((note) => note.id);

/** 受け取った付箋と、今ある付箋の間に空ける幅 */
const RECEIVE_GAP = 40;

/**
 * 受け取る付箋を、互いの位置関係を保ったまま、今ある付箋の下へずらす（左端は、今ある付箋にそろえる）。
 * `existing` は、今ある付箋の左端と下端。付箋がなければ、どちらも null
 */
function placeBelow(incoming: WemaNote[], existing: { left: number | null; bottom: number | null }): void {
  const dx = (existing.left ?? 0) - Math.min(...incoming.map((n) => n.x));
  const top = existing.bottom === null ? 0 : existing.bottom + RECEIVE_GAP;
  const dy = top - Math.min(...incoming.map((n) => n.y));
  for (const note of incoming) {
    note.x += dx;
    note.y += dy;
  }
}

export type ApplyResult =
  | {
      ok: true;
      seq: number;
      /** 適用して記録したデルタ。全員に配信する。すべて捨てた場合は空で、seq は進まない */
      deltas: HistoryDelta[];
      /** 送信元だけが追加で適用するデルタ（サニタイズで変わった text など） */
      fixups: HistoryDelta[];
      /**
       * 接続中のクライアントへ配信したか。配信しないのは、同じ opId の再送（適用済み）と、
       * デルタをすべて捨てた場合。WebSocket の送信元には、このとき個別に確定を返す
       */
      broadcast: boolean;
    }
  | { ok: false; reason: string; current?: BoardContent };

export interface RevertInput {
  /** 取り消す操作の seq */
  seq: number;
  /** 取り消しを行う主体。呼び出し側（Worker）が認証結果から決める */
  actor: string;
  /** 主体が agent なら、その委任者（`ApplyInput.delegate`） */
  delegate?: string;
  clientId: string;
  opId: string;
  /**
   * 自分（同じ主体で、委任者も同じ）の操作だけを取り消せるようにする。MCP の revert_operation で使う。
   * 委任者を記録する前の操作（委任者なし）は、委任者のある主体からは取り消せない
   */
  ownOnly?: boolean;
  /** 一覧に出す説明。省略すると、取り消しを表す符号（src/shared/op-summary.ts） */
  summary?: string;
}

/**
 * 取り消せなかった理由の分類。
 * - not-found: 対象の操作がない（間引かれた場合を含む）
 * - conflict: すでに取り消されている
 * - forbidden: `ownOnly` で、他の主体の操作を指定した
 * - invalid: 入力が不正
 * - locked: ページがロックされている
 */
export type RevertFailure = 'not-found' | 'conflict' | 'forbidden' | 'invalid' | 'locked';

export type RevertResult =
  | ({ ok: true } & RevertOutcome)
  | { ok: false; code: RevertFailure; reason: string };

const META_TABLE = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`;

/** 添字 + 1 がスキーマのバージョン。変更は末尾に足し、既存の要素は書き換えない */
const MIGRATIONS = [
  `
CREATE TABLE notes (
  id         TEXT PRIMARY KEY,
  x REAL NOT NULL, y REAL NOT NULL,
  width REAL NOT NULL, height REAL NOT NULL,
  text       TEXT NOT NULL,
  color      TEXT NOT NULL,
  z_index    INTEGER NOT NULL,
  auto_size  INTEGER NOT NULL DEFAULT 0,
  extra      TEXT,
  created_by TEXT,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

CREATE TABLE edges (
  id         TEXT PRIMARY KEY,
  from_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  to_id      TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  props      TEXT NOT NULL,
  created_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE ops (
  seq         INTEGER PRIMARY KEY,
  actor       TEXT NOT NULL,
  client_id   TEXT NOT NULL,
  op_id       TEXT NOT NULL,
  summary     TEXT,
  reverts     INTEGER,
  reverted_by INTEGER,
  created_at  INTEGER NOT NULL,
  -- 大きくなる列は最後に置く。一覧や取り消しの判定で手前の列だけを読むときに、
  -- これらの中身（最大 1.8MB）まで読まずに済む
  body        TEXT NOT NULL,
  fixups      TEXT
);

CREATE INDEX ops_reverted_by ON ops (reverted_by) WHERE reverted_by IS NOT NULL;

CREATE INDEX edges_from ON edges (from_id);
CREATE INDEX edges_to ON edges (to_id);
CREATE UNIQUE INDEX ops_client_op ON ops (actor, client_id, op_id);

INSERT INTO meta (key, value) VALUES ('seq', '0');
`,
  // 長い本文を畳んで表示する付箋（wema 0.9.0 の WemaNote.foldable）
  `ALTER TABLE notes ADD COLUMN foldable INTEGER NOT NULL DEFAULT 0;`,
  // ゴミ箱（src/shared/trash.ts）。
  // trashed: このページで消して、ゴミ箱へ移した付箋（Undo や取り消しで戻ったら、ゴミ箱の写しを消す）。
  // trash_origins: ゴミ箱のページだけが使う。ゴミ箱の付箋が、どのページのどの付箋だったか
  `
CREATE TABLE trashed (
  note_id    TEXT PRIMARY KEY,
  trash_id   TEXT NOT NULL,
  trashed_at INTEGER NOT NULL
);

CREATE TABLE trash_origins (
  note_id     TEXT PRIMARY KEY,
  page        TEXT NOT NULL,
  original_id TEXT NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL
);
`,
  // agent の操作と付箋の、委任者（その agent を認可した人の 'user:<email>'）。管理者が 2 人以上いると、
  // どちらの agent も同じ主体（agent:claude.ai）になるため。これより前の行は、委任者なし（NULL）
  `
ALTER TABLE ops ADD COLUMN delegate TEXT;
ALTER TABLE notes ADD COLUMN delegate TEXT;
`,
  // 付箋へのリアクション（src/shared/note-info.ts の Reaction）。ops には積まない。
  // delegate は、委任者のない主体では空文字（主キーに NULL を入れると、同じ人の行が重なるため）
  `
CREATE TABLE reactions (
  note_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,
  actor      TEXT NOT NULL,
  delegate   TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (note_id, kind, actor, delegate)
);
`,
  // ページを作った人（meta の created_by。issue #130）。これより前に作ったページは、履歴の最初の操作
  // （seq が 1。古い履歴は消えるので、残っているときだけ）の主体を作った人とみなす。agent の操作なら
  // 委任者、system の操作（最初のページ）とゴミ箱なら、記録しない（管理者だけが消せる）。
  // 新しく作るページは ops が空なので、ここでは入らず、migrate が作った人を記録する
  `
INSERT OR IGNORE INTO meta (key, value)
SELECT 'created_by', CASE WHEN actor LIKE 'agent:%' THEN delegate ELSE actor END FROM ops
WHERE seq = 1
  AND (actor LIKE 'user:%' OR (actor LIKE 'agent:%' AND delegate LIKE 'user:%'))
  AND (SELECT value FROM meta WHERE key = 'slug') IS NOT '${TRASH_SLUG}';
`,
];

/** 新しい付箋のメールを、最初の付箋から何ミリ秒まとめるか（issue #131）。1 ページから、この間隔より多くは送らない */
export const NOTE_NOTICE_DELAY_MS = 10 * 60 * 1000;
/** 新しい付箋のメールに名前を並べる人数 */
const MAX_NOTICE_WRITERS = 5;

/** 新しい付箋のメールを送るまで、meta の `note_notice` に持つ値 */
interface PendingNotice {
  /** 数え始めた時刻 */
  since: number;
  /** 数え始めた操作の seq。送るときに、ここからの操作の履歴を数える */
  fromSeq: number;
  /** 数え始めたときに分かっていた、サイトのオリジン（`knownOrigin`）。`SITE_ORIGIN` が空のときに使う */
  origin?: string;
}

/** `by` の書き込みが、ページを作った人 `owner` の（本人か、その代理の agent）か */
const isWriterOf = (owner: string, by: { actor: string; delegate?: string | null }) =>
  (ownerOf(by) ?? by.actor).toLowerCase() === owner.toLowerCase();

/** 1 回の alarm で、期限を過ぎた付箋を消す量（本文の文字数の合計）。ops の 1 行の上限に収める */
const EXPIRE_BATCH_LENGTH = 400_000;
/** 期限を過ぎた付箋を消せなかったときに、期限の処理を止める時間 */
const EXPIRE_RETRY_MS = 60 * 60 * 1000;

/** 自動で消す対象の付箋（子ページの付箋を除く）。notes への WHERE 句の条件。src/shared/trash.ts の `isExpirable` と同じ規則 */
const EXPIRABLE = `(extra IS NULL OR json_extract(extra, '$.${CHILD_PAGE_KEY}') IS NULL)`;

/** ページ 1 つ分の付箋・接続線・操作履歴を持つ */
export class PageDO extends DurableObject<WemaKakeEnv> {
  /** 適用済みのスキーマのバージョン。0 は一度も書き込まれていないページ */
  private version: number;

  /** ページを削除するたびに増える。削除の前に受け付けた書き込みを、削除の後に実行しないために使う */
  private generation = 0;
  /** 実行中、または順番を待っている削除の数 */
  private deleting = 0;

  /** 今まさに子にしようとしているページ（adoptChildren の実行中）。互いを同時に子にするのを断る */
  private adopting = new Set<string>();

  /** 処理中の applyOps。次の呼び出しはこれが終わってから始める */
  private applyQueue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: WemaKakeEnvInput) {
    // PAGE の binding が無ければ ctx.exports.PageDO で補う（入口の fetch と同じ。withPageNamespace）
    super(ctx, withPageNamespace(env, ctx.exports));
    // 接続維持の ping には DO を起こさずに応答する
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    this.version = this.readVersion();
    // 書き込みのないページには何も保存しない（存在しないスラッグを開いただけで
    // ストレージが残らないようにする）。スキーマは最初の書き込みで作る
    if (this.version > 0 && this.version < MIGRATIONS.length) {
      this.migrate();
      // 移行で足した値（作った人など）を、一覧の索引にも写す。編集されないページでも写るように、ここで予約する
      this.scheduleIndexing();
    }
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  /** スキーマがある（version > 0）ときだけ呼ぶ */
  private getMeta(key: string): string | null {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0];
    return row ? (row.value as string) : null;
  }

  private setMeta(key: string, value: string | null): void {
    if (value === null) this.sql.exec(`DELETE FROM meta WHERE key = ?`, key);
    else this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, key, value);
  }

  private readVersion(): number {
    const hasMeta = this.sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`)
      .toArray().length;
    return hasMeta ? Number(this.getMeta('version') ?? 0) : 0;
  }

  /**
   * スキーマを最新にする。書き込みの前に呼ぶ。
   * @param by この書き込みでページができるなら、その書き込みの主体（作った人として記録する。`ownerOf`）
   */
  private migrate(by?: Writer): void {
    if (this.version >= MIGRATIONS.length) return;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(META_TABLE);
      const created = this.version === 0;
      // 自分のスラッグは、スキーマを作るとき（最初の書き込み）に保存する。D1 への反映（alarm）は
      // リクエストを伴わずに起動され、そこでは名前を取得できない可能性があるため
      if (created) {
        if (this.ctx.id.name) this.setMeta('slug', this.ctx.id.name);
        // ページを作るたびに変わる値。削除して作り直したページを、前のページと見分けるのに使う
        this.setMeta('epoch', crypto.randomUUID());
      }
      for (const migration of MIGRATIONS.slice(this.version)) {
        this.sql.exec(migration);
      }
      const owner = created && by && !isTrash(this.slugOrNull() ?? '') ? ownerOf(by) : null;
      if (owner) this.setMeta('created_by', owner);
      this.setMeta('version', String(MIGRATIONS.length));
    });
    const created = this.version === 0;
    this.version = MIGRATIONS.length;
    // ページができたことを、開いているブラウザに知らせる（epoch を渡す）
    if (created) this.broadcast(this.metaJson());
  }

  /** 表示名、ページの色、epoch、自動で消す日数を伝えるメッセージ。スキーマがある（version > 0）ときだけ呼ぶ */
  private metaJson(): string {
    return JSON.stringify({
      type: 'meta',
      title: this.getMeta('title'),
      color: this.getMeta('color'),
      epoch: this.getMeta('epoch'),
      expireDays: this.expireDays(),
      locked: this.isLocked(),
      expireSince: this.unlockedAt(),
      owner: this.owner(),
    } satisfies ServerMsg);
  }

  /** ページを作った人（'user:<email>'）。記録が無ければ null（管理者だけが消せる） */
  private owner(): string | null {
    return this.version > 0 ? this.getMeta('created_by') : null;
  }

  /** ページがロック（編集の禁止）されているか（`setLocked`） */
  private isLocked(): boolean {
    return this.version > 0 && this.getMeta('locked') === '1';
  }

  /**
   * 最後にロックを外した時刻。期限による自動削除は、付箋の更新時刻とこの時刻の遅い方から数える
   * （ロックしていた間に期限を過ぎた付箋を、外した直後にまとめて消さないため）。外したことがなければ null
   */
  private unlockedAt(): number | null {
    if (this.version === 0) return null;
    const at = this.getMeta('unlocked_at');
    return at === null ? null : Number(at);
  }

  /**
   * ページをロックする（`locked` が false なら外す）。**ロック中は、管理者も含めて誰も編集できない。**
   * 書き込みの入口（applyOps、付箋の移動の送り先と送り元、取り消し、表示名・色・期限の設定、削除）は、
   * どれも `REASON_PAGE_LOCKED` で断る。期限による付箋の自動削除も止める。
   *
   * 管理者かどうかは呼び出し側（Worker）が確かめる。agent にはさせない（MCP にツールを置かない）。
   * まだ作られていないページと、ゴミ箱はロックできない。表示名と同じく、ops には記録しない
   */
  setLocked(
    input: unknown,
  ): { ok: true; locked: boolean } | { ok: false; reason: 'invalid locked' | 'fixed' | typeof REASON_PAGE_NOT_FOUND } {
    if (typeof input !== 'boolean') return { ok: false, reason: 'invalid locked' };
    const slug = this.slugOrNull();
    if (slug !== null && isTrash(slug)) return { ok: false, reason: 'fixed' };
    if (this.version === 0 || this.deleting > 0) return { ok: false, reason: REASON_PAGE_NOT_FOUND };
    if (input !== this.isLocked()) {
      this.setMeta('locked', input ? '1' : null);
      if (!input) this.setMeta('unlocked_at', String(Date.now()));
      this.broadcast(this.metaJson());
      // ロックの間は期限の alarm を設定しない。外したら、次の期限で設定し直す
      if (!input) this.ctx.waitUntil(this.scheduleNextAlarm(Date.now()));
    }
    return { ok: true, locked: input };
  }

  /** 古い付箋を自動で消すまでの日数。ゴミ箱は、常に TRASH_EXPIRE_DAYS。付けていなければ null */
  private expireDays(): number | null {
    const slug = this.slugOrNull();
    if (slug && isTrash(slug)) return TRASH_EXPIRE_DAYS;
    if (this.version === 0) return null;
    const days = this.getMeta('expire_days');
    return days === null ? null : Number(days);
  }

  /**
   * 古い付箋を自動で消すまでの日数を変える（null で、消さない）。表示名と同じく、ops には記録しない。
   * ページの色と同じく、まだ作られていないページには付けない。ゴミ箱の日数は変えられない
   */
  setExpiry(
    input: unknown,
  ):
    | { ok: true; expireDays: number | null }
    | { ok: false; reason: 'invalid days' | 'fixed' | typeof REASON_PAGE_NOT_FOUND | typeof REASON_PAGE_LOCKED } {
    if (input !== null && !(EXPIRE_DAYS_CHOICES as readonly unknown[]).includes(input)) {
      return { ok: false, reason: 'invalid days' };
    }
    if (this.version === 0 || this.deleting > 0) return { ok: false, reason: REASON_PAGE_NOT_FOUND };
    if (isTrash(this.slug())) return { ok: false, reason: 'fixed' };
    if (this.isLocked()) return { ok: false, reason: REASON_PAGE_LOCKED };
    const days = input as number | null;
    if (days !== this.expireDays()) {
      this.setMeta('expire_days', days === null ? null : String(days));
      this.broadcast(this.metaJson());
      this.ctx.waitUntil(this.scheduleNextAlarm(Date.now()));
    }
    return { ok: true, expireDays: days };
  }

  /** スキーマがある（version > 0）ときだけ呼ぶ */
  private getSeq(): number {
    return Number(this.getMeta('seq'));
  }

  getSnapshot(): Snapshot {
    if (this.version === 0) {
      return {
        seq: 0, title: null, color: null, epoch: null, expireDays: this.expireDays(), locked: false,
        expireSince: null, data: { version: 1, notes: [], edges: [] }, info: {},
      };
    }
    return {
      seq: this.getSeq(),
      title: this.getMeta('title'),
      color: this.getMeta('color'),
      epoch: this.getMeta('epoch'),
      expireDays: this.expireDays(),
      locked: this.isLocked(),
      expireSince: this.unlockedAt(),
      owner: this.owner(),
      ...readBoardWithInfos(this.sql),
    };
  }

  /** agent（MCP）に渡すボード。付箋には作成者が付く。ページがまだ作られていなければ null */
  getBoardState(): BoardState | null {
    if (this.version === 0) return null;
    return { title: this.getMeta('title'), locked: this.isLocked(), ...readBoardWithAuthors(this.sql) };
  }

  /**
   * 表示名を変える。空文字なら未設定に戻す（表示はスラッグになる）。
   * 付箋のデルタではないので ops には記録しない。
   *
   * まだ作られていないページに呼ぶと、ページができる。`mustExist` なら、作らずに断る
   * （一覧の画面からの変更。古い一覧に残っている削除済みのページを、作り直さないため）
   */
  setTitle(
    input: unknown,
    options: { mustExist?: boolean; by?: Writer } = {},
  ):
    | { ok: true; title: string | null }
    | { ok: false; reason: 'invalid title' | typeof REASON_PAGE_NOT_FOUND | typeof REASON_PAGE_LOCKED } {
    const title = parseTitle(input);
    if (title === undefined) return { ok: false, reason: 'invalid title' };
    if (options.mustExist && this.version === 0) return { ok: false, reason: REASON_PAGE_NOT_FOUND };
    if (this.isLocked()) return { ok: false, reason: REASON_PAGE_LOCKED };
    this.migrate(options.by);
    this.setMeta('title', title);
    this.broadcast(this.metaJson());
    this.scheduleIndexing();
    return { ok: true, title };
  }

  /**
   * ページの色を変える。null なら、付けていない状態に戻す。表示名と同じく、ops には記録しない。
   * まだ作られていないページと、削除の途中のページには、付けない（色を選んだだけで、ページを
   * 作らない。削除されたページを、古いタブから作り直さない）
   */
  async setColor(
    input: unknown,
    actor = 'system',
  ): Promise<
    | { ok: true; color: string | null }
    | { ok: false; reason: 'invalid color' | typeof REASON_PAGE_NOT_FOUND | typeof REASON_PAGE_LOCKED }
  > {
    const set = this.setOwnColor(input);
    if (!set.ok) return set;
    // 親ページにある自分の付箋を、同じ色にする。色が変わっていなくても合わせる（前に合わせ損ねて
    // いたら、選び直すと直る）。色を外したときは、付箋を既定の色へ戻す
    await this.recolorOwnNote(actor, true);
    return set;
  }

  /** 親ページにある自分の付箋を、このページの色にする。失敗しても、例外にしない */
  private async recolorOwnNote(actor: string, resetUnset: boolean): Promise<void> {
    const parent = this.getMeta('parent');
    if (parent === null) return;
    try {
      await this.env.PAGE.getByName(parent).recolorChildNotes(this.slug(), actor, resetUnset);
    } catch (e) {
      console.error('failed to recolor the child note', parent, e);
    }
  }

  /**
   * 色を変える。親ページにある付箋の色は、変えない（`setColor` との違い）。親ページの DO が、
   * 子ページの付箋の色を変えた後に、子ページへ呼ぶ（matchChildColors）。書き込みの順番待ちに入れない
   */
  setOwnColor(
    input: unknown,
  ):
    | { ok: true; color: string | null }
    | { ok: false; reason: 'invalid color' | typeof REASON_PAGE_NOT_FOUND | typeof REASON_PAGE_LOCKED } {
    if (input !== null && (typeof input !== 'string' || !(PAGE_COLORS as readonly string[]).includes(input))) {
      return { ok: false, reason: 'invalid color' };
    }
    if (this.version === 0 || this.deleting > 0) return { ok: false, reason: REASON_PAGE_NOT_FOUND };
    // ロック中のページの色は変えない。親ページの付箋の色を変えて呼ばれたときは、食い違いが残り、
    // このページの次の索引の更新で、付箋がこのページの色に戻る
    if (this.isLocked()) return { ok: false, reason: REASON_PAGE_LOCKED };
    // 同じ色なら、何もしない（索引を更新すると、変更のないページの更新日時が変わる）
    if (input !== this.getMeta('color')) {
      this.setMeta('color', input);
      this.broadcast(this.metaJson());
      this.scheduleIndexing();
    }
    return { ok: true, color: input };
  }

  // --- 階層（src/shared/hierarchy.ts） ---
  //
  // 子ページの付箋は親ページの DO にあり、「親は誰か」は子ページの DO にある（meta の parent）。
  // 正とするのは、子ページの側。親ページの DO は、子ページの付箋を作るデルタを適用する前に、
  // 子ページの DO へ setParent を呼ぶ。断られたら、デルタを拒否する。
  //
  // setParent / clearParent / getPageRef は、書き込みの順番待ちに入れない。親ページの DO が
  // 順番待ちの中から呼ぶので、入れると、互いを待って止まることがある。

  /**
   * 親をたどるための情報と、付箋の数。ページがなければ null。
   * 索引（D1）への反映を待たずに読めるので、作ったばかりのページの概要にも使う
   */
  getPageRef(): { title: string | null; color: string | null; parent: string | null; noteCount: number } | null {
    if (this.version === 0) return null;
    const noteCount = this.sql.exec(`SELECT count(*) AS n FROM notes`).one().n as number;
    return {
      title: this.getMeta('title'),
      color: this.getMeta('color'),
      parent: this.getMeta('parent'),
      noteCount,
    };
  }

  /**
   * ページの概要（子ページの付箋の表示に使うもの）。ページがなければ null。
   * 索引（D1）への反映を待たないので、変更の直後でも、今の付箋の数と配置が入る
   */
  getSummary(): Omit<PageSummary, 'name'> | null {
    const ref = this.getPageRef();
    if (!ref) return null;
    return {
      title: ref.title,
      color: ref.color,
      note_count: ref.noteCount,
      parent: ref.parent,
      layout: buildLayout(readNotes(this.sql)),
    };
  }

  /** このページを `parent` の子にする。すでに別の親があるか、輪になるなら、理由を返す。置けたら null */
  setParent(parent: string): ChildRejectCode | null {
    if (this.version === 0 || this.deleting > 0) return 'not-found';
    if (isTrash(this.slug())) return 'trash';
    const current = this.getMeta('parent');
    if (current !== null && current !== parent) return 'other-parent';
    // 相手を自分の子にしている（または、今まさに子にしようとしている）なら、輪になる
    if (this.adopting.has(parent) || childPages(this.sql).has(parent)) return 'ancestor';
    if (current === null) {
      this.setMeta('parent', parent);
      this.scheduleIndexing();
    }
    return null;
  }

  /** `parent` の子であれば、ルートへ戻す */
  clearParent(parent: string): void {
    if (this.version === 0 || this.getMeta('parent') !== parent) return;
    this.setMeta('parent', null);
    this.scheduleIndexing();
  }

  /** このページのスラッグ */
  private slug(): string {
    const slug = this.slugOrNull();
    if (!slug) throw new Error('page slug is not available in the Durable Object');
    return slug;
  }

  /** このページのスラッグ。取得できなければ null */
  private slugOrNull(): string | null {
    return (this.version > 0 ? this.getMeta('slug') : null) ?? this.ctx.id.name ?? null;
  }

  /** 先祖のページ（親、その親、…の順）。上限を超えてたどらない。パンくずと、輪の検査に使う */
  async ancestors(): Promise<{ name: string; title: string | null }[]> {
    if (this.version === 0) return [];
    const found: { name: string; title: string | null }[] = [];
    for (let name = this.getMeta('parent'); name !== null && found.length < MAX_DEPTH; ) {
      const ref = await this.env.PAGE.getByName(name).getPageRef();
      found.push({ name, title: ref?.title ?? null });
      name = ref?.parent ?? null;
    }
    return found;
  }

  /**
   * `wanted`（新しく置こうとしている子ページ）を、このページの子にする。
   * 置けないものが 1 つでもあれば、すべて取りやめて、理由を返す。置けたら null を返す
   */
  private async adoptChildren(wanted: string[]): Promise<string | null> {
    const slug = this.slug();
    if (wanted.includes(slug)) return childRejection('self', slug);
    /** 先祖の中に、置こうとしているページがあれば、輪になる */
    const loop = (ancestors: { name: string }[]) => {
      const page = wanted.find((name) => ancestors.some((ancestor) => ancestor.name === name));
      return page === undefined ? null : childRejection('ancestor', page);
    };
    let done = false;
    wanted.forEach((page) => this.adopting.add(page));
    try {
      const ancestors = await this.ancestors();
      const looped = loop(ancestors);
      if (looped !== null) return looped;
      for (const page of wanted) {
        // 置いた後の最も深い段が、上限を超えないこと。置かれる側に、残りの段数に収まるかを聞く
        const fits = await this.env.PAGE.getByName(page).fitsWithin(MAX_DEPTH - ancestors.length - 1);
        if (!fits) return childRejection('too-deep', page);
      }
      for (const page of wanted) {
        const code = await this.env.PAGE.getByName(page).setParent(slug);
        if (code !== null) return childRejection(code, page);
      }
      // 子にした後で、先祖をたどり直す。上の検査の後に、他のページで同時に置く操作があると、
      // 3 ページ以上の輪ができることがある（相手も同じ検査をするので、少なくとも片方は取りやめる）
      const loopedNow = loop(await this.ancestors());
      if (loopedNow !== null) return loopedNow;
      done = true;
      return null;
    } finally {
      wanted.forEach((page) => this.adopting.delete(page));
      if (!done) {
        // 取りやめたら、すべて戻す。setParent が済んだのに応答が届かなかった分も含める
        // （clearParent は、親がこのページのときだけ消すので、済んでいない分に呼んでも害はない）
        await this.releaseOrphans(wanted);
        // 戻しきれなかった分は、次の索引の更新で直す
        this.scheduleIndexing();
      }
    }
  }

  /**
   * このページを根とする部分木が、`levels` 段に収まるか。子ページの DO を順にたどるので、
   * 直前の変更も反映される（D1 の索引は、変更の数秒後にしか反映されない）
   */
  async fitsWithin(levels: number): Promise<boolean> {
    if (levels < 1) return false;
    if (this.version === 0) return true;
    for (const child of childPages(this.sql)) {
      if (!(await this.env.PAGE.getByName(child).fitsWithin(levels - 1))) return false;
    }
    return true;
  }

  /**
   * `candidates` のうち、子ページの付箋がもうないページを、ルートへ戻す。
   * 失敗しても、書き込みは取り消さない。食い違いは、次の索引の更新（reconcileChildren）で直す
   */
  private async releaseOrphans(candidates: Iterable<string>): Promise<void> {
    if (this.version === 0) return;
    const placed = childPages(this.sql);
    const slug = this.slug();
    for (const page of new Set(candidates)) {
      if (placed.has(page)) continue;
      try {
        await this.env.PAGE.getByName(page).clearParent(slug);
      } catch (e) {
        console.error('failed to release a child page', page, e);
      }
    }
  }

  /**
   * 子ページの付箋の増減を伴う書き込みを行う。`run` の前に、新しく置く子ページを子にし、
   * 後に、付箋がなくなった子ページをルートへ戻す。置けなければ、`run` を呼ばずに `rejected` を返す
   */
  private async withChildren<T>(
    deltas: HistoryDelta[],
    run: () => T,
    rejected: (reason: string) => T,
  ): Promise<T> {
    // 付箋の移動、本文の編集、接続線の操作では、子ページの集合は変わらない。何も調べずに進める
    if (!touchesChildren(deltas)) return run();
    const before = childPages(this.sql);
    const wanted = placedPages(deltas).filter((page) => !before.has(page));
    // ゴミ箱には子ページを置かない（一覧に出ないので、置いたページがどこからもたどれなくなる）
    if (wanted.length > 0 && isTrash(this.slug())) return rejected(childRejection('trash', wanted[0]));
    const reason = wanted.length > 0 ? await this.adoptChildren(wanted) : null;
    if (reason !== null) return rejected(reason);
    try {
      return run();
    } finally {
      await this.releaseOrphans([...before, ...wanted]);
    }
  }

  /**
   * 子ページの付箋の色と、子ページの色をそろえる。`applied` は、適用して記録したデルタ
   * （断られた変更と、今と同じ色への変更は、入っていない）。
   *
   * - 子ページの付箋の色を変えたら、子ページの色を、その色にする
   * - 子ページの付箋を置いたら（Undo や取り消しで戻したときも）、付箋の色を、子ページの色にする。
   *   子ページに色が付いていなければ、付箋の色のままにする
   *
   * 失敗しても、書き込みは取り消さない。食い違いは、子ページの次の索引の更新か、子ページの色の
   * 選び直しで直る（どちらも、付箋を子ページの色に合わせる）
   */
  private async matchChildColors(applied: HistoryDelta[], actor: string): Promise<void> {
    /** 色を変えた付箋 */
    const recolored = new Set<string>();
    /** 子ページの付箋として置いた付箋 */
    const placed = new Set<string>();
    for (const d of applied) {
      if (d.type === 'note:create' && childPageOf(d.note) !== undefined) placed.add(d.note.id);
      else if (d.type === 'note:update' && childPageOf(d.after) !== undefined) placed.add(d.noteId);
      else if (d.type === 'note:update' && typeof d.after.color === 'string') recolored.add(d.noteId);
    }
    // 付箋の移動や本文の編集では、何も読まずに終える
    if (recolored.size === 0 && placed.size === 0) return;
    for (const note of childNoteColors(this.sql)) {
      try {
        if (placed.has(note.id)) {
          await this.recolorChildNotesInOrder(note.page, actor, false);
        } else if (recolored.has(note.id)) {
          const set = await this.env.PAGE.getByName(note.page).setOwnColor(note.color);
          // ページに付けられない色（PAGE_COLORS にない色。MCP からは、どの色も付箋に付けられる）
          if (!set.ok) console.warn('could not match the color of a child page', note.page, set.reason);
        }
      } catch (e) {
        console.error('failed to match the color of a child page', note.page, e);
      }
    }
  }

  /**
   * 子ページ `page` の付箋の色を、子ページの今の色にする。付箋の更新として記録するので、
   * 開いているブラウザにも届く。色は、順番待ちに入ってから、子ページへ聞く（呼び出しが前後しても、
   * 最後に子ページの今の色になる）
   *
   * @param resetUnset 子ページに色が付いていないときに、付箋を既定の色へ戻すか
   */
  recolorChildNotes(page: string, actor: string, resetUnset: boolean): Promise<void> {
    return this.write(() => this.recolorChildNotesInOrder(page, actor, resetUnset), undefined);
  }

  private async recolorChildNotesInOrder(page: string, actor: string, resetUnset: boolean): Promise<void> {
    if (this.version === 0) return;
    const ref = await this.env.PAGE.getByName(page).getPageRef();
    const color = ref && (ref.color ?? (resetUnset ? UNSET_PAGE_COLOR : null));
    if (!color) return;
    const notes = childNoteColors(this.sql).filter((note) => note.page === page && note.color !== color);
    if (notes.length === 0) return;
    await this.applyOpsInOrder({
      actor,
      clientId: 'system',
      opId: crypto.randomUUID(),
      deltas: notes.map(
        (note): HistoryDelta => ({ type: 'note:update', noteId: note.id, before: { color: note.color }, after: { color } }),
      ),
      summary: systemSummary.childRecolored(page),
    }, { matchColors: false });
  }

  /**
   * ページを削除する前に、階層から外す。親ページにある自分の付箋を消し、子ページはルートへ戻す
   * （子孫ごとの削除はしない）。失敗しても削除は続ける。残った食い違いは、付箋の側が
   * 「削除済み」と表示され、親ページの索引の更新（reconcileChildren）でも直る
   */
  private async detachFromHierarchy(slug: string, actor: string): Promise<void> {
    const parent = this.getMeta('parent');
    // 1 つの失敗で、残りを飛ばさない。子ページの側は、親がなくなっていれば、次の索引の更新で
    // 自分でルートへ戻る（healParent）
    const attempt = async (what: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (e) {
        console.error(`failed to detach a deleted page from the hierarchy (${what})`, slug, e);
      }
    };
    if (parent !== null) {
      await attempt(`parent ${parent}`, () => this.env.PAGE.getByName(parent).removeChildNotes(slug, actor));
    }
    for (const child of childPages(this.sql)) {
      await attempt(`child ${child}`, async () => {
        const stub = this.env.PAGE.getByName(child);
        await stub.clearParent(slug);
      });
    }
  }

  /**
   * 子ページ `page` の付箋を、このページから消す（子ページが削除されたとき）。
   * 付箋の削除として記録するので、開いているブラウザにも届く
   */
  removeChildNotes(page: string, actor: string): Promise<void> {
    // 付箋を読むのは、順番待ちに入ってから。置いている途中の付箋（setParent は済んだが、
    // まだ書き込んでいない）を取りこぼさないため
    return this.write(async () => {
      if (this.version === 0) return;
      const notes = readBoard(this.sql).notes.filter((note) => childPageOf(note) === page);
      if (notes.length === 0) return;
      await this.applyOpsInOrder({
        actor,
        clientId: 'system',
        opId: crypto.randomUUID(),
        deltas: notes.map((note): HistoryDelta => ({ type: 'note:delete', note })),
        summary: systemSummary.childRemoved(page),
      });
    }, undefined);
  }

  /**
   * ページを新しく作る。すでにあれば何もしない（既存のページの表示名を書き換えない）。
   * 付箋を書き込めばページはできるので、これは表示名だけのページを先に作るためのもの。
   */
  createPage(input: unknown, by?: Writer): { ok: true } | { ok: false; reason: 'exists' | 'invalid title' } {
    const title = parseTitle(input ?? '');
    if (title === undefined) return { ok: false, reason: 'invalid title' };
    if (this.version > 0) return { ok: false, reason: 'exists' };
    this.migrate(by);
    this.setMeta('title', title);
    this.scheduleIndexing();
    return { ok: true };
  }

  /**
   * ページを、付箋と接続線を置いた状態で作り、D1 の索引にも反映する（最初のページ用。作った直後の
   * 一覧に出すため、索引への反映を待つ）。すでにあれば何もせず、false を返す
   */
  async createWithContent(title: string, deltas: HistoryDelta[]): Promise<boolean> {
    if (this.version > 0) return false;
    // 付箋を先に書く。断られたときに、表示名だけの空のページを残さない（残ると、作り直せない）
    const applied = await this.applyOps({
      actor: 'system',
      clientId: 'system',
      opId: crypto.randomUUID(),
      deltas,
      summary: systemSummary.pageCreated(),
    });
    if (!applied.ok) throw new Error(`could not create the page content: ${applied.reason}`);
    this.setTitle(title);
    await this.reindexInOrder(Date.now());
    return true;
  }

  /**
   * ページを削除する。付箋、接続線、履歴、表示名と、D1 の索引を消す。取り消しはできない。
   * 貼った画像は R2 に残る（どのページの画像かを記録していない）。
   */
  deletePage(
    actor = 'system',
    { admin = actor === 'system' }: { admin?: boolean } = {},
  ): Promise<{ ok: true } | { ok: false; reason: typeof REASON_PAGE_LOCKED | typeof REASON_NOT_PAGE_OWNER }> {
    // 消せるのは、作った人と管理者だけ（issue #130）。ロックと同じく、順番待ちに入る前に断る
    if (this.version > 0 && !canDeletePage(this.owner(), actor, admin)) {
      return Promise.resolve({ ok: false, reason: REASON_NOT_PAGE_OWNER });
    }
    // ロック中のページは消さない。順番待ちに入る前に断る（入ると、待っている書き込みが削除として断られる）
    if (this.isLocked()) return Promise.resolve({ ok: false, reason: REASON_PAGE_LOCKED });
    // 順番を待っている書き込みと、削除の途中で届く書き込みは、削除の後に実行させない
    // （実行すると、消したページが作り直されてしまう）
    this.deleting++;
    return this.inOrder(async (): Promise<{ ok: true } | { ok: false; reason: typeof REASON_PAGE_LOCKED }> => {
      try {
        const slug = this.slug();
        // 索引を先に消す。ここで失敗したら、ページの内容は残っているので、やり直せる
        await removePage(this.env.DB, slug);
        if (this.version > 0) await this.detachFromHierarchy(slug, actor);
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        this.version = 0;
        // 接続中のブラウザには再接続させない（再接続しても、hello の epoch が合わずに閉じられる）
        for (const ws of this.ctx.getWebSockets()) ws.close(CLOSE_PAGE_DELETED, 'page deleted');
        return { ok: true };
      } finally {
        this.deleting--;
        this.generation++;
      }
    });
  }

  /**
   * 書き込みを順番待ちに入れる。待っている間にページの削除が始まるか済んでいたら、
   * 実行せずに `deleted` を返す。
   */
  private write<T>(run: () => Promise<T>, deleted: T): Promise<T> {
    if (this.deleting > 0) return Promise.resolve(deleted);
    const generation = this.generation;
    return this.inOrder(async () =>
      this.deleting === 0 && generation === this.generation ? run() : deleted,
    );
  }

  // --- D1 の索引への反映 ---

  /**
   * 変更から少し後に、まとめて D1 へ反映する（書き込みごとには反映しない）。
   * 反映が要ることを meta の `index_clean` を消して記録し、alarm をそれより早く設定済みでなければ設定する。
   * alarm の実行中は未設定に見えるので、反映中に届いた変更は次の alarm で反映される。
   *
   * alarm は 1 つしかないので、古い付箋を消す時刻（scheduleNextAlarm）と共用している
   */
  private scheduleIndexing(): void {
    // 読むほうが書くより安いので、印があるときだけ消す（書き込みのたびに呼ばれる）
    if (this.version > 0 && this.getMeta('index_clean') !== null) this.setMeta('index_clean', null);
    this.ctx.waitUntil(this.scheduleAlarm(Date.now() + INDEX_DELAY_MS));
  }

  /**
   * alarm を `at` に設定する。それより早い時刻に設定済みなら、そのままにする。読んでから書くまでを、
   * 呼ばれた順に 1 つずつ行う（同じ書き込みから、索引への反映と新しい付箋のメールの 2 つが並んで呼ぶ。
   * 並べて行うと、両方が古い値を読み、遠い時刻が早い時刻を上書きすることがある）
   */
  private scheduleAlarm(at: number): Promise<void> {
    const run = this.alarmQueue.then(async () => {
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(at);
    });
    // 失敗しても、後の呼び出しは進める（失敗は、呼んだ側に返す）
    this.alarmQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * 次の alarm を設定する。索引への反映が残っていればその時刻、古い付箋を自動で消すページでは、
   * 最も古い付箋が期限を過ぎる時刻の、早い方。反映の分も入れるのは、scheduleIndexing と同時に
   * 動いたときに、遠い時刻で上書きして、反映を遅らせないため
   */
  private async scheduleNextAlarm(now: number): Promise<void> {
    if (this.version === 0) return;
    let at = this.getMeta('index_clean') === null ? now + INDEX_DELAY_MS : Infinity;
    const days = this.expireDays();
    // ロック中は、期限による削除を止める（外したときに、設定し直す）
    if (days !== null && !this.isLocked()) {
      const oldest = this.sql
        .exec(`SELECT min(updated_at) AS t FROM notes WHERE ${EXPIRABLE}`)
        .one().t as number | null;
      if (oldest !== null) {
        const from = Math.max(oldest, this.unlockedAt() ?? 0);
        at = Math.min(at, Math.max(from + days * DAY_MS, this.expirePausedUntil()));
      }
    }
    // 新しい付箋のメール（recordNewNotes）
    const notice = this.pendingNotice();
    if (notice !== null) at = Math.min(at, notice.since + NOTE_NOTICE_DELAY_MS);
    if (at !== Infinity) await this.scheduleAlarm(at);
  }

  /** 失敗して例外で終わると、ランタイムが間隔を空けて再実行する */
  async alarm(): Promise<void> {
    if (this.version === 0) return;
    // 更新をデプロイした直後は、Worker が要求を受けてマイグレーションを当てるより先に、前から
    // 設定してあった alarm が起きることがある。D1 を使う前に当てておく（失敗しても例外にしない）
    await ensureMigrated(this.env.DB);
    const now = Date.now();
    this.pruneOps(now);
    await this.expireNotes(now);
    if (this.version === 0) return;
    // 期限で消した付箋の記録も、同じ alarm で消す
    this.pruneTrashRecords(now);
    if (this.getMeta('index_clean') === null) await this.reindexInOrder(now);
    await this.sendNoteNotice(now);
    await this.scheduleNextAlarm(Date.now());
  }

  /**
   * D1 の索引へ反映する。書き込みや削除と同じ順番待ちに入れる（索引の書き込みが、ページの削除と
   * 前後しないようにする）
   */
  private reindexInOrder(now: number): Promise<void> {
    return this.inOrder(async () => {
      if (this.version === 0) return;
      // 反映の途中で届いた変更は、scheduleIndexing が印を消すので、次の alarm で反映される
      this.setMeta('index_clean', '1');
      try {
        await this.reindex(now);
      } catch (e) {
        if (this.version > 0) this.setMeta('index_clean', null);
        throw e;
      }
    });
  }

  /**
   * 期限を過ぎた付箋を消す（ゴミ箱以外のページでは、ゴミ箱へ移る）。子ページの付箋は消さない
   * （ページを表す付箋で、消すと子ページがルートへ戻る）。消す量は EXPIRE_BATCH_LENGTH までで、
   * 残りは、次の alarm（scheduleNextAlarm が、すぐの時刻にする）で消す
   */
  private expireNotes(now: number): Promise<void> {
    const days = this.expireDays();
    if (days === null || now < this.expirePausedUntil()) return Promise.resolve();
    return this.write(async () => {
      if (this.version === 0) return;
      // ロック中は消さない。外した後は、外した時刻から数える
      if (this.isLocked() || (this.unlockedAt() ?? 0) > now - days * DAY_MS) return;
      const rows = this.sql
        .exec<{ id: string; size: number }>(
          `SELECT id, length(text) AS size FROM notes WHERE updated_at <= ? AND ${EXPIRABLE} ORDER BY updated_at`,
          now - days * DAY_MS,
        )
        .toArray();
      const ids: string[] = [];
      let total = 0;
      for (const row of rows) {
        if (ids.length > 0 && total + row.size > EXPIRE_BATCH_LENGTH) break;
        ids.push(row.id);
        total += row.size;
      }
      if (ids.length === 0) return;
      const notes = readNotesAmong(this.sql, ids).notes.map(({ createdBy: _, updatedAt: __, ...note }) => note);
      const result = await this.applyOpsInOrder(
        {
          actor: 'system',
          clientId: 'system',
          opId: crypto.randomUUID(),
          deltas: notes.map((note): HistoryDelta => ({ type: 'note:delete', note })),
          summary: systemSummary.expired(),
        },
        { trash: true },
      );
      if (!result.ok) {
        // 同じ付箋で失敗し続けると、期限を過ぎた時刻（過去）に alarm を設定し直して、すぐに起き続ける。
        // しばらく期限の処理を止める（その間に付箋が変われば、次の書き込みの後の alarm で消せる）
        console.error('failed to remove expired notes', result.reason);
        this.setMeta('expire_paused_until', String(now + EXPIRE_RETRY_MS));
      }
    }, undefined);
  }

  /** 期限の処理を止めている時刻（expireNotes が失敗したとき）。止めていなければ 0 */
  private expirePausedUntil(): number {
    return Number(this.getMeta('expire_paused_until') ?? 0);
  }

  /**
   * ゴミ箱の記録の後始末。ゴミ箱の付箋は TRASH_EXPIRE_DAYS で消えるので、それより古い `trashed` は
   * 使われない。`trash_origins` は、ゴミ箱から付箋がなくなったら消す
   */
  private pruneTrashRecords(now: number): void {
    this.sql.exec(`DELETE FROM trashed WHERE trashed_at < ?`, now - (TRASH_EXPIRE_DAYS + 1) * DAY_MS);
    // trash_origins はゴミ箱のページだけが使う
    if (isTrash(this.slug())) this.sql.exec(`DELETE FROM trash_origins WHERE note_id NOT IN (SELECT id FROM notes)`);
  }

  /** 保持期間を過ぎた ops を消す。直近の分は期間を過ぎていても残す */
  private pruneOps(now: number): void {
    this.sql.exec(
      `DELETE FROM ops WHERE created_at < ? AND seq <= ?`,
      now - OPS_RETENTION_MS,
      this.getSeq() - OPS_RETENTION_COUNT,
    );
  }

  private async reindex(now: number): Promise<void> {
    const slug = this.slug();
    // ゴミ箱は、一覧、検索、リンクの索引に出さない（消した付箋が、検索に出ないようにする）
    if (isTrash(slug)) return;
    const title = this.getMeta('title');
    const notes = readNotes(this.sql);
    const row: PageRow = {
      title,
      color: this.getMeta('color'),
      parent: this.getMeta('parent'),
      layout: buildLayout(notes),
      noteCount: notes.length,
      now,
      owner: this.owner(),
    };

    const content = await buildPageContent(slug, notes.map((note) => note.text), this.env.SITE_ORIGIN);
    const hash = await contentHash(title, content);
    // 付箋の移動や色の変更では、検索とリンクに関わる内容は変わらない。そのときは全文検索と
    // リンクの索引を書き直さない（ページの行が D1 にないときは作り直す）
    const unchanged = hash === this.getMeta('index_hash');
    if (!unchanged || !(await touchPage(this.env.DB, slug, row))) {
      await writePage(this.env.DB, slug, content, row);
      this.setMeta('index_hash', hash);
    }
    const placed = new Set(notes.map(childPageOf).filter((page) => page !== undefined));
    await this.reconcileChildren(slug, placed);
    await this.healParent(row.parent);
    // 親ページにある自分の付箋の色が、合っていなければ合わせる（合わせ損ねた分と、色をそろえる
    // ようにする前に付けた色）。色を付けていないページでは、付箋の色のままにする
    if (row.color !== null) await this.recolorOwnNote('system', false);
  }

  /**
   * 親ページがもうなければ、ルートへ戻る。親ページの削除のときに、clearParent が届かなかった場合に
   * 効く（そのままだと、存在しない親を指したままで、一覧に出ない）。次の索引の更新で、D1 にも反映する
   */
  private async healParent(parent: string | null): Promise<void> {
    if (parent === null || (await this.env.PAGE.getByName(parent).getPageRef()) !== null) return;
    this.setMeta('parent', null);
    this.scheduleIndexing();
  }

  /**
   * 索引の上ではこのページの子なのに、子ページの付箋がないページを、ルートへ戻す。
   * 付箋を消した後の clearParent が失敗した場合の、食い違いを直す
   */
  private async reconcileChildren(slug: string, placed: Set<string>): Promise<void> {
    const stale = (await indexedChildren(this.env.DB, slug)).filter((page) => !placed.has(page));
    for (const page of stale) await this.env.PAGE.getByName(page).clearParent(slug);
  }

  /**
   * 唯一の書き込み口。ブラウザ（WebSocket）からも MCP からも、これを通して変更する。
   *
   * サニタイズは非同期で、かかる時間が text によって違う。待っている間に後続の呼び出しが
   * 先に保存まで進むと、同じクライアントの操作が送信順に適用されなくなる（作成より先に
   * その付箋の更新が処理されるなど）ので、呼び出しを 1 つずつ順に処理する。
   */
  /**
   * 付箋にリアクションを付ける（`on` が false なら外す）。同じ人（主体と委任者）は、付箋 1 枚につき種類ごとに
   * 1 つ。付けてあるものを付ける、付けていないものを外すのは、何もしない（成功を返す）。
   * **付箋の変更ではない**ので、ops に記録せず、付箋の書き込み者と更新日時も変えない。変わったら、
   * 接続中のブラウザへ `reactions` のメッセージで届ける。付箋の今のリアクションを返す
   */
  react(input: {
    actor: string;
    delegate?: string;
    noteId: string;
    kind: unknown;
    on: boolean;
  }): Promise<{ ok: true; reactions: Reaction[] } | { ok: false; reason: string }> {
    return this.write(
      async () => {
        if (!isReactionKind(input.kind)) return { ok: false as const, reason: 'invalid reaction' };
        if (this.version === 0) return { ok: false as const, reason: REASON_PAGE_NOT_FOUND };
        const { actor, noteId, kind, on } = input;
        if (!this.sql.exec(`SELECT 1 FROM notes WHERE id = ?`, noteId).toArray().length) {
          return { ok: false as const, reason: `note not found: ${noteId}` };
        }
        const delegate = input.delegate ?? '';
        const cursor = on
          ? this.sql.exec(
              `INSERT OR IGNORE INTO reactions (note_id, kind, actor, delegate, created_at) VALUES (?, ?, ?, ?, ?)`,
              noteId, kind, actor, delegate, Date.now(),
            )
          : this.sql.exec(
              `DELETE FROM reactions WHERE note_id = ? AND kind = ? AND actor = ? AND delegate = ?`,
              noteId, kind, actor, delegate,
            );
        const reactions = readReactions(this.sql, [noteId]).get(noteId) ?? [];
        if (cursor.rowsWritten > 0) {
          this.broadcast(JSON.stringify({ type: 'reactions', reactions: { [noteId]: reactions } } satisfies ServerMsg));
        }
        return { ok: true as const, reactions };
      },
      { ok: false, reason: REASON_PAGE_DELETED },
    );
  }

  applyOps(input: ApplyInput): Promise<ApplyResult> {
    return this.write(() => this.applyOpsInOrder(input, { trash: true, respectLock: true }), {
      ok: false, reason: REASON_PAGE_DELETED,
    });
  }

  // --- ゴミ箱（src/shared/trash.ts） ---
  //
  // ゴミ箱のページの DO は、他のページの DO の順番待ちに入らない（ゴミ箱の書き込みから、他のページの
  // 書き込みを呼ばない）。他のページの DO は、自分の順番待ちの中からゴミ箱の書き込みを呼ぶので、
  // 逆向きの呼び出しを足すと、互いに待って止まることがある。

  /**
   * 消した付箋を、ゴミ箱へ移す（applyOpsInOrder の `trash`）。付箋どうしをつなぐ接続線も一緒に移す。
   * 子ページの付箋は移さない（ページを表す付箋で、ゴミ箱に置くと、ゴミ箱の子ページになる）。
   *
   * 消した後に呼ぶので、失敗しても消した操作は取り消さない。消した付箋は、その操作の記録（ops）に
   * 残っていて、操作の履歴から取り消せば戻る
   */
  private async sendToTrash(applied: HistoryDelta[], authors: ReadonlyMap<string, Author>, by: Writer) {
    const slug = this.slug();
    if (isTrash(slug)) return;
    const notes = applied.flatMap((d) => (d.type === 'note:delete' && isExpirable(d.note) ? [d.note] : []));
    if (notes.length === 0) return;
    const ids = new Set(notes.map((note) => note.id));
    const edges = applied.flatMap((d) =>
      d.type === 'edge:delete' && ids.has(d.edge.from) && ids.has(d.edge.to) ? [d.edge] : [],
    );
    try {
      const placed = await this.env.PAGE.getByName(TRASH_SLUG).trashNotes({
        ...by,
        from: slug,
        notes: notes.map((note) => ({ ...note, ...(authors.get(note.id) ?? { createdBy: null, delegate: null }) })),
        edges,
      });
      const now = Date.now();
      for (const [noteId, trashId] of placed) {
        this.sql.exec(
          `INSERT OR REPLACE INTO trashed (note_id, trash_id, trashed_at) VALUES (?, ?, ?)`,
          noteId, trashId, now,
        );
      }
    } catch (e) {
      console.error('failed to move deleted notes to the trash', slug, e);
    }
  }

  /**
   * ゴミ箱へ移した付箋が、このページに戻ったら（ブラウザの Undo、操作の取り消し）、ゴミ箱の写しを消す。
   * 消さないと、Undo のたびに、ゴミ箱に同じ付箋が残る。失敗しても、書き込みは取り消さない
   */
  private async untrash(applied: HistoryDelta[], by: Writer): Promise<void> {
    const created = createdNoteIds(applied);
    if (created.length === 0) return;
    const rows = this.sql
      .exec<{ note_id: string; trash_id: string }>(
        `SELECT note_id, trash_id FROM trashed WHERE note_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(created),
      )
      .toArray();
    if (rows.length === 0) return;
    this.forgetTrashed(rows.map((row) => row.note_id));
    const slug = this.slug();
    try {
      const removed = await this.env.PAGE.getByName(TRASH_SLUG).removeNotes({
        ...by,
        clientId: 'system',
        opId: crypto.randomUUID(),
        noteIds: rows.map((row) => row.trash_id),
        versions: null,
        to: slug,
        summary: systemSummary.untrashed(slug),
      });
      if (!removed.ok) console.warn('could not remove restored notes from the trash', slug, removed.reason);
    } catch (e) {
      console.error('failed to remove restored notes from the trash', slug, e);
    }
  }

  /** ゴミ箱へ移した付箋の記録（`trashed`）から、`noteIds` を消す */
  private forgetTrashed(noteIds: string[]): void {
    this.sql.exec(`DELETE FROM trashed WHERE note_id IN (SELECT value FROM json_each(?))`, JSON.stringify(noteIds));
  }

  /**
   * 他のページで消した付箋を、ゴミ箱（このページ）に置く。新しい id にして、今ある付箋の下に置く。
   * 作成者は引き継ぐ。元のページと、元の id と位置を `trash_origins` に記録する（元のページへ戻すときに使う）。
   * 元のページでの id から、ゴミ箱での id への対応を返す
   */
  trashNotes(input: Writer & {
    from: string;
    notes: (WemaNote & Author)[];
    edges: WemaEdge[];
  }): Promise<[string, string][]> {
    return this.write(async () => {
      const newIds = new Map<string, string>();
      const authors = new Map<string, Author>();
      /** ゴミ箱での id、元の id、元の位置（placeBelowNotes でずらす前） */
      const origins: [string, string, number, number][] = [];
      const notes = input.notes.map(({ createdBy, delegate, ...note }) => {
        const id = crypto.randomUUID();
        newIds.set(note.id, id);
        authors.set(id, { createdBy, delegate });
        origins.push([id, note.id, note.x, note.y]);
        return { ...note, id };
      });
      const edges = input.edges.map((edge) => ({
        ...edge, id: crypto.randomUUID(), from: newIds.get(edge.from)!, to: newIds.get(edge.to)!,
      }));
      const result = await this.applyOpsInOrder(
        {
          actor: input.actor,
          delegate: input.delegate,
          clientId: 'system',
          opId: crypto.randomUUID(),
          deltas: [
            ...notes.map((note) => ({ type: 'note:create', note })),
            ...edges.map((edge) => ({ type: 'edge:create', edge })),
          ],
          summary: systemSummary.trashed(input.from),
        },
        { prepare: (deltas) => this.placeBelowNotes(deltas), authors },
      );
      if (!result.ok) throw new Error(`could not put the notes in the trash: ${result.reason}`);
      for (const [id, originalId, x, y] of origins) {
        this.sql.exec(
          `INSERT OR REPLACE INTO trash_origins (note_id, page, original_id, x, y) VALUES (?, ?, ?, ?, ?)`,
          id, input.from, originalId, x, y,
        );
      }
      return [...newIds];
    }, []);
  }

  /**
   * ゴミ箱の付箋 `ids` が、元はどのページのどの付箋だったか。記録のない付箋は、結果に入らない。
   * 付箋がもうなくても、記録が残っていれば返す（戻した直後の送り直しを、記録済みの結果で返せるようにする。
   * 記録は、次の alarm で消える）
   */
  trashOrigins(ids: string[]): { noteId: string; page: string; originalId: string; x: number; y: number }[] {
    if (this.version === 0) return [];
    return this.sql
      .exec<{ noteId: string; page: string; originalId: string; x: number; y: number }>(
        `SELECT note_id AS noteId, page, original_id AS originalId, x, y FROM trash_origins
         WHERE note_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
      )
      .toArray();
  }

  /**
   * 他のページから移す（写す）付箋と、その間の接続線を受け取って置く。互いの位置関係は保ち、
   * 今ある付箋の下に置く（送る側は、このページの付箋の位置を知らない）。
   * ページがまだ作られていなければ、作らずに断る。
   *
   * 付箋の中身を送る側が渡す形なので、作成者は送った人になる。画面は takeNotes（Worker の
   * transferNotes）を使う。これは、更新の前に開いた画面のタブが使う
   */
  receiveNotes(input: ReceiveInput): Promise<ApplyResult> {
    return this.write(
      async () => {
        const { notes, edges, from, ...sender } = input;
        if (!Array.isArray(notes) || !Array.isArray(edges)) {
          return { ok: false, reason: 'notes and edges must be arrays' };
        }
        return this.applyOpsInOrder(
          {
            ...sender,
            deltas: [
              ...notes.map((note: unknown) => ({ type: 'note:create', note })),
              ...edges.map((edge: unknown) => ({ type: 'edge:create', edge })),
            ],
            summary: systemSummary.notesReceived(from),
            mustExist: true,
          },
          { prepare: (deltas) => this.placeBelowNotes(deltas), respectLock: true },
        );
      },
      // 呼び出し側（Worker）は、ページがないときと同じに扱う
      { ok: false, reason: REASON_PAGE_NOT_FOUND },
    );
  }

  /**
   * 他のページ（`from`）の付箋を読んで、このページに置く。置き方は receiveNotes と同じ。
   * 付箋の中身と作成者は、元のページの DO から読む（送る側の申告を使わない）。
   * 元のページからは消さない（消すのは、置けた後に、Worker が removeNotes で行う）。
   * 子ページを表す付箋は、置かずに断る（ページの親が変わることになる）
   */
  takeNotes(input: TakeInput): Promise<TakeResult> {
    const pageNotFound = { ok: false, reason: REASON_PAGE_NOT_FOUND, notFound: true } as const;
    return this.write(async (): Promise<TakeResult> => {
      const { actor, clientId, opId, from, noteIds } = input;
      if (this.version === 0) return pageNotFound;
      // 同じ操作の再送。元のページの付箋は、前の送信で消えていることがあるので、読みに行かない
      const done = this.findOp(actor, clientId, opId);
      if (done) {
        const noteIds = createdNoteIds(JSON.parse(done.body as string));
        return { ok: true, seq: done.seq as number, noteIds, versions: null };
      }
      if (from === this.slug()) return { ok: false, reason: 'cannot move notes to the same page' };

      // 元のページの読み取りは、向こうの順番待ちに入らない。向こうの書き込みが、こちらの順番待ちを
      // 待っていることがあるため（入ると、互いに待って止まる）。読んだ後に向こうで変わった付箋は、
      // removeNotes が版を比べて、消さずに残す
      const source = await this.env.PAGE.getByName(from).notesAmong(noteIds);
      if (!source) return { ok: false, reason: `page not found: ${from}`, notFound: true };
      // ロック中のページからは、写せるが、移せない（置いた後に、元のページから消せない）
      if (source.locked && input.keepAuthors) return { ok: false, reason: `${REASON_PAGE_LOCKED}: ${from}`, locked: true };
      if (this.isLocked()) return { ok: false, reason: REASON_PAGE_LOCKED, locked: true };
      return this.placeTaken(input, source);
    }, pageNotFound);
  }

  /**
   * 付箋 `ids` と、その付箋どうしをつなぐ接続線。他のページが、移す付箋を読む（takeNotes）。
   * ページがまだ作られていなければ null
   */
  notesAmong(ids: string[]): { notes: TakenNote[]; edges: WemaEdge[]; locked: boolean } | null {
    return this.version === 0 ? null : { ...readNotesAmong(this.sql, ids), locked: this.isLocked() };
  }

  /** takeNotes で読んだ付箋を、新しい id にして置く */
  private async placeTaken(input: TakeInput, source: { notes: TakenNote[]; edges: WemaEdge[] }): Promise<TakeResult> {
    const { from, noteIds, positions, keepAuthors, summary, placeAs, ...sender } = input;
    const byId = new Map(source.notes.map((note) => [note.id, note]));
    /** 元のページでの id から、このページでの id（同じ付箋を 2 回写しても、重ならない） */
    const newIds = new Map<string, string>();
    const authors = new Map<string, Author>();
    const versions: NoteVersions = {};
    const notes: WemaNote[] = [];
    for (const id of noteIds) {
      const found = byId.get(id);
      if (!found) return { ok: false, reason: `note not found: ${id}`, notFound: true };
      if (childPageOf(found) !== undefined) return { ok: false, reason: `cannot move a child page note: ${id}` };
      const { createdBy, delegate, updatedAt, ...note } = found;
      const place = placeAs?.get(id);
      const newId = place?.id ?? crypto.randomUUID();
      newIds.set(id, newId);
      notes.push({ ...note, ...(place ? { x: place.x, y: place.y } : positions.get(id)), id: newId });
      if (keepAuthors) authors.set(newId, { createdBy, delegate });
      versions[id] = updatedAt;
    }
    // 読んだ接続線は、送る付箋どうしをつなぐものだけ（残る付箋との接続線は、置かない）
    const edges = source.edges.map((edge) => ({
      ...edge, id: crypto.randomUUID(), from: newIds.get(edge.from)!, to: newIds.get(edge.to)!,
    }));

    const result = await this.applyOpsInOrder(
      {
        ...sender,
        deltas: [
          ...notes.map((note) => ({ type: 'note:create', note })),
          ...edges.map((edge) => ({ type: 'edge:create', edge })),
        ],
        summary: summary ?? systemSummary.notesReceived(from),
        mustExist: true,
      },
      { prepare: placeAs ? undefined : (deltas) => this.placeBelowNotes(deltas), authors, respectLock: true },
    );
    if (!result.ok) {
      return { ok: false, reason: result.reason, ...(result.reason === REASON_PAGE_LOCKED ? { locked: true } : {}) };
    }
    // ゴミ箱から戻した付箋は、ゴミ箱へ移した記録を消す（戻した付箋を、Undo の戻りと見なさない）
    if (placeAs) this.forgetTrashed(createdNoteIds(result.deltas));
    return { ok: true, seq: result.seq, noteIds: createdNoteIds(result.deltas), versions };
  }

  /**
   * 他のページへ移した付箋を、このページから消す（takeNotes で置けた後に、Worker が呼ぶ）。
   * 付箋を読むのは、順番待ちに入ってから。同じ opId で送り直しても、二重には記録しない
   */
  removeNotes(input: RemoveInput): Promise<RemoveResult> {
    return this.write(async (): Promise<RemoveResult> => {
      const { noteIds, versions, to, summary, ...sender } = input;
      if (this.version === 0) return { ok: false, reason: REASON_PAGE_NOT_FOUND };
      // 同じ操作の再送。付箋は前の送信で消えている
      const done = this.findOp(sender.actor, sender.clientId, sender.opId);
      if (done) return { ok: true, seq: done.seq as number, kept: [] };

      const current = new Map(readNotesAmong(this.sql, noteIds).notes.map((note) => [note.id, note]));
      // 読んだ後に変わった付箋と、誰かが消した付箋（同時に別のページへ移した場合を含む）は消さない
      const kept = versions ? noteIds.filter((id) => current.get(id)?.updatedAt !== versions[id]) : [];
      const keptSet = new Set(kept);
      const notes = [...current.values()]
        .filter((note) => !keptSet.has(note.id))
        .map(({ createdBy: _, delegate: __, updatedAt: ___, ...note }) => note);
      // 空のデルタは記録できない
      if (notes.length === 0) return { ok: true, seq: null, kept };
      const result = await this.applyOpsInOrder(
        {
          ...sender,
          deltas: notes.map((note): HistoryDelta => ({ type: 'note:delete', note })),
          summary: summary ?? systemSummary.notesSent(to),
          mustExist: true,
        },
        { respectLock: true },
      );
      if (!result.ok) return { ok: false, reason: result.reason };
      return { ok: true, seq: result.deltas.length > 0 ? result.seq : null, kept };
    }, { ok: false, reason: REASON_PAGE_NOT_FOUND });
  }

  /** 作成のデルタの付箋を、互いの位置関係を保ったまま、今ある付箋の下へずらす */
  private placeBelowNotes(deltas: HistoryDelta[]): void {
    placeBelow(
      createdNotes(deltas),
      this.sql
        .exec<{ left: number | null; bottom: number | null }>(`SELECT min(x) AS left, max(y + height) AS bottom FROM notes`)
        .one(),
    );
  }

  /** 前の書き込みが終わってから `run` を始める */
  private inOrder<T>(run: () => Promise<T>): Promise<T> {
    const result = this.applyQueue.then(run);
    // 結果（大きなデルタを含む）を次の呼び出しまで掴まないよう、値を捨てて繋ぐ
    this.applyQueue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /** 同じ送信元の同じ操作が記録済みなら、その行を返す */
  private findOp(actor: string, clientId: string, opId: string) {
    return this.sql
      .exec(
        // clientId はクライアントの自己申告なので、主体も合わせて同じ送信元かを判定する
        `SELECT seq, reverts, body, fixups FROM ops
         WHERE actor = ? AND client_id = ? AND op_id = ?`,
        actor, clientId, opId,
      )
      .toArray()[0];
  }

  /**
   * 適用したデルタを ops に記録し、seq を進める。`transactionSync` の中で呼ぶこと。
   * 戻り値の `deliver` は、トランザクションが確定してから呼ぶ（接続中のクライアントへの配信）。
   */
  private recordOp(
    op: Writer & { clientId: string; opId: string; summary?: string; reverts?: number },
    deltas: HistoryDelta[],
    fixups: HistoryDelta[],
    now: number,
  ): { seq: number; deliver: () => void } {
    const body = JSON.stringify(deltas);
    const fixupsJson = fixups.length > 0 ? JSON.stringify(fixups) : null;
    if (exceedsBytes(body + (fixupsJson ?? ''), MAX_OP_BYTES)) {
      throw new RejectError('operation too large');
    }
    const summary = op.summary?.slice(0, MAX_SUMMARY_LENGTH);
    const seq = this.getSeq() + 1;
    this.setMeta('seq', String(seq));
    this.sql.exec(
      `INSERT INTO ops (seq, actor, delegate, client_id, op_id, summary, reverts, created_at, body, fixups)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      seq, op.actor, op.delegate ?? null, op.clientId, op.opId, summary ?? null, op.reverts ?? null, now, body,
      fixupsJson,
    );
    const head: OpsHead = {
      type: 'ops', seq, actor: op.actor, delegate: op.delegate ?? undefined, clientId: op.clientId, opId: op.opId,
      createdAt: now, summary, reverts: op.reverts,
    };
    const deliver = () => {
      // fixups は送信元にだけ付ける
      this.broadcast(opsJson(head, body, null), {
        actor: op.actor,
        clientId: op.clientId,
        toSender: opsJson(head, body, fixupsJson),
      });
      this.scheduleIndexing();
    };
    return { seq, deliver };
  }

  /**
   * @param options.prepare 検証の済んだデルタを、適用する前に書き換える（今あるボードに合わせた位置決めなど）。
   *   同じ操作の再送（適用済み）では、呼ばない
   * @param options.matchColors 適用した後に、子ページの色と、その付箋の色をそろえる（matchChildColors）。既定は true
   * @param options.authors 作成する付箋の作成者（付箋の id から）。applyDeltas を参照
   * @param options.trash 人や agent の操作として扱う。消した付箋をゴミ箱へ移し（sendToTrash）、ゴミ箱へ
   *   移した付箋が戻ったら、ゴミ箱の写しを消す（untrash）。他のページへの移動、子ページの削除に伴う
   *   付箋の削除、ゴミ箱への受け入れでは、付けない
   * @param options.respectLock ページがロックされていたら、`REASON_PAGE_LOCKED` で断る。人や agent の
   *   書き込み（applyOps、付箋の移動の送り先と送り元）で付ける。サーバーが他のページに合わせて行う
   *   書き込み（子ページの付箋の色、子ページの削除に伴う付箋の削除）と、期限による削除では付けない
   */
  private async applyOpsInOrder(
    input: ApplyInput,
    options: {
      prepare?: (deltas: HistoryDelta[]) => void;
      matchColors?: boolean;
      authors?: ReadonlyMap<string, Author>;
      trash?: boolean;
      respectLock?: boolean;
    } = {},
  ): Promise<ApplyResult> {
    const { prepare, matchColors = true, authors, trash = false, respectLock = false } = options;
    let deltas: HistoryDelta[];
    let sanitized: Sanitized;
    try {
      parseId(input.clientId, 'clientId');
      parseId(input.opId, 'opId');
      deltas = parseDeltas(input.deltas);
      sanitized = await sanitizeDeltas(deltas);
    } catch (e) {
      if (e instanceof RejectError || e instanceof SanitizeError) {
        return { ok: false, reason: e.message };
      }
      throw e;
    }

    if (input.mustExist && this.version === 0) return { ok: false, reason: REASON_PAGE_NOT_FOUND };
    this.migrate(input);

    // 再接続後の再送。適用済みの結果をそのまま返す
    const done = this.findOp(input.actor, input.clientId, input.opId);
    if (done) {
      return {
        ok: true,
        seq: done.seq as number,
        deltas: JSON.parse(done.body as string),
        fixups: done.fixups ? JSON.parse(done.fixups as string) : [],
        broadcast: false,
      };
    }

    // 子ページを子にする（withChildren）より前に断る
    if (respectLock && this.isLocked()) return { ok: false, reason: REASON_PAGE_LOCKED };
    prepare?.(deltas);

    let removedAuthors: ReadonlyMap<string, Author> = new Map();
    const apply = (): ApplyResult => {
      let deliver: (() => void) | undefined;
      // 子ページを子にするのを待つ間に、ロックされることがある
      if (respectLock && this.isLocked()) return { ok: false, reason: REASON_PAGE_LOCKED };
      try {
        const result = this.ctx.storage.transactionSync((): ApplyResult => {
          const now = Date.now();
          const applied = applyDeltas(
            this.sql, deltas, input.actor, now, sanitized.cleanBefore, authors, input.delegate ?? null,
          );
          removedAuthors = applied.removedAuthors;
          const fixups = [...sanitized.fixups, ...applied.fixups];
          if (applied.deltas.length === 0) {
            return { ok: true, seq: this.getSeq(), deltas: [], fixups, broadcast: false };
          }
          const recorded = this.recordOp(input, applied.deltas, fixups, now);
          deliver = recorded.deliver;
          return { ok: true, seq: recorded.seq, deltas: applied.deltas, fixups, broadcast: true };
        });
        // トランザクションが確定してから配信する。保存と同じ同期の区間なので、順序は seq の順になる
        deliver?.();
        return result;
      } catch (e) {
        if (e instanceof RejectError) return { ok: false, reason: e.message, current: e.current };
        throw e;
      }
    };
    const result = await this.withChildren(deltas, apply, (reason): ApplyResult => ({ ok: false, reason }));
    // 同じ操作の再送と、何も変えなかった操作では、そろえ直さない
    if (matchColors && result.ok && result.broadcast) await this.matchChildColors(result.deltas, input.actor);
    if (trash && result.ok && result.broadcast) {
      const by = { actor: input.actor, delegate: input.delegate };
      await this.sendToTrash(result.deltas, removedAuthors, by);
      await this.untrash(result.deltas, by);
    }
    if (result.ok && result.broadcast) this.recordNewNotes(result.seq, result.deltas, input);
    return result;
  }

  // --- 新しい付箋のメール（issue #131。src/worker/mail.ts） ---

  /**
   * ほかの人が付箋を足したら、その操作から数え始める。付箋のたびには送らず、最初の付箋から
   * NOTE_NOTICE_DELAY_MS 後の alarm で、その間の操作の履歴を数えて 1 通にする（数えるのは送るとき。
   * 書き込みのたびに記録を書き換えない）。作った人のいないページと、作った人（とその代理の agent）の
   * 付箋では数え始めない。受け取るかどうか（プロフィールの設定）も、送るときに確かめる（書き込みの
   * たびに D1 を読まないため）
   */
  private recordNewNotes(seq: number, deltas: HistoryDelta[], by: Writer): void {
    if (!canSendMail(this.env) || this.getMeta('note_notice') !== null) return;
    const owner = this.owner();
    if (owner === null || createdNotes(deltas).length === 0 || isWriterOf(owner, by)) return;
    const notice: PendingNotice = { since: Date.now(), fromSeq: seq, origin: this.knownOrigin() };
    this.setMeta('note_notice', JSON.stringify(notice));
    this.ctx.waitUntil(this.scheduleAlarm(notice.since + NOTE_NOTICE_DELAY_MS));
  }

  /**
   * 今つながっている接続から分かる、サイトのオリジン。誰もつながっていなければ undefined
   * （MCP だけで書かれているページなど）
   */
  private knownOrigin(): string | undefined {
    for (const ws of this.ctx.getWebSockets()) {
      const { origin } = ws.deserializeAttachment() as Attachment;
      if (origin) return origin;
    }
    return undefined;
  }

  /**
   * `fromSeq` からの操作で、作った人でない人が足し、今もページにある付箋の数と、足した人（先に足した
   * 順）。取り消した操作と、取り消しの操作は数えない。同じ付箋を作り直した（削除を戻した）ときは、
   * 最初に足した人の 1 枚として数える
   */
  private newNotesSince(fromSeq: number, owner: string): { count: number; writers: string[] } {
    const rows = this.sql
      .exec<{ actor: string; delegate: string | null; body: string }>(
        'SELECT actor, delegate, body FROM ops WHERE seq >= ? AND reverted_by IS NULL AND reverts IS NULL ORDER BY seq',
        fromSeq,
      )
      .toArray();
    /** 付箋の id から、足した人 */
    const added = new Map<string, string>();
    for (const row of rows) {
      if (isWriterOf(owner, row)) continue;
      for (const note of createdNotes(JSON.parse(row.body) as HistoryDelta[])) {
        if (!added.has(note.id)) added.set(note.id, ownerOf(row) ?? row.actor);
      }
    }
    let count = 0;
    const writers = new Set<string>();
    for (const [id, writer] of added) {
      if (this.sql.exec('SELECT 1 FROM notes WHERE id = ?', id).toArray().length === 0) continue;
      count++;
      writers.add(writer);
    }
    return { count, writers: [...writers] };
  }

  private pendingNotice(): PendingNotice | null {
    if (this.version === 0) return null;
    const raw = this.getMeta('note_notice');
    return raw === null ? null : (JSON.parse(raw) as PendingNotice);
  }

  /**
   * 時刻が来ていれば、数え始めてからの付箋をメールで知らせる。受け取らない人と、承認待ちか拒否された
   * 人には、送らずに忘れる。D1 を読めなければ記録を残し、alarm の再実行で送り直す
   */
  private async sendNoteNotice(now: number): Promise<void> {
    const pending = this.pendingNotice();
    if (pending === null || now < pending.since + NOTE_NOTICE_DELAY_MS) return;
    const owner = this.owner();
    const email = owner === null ? undefined : emailOfActor(owner);
    const config = configForPages();
    // 管理者と、承認が無効なサイトでは、表の状態を見ない（管理者になる前の行や、承認を有効にしていた頃の
    // 行が残っていることがある）
    const checkRefused = config.approval && !isAdmin(config, email);
    const [notice, refused] =
      email === undefined
        ? [null, false]
        : await Promise.all([noteNoticeOf(this.env.DB, email), checkRefused && isRefused(this.env.DB, email)]);
    // D1 を待つ間に、ページが消されていることがある
    if (this.version === 0) return;
    // 数えるのと消すのは、待たずに続けて行う（間に届いた付箋を、どちらの知らせからも漏らさない）。
    // 消した後に送るのに失敗しても、送り直さない（同じ知らせが重ならないように）
    const found = owner !== null && notice !== null && !refused ? this.newNotesSince(pending.fromSeq, owner) : null;
    this.setMeta('note_notice', null);
    if (email === undefined || notice === null || found === null || found.count === 0) return;
    const slug = this.slug();
    const page = this.getMeta('title') ?? slug;
    const shown = found.writers.slice(0, MAX_NOTICE_WRITERS);
    // 表示名を引けなくても、email の `@` より前で送る
    const names = await profilesOfActors(this.env.DB, shown).catch(() => new Map<string, Profile>());
    const writers = shown.map((actor) => ({ name: nameOrDefault(names.get(actor)?.name, actor), person: !isAgentActor(actor) }));
    const text = mailText(notice.lang);
    const site = config.siteName;
    await sendMail(
      this.env,
      {
        to: email,
        subject: text.notesSubject(site, page, found.count),
        text: text.notesText(
          page,
          found.count,
          writerList(notice.lang, writers, found.writers.length - shown.length),
          // SITE_ORIGIN が空なら、接続から分かったオリジン（どちらも無ければパスだけ）
          siteUrl(this.env.SITE_ORIGIN || pending.origin || this.knownOrigin(), `/p/${slug}`),
        ),
      },
      site,
    );
  }

  // --- 取り消しと履歴 ---

  /**
   * 最近の操作を新しい順に返す。`agentOnly` なら agent（MCP 経由）の操作に、
   * `actor` を指定するとその主体の操作に絞る。`delegate` を指定すると（null を含む）、委任者でも絞る。
   */
  listOps(
    options: { limit?: number; agentOnly?: boolean; actor?: string; delegate?: string | null } = {},
  ): OpSummary[] {
    if (this.version === 0) return [];
    return this.sql
      .exec(
        `SELECT seq, actor, delegate, summary, reverts, reverted_by, created_at FROM ops
         WHERE (?1 = 0 OR substr(actor, 1, 6) = 'agent:') AND (?2 IS NULL OR actor = ?2)
           AND (?4 = 0 OR delegate IS ?5)
         ORDER BY seq DESC LIMIT ?3`,
        options.agentOnly ? 1 : 0, options.actor ?? null,
        clampLimit(options.limit, DEFAULT_LIST_OPS, MAX_LIST_OPS),
        options.delegate === undefined ? 0 : 1, options.delegate ?? null,
      )
      .toArray()
      .map((row) => ({
        seq: row.seq as number,
        actor: row.actor as string,
        delegate: row.delegate as string | null,
        summary: row.summary as string | null,
        reverts: row.reverts as number | null,
        revertedBy: row.reverted_by as number | null,
        createdAt: row.created_at as number,
      }));
  }

  /**
   * 記録済みの操作を取り消す。逆向きのデルタを新しい操作として適用する。
   * その後に変更された付箋や接続線は取り消さず、`skipped` で返す（部分適用）。
   */
  revert(input: RevertInput): Promise<RevertResult> {
    return this.write(() => this.revertInOrder(input), {
      ok: false, code: 'not-found', reason: REASON_PAGE_DELETED,
    });
  }

  private async revertInOrder(input: RevertInput): Promise<RevertResult> {
    const fail = (code: RevertFailure, reason: string): RevertResult => ({ ok: false, code, reason });
    const notFound = () => fail('not-found', 'operation not found');
    const { seq: target, actor, clientId, opId } = input;
    const delegate = input.delegate ?? null;
    const by: Writer = { actor, delegate: input.delegate };
    try {
      parseId(clientId, 'clientId');
      parseId(opId, 'opId');
      if (this.version === 0 || !Number.isInteger(target)) return notFound();
      if (this.isLocked()) return fail('locked', REASON_PAGE_LOCKED);

      const done = this.findOp(actor, clientId, opId);
      if (done) {
        // 同じ opId を別の操作に使い回した場合。成功として返すと、実行されていないのに
        // 取り消せたように見える
        if (done.reverts !== target) return fail('invalid', 'opId already used');
        // 再送。記録済みの結果を返す（skipped は残していない）
        const applied = this.sql
          .exec(`SELECT json_array_length(body) AS n FROM ops WHERE seq = ?`, done.seq)
          .one().n as number;
        return { ok: true, seq: done.seq as number, applied, skipped: [] };
      }

      // 記録済みの body は変わらないので、トランザクションの前に読んでよい
      const row = this.sql.exec(`SELECT body FROM ops WHERE seq = ?`, target).toArray()[0];
      if (!row) return notFound();
      const inverse = invertDeltas(JSON.parse(row.body as string));
      // 戻す text も、今のサニタイズの規則を通す
      await sanitizeDeltas(inverse, { cleanBefore: false });

      /** 適用して記録したデルタ */
      let reverted: HistoryDelta[] = [];
      const apply = (): RevertResult => {
        let deliver: (() => void) | undefined;
        const result = this.ctx.storage.transactionSync((): RevertResult => {
          // 対象の状態は、サニタイズを待った後のここで確かめる
          const op = this.sql
            .exec(`SELECT actor, delegate, reverted_by FROM ops WHERE seq = ?`, target)
            .toArray()[0];
          if (!op) return notFound();
          if (this.isLocked()) return fail('locked', REASON_PAGE_LOCKED);
          if (op.reverted_by !== null) return fail('conflict', 'already reverted');
          if (input.ownOnly && (op.actor !== actor || op.delegate !== delegate)) {
            return fail('forbidden', 'not your operation');
          }

          const now = Date.now();
          const { deltas, skipped } = applyRevert(this.sql, inverse, actor, now, delegate);
          if (deltas.length === 0) return { ok: true, seq: null, applied: 0, skipped };
          reverted = deltas;

          const summary = input.summary ?? systemSummary.revert(target);
          const recorded = this.recordOp({ ...by, clientId, opId, summary, reverts: target }, deltas, [], now);
          // 取り消しを取り消した場合は、元の操作の内容が戻るので、元の操作をもう一度取り消せるようにする
          this.sql.exec(`UPDATE ops SET reverted_by = NULL WHERE reverted_by = ?`, target);
          this.sql.exec(`UPDATE ops SET reverted_by = ? WHERE seq = ?`, recorded.seq, target);
          deliver = recorded.deliver;
          return { ok: true, seq: recorded.seq, applied: deltas.length, skipped };
        });
        deliver?.();
        return result;
      };
      // 取り消しで子ページの付箋が戻るなら、もう一度子にする。置けなければ、取り消しを断る
      const result = await this.withChildren(inverse, apply, (reason) => fail('conflict', reason));
      await this.matchChildColors(reverted, actor);
      // 削除を取り消して付箋が戻ったら、ゴミ箱の写しを消す。作成を取り消して消した付箋は、ゴミ箱へ
      // 移さない（取り消しで消えるのは、取り消した操作が作った付箋）
      await this.untrash(reverted, by);
      return result;
    } catch (e) {
      if (e instanceof RejectError || e instanceof SanitizeError) return fail('invalid', e.message);
      throw e;
    }
  }

  // --- WebSocket ---

  /** Worker が認証を済ませ、主体を ACTOR_HEADER に入れて転送してくる */
  async fetch(request: Request): Promise<Response> {
    const actor = request.headers.get(ACTOR_HEADER);
    if (!actor) return new Response('missing actor', { status: 400 });

    const expires = request.headers.get(AUTH_EXPIRES_HEADER);
    const expiresAt = expires === null ? undefined : Number(expires);

    const approvalEmail = request.headers.get(APPROVAL_CHECK_HEADER) ?? undefined;
    // Worker が、転送の直前に承認済みと確かめている。hello で D1 を読み直さない
    if (approvalEmail) this.approvedAt.set(approvalEmail, Date.now());

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const origin = new URL(request.url).origin;
    server.serializeAttachment({ actor, expiresAt, approvalEmail, origin } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_LENGTH) {
      ws.close(1009, 'message too large');
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(message);
    } catch {
      ws.close(1007, 'invalid json');
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;

    const attachment = ws.deserializeAttachment() as Attachment;
    if (isExpired(attachment)) {
      ws.close(CLOSE_AUTH_EXPIRED, 'authentication expired');
      return;
    }
    const { approvalEmail } = attachment;
    if ((msg.type === 'hello' || msg.type === 'ops') && approvalEmail) {
      if (!(await this.checkApproval(approvalEmail))) {
        this.closeUnapproved(approvalEmail);
        return;
      }
      // D1 を待っている間に、配信のときの確かめ直しが、この接続を閉じていることがある
      if (ws.readyState !== WebSocket.OPEN) return;
    }
    if (msg.type === 'hello') {
      const hello = this.onHello(ws, attachment, msg);
      if (hello?.clientId) this.greet(ws, { ...hello, clientId: hello.clientId });
    } else if (msg.type === 'ops') {
      await this.onOps(ws, attachment, msg);
    } else if (msg.type === 'preview') {
      this.onPreview(ws, attachment, msg);
    } else if (msg.type === 'presence') {
      this.onPresence(ws, attachment, msg);
    }
  }

  /**
   * ドラッグや大きさの変更の途中の動き（issue #123）。保存せず、seq も進めずに、送り主以外へ中継する。
   * 承認は確かめ直さない（配信の `broadcast` が、受け取る側で確かめ直す）。不正な内容と、上限を
   * 超えた分は、知らせずに捨てる（途中の動きなので、届かなくても確定の ops で追いつく）
   */
  private onPreview(ws: WebSocket, attachment: Attachment, msg: Record<string, unknown>): void {
    const { actor, clientId } = attachment;
    // 上限を先に数える（ロックの判定は、ストレージを読む）
    if (!clientId || !this.allowRelay(ws, 'preview') || this.isLocked()) return;
    let notes: PreviewNote[];
    try {
      notes = parsePreviewNotes(msg.notes);
    } catch {
      return;
    }
    this.broadcast(JSON.stringify({ type: 'preview', clientId, notes } satisfies ServerMsg), {
      actor,
      clientId,
      toSender: null,
    });
  }

  /**
   * 接続ごとの、1 秒に中継する数の上限（`preview` と `presence` で別に数える）。送る側は `preview` を
   * `PREVIEW_INTERVAL_MS` ごとに、`presence` を `PRESENCE_INTERVAL_MS` ごとにまとめて送る
   */
  private allowRelay(ws: WebSocket, kind: 'preview' | 'presence'): boolean {
    const now = Date.now();
    const windows = this.relayWindows[kind];
    const window = windows.get(ws);
    if (!window || now - window.start >= 1000) {
      windows.set(ws, { start: now, count: 1 });
      return true;
    }
    window.count++;
    return window.count <= MAX_RELAYS_PER_SECOND;
  }

  /**
   * 選んでいる付箋と、編集している付箋（issue #124）。接続の Attachment に持ち（Hibernation で消えない）、
   * 送り主以外へ、主体を付けて中継する
   */
  private onPresence(ws: WebSocket, attachment: Attachment, msg: Record<string, unknown>): void {
    if (!this.allowRelay(ws, 'presence')) return;
    let presence: Presence;
    try {
      presence = parsePresence(msg);
    } catch {
      return;
    }
    // 変わっていなければ、保存も中継もしない
    if (samePresence(this.presenceOf(ws, attachment), presence)) return;
    this.presences.set(ws, presence);
    // hello が承認の確かめ（D1）を待っている間に届いた分は、覚えておき、hello の後の greet で知らせる
    if (!attachment.clientId) return;
    // Attachment には大きさの上限（2KB）があり、多くの付箋を選ぶと入らない。入らなければ選択を外して
    // 残す（Hibernation から戻った後に、つながった人へ送る分。メモリの値が先）
    try {
      ws.serializeAttachment({ ...attachment, presence } satisfies Attachment);
    } catch {
      ws.serializeAttachment({ ...attachment, presence: { selection: [], editing: presence.editing } } satisfies Attachment);
    }
    this.broadcast(presenceJson(attachment, presence), { actor: attachment.actor, clientId: attachment.clientId, toSender: null });
  }

  /** 接続の最後の presence。メモリの値を先に見る（Attachment には入らないことがある） */
  private presenceOf(ws: WebSocket, attachment: Attachment): Presence | undefined {
    return this.presences.get(ws) ?? attachment.presence;
  }

  /**
   * hello を済ませた接続に、つながっているほかの全員の presence を送り、ほかの全員へ、この接続が
   * つながったことを知らせる（ヘッダーの、開いている人の一覧に出す）
   */
  private greet(ws: WebSocket, me: Attachment & { clientId: string }): void {
    for (const other of this.ctx.getWebSockets()) {
      // 閉じかけの接続は、leave がもう出ているか、出ないことがあるので知らせない
      if (other === ws || other.readyState !== WebSocket.OPEN) continue;
      const attachment = other.deserializeAttachment() as Attachment;
      if (attachment.clientId && !isExpired(attachment)) send(ws, presenceJson(attachment, this.presenceOf(other, attachment)));
    }
    this.broadcast(presenceJson(me, this.presenceOf(ws, me)), { actor: me.actor, clientId: me.clientId, toSender: null });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.leave(ws);
    try {
      ws.close();
    } catch {
      // 閉じ終えている
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.leave(ws);
  }

  /**
   * 接続が切れたことを、ほかの全員へ知らせる。同じクライアントが、つなぎ直した別の接続で残っていれば
   * 知らせない（受け取る側は clientId で見分けるので、残っている接続の分まで消える）
   */
  private leave(ws: WebSocket): void {
    const { actor, clientId } = ws.deserializeAttachment() as Attachment;
    if (!clientId) return;
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws || other.readyState !== WebSocket.OPEN) continue;
      const attachment = other.deserializeAttachment() as Attachment;
      if (attachment.clientId === clientId && attachment.actor === actor) return;
    }
    this.broadcast(JSON.stringify({ type: 'leave', clientId } satisfies ServerMsg), { actor, clientId, toSender: null });
  }

  /**
   * 接続直後の同期。`lastSeq` 以降の ops が残っていれば差分を、なければスナップショットを返す
   * @returns hello を受け付けたら、その後の Attachment（`greet` に渡す）。閉じたなら undefined
   */
  private onHello(ws: WebSocket, attachment: Attachment, msg: Record<string, unknown>): Attachment | undefined {
    let clientId: string;
    try {
      clientId = parseId(msg.clientId, 'clientId');
    } catch {
      ws.close(1008, 'invalid clientId');
      return;
    }
    // クライアントが前に見たページと、今のページが別物（削除された、または削除して作り直された）
    // なら、接続を閉じる。そのまま続けると、手元の未確定の操作で、消したページの内容が書き戻される
    const epoch = this.version > 0 ? this.getMeta('epoch') : null;
    if (typeof msg.epoch === 'string' && msg.epoch !== epoch) {
      ws.close(CLOSE_PAGE_DELETED, 'page deleted');
      return;
    }
    // 同じ接続で、別の clientId の hello がまた届いた。前の clientId の分を、ほかの人の画面から消す
    if (attachment.clientId && attachment.clientId !== clientId) {
      this.broadcast(JSON.stringify({ type: 'leave', clientId: attachment.clientId } satisfies ServerMsg), {
        actor: attachment.actor,
        clientId: attachment.clientId,
        toSender: null,
      });
    }
    // これ以降、この接続は配信の対象になる
    const hello: Attachment = { ...attachment, clientId };
    ws.serializeAttachment(hello);

    const { lastSeq } = msg;
    if (!this.canReplay(lastSeq)) {
      send(ws, JSON.stringify({ type: 'snapshot', ...this.getSnapshot() } satisfies ServerMsg));
      return hello;
    }
    // 表示名の変更は seq を進めないので、切断中に変わっていても差分には出ない。現在値を送る
    send(ws, this.metaJson());
    const rows = this.sql.exec(
      `SELECT seq, actor, delegate, client_id, op_id, summary, reverts, created_at, body, fixups FROM ops
       WHERE seq > ? ORDER BY seq`,
      lastSeq,
    );
    for (const row of rows) {
      const head: OpsHead = {
        type: 'ops',
        seq: row.seq as number,
        actor: row.actor as string,
        delegate: (row.delegate as string | null) ?? undefined,
        clientId: row.client_id as string,
        opId: row.op_id as string,
        createdAt: row.created_at as number,
        summary: (row.summary as string | null) ?? undefined,
        reverts: (row.reverts as number | null) ?? undefined,
      };
      // 自分の操作の確定を受け取る前に切断していた場合は、fixups も返す
      const own = head.clientId === clientId && head.actor === attachment.actor;
      const fixups = own ? (row.fixups as string | null) : null;
      send(ws, opsJson(head, row.body as string, fixups));
    }
    // リアクションも ops に積まないので、差分に出ない。差分を送った後に（作られた付箋に付けられるよう）、
    // ページ全体の今の値を送る
    send(
      ws,
      JSON.stringify({
        type: 'reactions',
        reactions: Object.fromEntries(readReactions(this.sql)),
        replace: true,
      } satisfies ServerMsg),
    );
    return hello;
  }

  /** `lastSeq` 以降の変更を、差分（ops の再送）で返せるか */
  private canReplay(lastSeq: unknown): lastSeq is number {
    // 書き込みのないページにはテーブルがない。空のスナップショットを返す
    if (this.version === 0) return false;
    const seq = this.getSeq();
    if (typeof lastSeq !== 'number' || !Number.isInteger(lastSeq) || lastSeq < 0 || lastSeq > seq) {
      return false;
    }
    const missed = seq - lastSeq;
    if (missed === 0) return true;
    if (missed > MAX_REPLAY_OPS) return false;
    const retained = this.sql
      .exec(
        `SELECT count(*) AS count, sum(length(body) + length(coalesce(fixups, ''))) AS size
         FROM ops WHERE seq > ?`,
        lastSeq,
      )
      .one();
    return retained.count === missed && (retained.size as number) <= MAX_REPLAY_LENGTH;
  }

  private async onOps(ws: WebSocket, attachment: Attachment, msg: Record<string, unknown>): Promise<void> {
    const { actor, clientId } = attachment;
    if (!clientId) {
      ws.close(1008, 'hello required');
      return;
    }
    const opId = typeof msg.opId === 'string' ? msg.opId : '';
    let result: ApplyResult;
    try {
      result = await this.applyOps({ actor, clientId, opId, deltas: msg.deltas });
    } catch (e) {
      // 想定外の失敗でも送信元に結果を返す（返さないと、その操作が未確定のまま残る）
      console.error('applyOps failed', e);
      result = { ok: false, reason: 'internal error' };
    }
    if (!result.ok) {
      const { reason, current } = result;
      const fixups = current && contentToDeltas(current);
      send(ws, JSON.stringify({ type: 'reject', opId, reason, fixups } satisfies ServerMsg));
    } else if (!result.broadcast) {
      // 配信していない結果（再送、すべて捨てた操作）は、送信元にだけ確定を返す
      const { seq, deltas, fixups } = result;
      send(ws, JSON.stringify({ type: 'ops', seq, actor, clientId, opId, deltas, fixups } satisfies ServerMsg));
    }
  }

  // --- 承認（設定の `approval`）の確かめ直し ---

  /** 承認済みと確かめた時刻（email ごと）。承認済みだったときだけ入れる。Hibernation で消えてよい */
  private approvedAt = new Map<string, number>();
  /** alarm を設定する処理の、順番待ち（`scheduleAlarm`）。Hibernation で消えてよい */
  private alarmQueue: Promise<void> = Promise.resolve();
  /** 確かめている最中の問い合わせ（同じ人の問い合わせを、まとめる） */
  private approvalChecks = new Map<string, Promise<boolean>>();
  /** 接続ごとの、中継を数え始めた時刻と数（`allowRelay`）。Hibernation で消えてよい */
  /** 接続ごとの、最後に受け取った presence。Hibernation で消えたら、Attachment の値を使う */
  private presences = new WeakMap<WebSocket, Presence>();
  private relayWindows = {
    preview: new WeakMap<WebSocket, { start: number; count: number }>(),
    presence: new WeakMap<WebSocket, { start: number; count: number }>(),
  };

  private recentlyApproved(email: string): boolean {
    const at = this.approvedAt.get(email);
    return at !== undefined && Date.now() - at < APPROVAL_RECHECK_MS;
  }

  /**
   * `email` の人が、まだ承認済みか。D1 を読めなかったときは、承認済みとして扱う（接続のときに
   * Worker が確かめているので、一時的な失敗で、使っている人の接続を切らない）
   */
  private async checkApproval(email: string): Promise<boolean> {
    if (this.recentlyApproved(email)) return true;
    let check = this.approvalChecks.get(email);
    if (!check) {
      check = isApproved(this.env.DB, email)
        .catch((e) => {
          console.error('approval check failed', e);
          return true;
        })
        .finally(() => this.approvalChecks.delete(email));
      this.approvalChecks.set(email, check);
    }
    const approved = await check;
    if (approved) this.approvedAt.set(email, Date.now());
    else this.approvedAt.delete(email);
    return approved;
  }

  private closeUnapproved(email: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Attachment).approvalEmail === email) ws.close(CLOSE_NOT_APPROVED, 'not approved');
    }
  }

  /**
   * hello を済ませた全接続へ送る。`sender` を指定すると、その送信元の接続にだけ
   * `toSender` を送る（null なら送らない）。clientId はクライアントの自己申告なので、
   * 送信元かどうかは主体も合わせて判定する
   */
  private broadcast(
    json: string,
    sender?: { actor: string; clientId: string; toSender: string | null },
  ): void {
    // 見ているだけの人は、メッセージを送ってこないので、配信のときに確かめ直す。確かめている間の
    // 配信は届く（取り消しが届くのは、長くても APPROVAL_RECHECK_MS と、この 1 回分だけ遅れる）
    const recheck = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment;
      if (isExpired(attachment)) {
        ws.close(CLOSE_AUTH_EXPIRED, 'authentication expired');
        continue;
      }
      if (!attachment.clientId) continue;
      const { approvalEmail } = attachment;
      if (approvalEmail && !this.recentlyApproved(approvalEmail)) recheck.add(approvalEmail);
      const out =
        sender && attachment.clientId === sender.clientId && attachment.actor === sender.actor
          ? sender.toSender
          : json;
      if (out !== null) send(ws, out);
    }
    // 承認が取り消されていたら、その人の接続をすべて閉じる
    for (const email of recheck) {
      this.ctx.waitUntil(this.checkApproval(email).then((approved) => approved || this.closeUnapproved(email)));
    }
  }
}

/** 順番を待っている間にページが削除された書き込みに返す理由 */
const REASON_PAGE_DELETED = 'page deleted';

/** 表示名を検証する。空文字は未設定（null）。不正なら undefined */
function parseTitle(input: unknown): string | null | undefined {
  if (typeof input !== 'string') return undefined;
  const title = input.trim();
  // 制御文字（改行を含む）は表示と一覧を崩すので受け付けない
  if (title.length > MAX_TITLE_LENGTH || /[\u0000-\u001f\u007f]/.test(title)) return undefined;
  return title || null;
}

/**
 * 付箋と接続線を、その内容に合わせるための更新デルタにする（拒否した操作の送信元に、
 * サーバーの現在値を伝えるのに使う）。同期しない zIndex と、変更できない from / to は含めない
 */
function contentToDeltas(content: BoardContent): HistoryDelta[] {
  return [
    ...content.notes.map(({ id, zIndex: _zIndex, ...after }): HistoryDelta => ({
      type: 'note:update', noteId: id, before: {}, after: { ...UNSET_FLAGS, ...after },
    })),
    ...content.edges.map(({ id, from: _from, to: _to, ...after }): HistoryDelta => ({
      type: 'edge:update', edgeId: id, before: {}, after,
    })),
  ];
}

/** 保存済みの JSON（deltas、fixups）を解析し直さずに ops メッセージを組み立てる */
function opsJson(head: OpsHead, body: string, fixupsJson: string | null): string {
  const fixups = fixupsJson ? `,"fixups":${fixupsJson}` : '';
  return `${JSON.stringify(head).slice(0, -1)},"deltas":${body}${fixups}}`;
}

/** 閉じかけの接続への送信は失敗するが、相手は再接続時に差分を受け取るので無視してよい */
function send(ws: WebSocket, json: string): void {
  try {
    ws.send(json);
  } catch {
    // 無視する
  }
}
