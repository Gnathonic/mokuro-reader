import type { Page } from '@playwright/test';

/**
 * Rewrites the page's text the way Migaku does (read from its public extension,
 * 1.32.6 and 1.33 early access; the real one needs an account). Only the steps
 * that decide WHERE text ends up:
 *
 * 1. Each text belongs to the nearest ancestor that is not inline. A computed
 *    `block` or `inline*` display decides; for anything else (flex, grid) the TAG
 *    does — so a `<a class="flex">` counts as inline, like a plain link.
 * 2. Inside such a group the texts are cut into sentences after 。！？ and the like.
 *    But if the only elements with text of their own are links, each link is
 *    ONE sentence, blocks inside it included. A blank text node between two
 *    blocks is enough to count as "text of its own".
 * 3. A sentence that is only part of its parent is moved into a wrapper, put where
 *    its first piece was. Elements without text (an icon) stay behind.
 * 4. Words go in front of the text node they END in, and the old text nodes
 *    go. Everything between two Japanese words is one piece, so the end of one
 *    element's text moves into the next element of the same sentence.
 */
export async function rewriteLikeMigaku(page: Page): Promise<void> {
  await page.evaluate(() => {
    const INLINE_TAGS = new Set(
      'a abbr acronym b bdi bdo big br cite em i ruby s small span strong sub sup time u var wbr'.split(
        ' '
      )
    );
    const SKIPPED = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG']);
    const SENTENCE_END = /(?:[。｡](?![。｡！!？?])|[！!？?](?![！!？?]))(?![［)）〉」』\]］])/;
    const JAPANESE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]/u;
    const GROUP = 'ext-group';
    const SENTENCE = 'ext-sentence';
    const LOOSE = 'ext-loose';

    const isText = (n: Node | null): n is Text => n?.nodeType === Node.TEXT_NODE;
    const isLight = (n: Node) => isText(n) || n.nodeType === Node.COMMENT_NODE;
    const counts = (n: Node): n is Text =>
      isText(n) &&
      !!n.data.replace(/[\n\t]/g, '') &&
      !SKIPPED.has(n.parentElement?.tagName.toUpperCase() ?? '');
    const textsIn = (root: Node) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const out: Text[] = [];
      while (walker.nextNode()) if (counts(walker.currentNode)) out.push(walker.currentNode);
      return out;
    };
    const isInline = (el: Element) => {
      const { display } = getComputedStyle(el);
      if (/^block/.test(display)) return false;
      if (/inline/.test(display) && el.tagName !== 'LI') return true;
      return INLINE_TAGS.has(el.tagName.toLowerCase());
    };
    const has = (el: Element, name: string) =>
      el.classList.contains(name) || !!el.querySelector(`.${name}`);

    const markSentence = (nodes: Node[]) => {
      const parent = nodes[0].parentElement;
      const text = nodes.map((n) => (n.nodeType === Node.COMMENT_NODE ? '' : n.textContent));
      if (!parent || !text.join('').trim()) return;
      if (nodes.length === 1 && !isText(nodes[0])) {
        (nodes[0] as Element).classList.add(SENTENCE);
      } else if (parent.childNodes.length === nodes.length) {
        parent.classList.add(SENTENCE);
      } else {
        const wrapper = document.createElement('div');
        wrapper.className = SENTENCE;
        wrapper.style.display = 'inline';
        parent.insertBefore(wrapper, nodes[0]);
        wrapper.append(...nodes);
      }
    };

    /** Everything before `node` in its parent that may join its sentence. */
    const before = (node: Node) => {
      const nodes: Node[] = [];
      for (let n = node.previousSibling; n; n = n.previousSibling) {
        if (isLight(n)) nodes.unshift(n);
        else {
          const el = n as Element;
          if (el.tagName === 'BR' || has(el, SENTENCE) || has(el, GROUP)) {
            return { nodes, stopped: true };
          }
          if (has(el, LOOSE)) nodes.unshift(n);
        }
      }
      return { nodes, stopped: false };
    };

    const gather = (text: Text) => {
      text.parentElement?.classList.remove(LOOSE);
      if (text.parentElement?.closest(`.${SENTENCE}`)) return;
      let top: Node = text;
      while (
        !top.parentElement!.classList.contains(GROUP) &&
        !top.nextSibling &&
        !before(top).stopped
      ) {
        top = top.parentElement!;
      }
      const nodes = [...before(top).nodes, top];
      for (const n of nodes) {
        if (isLight(n)) continue;
        for (const el of [n as Element, ...(n as Element).querySelectorAll(`.${LOOSE}`)]) {
          el.classList.remove(LOOSE);
        }
      }
      markSentence(nodes);
    };

    const cut = (text: Text) => {
      const end = SENTENCE_END.exec(text.data);
      if (!end) return;
      const rest = end.index + 1 < text.length ? text.splitText(end.index + 1) : null;
      gather(text);
      if (!rest) return;
      cut(rest);
      if (!rest.parentElement?.closest(`.${SENTENCE}`)) rest.parentElement?.classList.add(LOOSE);
    };

    const finish = (nodes: Node[]) => {
      const followed = (n: Node) => !!n.nextSibling && counts(n.nextSibling);
      if (nodes.every((n) => n.nodeName === 'A') && !nodes.some(followed)) {
        for (const n of nodes) {
          markSentence([n]);
          (n as Element).classList.remove(LOOSE);
        }
        return;
      }
      const texts = nodes.flatMap((n): Text[] => {
        if (counts(n)) return [n];
        if (isLight(n) || !(n as Element).classList.contains(LOOSE)) return [];
        return followed(n) ? [n.nextSibling as Text] : [...n.childNodes].filter(counts);
      });
      for (const text of texts.reverse()) gather(text);
    };

    const groupOf = (text: Text) => {
      let el = text.parentElement!;
      while (el.parentElement && isInline(el)) el = el.parentElement;
      return el;
    };
    const groups = new Set(textsIn(document.body).map(groupOf));
    for (const group of groups) group.classList.add(GROUP);
    for (const group of groups) {
      for (const text of textsIn(group)) {
        const parent = text.parentElement!;
        if (parent.closest(`.${SENTENCE}`) || parent.closest(`.${GROUP}`) !== group) continue;
        parent.classList.add(LOOSE);
        cut(text);
      }
      finish([...group.querySelectorAll(`.${LOOSE}`)]);
      finish([...group.childNodes]);
    }

    const segmenter = new Intl.Segmenter('ja', { granularity: 'word' });
    for (const sentence of document.querySelectorAll(`.${SENTENCE}`)) {
      const words: string[] = [];
      let lastWasJapanese = true;
      for (const { segment } of segmenter.segment((sentence.textContent ?? '').trim())) {
        const japanese = JAPANESE.test(segment);
        if (japanese || lastWasJapanese) words.push(segment);
        else words[words.length - 1] += segment;
        lastWasJapanese = japanese;
      }
      let waiting: Text[] = [];
      let open = '';
      for (const text of textsIn(sentence)) {
        if (text.parentElement?.closest(`.${SENTENCE}`) !== sentence) continue;
        waiting.push(text);
        open += text.data;
        let fitting = '';
        while (words.length && open.includes(fitting + words[0])) {
          const word = document.createElement('span');
          word.textContent = words[0];
          word.style.cssText = 'display: inline-flex; white-space: pre; margin: 5px 0';
          text.parentElement!.insertBefore(word, text);
          fitting += words.shift();
        }
        if (!fitting) continue;
        open = open.slice(open.indexOf(fitting) + fitting.length);
        for (const old of waiting) old.remove();
        waiting = [];
      }
    }
  });
}
