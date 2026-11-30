/**
 * Zero-dependency string-, template-, regex-, and comment-aware JS/TS
 * runtime import specifier extractor.
 *
 * Comments inside string literals, template literals, or regex literals are
 * preserved rather than stripped, side-effect imports (`import './foo'`) are
 * captured without crossing statement boundaries, and `import type` /
 * `export type` declarations are excluded.
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '&',
  '|',
  '?',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>',
  '=>',
]);

function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 36
  );
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isHorizontalSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v';
}

function canStartRegex(lastNonNewline) {
  if (!lastNonNewline) return true;
  if (lastNonNewline.type === 'ident') {
    return REGEX_PRECEDING_KEYWORDS.has(lastNonNewline.value);
  }
  if (lastNonNewline.type === 'punct') {
    return REGEX_PRECEDING_PUNCTS.has(lastNonNewline.value);
  }
  return false;
}

function scanTemplateSegment(source, startIndex) {
  const length = source.length;
  let cursor = startIndex;
  let value = '';
  while (cursor < length) {
    const ch = source[cursor];
    if (ch === '\\') {
      if (cursor + 1 < length) {
        value += source[cursor + 1];
        cursor += 2;
      } else {
        cursor += 1;
      }
      continue;
    }
    if (ch === '`') {
      return { endIndex: cursor + 1, value, terminated: true };
    }
    if (ch === '$' && source[cursor + 1] === '{') {
      return { endIndex: cursor + 2, value, terminated: false };
    }
    value += ch;
    cursor += 1;
  }
  return { endIndex: length, value, terminated: true };
}

function emitToken(state, token) {
  state.tokens.push(token);
  if (token.type !== 'newline') {
    state.lastSignificant = token;
  }
}

function skipLineComment(state) {
  state.index += 2;
  while (state.index < state.length && state.source[state.index] !== '\n') {
    state.index += 1;
  }
}

function skipBlockComment(state) {
  state.index += 2;
  while (
    state.index < state.length
    && !(state.source[state.index] === '*' && state.source[state.index + 1] === '/')
  ) {
    if (state.source[state.index] === '\n') {
      emitToken(state, { type: 'newline', value: '\n' });
    }
    state.index += 1;
  }
  state.index = Math.min(state.length, state.index + 2);
}

function skipRegexFlags(state) {
  while (state.index < state.length && isIdentPart(state.source.charCodeAt(state.index))) {
    state.index += 1;
  }
}

function readRegexLiteral(state) {
  state.index += 1;
  let inClass = false;
  while (state.index < state.length) {
    const rch = state.source[state.index];
    if (rch === '\\') {
      state.index += 2;
      continue;
    }
    if (rch === '[') {
      inClass = true;
      state.index += 1;
      continue;
    }
    if (rch === ']') {
      inClass = false;
      state.index += 1;
      continue;
    }
    if (rch === '/' && !inClass) {
      state.index += 1;
      skipRegexFlags(state);
      break;
    }
    if (rch === '\n') {
      break;
    }
    state.index += 1;
  }
  emitToken(state, { type: 'regex', value: '' });
}

function readSlashToken(state) {
  const next = state.source[state.index + 1];
  if (next === '/') {
    skipLineComment(state);
    return true;
  }
  if (next === '*') {
    skipBlockComment(state);
    return true;
  }
  if (canStartRegex(state.lastSignificant)) {
    readRegexLiteral(state);
    return true;
  }
  return false;
}

function readEscapedChar(state) {
  if (state.index + 1 < state.length) {
    const ch = state.source[state.index + 1];
    state.index += 2;
    return ch;
  }
  state.index += 1;
  return '';
}

function readQuotedString(state, quote) {
  state.index += 1;
  let value = '';
  while (state.index < state.length && state.source[state.index] !== quote) {
    if (state.source[state.index] === '\\') {
      value += readEscapedChar(state);
      continue;
    }
    value += state.source[state.index];
    state.index += 1;
  }
  if (state.index < state.length && state.source[state.index] === quote) {
    state.index += 1;
  }
  emitToken(state, { type: 'string', value });
}

function readTemplateStart(state) {
  const seg = scanTemplateSegment(state.source, state.index + 1);
  state.index = seg.endIndex;
  if (seg.terminated) {
    emitToken(state, { type: 'string', value: seg.value });
  } else {
    emitToken(state, { type: 'template', value: seg.value });
    state.templateBraceStack.push(0);
  }
}

function readTemplateCloseBrace(state) {
  const depth = state.templateBraceStack[state.templateBraceStack.length - 1];
  if (depth === 0) {
    state.templateBraceStack.pop();
    const seg = scanTemplateSegment(state.source, state.index + 1);
    state.index = seg.endIndex;
    if (!seg.terminated) {
      state.templateBraceStack.push(0);
    }
    emitToken(state, { type: 'template', value: seg.value });
    return;
  }
  state.templateBraceStack[state.templateBraceStack.length - 1] = depth - 1;
  emitToken(state, { type: 'punct', value: '}' });
  state.index += 1;
}

function readTemplateBrace(state, ch) {
  if (state.templateBraceStack.length === 0) return false;
  if (ch === '{') {
    state.templateBraceStack[state.templateBraceStack.length - 1] += 1;
    emitToken(state, { type: 'punct', value: '{' });
    state.index += 1;
    return true;
  }
  if (ch === '}') {
    readTemplateCloseBrace(state);
    return true;
  }
  return false;
}

function readIdentifierToken(state) {
  const start = state.index;
  state.index += 1;
  while (state.index < state.length && isIdentPart(state.source.charCodeAt(state.index))) {
    state.index += 1;
  }
  emitToken(state, { type: 'ident', value: state.source.slice(start, state.index) });
}

function readNumberToken(state) {
  const start = state.index;
  state.index += 1;
  while (state.index < state.length && /[0-9a-zA-Z_.]/.test(state.source[state.index])) {
    state.index += 1;
  }
  emitToken(state, { type: 'number', value: state.source.slice(start, state.index) });
}

function readPunctToken(state, ch) {
  if (ch === '=' && state.source[state.index + 1] === '>') {
    emitToken(state, { type: 'punct', value: '=>' });
    state.index += 2;
    return;
  }
  emitToken(state, { type: 'punct', value: ch });
  state.index += 1;
}

function readAtomOrPunctToken(state, ch) {
  if (isIdentStart(state.source.charCodeAt(state.index))) {
    readIdentifierToken(state);
    return;
  }
  if (ch >= '0' && ch <= '9') {
    readNumberToken(state);
    return;
  }
  readPunctToken(state, ch);
}

function readNextToken(state) {
  const ch = state.source[state.index];
  if (ch === '\n') {
    emitToken(state, { type: 'newline', value: '\n' });
    state.index += 1;
    return;
  }
  if (isHorizontalSpace(ch)) {
    state.index += 1;
    return;
  }
  if (ch === '/' && readSlashToken(state)) {
    return;
  }
  if (ch === "'" || ch === '"') {
    readQuotedString(state, ch);
    return;
  }
  if (ch === '`') {
    readTemplateStart(state);
    return;
  }
  if (readTemplateBrace(state, ch)) {
    return;
  }
  readAtomOrPunctToken(state, ch);
}

function tokenizeJs(source) {
  const state = {
    source,
    length: source.length,
    index: 0,
    tokens: [],
    lastSignificant: null,
    templateBraceStack: [],
  };
  while (state.index < state.length) {
    readNextToken(state);
  }
  return state.tokens;
}

function isPunct(token, value) {
  return Boolean(token) && token.type === 'punct' && token.value === value;
}

function isIdent(token, value) {
  return Boolean(token) && token.type === 'ident' && token.value === value;
}

function nextSignificantIndex(tokens, startIndex) {
  let cursor = startIndex;
  while (cursor < tokens.length && tokens[cursor].type === 'newline') {
    cursor += 1;
  }
  return cursor;
}

function skipBalanced(tokens, startIndex, openPunct, closePunct) {
  let depth = 0;
  let cursor = startIndex;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (isPunct(token, openPunct)) {
      depth += 1;
    } else if (isPunct(token, closePunct)) {
      depth -= 1;
      if (depth === 0) {
        return cursor + 1;
      }
    }
    cursor += 1;
  }
  return tokens.length;
}

function isStatementBoundary(tokens, index) {
  if (index === 0) return true;
  const prev = tokens[index - 1];
  if (prev.type === 'newline') return true;
  return prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}');
}

function prevSignificantToken(tokens, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (tokens[cursor].type !== 'newline') {
      return tokens[cursor];
    }
  }
  return null;
}

function isCallImportTarget(token, isPropertyAccess) {
  if (token.value === 'importActual') return true;
  if (isPropertyAccess) return false;
  return token.value === 'import' || token.value === 'require';
}

function tryConsumeCallSpecifier(tokens, index, token, specifiers) {
  let callCursor = nextSignificantIndex(tokens, index + 1);
  if (token.value === 'importActual' && isPunct(tokens[callCursor], '<')) {
    callCursor = nextSignificantIndex(tokens, skipBalanced(tokens, callCursor, '<', '>'));
  }
  if (!isPunct(tokens[callCursor], '(')) {
    return null;
  }
  const argIndex = nextSignificantIndex(tokens, callCursor + 1);
  const argToken = tokens[argIndex];
  if (argToken && argToken.type === 'string') {
    const afterArg = tokens[nextSignificantIndex(tokens, argIndex + 1)];
    if (isPunct(afterArg, ')') || isPunct(afterArg, ',')) {
      specifiers.push(argToken.value);
    }
  }
  return callCursor + 1;
}

function readFromSpecifier(tokens, fromIndex, specifiers) {
  const specIdx = nextSignificantIndex(tokens, fromIndex + 1);
  const specToken = tokens[specIdx];
  if (specToken && specToken.type === 'string') {
    specifiers.push(specToken.value);
    return specIdx + 1;
  }
  return null;
}

function isTypeOnlyImport(tokens, cursor) {
  if (!isIdent(tokens[cursor], 'type')) return false;
  const afterType = tokens[nextSignificantIndex(tokens, cursor + 1)];
  const isDefaultBindingNamedType = isIdent(afterType, 'from') || isPunct(afterType, ',');
  return !isDefaultBindingNamedType;
}

function skipTypeOnlyImport(tokens, cursor) {
  let skip = cursor + 1;
  while (skip < tokens.length) {
    if (isPunct(tokens[skip], ';')) {
      return skip + 1;
    }
    if (isIdent(tokens[skip], 'from')) {
      return nextSignificantIndex(tokens, skip + 1) + 1;
    }
    skip += 1;
  }
  return skip;
}

function scanImportFromClause(tokens, startCursor, specifiers) {
  let cursor = startCursor;
  let braceDepth = 0;
  while (cursor < tokens.length) {
    const cur = tokens[cursor];
    if (isPunct(cur, '{')) {
      braceDepth += 1;
    } else if (isPunct(cur, '}')) {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (braceDepth === 0 && isPunct(cur, ';')) {
      return cursor + 1;
    } else if (braceDepth === 0 && isIdent(cur, 'from')) {
      const nextIndex = readFromSpecifier(tokens, cursor, specifiers);
      if (nextIndex !== null) return nextIndex;
    }
    cursor += 1;
  }
  return cursor;
}

function consumeStaticImport(tokens, index, specifiers) {
  const cursor = nextSignificantIndex(tokens, index + 1);
  const next = tokens[cursor];
  if (!next) return tokens.length;
  if (isPunct(next, '.')) return cursor + 1;
  if (next.type === 'string') {
    specifiers.push(next.value);
    return cursor + 1;
  }
  if (isTypeOnlyImport(tokens, cursor)) {
    return skipTypeOnlyImport(tokens, cursor);
  }
  return scanImportFromClause(tokens, cursor, specifiers);
}

function consumeStarExport(tokens, starIndex, specifiers) {
  let cursor = nextSignificantIndex(tokens, starIndex + 1);
  if (isIdent(tokens[cursor], 'as')) {
    cursor = nextSignificantIndex(tokens, cursor + 2);
  }
  if (!isIdent(tokens[cursor], 'from')) return null;
  return readFromSpecifier(tokens, cursor, specifiers);
}

function consumeBracedExport(tokens, braceIndex, specifiers) {
  const afterBraces = nextSignificantIndex(tokens, skipBalanced(tokens, braceIndex, '{', '}'));
  if (!isIdent(tokens[afterBraces], 'from')) return null;
  return readFromSpecifier(tokens, afterBraces, specifiers);
}

function consumeStaticExport(tokens, index, specifiers) {
  const nextIdx = nextSignificantIndex(tokens, index + 1);
  const next = tokens[nextIdx];
  if (!next) return tokens.length;
  if (isIdent(next, 'type')) return nextIdx + 1;
  if (isPunct(next, '*')) return consumeStarExport(tokens, nextIdx, specifiers);
  if (isPunct(next, '{')) return consumeBracedExport(tokens, nextIdx, specifiers);
  return null;
}

function consumeIdentToken(tokens, index, specifiers) {
  const token = tokens[index];
  const isPropertyAccess = isPunct(prevSignificantToken(tokens, index), '.');

  if (isCallImportTarget(token, isPropertyAccess)) {
    const nextIndex = tryConsumeCallSpecifier(tokens, index, token, specifiers);
    if (nextIndex !== null) return nextIndex;
  }

  if (isPropertyAccess || !isStatementBoundary(tokens, index)) {
    return index + 1;
  }

  if (token.value === 'import') {
    return consumeStaticImport(tokens, index, specifiers);
  }
  if (token.value === 'export') {
    const nextIndex = consumeStaticExport(tokens, index, specifiers);
    if (nextIndex !== null) return nextIndex;
  }
  return index + 1;
}

/**
 * Extract runtime module specifiers from JS/TS source text:
 * - static `import '...'` (side-effect) and `import ... from '...'` (skipping `import type`)
 * - static `export * [as ns] from '...'` and `export { ... } from '...'` (skipping `export type`)
 * - dynamic `import('...')`, `require('...')`, and `importActual[<T>]('...')`
 */
export function extractImportSpecifiers(source) {
  const tokens = tokenizeJs(source);
  const specifiers = [];
  let index = 0;

  while (index < tokens.length) {
    if (tokens[index].type !== 'ident') {
      index += 1;
      continue;
    }
    index = consumeIdentToken(tokens, index, specifiers);
  }

  return specifiers;
}
