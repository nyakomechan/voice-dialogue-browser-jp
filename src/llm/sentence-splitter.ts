/**
 * LLM の SSE トークンデルタを文単位に逐次分割するストリーミングバッファ。
 *
 * - 基本区切り: 。 ！ ？ ! ? \n
 * - 長文フォールバック: バッファが longSentenceThreshold（既定 50 文字）を超えたら `、` で分割
 * - 誤分割防止: URL 途中の `?` / `!` / `、` や小数点（3.14）では分割しない
 * - フェンスコードブロック（```...```）をストリーム横断で追跡し、内部コードが読み上げられないよう除去
 * - 連続句読点・閉じ括弧（！？ / 。」など）は可能な限り直前の文に含める
 */

export interface SentenceSplitterOptions {
  longSentenceThreshold?: number;
}

const STRONG_DELIMITERS = new Set(['。', '！', '？', '!', '?', '\n']);
const TRAILING_CLOSERS = new Set(['。', '！', '？', '!', '?', '」', '』', '）', ')', '”', '"']);
const URL_START_RE = /(?:https?:\/\/|www\.)[^\s。！？」』）)\]]*$/i;

function isInsideUrlPrefix(prefix: string): boolean {
  return URL_START_RE.test(prefix);
}

export class SentenceSplitter {
  private readonly longSentenceThreshold: number;
  private buffer = '';
  private inCodeBlock = false;
  private codeFenceTail = '';

  constructor(options: SentenceSplitterOptions = {}) {
    this.longSentenceThreshold = options.longSentenceThreshold ?? 50;
  }

  /**
   * 新しいテキストデルタを追加し、確定した文の配列を返す。
   */
  push(delta: string): string[] {
    if (!delta) return [];

    const out: string[] = [];
    // チャンク境界で `` ` `` が分断されるケース（例: "``" + "`ts\n"）に備えて結合
    let combined = this.codeFenceTail + delta;
    this.codeFenceTail = '';

    while (combined.length > 0) {
      const fenceIdx = combined.indexOf('```');
      if (fenceIdx === -1) {
        // 末尾に 1〜2 個のバッククォートがある場合は次チャンクで ``` になる可能性があるため保留
        if (combined.endsWith('``')) {
          this.codeFenceTail = '``';
          combined = combined.slice(0, -2);
        } else if (combined.endsWith('`')) {
          this.codeFenceTail = '`';
          combined = combined.slice(0, -1);
        }

        if (!this.inCodeBlock && combined.length > 0) {
          this.buffer += combined;
          out.push(...this.extractReadySentences());
        }
        break;
      }

      const before = combined.slice(0, fenceIdx);
      combined = combined.slice(fenceIdx + 3);

      if (!this.inCodeBlock) {
        if (before.length > 0) {
          this.buffer += before;
          out.push(...this.extractReadySentences());
        }
        // コードブロック開始直前に残っているテキストがあれば文として確定
        const preBlock = this.buffer.trim();
        this.buffer = '';
        if (preBlock.length > 0) {
          out.push(preBlock);
        }
        this.inCodeBlock = true;
      } else {
        // コードブロック終了: 内部テキスト(before)は読み上げ対象外として破棄
        this.inCodeBlock = false;
      }
    }

    return out;
  }

  /**
   * ストリーム終了時に残余バッファをすべて確定させて返す。
   */
  flush(): string[] {
    if (!this.inCodeBlock && this.codeFenceTail.length > 0) {
      this.buffer += this.codeFenceTail;
    }
    this.codeFenceTail = '';
    this.inCodeBlock = false;

    const remaining = this.buffer.trim();
    this.buffer = '';
    return remaining.length > 0 ? [remaining] : [];
  }

  reset(): void {
    this.buffer = '';
    this.inCodeBlock = false;
    this.codeFenceTail = '';
  }

  get pendingText(): string {
    return this.buffer;
  }

  private extractReadySentences(): string[] {
    const out: string[] = [];

    // サロゲートペアを壊さないようコードポイント単位で走査する
    while (this.buffer.length > 0) {
      const chars = Array.from(this.buffer);
      let splitCharIndex = -1;
      let prefix = '';

      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === undefined) break;
        prefix += ch;

        if (STRONG_DELIMITERS.has(ch)) {
          // URL 途中の ? や ! では切らない
          if ((ch === '?' || ch === '!') && isInsideUrlPrefix(prefix.slice(0, -1))) {
            continue;
          }

          // 連続する感嘆符・閉じ括弧が同じバッファ内に続いていれば一緒に取り込む
          let endIdx = i;
          while (endIdx + 1 < chars.length && ch !== '\n') {
            const nextCh = chars[endIdx + 1];
            if (nextCh === undefined || !TRAILING_CLOSERS.has(nextCh)) {
              break;
            }
            endIdx++;
          }
          splitCharIndex = endIdx;
          break;
        }

        // 長文時は読点 `、` で分割（URL 途中は除く）
        if (
          ch === '、' &&
          i + 1 >= this.longSentenceThreshold &&
          !isInsideUrlPrefix(prefix.slice(0, -1))
        ) {
          splitCharIndex = i;
          break;
        }
      }

      if (splitCharIndex === -1) {
        break;
      }

      const sentence = chars.slice(0, splitCharIndex + 1).join('').trim();
      this.buffer = chars.slice(splitCharIndex + 1).join('');

      if (sentence.length > 0) {
        out.push(sentence);
      }
    }

    return out;
  }
}
