'use strict';

const previewLanguages = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'tsx', ts: 'ts', tsx: 'tsx',
  vue: 'vue', md: 'md', markdown: 'md', json: 'json', html: 'html', htm: 'html', css: 'css',
};

const scriptKeywords = new Set((
  'abstract as async await break case catch class const continue debugger declare default delete do else enum export extends ' +
  'finally for from function get if implements import in infer instanceof interface keyof let namespace new of override ' +
  'private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield'
).split(' '));
const syntaxLiterals = new Set('true false null undefined NaN Infinity'.split(' '));
const scriptPattern = /(?<comment>\/\/.*|\/\*)|(?<string>"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\x60(?:\\.|[^\x60\\])*\x60?)|(?<number>\b(?:0[xob][\da-f_]+|\d[\d_]*(?:\.[\d_]+)?(?:e[+-]?[\d_]+)?)n?\b)|(?<word>[$\w]+)/gi;
const jsonPattern = /(?<string>"(?:\\.|[^"\\])*"?)|(?<number>-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)|(?<word>\b(?:true|false|null)\b)/gi;
const markupPattern = /(?<comment><!--)|(?<tag><!doctype\b|<\/?[\w][\w.:-]*|<\/?>|\/?>)|(?<string>"[^"]*"|'[^']*')|(?<property>[:@#]?[\w.-]+(?=\s*=))|(?<keyword>{{|}})/gi;
const jsxTagPattern = /(?<tag><\/?[A-Za-z][\w.:-]*(?=[\s/>])|<\/?>|\/>)/;
const tsxPattern = new RegExp(jsxTagPattern.source + '|' + scriptPattern.source, 'gi');
const markdownPattern = /(?<tag>^\s{0,3}#{1,6}(?=\s)|^\s*(?:[-*+]|\d+\.)\s|^\s*>)|(?<string>\x60+[^\x60]+\x60+)|(?<property>!?\[[^\]]+\]\([^)]+\))|(?<keyword>\*\*[^*]+\*\*|__[^_]+__)/g;
const cssPattern = /(?<comment>\/\*)|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<keyword>@[-\w]+|!important\b)|(?<tag>[.#][-\w]+(?=[^{};]*\{))|(?<property>[-\w]+(?=\s*:))|(?<number>#[\da-f]+\b|(?<![\w.])[-+]?(?:\d*\.\d+|\d+)(?:%|[a-z]+)?)/gi;

function createPreviewHighlighter(file) {
  const extension = /\.([a-z]+)$/i.exec(file)?.[1].toLowerCase();
  let language = Object.hasOwn(previewLanguages, extension) ? previewLanguages[extension] : '';
  if (!language) return null;
  const container = language;
  let fence;
  let continuation;

  function scan(line, row, pattern) {
    const append = (text, kind) => {
      if (text) row.append(kind ? element('span', 'syntax-' + kind, text) : text);
    };
    let index = 0;
    while (index < line.length) {
      if (continuation) {
        const end = continuation.end === '\x60' ? /(?:\\.|[^\x60\\])*\x60/gy : null;
        if (end) end.lastIndex = index;
        const templateClose = end?.exec(line);
        const close = end ? (templateClose ? end.lastIndex - 1 : -1) : line.indexOf(continuation.end, index);
        const next = close < 0 ? line.length : close + continuation.end.length;
        append(line.slice(index, next), continuation.kind);
        if (close >= 0) continuation = undefined;
        index = next;
        continue;
      }
      pattern.lastIndex = index;
      const match = pattern.exec(line);
      if (!match) {
        append(line.slice(index));
        break;
      }
      append(line.slice(index, match.index));
      let kind = Object.keys(match.groups).find(key => match.groups[key] !== undefined);
      const token = match[0];
      index = pattern.lastIndex;
      if (kind === 'word') {
        kind = syntaxLiterals.has(token) ? 'number'
          : scriptKeywords.has(token) ? 'keyword'
          : /^\s*\(/.test(line.slice(index)) ? 'function' : '';
      }
      if (language === 'json' && kind === 'string' && /^\s*:/.test(line.slice(index))) kind = 'property';
      append(token, kind);
      if (token === '/*' || token === '<!--') continuation = { kind: 'comment', end: token === '/*' ? '*/' : '-->' };
      if (kind === 'string' && (pattern === scriptPattern || pattern === tsxPattern) &&
          /^\x60(?:\\.|[^\x60\\])*$/.test(token)) continuation = { kind: 'string', end: '\x60' };
    }
  }

  return (line, row) => {
    if (container === 'md') {
      const marker = /^\s{0,3}(\x60{3,}|~{3,})\s*(\S*)/.exec(line);
      if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2]))) {
        const format = marker[2].toLowerCase();
        language = fence ? 'md' : Object.hasOwn(previewLanguages, format) ? previewLanguages[format] : '';
        fence = fence ? undefined : marker[1];
        continuation = undefined;
        row.append(element('span', 'syntax-tag', line));
        return;
      }
    }
    if ((container === 'vue' || container === 'html') && !continuation) {
      const boundary = /^\s*<(\/?)(script|style)\b[^>]*>/i.exec(line);
      if (boundary) {
        scan(boundary[0], row, markupPattern);
        language = boundary[1] ? container : boundary[2].toLowerCase() === 'style' ? 'css' : 'tsx';
        line = line.slice(boundary[0].length);
        if (!boundary[1]) {
          const close = /<\/(?:script|style)\s*>/i.exec(line);
          if (close) {
            scan(line.slice(0, close.index), row, language === 'css' ? cssPattern : scriptPattern);
            continuation = undefined;
            language = container;
            line = line.slice(close.index);
          }
        }
      }
    }
    const pattern = { js: scriptPattern, ts: scriptPattern, tsx: tsxPattern, vue: markupPattern, html: markupPattern,
      md: markdownPattern, json: jsonPattern, css: cssPattern }[language];
    if (pattern) scan(line, row, pattern);
    else row.append(line);
  };
}
