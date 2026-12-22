import { describe, expect, it } from 'vitest';
import { sanitizeForTts } from '../../src/llm/tts-sanitizer';

describe('sanitizeForTts', () => {
  it('strips Markdown decorations, headings, and nested list/quote prefixes', () => {
    const input = '## 見出し\n- **重要**な`設定`です。\n> - **引用箇条書き**テキスト';
    expect(sanitizeForTts(input)).toBe('見出し 重要な設定です。 引用箇条書きテキスト');
  });

  it('removes code blocks (including unclosed fences) and URLs while preserving link labels with parentheses', () => {
    const input =
      '詳細は[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))と https://foo.bar/baz を確認してください。```ts\nconst x = 1;\n```';
    expect(sanitizeForTts(input)).toBe('詳細はWikiと を確認してください。');

    const unclosed = '前置きです。\n```python\nprint("secret")\nconst y = 2;';
    expect(sanitizeForTts(unclosed)).toBe('前置きです。');
  });

  it('converts simple fractions to Japanese readings without corrupting dates or division by zero', () => {
    expect(sanitizeForTts('全体の1/4と3/8を混ぜます。')).toBe('全体の4分の1と8分の3を混ぜます。');
    expect(sanitizeForTts('2026/12/22と26/12/22に予定があります。')).toBe(
      '2026/12/22と26/12/22に予定があります。',
    );
    expect(sanitizeForTts('1/0は未定義です。')).toBe('1/0は未定義です。');
  });

  it('returns empty string for symbol-only or empty chunks', () => {
    expect(sanitizeForTts('')).toBe('');
    expect(sanitizeForTts('*** --- ``` ``` ??? 。。。')).toBe('');
    expect(sanitizeForTts('https://example.com')).toBe('');
  });
});
