/**
 * chibi-tts + chibi-yomi 向けに LLM 出力テキストをサニタイズする。
 *
 * - コードブロック・URL・Markdown 装飾記号・箇条書き記号（ネスト含む）を除去
 * - 簡易分数（例: 1/4, 3/8）を日本語読み（例: 4分の1, 8分の3）へ変換
 * - 読み上げ可能な文字が 1 文字も残らない場合は空文字 "" を返す
 */

const READABLE_CHAR_RE = /[\p{L}\p{N}]/u;
const LINE_PREFIX_RE = /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+•・][ \t]+|\d+[.)][ \t]+)/;

/**
 * 簡易分数（1/4, 3/8 など）を「分母分の分子」に変換する。
 * 日付形式（2026/12/22 や 26/12/22 のような 3 連スラッシュ）や 0 除算（1/0）は変換しない。
 */
function replaceSimpleFractions(input: string): string {
  return input.replace(
    /(?<![\d/A-Za-z])(\d{1,3})\/(\d{1,3})(?![\d/A-Za-z])/g,
    (match, numStr: string, denomStr: string) => {
      const num = Number(numStr);
      const denom = Number(denomStr);
      if (!Number.isFinite(num) || !Number.isFinite(denom) || denom <= 0) {
        return match;
      }
      return `${denom}分の${num}`;
    },
  );
}

function stripNestedLinePrefixes(input: string): string {
  return input
    .split('\n')
    .map((line) => {
      let current = line;
      while (LINE_PREFIX_RE.test(current)) {
        current = current.replace(LINE_PREFIX_RE, '');
      }
      return current;
    })
    .join('\n');
}

export function sanitizeForTts(raw: string): string {
  if (!raw) return '';

  let text = raw;

  // 1. コードブロック（```...```）を丸ごと除去。閉じられていない場合は末尾まで除去
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/```[\s\S]*/g, ' ');

  // 2. Markdown リンク [ラベル](URL) -> ラベルのみ残す（URL 内の括弧にも対応）
  text = text.replace(/!?\[([^\]]*)\]\((?:[^()\s]+|\([^)]*\))*\)/g, '$1');

  // 3. 生の URL（http://, https://, www.）を除去
  text = text.replace(/https?:\/\/[^\s)）\]】」』>、。！？]+/gi, ' ');
  text = text.replace(/\bwww\.[^\s)）\]】」』>、。！？]+/gi, ' ');

  // 4. インラインコード `code` -> バッククォートのみ除去して中身は残す
  text = text.replace(/`([^`]*)`/g, '$1');

  // 5. 行頭の Markdown 見出し・引用・箇条書き記号をネスト含めて除去
  text = stripNestedLinePrefixes(text);

  // 6. 強調・打消記号（**, __, ~~, *, _）を除去
  text = text.replace(/(\*\*|__|~~)/g, '');
  text = text.replace(/[*_`~^|\\<>[\]{}]/g, ' ');

  // 7. 簡易分数（1/4 -> 4分の1）
  text = replaceSimpleFractions(text);

  // 8. 改行・連続空白を整理
  text = text.replace(/[\r\n]+/g, ' ');
  text = text.replace(/[ \t\u3000]+/g, ' ').trim();

  // 9. 読み上げ可能な文字（かな・漢字・英数字等）が 1 文字もなければスキップ対象
  if (!READABLE_CHAR_RE.test(text)) {
    return '';
  }

  return text;
}
