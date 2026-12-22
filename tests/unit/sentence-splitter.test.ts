import { describe, expect, it } from 'vitest';
import { SentenceSplitter } from '../../src/llm/sentence-splitter';
import { sanitizeForTts } from '../../src/llm/tts-sanitizer';

describe('SentenceSplitter', () => {
  it('splits on Japanese punctuation and newlines across streamed chunks', () => {
    const splitter = new SentenceSplitter();
    const out: string[] = [];
    for (const chunk of ['こんに', 'ちは。お元', '気ですか？\nはい', '！元気です']) {
      out.push(...splitter.push(chunk));
    }
    out.push(...splitter.flush());

    expect(out).toEqual(['こんにちは。', 'お元気ですか？', 'はい！', '元気です']);
  });

  it('does not split on decimal points or URL query parameters / commas', () => {
    const splitter = new SentenceSplitter({ longSentenceThreshold: 15 });
    const out: string[] = [];
    out.push(...splitter.push('円周率は3.14です。'));
    out.push(...splitter.push('参照はhttps://example.com/search?q=a、b&x=1!abc です。'));
    out.push(...splitter.flush());

    expect(out).toEqual([
      '円周率は3.14です。',
      '参照はhttps://example.com/search?q=a、b&x=1!abc です。',
    ]);
  });

  it('splits long sentences at Japanese comma (、) when exceeding threshold', () => {
    const splitter = new SentenceSplitter({ longSentenceThreshold: 20 });
    const text = '明日の午後に大阪オフィスで新しい設計のレビュー会議を行う予定ですが、都合はどうですか？';
    const out = [...splitter.push(text), ...splitter.flush()];

    expect(out).toEqual([
      '明日の午後に大阪オフィスで新しい設計のレビュー会議を行う予定ですが、',
      '都合はどうですか？',
    ]);
  });

  it('keeps trailing consecutive punctuation and closing brackets together', () => {
    const splitter = new SentenceSplitter();
    const out = [...splitter.push('「本当ですか！？」と聞いた。'), ...splitter.flush()];
    expect(out).toEqual(['「本当ですか！？」', 'と聞いた。']);
  });

  it('suppresses multi-line fenced code blocks even when fence backticks span chunks', () => {
    const splitter = new SentenceSplitter();
    const chunks = ['説明です。\n``', '`ts\nconst x = 1;\nconsole.log("hi!");\n`', '``\n以上です。'];
    const raw: string[] = [];
    for (const c of chunks) {
      raw.push(...splitter.push(c));
    }
    raw.push(...splitter.flush());

    const sanitized = raw.map(sanitizeForTts).filter((s) => s.length > 0);
    expect(sanitized).toEqual(['説明です。', '以上です。']);
  });

  it('preserves surrogate pairs (emoji / CJK Ext-B) safely across chunks', () => {
    const splitter = new SentenceSplitter();
    const out = [
      ...splitter.push('今日は良い天気😀'),
      ...splitter.push('ですね。𠮷野家に行きます！'),
      ...splitter.flush(),
    ];
    expect(out).toEqual(['今日は良い天気😀ですね。', '𠮷野家に行きます！']);
  });
});
