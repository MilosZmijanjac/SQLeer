(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SQLeerCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DIALECTS = ['mysql', 'postgresql', 'sqlserver', 'sqlite'];
  const DANGEROUS = new Set(['DROP_TABLE', 'DROP_COLUMN', 'ALTER_TYPE_NARROW', 'SET_NOT_NULL']);

  function assertDialect(dialect) {
    if (!DIALECTS.includes(dialect)) throw new Error(`Unsupported dialect: ${dialect}`);
  }

  function normalizeNewlines(value) {
    return String(value ?? '').replace(/\r\n?/g, '\n');
  }

  function isWordChar(ch) {
    return /[A-Za-z0-9_$]/.test(ch || '');
  }

  function stripComments(sql) {
    sql = normalizeNewlines(sql);
    let out = '';
    let i = 0;
    let state = 'normal';
    let dollarTag = '';
    while (i < sql.length) {
      const ch = sql[i];
      const next = sql[i + 1];
      if (state === 'normal') {
        if (ch === "'") { state = 'single'; out += ch; i++; continue; }
        if (ch === '"') { state = 'double'; out += ch; i++; continue; }
        if (ch === '`') { state = 'backtick'; out += ch; i++; continue; }
        if (ch === '[') { state = 'bracket'; out += ch; i++; continue; }
        if (ch === '-' && next === '-') {
          while (i < sql.length && sql[i] !== '\n') i++;
          out += '\n';
          continue;
        }
        if (ch === '/' && next === '*') {
          i += 2;
          while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
          i = Math.min(i + 2, sql.length);
          out += ' ';
          continue;
        }
        if (ch === '$') {
          const m = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
          if (m) { dollarTag = m[0]; state = 'dollar'; out += dollarTag; i += dollarTag.length; continue; }
        }
        out += ch; i++; continue;
      }
      if (state === 'single') {
        out += ch;
        if (ch === "'" && next === "'") { out += next; i += 2; continue; }
        if (ch === "'") state = 'normal';
        i++; continue;
      }
      if (state === 'double') {
        out += ch;
        if (ch === '"' && next === '"') { out += next; i += 2; continue; }
        if (ch === '"') state = 'normal';
        i++; continue;
      }
      if (state === 'backtick') {
        out += ch;
        if (ch === '`' && next === '`') { out += next; i += 2; continue; }
        if (ch === '`') state = 'normal';
        i++; continue;
      }
      if (state === 'bracket') {
        out += ch;
        if (ch === ']' && next === ']') { out += next; i += 2; continue; }
        if (ch === ']') state = 'normal';
        i++; continue;
      }
      if (state === 'dollar') {
        if (sql.startsWith(dollarTag, i)) {
          out += dollarTag; i += dollarTag.length; state = 'normal'; continue;
        }
        out += ch; i++; continue;
      }
    }
    return out;
  }

  function splitStatements(sql) {
    sql = normalizeNewlines(sql);
    const result = [];
    let start = 0, depth = 0, i = 0, state = 'normal', dollarTag = '';
    while (i < sql.length) {
      const ch = sql[i], next = sql[i + 1];
      if (state === 'normal') {
        if (ch === "'") state = 'single';
        else if (ch === '"') state = 'double';
        else if (ch === '`') state = 'backtick';
        else if (ch === '[') state = 'bracket';
        else if (ch === '-' && next === '-') { state = 'linecomment'; i++; }
        else if (ch === '/' && next === '*') { state = 'blockcomment'; i++; }
        else if (ch === '$') {
          const m = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
          if (m) { dollarTag = m[0]; state = 'dollar'; i += dollarTag.length - 1; }
        }
        else if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        else if (ch === ';' && depth === 0) {
          const part = sql.slice(start, i).trim();
          if (part) result.push(part);
          start = i + 1;
        }
      } else if (state === 'single') {
        if (ch === "'" && next === "'") i++;
        else if (ch === "'") state = 'normal';
      } else if (state === 'double') {
        if (ch === '"' && next === '"') i++;
        else if (ch === '"') state = 'normal';
      } else if (state === 'backtick') {
        if (ch === '`' && next === '`') i++;
        else if (ch === '`') state = 'normal';
      } else if (state === 'bracket') {
        if (ch === ']' && next === ']') i++;
        else if (ch === ']') state = 'normal';
      } else if (state === 'linecomment') {
        if (ch === '\n') state = 'normal';
      } else if (state === 'blockcomment') {
        if (ch === '*' && next === '/') { state = 'normal'; i++; }
      } else if (state === 'dollar') {
        if (sql.startsWith(dollarTag, i)) { i += dollarTag.length - 1; state = 'normal'; }
      }
      i++;
    }
    const tail = sql.slice(start).trim();
    if (tail) result.push(tail);
    return result;
  }

  function splitTopLevel(text, separator = ',') {
    const parts = [];
    let start = 0, depth = 0, i = 0, state = 'normal', dollarTag = '';
    while (i < text.length) {
      const ch = text[i], next = text[i + 1];
      if (state === 'normal') {
        if (ch === "'") state = 'single';
        else if (ch === '"') state = 'double';
        else if (ch === '`') state = 'backtick';
        else if (ch === '[') state = 'bracket';
        else if (ch === '$') {
          const m = text.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
          if (m) { dollarTag = m[0]; state = 'dollar'; i += dollarTag.length - 1; }
        }
        else if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        else if (ch === separator && depth === 0) {
          parts.push(text.slice(start, i).trim()); start = i + 1;
        }
      } else if (state === 'single') {
        if (ch === "'" && next === "'") i++;
        else if (ch === "'") state = 'normal';
      } else if (state === 'double') {
        if (ch === '"' && next === '"') i++;
        else if (ch === '"') state = 'normal';
      } else if (state === 'backtick') {
        if (ch === '`' && next === '`') i++;
        else if (ch === '`') state = 'normal';
      } else if (state === 'bracket') {
        if (ch === ']' && next === ']') i++;
        else if (ch === ']') state = 'normal';
      } else if (state === 'dollar') {
        if (text.startsWith(dollarTag, i)) { i += dollarTag.length - 1; state = 'normal'; }
      }
      i++;
    }
    parts.push(text.slice(start).trim());
    return parts.filter(Boolean);
  }

  function findMatchingParen(text, openIndex) {
    let depth = 0, state = 'normal', dollarTag = '';
    for (let i = openIndex; i < text.length; i++) {
      const ch = text[i], next = text[i + 1];
      if (state === 'normal') {
        if (ch === "'") state = 'single';
        else if (ch === '"') state = 'double';
        else if (ch === '`') state = 'backtick';
        else if (ch === '[') state = 'bracket';
        else if (ch === '$') {
          const m = text.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
          if (m) { dollarTag = m[0]; state = 'dollar'; i += dollarTag.length - 1; }
        }
        else if (ch === '(') depth++;
        else if (ch === ')' && --depth === 0) return i;
      } else if (state === 'single') {
        if (ch === "'" && next === "'") i++;
        else if (ch === "'") state = 'normal';
      } else if (state === 'double') {
        if (ch === '"' && next === '"') i++;
        else if (ch === '"') state = 'normal';
      } else if (state === 'backtick') {
        if (ch === '`' && next === '`') i++;
        else if (ch === '`') state = 'normal';
      } else if (state === 'bracket') {
        if (ch === ']' && next === ']') i++;
        else if (ch === ']') state = 'normal';
      } else if (state === 'dollar') {
        if (text.startsWith(dollarTag, i)) { i += dollarTag.length - 1; state = 'normal'; }
      }
    }
    return -1;
  }

  function readIdentifier(text, start = 0) {
    let i = start;
    while (/\s/.test(text[i] || '')) i++;
    if (i >= text.length) return null;
    const opener = text[i];
    const pairs = { '`': '`', '"': '"', '[': ']' };
    if (pairs[opener]) {
      const closer = pairs[opener];
      let raw = opener; i++;
      while (i < text.length) {
        raw += text[i];
        if (text[i] === closer) {
          if (text[i + 1] === closer) { raw += text[i + 1]; i += 2; continue; }
          i++;
          return { raw, name: unquoteIdentifier(raw), end: i, quoted: true };
        }
        i++;
      }
      return null;
    }
    const m = text.slice(i).match(/^[A-Za-z_#$][A-Za-z0-9_#$@]*/);
    if (!m) return null;
    return { raw: m[0], name: m[0], end: i + m[0].length, quoted: false };
  }

  function readQualifiedIdentifier(text, start = 0) {
    let current = start, rawParts = [], names = [];
    while (true) {
      const part = readIdentifier(text, current);
      if (!part) break;
      rawParts.push(part.raw); names.push(part.name); current = part.end;
      while (/\s/.test(text[current] || '')) current++;
      if (text[current] !== '.') break;
      rawParts.push('.'); current++;
    }
    if (!names.length) return null;
    return { raw: rawParts.join(''), name: names.join('.'), parts: names, end: current };
  }

  function unquoteIdentifier(raw) {
    raw = String(raw || '').trim();
    if (raw.startsWith('`') && raw.endsWith('`')) return raw.slice(1, -1).replace(/``/g, '`');
    if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/""/g, '"');
    if (raw.startsWith('[') && raw.endsWith(']')) return raw.slice(1, -1).replace(/]]/g, ']');
    return raw;
  }

  function canonicalName(name, caseSensitive = false) {
    const value = String(name || '').split('.').map(unquoteIdentifier).join('.');
    return caseSensitive ? value : value.toLowerCase();
  }

  function parseIdentifierListDetails(text) {
    const open = text.indexOf('(');
    if (open < 0) return { valid:false, columns:[], open:-1, close:-1, prefix:text.trim(), suffix:'' };
    const close = findMatchingParen(text, open);
    if (close < 0) return { valid:false, columns:[], open, close:-1, prefix:text.slice(0,open).trim(), suffix:'' };
    const result = [];
    for (const part of splitTopLevel(text.slice(open + 1, close))) {
      const trimmed = part.trim();
      const id = readIdentifier(trimmed,0);
      if (!id || id.name.includes('.') || trimmed.slice(id.end).trim()) return { valid:false, columns:[], open, close, prefix:text.slice(0,open).trim(), suffix:text.slice(close+1).trim() };
      result.push(id.name);
    }
    return { valid:result.length > 0, columns:result, open, close, prefix:text.slice(0,open).trim(), suffix:text.slice(close+1).trim() };
  }

  function parseIdentifierList(text) {
    const details = parseIdentifierListDetails(text);
    return details.valid ? details.columns : [];
  }

  function startsWithKeyword(text, keyword) {
    return new RegExp(`^${keyword.replace(/\s+/g, '\\s+')}\\b`, 'i').test(text.trim());
  }

  const COLUMN_MODIFIERS = [
    'NOT NULL', 'NULL', 'DEFAULT', 'PRIMARY KEY', 'UNIQUE', 'REFERENCES', 'CHECK',
    'GENERATED', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'IDENTITY', 'COLLATE', 'COMMENT',
    'ON UPDATE', 'CONSTRAINT', 'SPARSE', 'ROWGUIDCOL', 'MASKED', 'ENCRYPTED', 'AS'
  ];

  function findModifierIndex(text) {
    let depth = 0, state = 'normal';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i], next = text[i + 1];
      if (state === 'normal') {
        if (ch === "'") state = 'single';
        else if (ch === '"') state = 'double';
        else if (ch === '`') state = 'backtick';
        else if (ch === '[') state = 'bracket';
        else if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        else if (depth === 0 && (i === 0 || /\s/.test(text[i - 1]))) {
          for (const kw of COLUMN_MODIFIERS) {
            if (text.slice(i, i + kw.length).toUpperCase() === kw && !isWordChar(text[i + kw.length])) return i;
          }
        }
      } else if (state === 'single') {
        if (ch === "'" && next === "'") i++;
        else if (ch === "'") state = 'normal';
      } else if (state === 'double') {
        if (ch === '"' && next === '"') i++;
        else if (ch === '"') state = 'normal';
      } else if (state === 'backtick') {
        if (ch === '`' && next === '`') i++;
        else if (ch === '`') state = 'normal';
      } else if (state === 'bracket') {
        if (ch === ']' && next === ']') i++;
        else if (ch === ']') state = 'normal';
      }
    }
    return -1;
  }

  function extractClause(text, keyword, stopKeywords) {
    const re = new RegExp(`\\b${keyword.replace(/\s+/g, '\\s+')}\\b`, 'i');
    const m = re.exec(text);
    if (!m) return null;
    const start = m.index + m[0].length;
    let depth = 0, state = 'normal';
    for (let i = start; i < text.length; i++) {
      const ch = text[i], next = text[i + 1];
      if (state === 'normal') {
        if (ch === "'") state = 'single';
        else if (ch === '"') state = 'double';
        else if (ch === '`') state = 'backtick';
        else if (ch === '[') state = 'bracket';
        else if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        else if (depth === 0 && /\s/.test(ch)) {
          for (const stop of stopKeywords) {
            const candidate = text.slice(i).match(/^\s+/)?.[0].length || 0;
            const pos = i + candidate;
            if (text.slice(pos, pos + stop.length).toUpperCase() === stop && !isWordChar(text[pos + stop.length])) {
              return text.slice(start, i).trim();
            }
          }
        }
      } else if (state === 'single') {
        if (ch === "'" && next === "'") i++;
        else if (ch === "'") state = 'normal';
      } else if (state === 'double') {
        if (ch === '"' && next === '"') i++;
        else if (ch === '"') state = 'normal';
      } else if (state === 'backtick') {
        if (ch === '`' && next === '`') i++;
        else if (ch === '`') state = 'normal';
      } else if (state === 'bracket') {
        if (ch === ']' && next === ']') i++;
        else if (ch === ']') state = 'normal';
      }
    }
    return text.slice(start).trim();
  }

  function normalizeSqlFragment(value, uppercaseWords = true) {
    const tokens = tokenizeSql(String(value || '')).filter(t => t.type !== 'space' && t.type !== 'comment');
    let out = '', prev = null;
    const atom = t => ['word','number','string','identifier'].includes(t.type);
    for (const token of tokens) {
      const rendered = uppercaseWords && token.type === 'word' ? token.value.toUpperCase() : token.value;
      if (prev && atom(prev) && atom(token)) out += ' ';
      out += rendered;
      prev = token;
    }
    return out.trim();
  }

  function normalizeType(type) {
    return normalizeSqlFragment(type, true);
  }

  function parseReferences(text) {
    const m = text.match(/\bREFERENCES\s+/i);
    if (!m) return null;
    const qid = readQualifiedIdentifier(text, m.index + m[0].length);
    if (!qid || qid.parts.some(part => part.includes('.'))) return null;
    let i = qid.end;
    while (/\s/.test(text[i] || '')) i++;
    if (text[i] !== '(') return null;
    const details = parseIdentifierListDetails(text.slice(i));
    if (!details.valid || details.prefix) return null;
    const close = i + details.close;
    const tail = text.slice(close + 1);
    const deleteMatches = [...tail.matchAll(/\bON\s+DELETE\s+(NO\s+ACTION|RESTRICT|CASCADE|SET\s+NULL|SET\s+DEFAULT)\b/ig)];
    const updateMatches = [...tail.matchAll(/\bON\s+UPDATE\s+(NO\s+ACTION|RESTRICT|CASCADE|SET\s+NULL|SET\s+DEFAULT)\b/ig)];
    const actionPattern = /\bON\s+(?:DELETE|UPDATE)\s+(?:NO\s+ACTION|RESTRICT|CASCADE|SET\s+NULL|SET\s+DEFAULT)\b/ig;
    const extraTail = tail.replace(actionPattern,' ').trim();
    const duplicateActions = deleteMatches.length > 1 || updateMatches.length > 1;
    const onDelete = deleteMatches[0]?.[1] || null;
    const onUpdate = updateMatches[0]?.[1] || null;
    return {
      table: qid.name,
      columns: details.columns,
      onDelete: onDelete && onDelete.toUpperCase().replace(/\s+/g, ' '),
      onUpdate: onUpdate && onUpdate.toUpperCase().replace(/\s+/g, ' '),
      extraTail,
      duplicateActions
    };
  }

  function parseGeneratedClause(modifiers) {
    if (/\bIDENTITY\b/i.test(modifiers)) return null;
    const match = modifiers.match(/\bGENERATED(?:\s+ALWAYS)?\s+AS\s*\(|\bAS\s*\(/i);
    if (!match) return null;
    const open = modifiers.indexOf('(', match.index);
    const close = findMatchingParen(modifiers, open);
    if (close < 0) return null;
    let end = close + 1;
    const suffix = modifiers.slice(end).match(/^\s+(STORED|VIRTUAL|PERSISTED)\b/i);
    if (suffix) end += suffix[0].length;
    return modifiers.slice(match.index, end).trim();
  }

  function parseColumnDefinition(item, tableName, warnings) {
    const id = readIdentifier(item, 0);
    if (!id) return null;
    if (id.name.includes('.')) {
      warnings.push({ code: 'DOTTED_QUOTED_IDENTIFIER', severity: 'error', message: `Column identifier ${id.raw} on ${tableName} contains a dot inside a quoted identifier and is not handled automatically.` });
      return null;
    }
    const remainder = item.slice(id.end).trim();
    if (!remainder) {
      warnings.push({ code: 'COLUMN_WITHOUT_TYPE', severity: 'error', message: `Column ${tableName}.${id.name} has no data type.` });
      return null;
    }
    const modifierAt = findModifierIndex(remainder);
    const typeRaw = (modifierAt < 0 ? remainder : remainder.slice(0, modifierAt)).trim();
    const modifiers = modifierAt < 0 ? '' : remainder.slice(modifierAt).trim();
    if (!typeRaw) {
      warnings.push({ code: 'COLUMN_WITHOUT_TYPE', severity: 'error', message: `Column ${tableName}.${id.name} has no parseable data type.` });
      return null;
    }
    const notNull = /\bNOT\s+NULL\b/i.test(modifiers);
    const explicitNull = /(^|\s)NULL\b/i.test(modifiers.replace(/NOT\s+NULL/ig, ''));
    const primaryKey = /\bPRIMARY\s+KEY\b/i.test(modifiers);
    const unique = /\bUNIQUE\b/i.test(modifiers);
    const identityMatch = modifiers.match(/\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY(?:\s*\([^)]*\))?|\bAUTO_INCREMENT\b|\bAUTOINCREMENT\b|\bIDENTITY\s*(?:\([^)]*\))?/i);
    const identityClause = identityMatch ? identityMatch[0].trim() : null;
    const identity = !!identityClause;
    const defaultValue = extractClause(modifiers, 'DEFAULT', ['PRIMARY KEY','UNIQUE','REFERENCES','CHECK','GENERATED','AUTO_INCREMENT','AUTOINCREMENT','IDENTITY','COLLATE','COMMENT','ON UPDATE','CONSTRAINT','SPARSE','ROWGUIDCOL']);
    const references = parseReferences(modifiers);
    const checkMatch = modifiers.match(/\bCHECK\s*\(/i);
    let check = null;
    if (checkMatch) {
      const open = modifiers.indexOf('(', checkMatch.index);
      const close = findMatchingParen(modifiers, open);
      if (close >= 0) check = modifiers.slice(open + 1, close).trim();
    }
    const generatedClause = parseGeneratedClause(modifiers);
    const collation = extractClause(modifiers, 'COLLATE', ['NOT NULL','NULL','DEFAULT','PRIMARY KEY','UNIQUE','REFERENCES','CHECK','GENERATED','AUTO_INCREMENT','AUTOINCREMENT','IDENTITY','COMMENT','ON UPDATE','CONSTRAINT','SPARSE','ROWGUIDCOL','MASKED','ENCRYPTED']);
    const comment = extractClause(modifiers, 'COMMENT', ['NOT NULL','NULL','DEFAULT','PRIMARY KEY','UNIQUE','REFERENCES','CHECK','GENERATED','AUTO_INCREMENT','AUTOINCREMENT','IDENTITY','COLLATE','ON UPDATE','CONSTRAINT','SPARSE','ROWGUIDCOL','MASKED','ENCRYPTED']);
    const onUpdate = extractClause(modifiers, 'ON UPDATE', ['NOT NULL','NULL','DEFAULT','PRIMARY KEY','UNIQUE','REFERENCES','CHECK','GENERATED','AUTO_INCREMENT','AUTOINCREMENT','IDENTITY','COLLATE','COMMENT','CONSTRAINT','SPARSE','ROWGUIDCOL','MASKED','ENCRYPTED']);
    const unsupportedModifiers = [];
    ['MASKED','ENCRYPTED','SPARSE','ROWGUIDCOL','FILESTREAM','COLUMN_SET','HIDDEN','INVISIBLE','VISIBLE','NOT FOR REPLICATION','GENERATED ALWAYS AS ROW START','GENERATED ALWAYS AS ROW END'].forEach(keyword => { if (new RegExp(`\\b${keyword.replace(/\s+/g,'\\s+')}\\b`,'i').test(modifiers)) unsupportedModifiers.push(keyword); });
    if (/\bCONSTRAINT\b/i.test(modifiers)) unsupportedModifiers.push('INLINE CONSTRAINT');
    return {
      name: id.name,
      rawName: id.raw,
      type: normalizeType(typeRaw),
      typeRaw: typeRaw.trim(),
      nullable: primaryKey ? false : !notNull,
      explicitNull,
      primaryKey,
      unique,
      identity,
      identityClause,
      default: defaultValue,
      references,
      check,
      generated: generatedClause,
      collation,
      comment,
      onUpdate,
      unsupportedModifiers,
      raw: item.trim()
    };
  }

  function parseNamedConstraintPrefix(item) {
    let rest = item.trim(), name = null;
    if (/^CONSTRAINT\b/i.test(rest)) {
      const after = rest.replace(/^CONSTRAINT\s+/i, '');
      const id = readIdentifier(after, 0);
      if (!id) return { name: null, rest };
      name = id.name;
      rest = after.slice(id.end).trim();
    }
    return { name, rest };
  }

  function parseTableItem(item, table, warnings, options = {}) {
    const pref = parseNamedConstraintPrefix(item);
    const rest = pref.rest;
    if (startsWithKeyword(rest, 'PRIMARY KEY')) {
      const details = parseIdentifierListDetails(rest);
      if (!details.valid) warnings.push({ code: 'INVALID_PRIMARY_KEY', severity: 'error', message: `Could not parse PRIMARY KEY on ${table.name}.` });
      else {
        const before = details.prefix.replace(/^PRIMARY\s+KEY\b/i,'').trim();
        table.primaryKey = { name: pref.name, columns: details.columns, raw:item.trim(), options:[before,details.suffix].filter(Boolean).join(' ') };
      }
      return;
    }
    if (startsWithKeyword(rest, 'FOREIGN KEY')) {
      const localDetails = parseIdentifierListDetails(rest);
      const refs = parseReferences(rest);
      if (!localDetails.valid || !refs || localDetails.columns.length !== refs.columns.length || refs.duplicateActions) warnings.push({ code: 'INVALID_FOREIGN_KEY', severity: 'error', message: `Could not parse FOREIGN KEY on ${table.name}.` });
      else {
        const before = localDetails.prefix.replace(/^FOREIGN\s+KEY\b/i,'').trim();
        table.foreignKeys.push({ name: pref.name, columns: localDetails.columns, refTable: refs.table, refColumns: refs.columns, onDelete: refs.onDelete, onUpdate: refs.onUpdate, raw:item.trim(), options:[before,refs.extraTail].filter(Boolean).join(' ') });
      }
      return;
    }
    if (startsWithKeyword(rest, 'UNIQUE') && !/^UNIQUE\s+(INDEX|KEY)\b/i.test(rest)) {
      const details = parseIdentifierListDetails(rest);
      if (!details.valid) warnings.push({ code: 'INVALID_UNIQUE', severity: 'error', message: `Could not parse UNIQUE constraint on ${table.name}.` });
      else {
        const before = details.prefix.replace(/^UNIQUE\b/i,'').trim();
        table.uniques.push({ name: pref.name, columns: details.columns, raw:item.trim(), options:[before,details.suffix].filter(Boolean).join(' ') });
      }
      return;
    }
    if (startsWithKeyword(rest, 'CHECK')) {
      const open = rest.indexOf('('), close = open >= 0 ? findMatchingParen(rest, open) : -1;
      if (open < 0 || close < 0) warnings.push({ code: 'INVALID_CHECK', severity: 'error', message: `Could not parse CHECK constraint on ${table.name}.` });
      else table.checks.push({ name: pref.name, expression: rest.slice(open + 1, close).trim(), raw:item.trim(), options:rest.slice(close+1).trim() });
      return;
    }
    if (/^(UNIQUE\s+)?(INDEX|KEY)\b/i.test(rest)) {
      const unique = /^UNIQUE\b/i.test(rest);
      const head = rest.replace(/^UNIQUE\s+/i, '').replace(/^(INDEX|KEY)\s*/i, '');
      const id = readIdentifier(head, 0);
      let name = null, scan = head;
      if (id && !head.trim().startsWith('(')) { name = id.name; scan = head.slice(id.end).trim(); }
      const details = parseIdentifierListDetails(scan);
      if (details.valid) {
        const entry = { name, columns:details.columns, unique, inline:true, raw:item.trim(), options:[details.prefix,details.suffix].filter(Boolean).join(' '), mysqlInline:true };
        if (unique) table.uniques.push(entry);
        else table.indexes.push(entry);
      } else warnings.push({ code: 'INVALID_INDEX', severity: 'error', message: `Could not parse index on ${table.name}.` });
      return;
    }
    if (startsWithKeyword(rest, 'EXCLUDE')) {
      table.unsupported.push(item.trim());
      warnings.push({ code: 'UNSUPPORTED_EXCLUDE', severity: 'error', message: `EXCLUDE constraint on ${table.name} is preserved as unsupported and will not be migrated automatically.` });
      return;
    }
    const column = parseColumnDefinition(item, table.name, warnings);
    if (!column) {
      table.unsupported.push(item.trim());
      return;
    }
    if (table.columns.some(c => canonicalName(c.name, options.caseSensitive) === canonicalName(column.name, options.caseSensitive))) {
      warnings.push({ code: 'DUPLICATE_COLUMN', severity: 'error', message: `Duplicate column ${table.name}.${column.name}.` });
    }
    table.columns.push(column);
    if (column.primaryKey) {
      if (table.primaryKey && table.primaryKey.columns.length) warnings.push({ code: 'MULTIPLE_PRIMARY_KEYS', severity: 'error', message: `Multiple PRIMARY KEY declarations on ${table.name}.` });
      else table.primaryKey = { name: null, columns: [column.name] };
    }
    if (column.unique) table.uniques.push({ name: null, columns: [column.name] });
    if (column.references) table.foreignKeys.push({ name: null, columns: [column.name], refTable: column.references.table, refColumns: column.references.columns, onDelete: column.references.onDelete, onUpdate: column.references.onUpdate });
    if (column.check) table.checks.push({ name: null, expression: column.check });
  }

  function parseCreateTable(statement, dialect, warnings, options = {}) {
    const cleaned = stripComments(statement).trim();
    const m = cleaned.match(/^CREATE\s+(?:TEMPORARY\s+|TEMP\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i);
    if (!m) return null;
    const qid = readQualifiedIdentifier(cleaned, m[0].length);
    if (!qid) {
      warnings.push({ code: 'INVALID_TABLE_NAME', severity: 'error', message: 'Could not parse a CREATE TABLE name.' });
      return null;
    }
    if (qid.parts.some(part => part.includes('.'))) {
      warnings.push({ code: 'DOTTED_QUOTED_IDENTIFIER', severity: 'error', message: `Table identifier ${qid.raw} contains a dot inside a quoted identifier and is not handled automatically.` });
      return null;
    }
    let open = qid.end;
    while (/\s/.test(cleaned[open] || '')) open++;
    if (cleaned[open] !== '(') {
      warnings.push({ code: 'CREATE_TABLE_AS_UNSUPPORTED', severity: 'warning', message: `CREATE TABLE ${qid.name} without a parenthesized column list is unsupported.` });
      return null;
    }
    const close = findMatchingParen(cleaned, open);
    if (close < 0) {
      warnings.push({ code: 'UNBALANCED_TABLE', severity: 'error', message: `Unbalanced parentheses in CREATE TABLE ${qid.name}.` });
      return null;
    }
    const table = {
      name: qid.name,
      rawName: qid.raw,
      schema: qid.parts.length > 1 ? qid.parts.slice(0, -1).join('.') : null,
      shortName: qid.parts[qid.parts.length - 1],
      columns: [], primaryKey: null, foreignKeys: [], uniques: [], indexes: [], checks: [], unsupported: [],
      options: cleaned.slice(close + 1).trim(), raw: statement.trim()
    };
    if (/\bIF\s+NOT\s+EXISTS\b/i.test(m[0])) warnings.push({code:'CONDITIONAL_CREATE_TABLE',severity:dialect==='sqlserver'?'error':'warning',message:`CREATE TABLE ${table.name} uses IF NOT EXISTS, which can hide an unexpected existing schema.`});
    if (/\b(?:TEMPORARY|TEMP)\s+TABLE\b/i.test(m[0])) warnings.push({code:'TEMPORARY_TABLE',severity:'warning',message:`${table.name} is declared as a temporary table.`});
    splitTopLevel(cleaned.slice(open + 1, close)).forEach(item => parseTableItem(item, table, warnings, options));
    if (table.primaryKey) {
      const pkNames=new Set(table.primaryKey.columns.map(c=>canonicalName(c,options.caseSensitive)));
      table.columns.forEach(col=>{
        if (!pkNames.has(canonicalName(col.name,options.caseSensitive))) return;
        if (dialect !== 'sqlite' || (table.primaryKey.columns.length===1 && normalizeType(col.type)==='INTEGER')) {
          col.nullable=false;
          col.implicitPrimaryKeyNotNull=!/\bNOT\s+NULL\b/i.test(col.raw);
        }
      });
    }
    if (!table.columns.length) warnings.push({ code: 'EMPTY_TABLE', severity: 'error', message: `CREATE TABLE ${table.name} has no parseable columns.` });
    return table;
  }

  function parseCreateIndex(statement, schema, warnings) {
    const cleaned = stripComments(statement).trim();
    const m = cleaned.match(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?/i);
    if (!m) return false;
    const indexId = readQualifiedIdentifier(cleaned, m[0].length);
    if (!indexId || indexId.parts.some(part => part.includes('.'))) {
      warnings.push({ code:'INVALID_CREATE_INDEX', severity:'error', message:'Could not safely parse the index name.' });
      return true;
    }
    const afterIndex = cleaned.slice(indexId.end);
    const on = afterIndex.match(/^ON\s+/i);
    if (!on) {
      warnings.push({ code:'INVALID_CREATE_INDEX', severity:'error', message:`Index ${indexId.name} is missing a parseable ON clause.` });
      return true;
    }
    const tableId = readQualifiedIdentifier(afterIndex, on[0].length);
    if (!tableId || tableId.parts.some(part => part.includes('.'))) {
      warnings.push({ code:'INVALID_CREATE_INDEX', severity:'error', message:`Could not safely parse the table for index ${indexId.name}.` });
      return true;
    }
    const tail = afterIndex.slice(tableId.end).trim();
    const open = tail.indexOf('('), close = open >= 0 ? findMatchingParen(tail,open) : -1;
    const beforeColumns = open >= 0 ? tail.slice(0,open).trim() : '';
    const afterColumns = close >= 0 ? tail.slice(close+1).trim() : '';
    const columns = parseIdentifierList(tail);
    const table = schema.tables.find(t => canonicalName(t.name) === canonicalName(tableId.name) || canonicalName(t.shortName) === canonicalName(tableId.name));
    if (!table) warnings.push({ code: 'ORPHAN_INDEX', severity: 'error', message: `Index ${indexId.name} references table ${tableId.name}, which was not parsed.` });
    else if (!columns.length || beforeColumns || afterColumns) {
      warnings.push({ code: 'UNSUPPORTED_INDEX_DEFINITION', severity: 'error', message: `Index ${indexId.name} uses expressions, ordering, INCLUDE, WHERE, USING, prefix lengths, or other clauses that SQLeer will not rewrite automatically.` });
    } else table.indexes.push({ name: indexId.name, columns, unique: !!m[1], inline: false, raw:statement.trim(), options:'' });
    return true;
  }

  function parseSchema(sql, dialect = 'mysql', options = {}) {
    assertDialect(dialect);
    const warnings = [];
    const schema = { dialect, caseSensitive:!!options.caseSensitive, tables: [], unsupportedStatements: [], warnings };
    const statements = splitStatements(sql);
    const consumed = new Set();
    statements.forEach((statement,index) => {
      const table = parseCreateTable(statement, dialect, warnings, options);
      if (!table) return;
      consumed.add(index);
      if (schema.tables.some(t => canonicalName(t.name, options.caseSensitive) === canonicalName(table.name, options.caseSensitive))) {
        warnings.push({ code: 'DUPLICATE_TABLE', severity: 'error', message: `Duplicate table ${table.name}.` });
      }
      schema.tables.push(table);
    });
    statements.forEach((statement,index) => {
      if (consumed.has(index)) return;
      if (parseCreateIndex(statement, schema, warnings)) return;
      const cleaned = stripComments(statement).trim();
      const first = cleaned.split(/\s+/).slice(0, 3).join(' ');
      const schemaMutation = /^(ALTER|DROP|RENAME|TRUNCATE)\b|^CREATE\s+(?:(?:TEMPORARY|TEMP)\s+)?TABLE\b|^CREATE\s+(?:OR\s+REPLACE\s+)?(?:VIEW|TYPE|DOMAIN|SEQUENCE|TRIGGER|FUNCTION|PROCEDURE|SCHEMA|EXTENSION)\b/i.test(cleaned);
      const contextStatement = /^(USE\b|SET\s+(?:SEARCH_PATH|SCHEMA|ANSI_|QUOTED_IDENTIFIER)|ALTER\s+SESSION\b)/i.test(cleaned);
      schema.unsupportedStatements.push(statement.trim());
      warnings.push({
        code: contextStatement ? 'UNSUPPORTED_CONTEXT_STATEMENT' : schemaMutation ? 'UNSUPPORTED_SCHEMA_MUTATION' : 'UNSUPPORTED_STATEMENT',
        severity: contextStatement || schemaMutation ? 'error' : 'warning',
        message: `${contextStatement ? 'Unsupported database-context statement' : schemaMutation ? 'Unsupported schema mutation' : 'Unsupported schema statement'}: ${first}${statement.length > first.length ? '…' : ''}`
      });
    });
    lintSchema(schema, warnings, options);
    schema.valid = !warnings.some(w => w.severity === 'error');
    schema.tableMap = Object.fromEntries(schema.tables.map(t => [canonicalName(t.name, options.caseSensitive), t]));
    return schema;
  }

  function hasIndexPrefix(table, columns, caseSensitive = false) {
    const target = columns.map(c=>canonicalName(c,caseSensitive));
    const candidates = [];
    if (table.primaryKey) candidates.push(table.primaryKey.columns);
    table.uniques.forEach(x => candidates.push(x.columns));
    table.indexes.forEach(x => candidates.push(x.columns));
    return candidates.some(cols => target.every((c, i) => canonicalName(cols[i],caseSensitive) === c));
  }

  function hasUniqueKey(table, columns, caseSensitive = false) {
    const candidates=[];
    if(table.primaryKey)candidates.push(table.primaryKey.columns);
    table.uniques.forEach(x=>candidates.push(x.columns));
    return candidates.some(cols=>compareArrays(cols,columns,caseSensitive));
  }

  function lintSchema(schema, warnings = schema.warnings, options = {}) {
    const tableLookup = new Map();
    schema.tables.forEach(t => tableLookup.set(canonicalName(t.name, options.caseSensitive), t));
    schema.tables.forEach(table => {
      const colLookup = new Map(table.columns.map(c => [canonicalName(c.name, options.caseSensitive), c]));
      if (!table.primaryKey) warnings.push({ code: 'MISSING_PRIMARY_KEY', severity: 'warning', message: `Table ${table.name} has no PRIMARY KEY.` });
      if (table.primaryKey) {
        table.primaryKey.columns.forEach(c => {
          if (!colLookup.has(canonicalName(c, options.caseSensitive))) warnings.push({ code: 'UNKNOWN_PK_COLUMN', severity: 'error', message: `PRIMARY KEY on ${table.name} references missing column ${c}.` });
        });
      }
      if (schema.dialect !== 'mysql' && [...table.uniques,...table.indexes].some(x => x.mysqlInline)) {
        warnings.push({ code:'MYSQL_INLINE_INDEX_SYNTAX', severity:'error', message:`${table.name} uses MySQL-only KEY/INDEX syntax inside CREATE TABLE.` });
      }
      [...table.uniques,...table.indexes].forEach(key=>key.columns.forEach(c=>{
        if(!colLookup.has(canonicalName(c,options.caseSensitive)))warnings.push({code:'UNKNOWN_INDEX_COLUMN',severity:'error',message:`Key or index on ${table.name} references missing column ${c}.`});
      }));
      const namedObjects=[table.primaryKey,...table.foreignKeys,...table.uniques,...table.checks,...table.indexes].filter(x=>x?.name);
      const seenNames=new Set();
      namedObjects.forEach(obj=>{
        const key=canonicalName(obj.name,options.caseSensitive);
        if(seenNames.has(key))warnings.push({code:'DUPLICATE_CONSTRAINT_OR_INDEX_NAME',severity:'error',message:`Duplicate constraint or index name ${obj.name} on ${table.name}.`});
        seenNames.add(key);
      });
      const keySignatures=new Set();
      [...table.uniques,...table.indexes].forEach(key=>{
        const signature=`${key.unique?'U':'N'}:${signatureColumns(key.columns,options.caseSensitive)}`;
        if(keySignatures.has(signature))warnings.push({code:'REDUNDANT_KEY',severity:'warning',message:`${table.name} declares more than one equivalent key/index on (${key.columns.join(', ')}).`});
        keySignatures.add(signature);
      });
      table.foreignKeys.forEach(fk => {
        fk.columns.forEach(c => {
          if (!colLookup.has(canonicalName(c, options.caseSensitive))) warnings.push({ code: 'UNKNOWN_FK_COLUMN', severity: 'error', message: `FOREIGN KEY on ${table.name} references missing local column ${c}.` });
        });
        let ref = tableLookup.get(canonicalName(fk.refTable, options.caseSensitive));
        if(!ref){
          const shortMatches=schema.tables.filter(t=>canonicalName(t.shortName,options.caseSensitive)===canonicalName(fk.refTable,options.caseSensitive));
          if(shortMatches.length>1)warnings.push({code:'AMBIGUOUS_REFERENCED_TABLE',severity:'error',message:`FOREIGN KEY on ${table.name} references ambiguous unqualified table ${fk.refTable}.`});
          else ref=shortMatches[0]||null;
        }
        if (!ref) warnings.push({ code: 'UNKNOWN_REFERENCED_TABLE', severity:'warning', message: `FOREIGN KEY on ${table.name} references unparsed table ${fk.refTable}.` });
        else {
          const refCols = new Map(ref.columns.map(c => [canonicalName(c.name, options.caseSensitive),c]));
          fk.refColumns.forEach(c => {
            if (!refCols.has(canonicalName(c, options.caseSensitive))) warnings.push({ code: 'UNKNOWN_REFERENCED_COLUMN', severity: 'error', message: `FOREIGN KEY on ${table.name} references missing column ${fk.refTable}.${c}.` });
          });
          if(!hasUniqueKey(ref,fk.refColumns,options.caseSensitive))warnings.push({code:'NON_UNIQUE_FOREIGN_KEY_TARGET',severity:schema.dialect==='mysql'?'warning':'error',message:`FOREIGN KEY ${table.name}(${fk.columns.join(', ')}) does not target a parsed PRIMARY KEY or UNIQUE key on ${ref.name}.`});
          fk.columns.forEach((localName,index)=>{
            const local=colLookup.get(canonicalName(localName,options.caseSensitive));
            const remote=refCols.get(canonicalName(fk.refColumns[index],options.caseSensitive));
            if(local&&remote){
              const a=parseTypeInfo(local.type),b=parseTypeInfo(remote.type);
              if(a.family!==b.family||a.base!==b.base)warnings.push({code:'FOREIGN_KEY_TYPE_MISMATCH',severity:'warning',message:`FOREIGN KEY column types differ: ${table.name}.${local.name} is ${local.type}, while ${ref.name}.${remote.name} is ${remote.type}.`});
            }
          });
        }
        if (fk.onDelete==='SET NULL'||fk.onUpdate==='SET NULL')fk.columns.forEach(c=>{const col=colLookup.get(canonicalName(c,options.caseSensitive));if(col&&!col.nullable)warnings.push({code:'SET_NULL_ON_NOT_NULL_COLUMN',severity:'error',message:`FOREIGN KEY action SET NULL conflicts with NOT NULL column ${table.name}.${c}.`});});
        if (fk.onDelete==='SET DEFAULT'||fk.onUpdate==='SET DEFAULT')fk.columns.forEach(c=>{const col=colLookup.get(canonicalName(c,options.caseSensitive));if(col&&col.default==null)warnings.push({code:'SET_DEFAULT_WITHOUT_DEFAULT',severity:'warning',message:`FOREIGN KEY action SET DEFAULT is used on ${table.name}.${c}, which has no parsed default.`});});
        if (!hasIndexPrefix(table, fk.columns,options.caseSensitive)) warnings.push({ code: 'UNINDEXED_FOREIGN_KEY', severity: 'warning', message: `Foreign key ${table.name}(${fk.columns.join(', ')}) has no matching leading index.` });
      });
      const identityColumns = table.columns.filter(col => col.identity);
      if ((schema.dialect === 'mysql' || schema.dialect === 'sqlserver') && identityColumns.length > 1) {
        warnings.push({ code: 'MULTIPLE_IDENTITY_COLUMNS', severity: 'error', message: `${table.name} contains multiple identity/auto-increment columns.` });
      }
      table.columns.forEach(col => {
        const identityClause = String(col.identityClause || '').toUpperCase();
        const validIdentityForm = !col.identity ||
          (schema.dialect === 'mysql' && /\bAUTO_INCREMENT\b/.test(identityClause)) ||
          (schema.dialect === 'postgresql' && /GENERATED\s+(ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY/.test(identityClause)) ||
          (schema.dialect === 'sqlserver' && /^IDENTITY\b/.test(identityClause)) ||
          (schema.dialect === 'sqlite' && /\bAUTOINCREMENT\b/.test(identityClause));
        if (!validIdentityForm) warnings.push({ code:'IDENTITY_DIALECT_MISMATCH', severity:'error', message:`Identity syntax on ${table.name}.${col.name} does not match the selected ${schema.dialect} dialect.` });
        if (schema.dialect !== 'mysql' && col.comment) warnings.push({ code:'COLUMN_COMMENT_DIALECT_MISMATCH', severity:'error', message:`Inline COMMENT on ${table.name}.${col.name} is only generated for MySQL.` });
        if (schema.dialect !== 'mysql' && col.onUpdate) warnings.push({ code:'ON_UPDATE_DIALECT_MISMATCH', severity:'error', message:`Inline ON UPDATE on ${table.name}.${col.name} is only generated for MySQL.` });
        if (col.identity && !/\b(INT|INTEGER|BIGINT|SMALLINT|TINYINT|NUMERIC|DECIMAL)\b/i.test(col.type)) warnings.push({ code: 'NON_NUMERIC_IDENTITY', severity: 'error', message: `Identity column ${table.name}.${col.name} does not use an obviously numeric type.` });
        if (col.default != null && /\bAUTO_INCREMENT\b|\bIDENTITY\b/i.test(String(col.default))) warnings.push({ code: 'SUSPICIOUS_DEFAULT', severity: 'warning', message: `Suspicious default on ${table.name}.${col.name}.` });
        if (col.generated && col.default != null) warnings.push({ code: 'GENERATED_WITH_DEFAULT', severity: 'error', message: `Generated column ${table.name}.${col.name} also declares a DEFAULT.` });
        if (col.generated && col.identity) warnings.push({ code: 'GENERATED_IDENTITY_CONFLICT', severity: 'error', message: `${table.name}.${col.name} cannot be both generated and identity/auto-increment.` });
        if (schema.dialect === 'mysql' && col.identity && !hasIndexPrefix(table,[col.name],options.caseSensitive)) warnings.push({ code: 'UNINDEXED_AUTO_INCREMENT', severity: 'error', message: `MySQL AUTO_INCREMENT column ${table.name}.${col.name} is not the leading column of a key.` });
        if (schema.dialect === 'sqlite' && col.identity) {
          const isSingleIntegerPk = normalizeType(col.type) === 'INTEGER' && table.primaryKey?.columns.length === 1 && canonicalName(table.primaryKey.columns[0], options.caseSensitive) === canonicalName(col.name, options.caseSensitive);
          if (!isSingleIntegerPk) warnings.push({ code: 'INVALID_SQLITE_AUTOINCREMENT', severity: 'error', message: `SQLite AUTOINCREMENT on ${table.name}.${col.name} requires exactly INTEGER PRIMARY KEY.` });
        }
      });
    });
    return warnings;
  }

  function compareArrays(a = [], b = [], caseSensitive = false) {
    return a.length === b.length && a.every((x, i) => canonicalName(x, caseSensitive) === canonicalName(b[i], caseSensitive));
  }

  function signatureColumns(columns, caseSensitive = false) {
    return columns.map(c => canonicalName(c, caseSensitive)).join('|');
  }

  function normalizedDefault(value) {
    if (value == null) return null;
    let text = String(value).trim();
    while (text.startsWith('(')) {
      const close = findMatchingParen(text,0);
      if (close !== text.length - 1) break;
      text = text.slice(1,-1).trim();
    }
    return normalizeSqlFragment(text,true);
  }

  function parseTypeInfo(type) {
    const normalized = normalizeType(type);
    const base = normalized.match(/^[A-Z ]+/)?.[0].trim() || normalized;
    const args = normalized.match(/\(([^)]*)\)/)?.[1]?.split(',').map(x => Number(x.trim())) || [];
    let family = 'other';
    if (/CHAR|TEXT|CLOB|STRING|VARCHAR|NVARCHAR|NCHAR/.test(base)) family = 'string';
    else if (/BINARY|BLOB|BYTEA|VARBINARY/.test(base)) family = 'binary';
    else if (/TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|SERIAL/.test(base)) family = 'integer';
    else if (/DECIMAL|NUMERIC|REAL|FLOAT|DOUBLE|MONEY/.test(base)) family = 'number';
    else if (/DATE|TIME|TIMESTAMP|DATETIME/.test(base)) family = 'datetime';
    else if (/BOOL|BIT/.test(base)) family = 'boolean';
    return { normalized, base, args, family };
  }

  function typeChangeRisk(fromType, toType) {
    const a = parseTypeInfo(fromType), b = parseTypeInfo(toType);
    if (a.normalized === b.normalized) return { level: 'none', narrowing: false, reason: '' };
    if (a.family !== b.family) return { level: 'high', narrowing: true, reason: `Type family changes from ${a.family} to ${b.family}.` };
    if ((a.family === 'string' || a.family === 'binary') && a.args[0] && b.args[0] && b.args[0] < a.args[0]) return { level: 'high', narrowing: true, reason: `Maximum length decreases from ${a.args[0]} to ${b.args[0]}.` };
    if (a.family === 'number' && a.args[0] && b.args[0] && b.args[0] < a.args[0]) return { level: 'high', narrowing: true, reason: `Numeric precision decreases from ${a.args[0]} to ${b.args[0]}.` };
    const integerRank = { TINYINT:1, SMALLINT:2, MEDIUMINT:3, INT:4, INTEGER:4, BIGINT:5 };
    if (a.family === 'integer') {
      const ar = Object.entries(integerRank).find(([k]) => a.base.includes(k))?.[1] || 0;
      const br = Object.entries(integerRank).find(([k]) => b.base.includes(k))?.[1] || 0;
      if (br && ar && br < ar) return { level: 'high', narrowing: true, reason: `Integer capacity decreases from ${a.base} to ${b.base}.` };
    }
    return { level: 'medium', narrowing: false, reason: 'Type changes and may require validation or a table rewrite.' };
  }

  function findRenameCandidates(oldTable, newTable, removedCols, addedCols) {
    const candidates = [];
    for (const oldCol of removedCols) {
      for (const newCol of addedCols) {
        let score = 0;
        if (normalizeType(oldCol.type) === normalizeType(newCol.type)) score += 55;
        if (oldCol.nullable === newCol.nullable) score += 15;
        if (normalizedDefault(oldCol.default) === normalizedDefault(newCol.default)) score += 10;
        if (oldCol.identity === newCol.identity) score += 10;
        const a = oldCol.name.toLowerCase(), b = newCol.name.toLowerCase();
        const distance = levenshtein(a, b);
        const similarity = 1 - distance / Math.max(a.length, b.length, 1);
        score += Math.max(0, Math.round(similarity * 10));
        if (score >= 75) candidates.push({ table: oldTable.name, from: oldCol.name, to: newCol.name, score });
      }
    }
    return candidates.sort((a,b) => b.score - a.score);
  }

  function levenshtein(a, b) {
    const dp = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0]; dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const temp = dp[j];
        dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = temp;
      }
    }
    return dp[b.length];
  }

  function diffSchemas(current, desired, options = {}) {
    if(!current||!desired)throw new Error('Both current and desired schemas are required.');
    if(current.valid===false||desired.valid===false)throw new Error('Cannot diff schemas that contain parse errors.');
    if(current.dialect&&desired.dialect&&current.dialect!==desired.dialect)throw new Error('Current and desired schemas use different SQL dialects.');
    const caseSensitive = !!options.caseSensitive;
    const ops = [], renameCandidates = [], warnings = [];
    const oldMap = new Map(current.tables.map(t => [canonicalName(t.name, caseSensitive), t]));
    const newMap = new Map(desired.tables.map(t => [canonicalName(t.name, caseSensitive), t]));

    for (const [key, table] of newMap) if (!oldMap.has(key)) ops.push({ kind:'add_table', table, risk:'low', code:'ADD_TABLE' });
    for (const [key, table] of oldMap) if (!newMap.has(key)) ops.push({ kind:'drop_table', table, risk:'critical', code:'DROP_TABLE', destructive:true });

    for (const [key, oldTable] of oldMap) {
      const newTable = newMap.get(key);
      if (!newTable) continue;
      const oldCols = new Map(oldTable.columns.map(c => [canonicalName(c.name, caseSensitive), c]));
      const newCols = new Map(newTable.columns.map(c => [canonicalName(c.name, caseSensitive), c]));
      const removed = oldTable.columns.filter(c => !newCols.has(canonicalName(c.name, caseSensitive)));
      const added = newTable.columns.filter(c => !oldCols.has(canonicalName(c.name, caseSensitive)));
      renameCandidates.push(...findRenameCandidates(oldTable, newTable, removed, added));
      added.forEach(column => {
        const requiresBackfill = !column.nullable && column.default == null && !column.identity && !column.generated;
        const elevated = !column.nullable || column.default != null || column.identity || column.generated;
        const risk = requiresBackfill || column.identity || column.generated ? 'high' : elevated ? 'medium' : 'low';
        ops.push({ kind:'add_column', table:newTable, column, risk, code:'ADD_COLUMN', requiresBackfill });
      });
      removed.forEach(column => ops.push({ kind:'drop_column', table:oldTable, column, risk:'critical', code:'DROP_COLUMN', destructive:true }));
      for (const [colKey, oldCol] of oldCols) {
        const newCol = newCols.get(colKey);
        if (!newCol) continue;
        const changes = {};
        if (normalizeType(oldCol.type) !== normalizeType(newCol.type)) changes.type = { from:oldCol.type, to:newCol.type, risk:typeChangeRisk(oldCol.type,newCol.type) };
        if (oldCol.nullable !== newCol.nullable) changes.nullable = { from:oldCol.nullable, to:newCol.nullable };
        if (normalizedDefault(oldCol.default) !== normalizedDefault(newCol.default)) changes.default = { from:oldCol.default, to:newCol.default };
        if (normalizeSqlFragment(oldCol.identityClause || '', true) !== normalizeSqlFragment(newCol.identityClause || '', true)) changes.identity = { from:oldCol.identityClause, to:newCol.identityClause };
        if (normalizeSqlFragment(oldCol.generated || '', true) !== normalizeSqlFragment(newCol.generated || '', true)) changes.generated = { from:oldCol.generated, to:newCol.generated };
        if (normalizeSqlFragment(oldCol.collation || '', true) !== normalizeSqlFragment(newCol.collation || '', true)) changes.collation = { from:oldCol.collation, to:newCol.collation };
        if (normalizeSqlFragment(oldCol.comment || '', true) !== normalizeSqlFragment(newCol.comment || '', true)) changes.comment = { from:oldCol.comment, to:newCol.comment };
        if (normalizeSqlFragment(oldCol.onUpdate || '', true) !== normalizeSqlFragment(newCol.onUpdate || '', true)) changes.onUpdate = { from:oldCol.onUpdate, to:newCol.onUpdate };
        const oldUnsupported = (oldCol.unsupportedModifiers || []).map(x => x.toUpperCase()).sort().join('|');
        const newUnsupported = (newCol.unsupportedModifiers || []).map(x => x.toUpperCase()).sort().join('|');
        if (oldUnsupported !== newUnsupported) changes.unsupportedModifiers = { from:oldUnsupported || null, to:newUnsupported || null };
        if (Object.keys(changes).length) {
          let risk = 'medium';
          if (changes.type?.risk.narrowing || (changes.nullable && changes.nullable.to === false) || changes.identity || changes.generated || changes.unsupportedModifiers) risk = 'high';
          ops.push({ kind:'alter_column', table:newTable, oldTable, oldColumn:oldCol, column:newCol, changes, risk, code:changes.type?.risk.narrowing?'ALTER_TYPE_NARROW':'ALTER_COLUMN' });
        }
      }
      diffConstraints(oldTable, newTable, ops, caseSensitive);
      if (normalizeSqlFragment(oldTable.options || '', true) !== normalizeSqlFragment(newTable.options || '', true)) {
        ops.push({ kind:'change_table_options', table:newTable, oldTable, from:oldTable.options, to:newTable.options, risk:'high', code:'TABLE_OPTIONS_CHANGE' });
      }
    }
    const riskScore = calculateRiskScore(ops);
    return { operations:ops, renameCandidates, warnings, riskScore, riskLevel:riskLabel(riskScore), summary:summarizeOperations(ops) };
  }

  function constraintKey(x, caseSensitive = false) {
    return `${signatureColumns(x.columns || [], caseSensitive)}>${canonicalName(x.refTable || '',caseSensitive)}(${signatureColumns(x.refColumns || [],caseSensitive)})|${x.onDelete||''}|${x.onUpdate||''}|${normalizeSqlFragment(x.options || '',true)}`;
  }

  function diffSet(oldItems, newItems, keyFn, onAdd, onDrop) {
    const oldMap = new Map(oldItems.map(x => [keyFn(x), x]));
    const newMap = new Map(newItems.map(x => [keyFn(x), x]));
    for (const [k,v] of newMap) if (!oldMap.has(k)) onAdd(v);
    for (const [k,v] of oldMap) if (!newMap.has(k)) onDrop(v);
  }

  function diffConstraints(oldTable, newTable, ops, caseSensitive) {
    const oldPk = oldTable.primaryKey, newPk = newTable.primaryKey;
    if (!!oldPk !== !!newPk || (oldPk && newPk && (!compareArrays(oldPk.columns,newPk.columns,caseSensitive) || normalizeSqlFragment(oldPk.options || '',true) !== normalizeSqlFragment(newPk.options || '',true)))) {
      if (oldPk) ops.push({kind:'drop_primary_key',table:oldTable,constraint:oldPk,risk:'high',code:'DROP_CONSTRAINT',destructive:true});
      if (newPk) ops.push({kind:'add_primary_key',table:newTable,constraint:newPk,risk:'medium',code:'ADD_CONSTRAINT'});
    }
    diffSet(oldTable.foreignKeys,newTable.foreignKeys,x=>constraintKey(x,caseSensitive),
      x=>ops.push({kind:'add_foreign_key',table:newTable,constraint:x,risk:'medium',code:'ADD_FOREIGN_KEY'}),
      x=>ops.push({kind:'drop_foreign_key',table:oldTable,constraint:x,risk:'high',code:'DROP_CONSTRAINT',destructive:true}));
    diffSet(oldTable.uniques,newTable.uniques,x=>`${signatureColumns(x.columns,caseSensitive)}|${normalizeSqlFragment(x.options || '',true)}`,
      x=>ops.push({kind:'add_unique',table:newTable,constraint:x,risk:'medium',code:'ADD_CONSTRAINT'}),
      x=>ops.push({kind:'drop_unique',table:oldTable,constraint:x,risk:'high',code:'DROP_CONSTRAINT',destructive:true}));
    diffSet(oldTable.checks,newTable.checks,x=>`${normalizeSqlFragment(x.expression,true)}|${normalizeSqlFragment(x.options || '',true)}`,
      x=>ops.push({kind:'add_check',table:newTable,constraint:x,risk:'medium',code:'ADD_CHECK'}),
      x=>ops.push({kind:'drop_check',table:oldTable,constraint:x,risk:'high',code:'DROP_CONSTRAINT',destructive:true}));
    diffSet(oldTable.indexes,newTable.indexes,x=>`${x.unique?'U':'N'}:${signatureColumns(x.columns,caseSensitive)}|${normalizeSqlFragment(x.options || '',true)}`,
      x=>ops.push({kind:'add_index',table:newTable,index:x,risk:'medium',code:'ADD_INDEX'}),
      x=>ops.push({kind:'drop_index',table:oldTable,index:x,risk:'medium',code:'DROP_INDEX',destructive:true}));
  }

  function calculateRiskScore(ops) {
    const weights = { low:5, medium:15, high:30, critical:50 };
    return Math.min(100, ops.reduce((sum, op) => sum + (weights[op.risk] || 0), 0));
  }
  function riskLabel(score) { return score >= 75?'Critical':score>=50?'High':score>=25?'Medium':'Low'; }
  function summarizeOperations(ops) {
    return ops.reduce((acc, op) => { acc[op.kind] = (acc[op.kind]||0)+1; return acc; }, {});
  }

  function quoteIdent(name, dialect) {
    assertDialect(dialect);
    const parts = String(name).split('.').map(unquoteIdentifier);
    return parts.map(p => {
      if (dialect === 'mysql') return '`' + p.replace(/`/g,'``') + '`';
      if (dialect === 'sqlserver') return '[' + p.replace(/]/g,']]') + ']';
      return '"' + p.replace(/"/g,'""') + '"';
    }).join('.');
  }

  function identifierLimit(dialect) {
    return dialect==='sqlserver'?128:dialect==='mysql'?64:63;
  }

  function safeConstraintName(prefix, table, columns, max = 63) {
    const raw = `${prefix}_${String(table).split('.').pop()}_${columns.join('_')}`.replace(/[^A-Za-z0-9_]/g,'_');
    if (raw.length <= max) return raw;
    const hash = simpleHash(raw).slice(0,8);
    return `${raw.slice(0,max-9)}_${hash}`;
  }
  function simpleHash(str) {
    let h = 2166136261;
    for (let i=0;i<str.length;i++) { h ^= str.charCodeAt(i); h = Math.imul(h,16777619); }
    return (h>>>0).toString(16).padStart(8,'0');
  }

  function renderDefault(value) { return value == null ? '' : ` DEFAULT ${value}`; }

  function renderColumn(column, dialect, options = {}) {
    const q = quoteIdent(column.name,dialect);
    const type = column.typeRaw || column.type;
    const generated = column.generated ? ` ${column.generated}` : '';
    const identity = column.identityClause ? ` ${column.identityClause}` : '';
    const collate = column.collation ? ` COLLATE ${column.collation}` : '';
    const comment = column.comment ? ` COMMENT ${column.comment}` : '';
    const onUpdate = column.onUpdate ? ` ON UPDATE ${column.onUpdate}` : '';
    const defaultSql = renderDefault(column.default);
    if (dialect === 'mysql') {
      const nullSql = column.nullable ? '' : ' NOT NULL';
      return `${q} ${type}${collate}${generated}${nullSql}${defaultSql}${onUpdate}${identity}${comment}`;
    }
    if (dialect === 'postgresql') {
      const nullSql = column.nullable ? '' : ' NOT NULL';
      return `${q} ${type}${collate}${identity}${generated}${defaultSql}${nullSql}`;
    }
    if (dialect === 'sqlserver') {
      const nullSql = column.nullable ? ' NULL' : ' NOT NULL';
      return `${q} ${type}${collate}${identity}${generated}${nullSql}${defaultSql}`;
    }
    const nullSql = column.nullable ? '' : ' NOT NULL';
    return `${q} ${type}${collate}${generated}${nullSql}${defaultSql}`;
  }

  function renderCreateTable(table, dialect, options = {}) {
    const sqliteIdentityPk = dialect === 'sqlite' && table.primaryKey?.columns.length === 1
      ? table.columns.find(c => canonicalName(c.name) === canonicalName(table.primaryKey.columns[0]) && c.identity && normalizeType(c.type) === 'INTEGER')
      : null;
    const lines = table.columns.map(c => {
      if (sqliteIdentityPk === c) return `  ${quoteIdent(c.name,dialect)} INTEGER PRIMARY KEY AUTOINCREMENT`;
      return '  ' + renderColumn(c,dialect,options);
    });
    if (table.primaryKey && !sqliteIdentityPk) {
      const name = table.primaryKey.name || safeConstraintName('PK',table.shortName,table.primaryKey.columns,identifierLimit(dialect));
      lines.push(`  CONSTRAINT ${quoteIdent(name,dialect)} PRIMARY KEY (${table.primaryKey.columns.map(c=>quoteIdent(c,dialect)).join(', ')})`);
    }
    table.uniques.forEach(u => {
      const name = u.name || safeConstraintName('UQ',table.shortName,u.columns,identifierLimit(dialect));
      lines.push(`  CONSTRAINT ${quoteIdent(name,dialect)} UNIQUE (${u.columns.map(c=>quoteIdent(c,dialect)).join(', ')})`);
    });
    table.checks.forEach(c => {
      const name = c.name || safeConstraintName('CK',table.shortName,[simpleHash(c.expression)],identifierLimit(dialect));
      lines.push(`  CONSTRAINT ${quoteIdent(name,dialect)} CHECK (${c.expression})`);
    });
    if (dialect === 'sqlite') {
      table.foreignKeys.forEach(fk => lines.push('  ' + renderForeignKey(table,fk,dialect,true)));
    }
    const optionsSql = table.options ? `\n${table.options}` : '';
    return `CREATE TABLE ${quoteIdent(table.name,dialect)} (\n${lines.join(',\n')}\n)${optionsSql};`;
  }

  function renderForeignKey(table, fk, dialect, inline = false) {
    const name = fk.name || safeConstraintName('FK',table.shortName,[...fk.columns,String(fk.refTable).split('.').pop()],identifierLimit(dialect));
    let body = `CONSTRAINT ${quoteIdent(name,dialect)} FOREIGN KEY (${fk.columns.map(c=>quoteIdent(c,dialect)).join(', ')}) REFERENCES ${quoteIdent(fk.refTable,dialect)} (${fk.refColumns.map(c=>quoteIdent(c,dialect)).join(', ')})`;
    if (fk.onDelete) body += ` ON DELETE ${fk.onDelete}`;
    if (fk.onUpdate) body += ` ON UPDATE ${fk.onUpdate}`;
    return inline ? body : `ALTER TABLE ${quoteIdent(table.name,dialect)} ADD ${body};`;
  }

  function operationAllowed(op, options) {
    if (!op.destructive) return true;
    return !!options.includeDestructive;
  }

  function ensureSemicolon(sql) {
    const trimmed = String(sql || '').trim();
    return trimmed.endsWith(';') ? trimmed : `${trimmed};`;
  }

  function orderAddedTables(addOps, dialect) {
    if (dialect === 'sqlite') return { order:new Map(addOps.map((op,i)=>[canonicalName(op.table.name),i])), cyclic:new Set() };
    const byName = new Map();
    addOps.forEach(op => {
      byName.set(canonicalName(op.table.name),op);
      byName.set(canonicalName(op.table.shortName),op);
    });
    const uniqueOps=[...new Set(addOps)], indegree=new Map(uniqueOps.map(op=>[op,0])), edges=new Map(uniqueOps.map(op=>[op,new Set()]));
    uniqueOps.forEach(op => op.table.foreignKeys.forEach(fk => {
      const dependency=byName.get(canonicalName(fk.refTable)) || byName.get(canonicalName(String(fk.refTable).split('.').pop()));
      if (dependency && dependency !== op && !edges.get(dependency).has(op)) {
        edges.get(dependency).add(op); indegree.set(op,indegree.get(op)+1);
      }
    }));
    const queue=uniqueOps.filter(op=>indegree.get(op)===0), ordered=[];
    while(queue.length){const op=queue.shift();ordered.push(op);for(const next of edges.get(op)){indegree.set(next,indegree.get(next)-1);if(indegree.get(next)===0)queue.push(next);}}
    const cyclic=new Set(uniqueOps.filter(op=>!ordered.includes(op)));
    const final=[...ordered,...cyclic];
    return {order:new Map(final.map((op,i)=>[canonicalName(op.table.name),i])),cyclic};
  }

  function generateMigration(diff, dialect, options = {}) {
    assertDialect(dialect);
    const out = [], blocked = [], notes = [];
    out.push(`-- SQLeer migration preview (${dialect})`);
    out.push('-- Review and test on a representative backup before execution.');
    out.push(`-- Risk: ${diff.riskLevel} (${diff.riskScore}/100)`);
    out.push('');

    const operations = [];
    const addOps = diff.operations.filter(op => op.kind === 'add_table');
    const addOrdering = orderAddedTables(addOps,dialect);
    for (const op of diff.operations) {
      if (op.kind === 'add_table' && addOrdering.cyclic.has(op)) op.cyclicDependency = true;
      operations.push(op);
      if (op.kind === 'add_table') {
        op.table.indexes.filter(index => !index.inline).forEach(index => operations.push({ kind:'add_index', table:op.table, index, risk:'medium', code:'ADD_INDEX' }));
      }
    }
    operations.sort((a,b) => {
      const rank=operationOrder(a.kind)-operationOrder(b.kind);
      if (rank) return rank;
      if (a.kind === 'add_table' && b.kind === 'add_table') return (addOrdering.order.get(canonicalName(a.table.name))||0)-(addOrdering.order.get(canonicalName(b.table.name))||0);
      return 0;
    });
    const blockedConstraintRemovals = new Set();
    const blockedTableCreates = new Set();
    for (const op of operations) {
      const tableKey=canonicalName(op.table?.name);
      const category = constraintOperationCategory(op.kind);
      const dependencyKey = category ? `${tableKey}|${category}` : null;
      if (op.kind!=='add_table' && blockedTableCreates.has(tableKey)) {
        const reason=`CREATE TABLE ${op.table.name} was blocked; dependent operations were also blocked.`;
        blocked.push({op,reason});out.push(`-- BLOCKED ${op.kind}: ${reason}`);out.push('');continue;
      }
      if (op.kind.startsWith('add_') && dependencyKey && blockedConstraintRemovals.has(dependencyKey)) {
        const reason = `A prerequisite ${category} removal on ${op.table.name} was blocked; the replacement addition was also blocked.`;
        blocked.push({op, reason});
        out.push(`-- BLOCKED ${op.kind}: ${reason}`);
        out.push('');
        continue;
      }
      if (!operationAllowed(op,options)) {
        const reason='Destructive output is disabled.';
        blocked.push({op, reason});
        if (op.kind.startsWith('drop_') && dependencyKey) blockedConstraintRemovals.add(dependencyKey);
        out.push(`-- BLOCKED ${op.kind}: destructive output is disabled.`);
        out.push('');
        continue;
      }
      const rendered = renderOperation(op,dialect,options);
      if (rendered.blocked) {
        blocked.push({op, reason:rendered.reason});
        if (op.kind==='add_table') blockedTableCreates.add(tableKey);
        if (op.kind.startsWith('drop_') && dependencyKey) blockedConstraintRemovals.add(dependencyKey);
        out.push(`-- BLOCKED ${op.kind}: ${rendered.reason}`);
      } else {
        if (rendered.note) out.push(`-- ${rendered.note}`);
        out.push(rendered.sql);
      }
      out.push('');
    }
    if (diff.renameCandidates.length) {
      out.push('-- Rename candidates (not applied automatically):');
      diff.renameCandidates.forEach(x => out.push(`-- ${x.table}.${x.from} -> ${x.to} (confidence ${x.score}%)`));
    }
    return { sql:out.join('\n').trim()+'\n', blocked, notes };
  }


  function constraintOperationCategory(kind) {
    const match = String(kind || '').match(/^(?:add|drop)_(primary_key|foreign_key|unique|check|index)$/);
    return match ? match[1] : null;
  }

  function operationOrder(kind) {
    const order = {
      drop_foreign_key:10, drop_index:20, drop_unique:20, drop_check:20, drop_primary_key:20,
      add_table:30, add_column:40, alter_column:50,
      change_table_options:55, add_primary_key:60, add_unique:65, add_check:66, add_index:70, add_foreign_key:80,
      drop_column:90, drop_table:100
    };
    return order[kind] || 50;
  }

  function siblingObjectName(tableName, objectName, dialect) {
    if(String(objectName).includes('.'))return objectName;
    if((dialect==='postgresql'||dialect==='sqlite')&&String(tableName).includes('.')){
      const parts=String(tableName).split('.');parts[parts.length-1]=objectName;return parts.join('.');
    }
    return objectName;
  }

  function renderOperation(op,dialect,options) {
    const t = quoteIdent(op.table.name,dialect);
    if (op.kind === 'add_table') {
      if (op.cyclicDependency) return {blocked:true,reason:'New tables contain a foreign-key cycle. Split creation from foreign-key addition explicitly.'};
      return {sql:ensureSemicolon(op.table.raw)};
    }
    if (op.kind === 'drop_table') return {sql:`DROP TABLE ${t};`,note:'Destructive: table data will be lost unless backed up.'};
    if (op.kind === 'add_column') {
      const hasSeparatelyDiffedInlineConstraint = !!(op.column.primaryKey || op.column.unique || op.column.references || op.column.check);
      if (hasSeparatelyDiffedInlineConstraint && op.column.unsupportedModifiers?.length) return {blocked:true,reason:`Column combines separately managed constraints with unsupported modifiers (${op.column.unsupportedModifiers.join(', ')}).`};
      if (dialect !== 'mysql' && (op.column.comment || op.column.onUpdate)) return {blocked:true,reason:'COMMENT or ON UPDATE was parsed as a column modifier, but this form is not generated for the selected dialect.'};
      if (dialect === 'sqlite' && (op.column.identity || op.column.primaryKey || op.column.unique || op.column.references || op.column.generated)) return {blocked:true,reason:'SQLite ADD COLUMN cannot safely add this identity, generated, key, unique, or reference definition.'};
      if (op.requiresBackfill) return {blocked:true,reason:`${op.table.name}.${op.column.name} is NOT NULL without a default. Add it nullable, backfill explicitly, then enforce NOT NULL.`};
      const definition = !hasSeparatelyDiffedInlineConstraint && op.column.raw ? op.column.raw : renderColumn(op.column,dialect);
      return {sql:`ALTER TABLE ${t} ADD ${definition};`};
    }
    if (op.kind === 'drop_column') {
      if (dialect === 'sqlite') return {blocked:true,reason:'SQLite DROP COLUMN has dependency restrictions; SQLeer requires a manual rebuild plan.'};
      if (dialect === 'sqlserver') return {blocked:true,reason:'SQL Server columns can have separately named default constraints and other dependencies. Resolve those explicitly before dropping the column.'};
      return {sql:`ALTER TABLE ${t} DROP COLUMN ${quoteIdent(op.column.name,dialect)};`,note:'Destructive: column data will be lost. No CASCADE is generated.'};
    }
    if (op.kind === 'alter_column') return renderAlterColumn(op,dialect);
    if (dialect === 'sqlite' && ['add_primary_key','drop_primary_key','add_foreign_key','drop_foreign_key','add_unique','drop_unique','add_check','drop_check'].includes(op.kind)) return {blocked:true,reason:'SQLite requires a controlled table rebuild for this constraint change.'};
    if (op.kind === 'add_primary_key') {
      const c=op.constraint;
      if (c.raw) return {sql:`ALTER TABLE ${t} ADD ${ensureSemicolon(c.raw).slice(0,-1)};`,note:'Preflight required: verify all key values are non-null and unique.'};
      const name=c.name||safeConstraintName('PK',op.table.shortName,c.columns,identifierLimit(dialect));
      return {sql:`ALTER TABLE ${t} ADD CONSTRAINT ${quoteIdent(name,dialect)} PRIMARY KEY (${c.columns.map(x=>quoteIdent(x,dialect)).join(', ')});`,note:'Preflight required: verify all key values are non-null and unique.'};
    }
    if (op.kind === 'drop_primary_key') {
      if (dialect==='mysql') return {sql:`ALTER TABLE ${t} DROP PRIMARY KEY;`};
      if (!op.constraint.name) return {blocked:true,reason:'The existing primary-key constraint name is unknown.'};
      return {sql:`ALTER TABLE ${t} DROP CONSTRAINT ${quoteIdent(op.constraint.name,dialect)};`};
    }
    if (op.kind === 'add_foreign_key') {
      if (op.constraint.raw) return {sql:`ALTER TABLE ${t} ADD ${ensureSemicolon(op.constraint.raw).slice(0,-1)};`,note:'Preflight required: verify there are no orphaned child rows.'};
      return {sql:renderForeignKey(op.table,op.constraint,dialect),note:'Preflight required: verify there are no orphaned child rows.'};
    }
    if (op.kind === 'drop_foreign_key') {
      if (!op.constraint.name) return {blocked:true,reason:'The existing foreign-key constraint name is unknown.'};
      return {sql:`ALTER TABLE ${t} DROP ${dialect==='mysql'?'FOREIGN KEY':'CONSTRAINT'} ${quoteIdent(op.constraint.name,dialect)};`};
    }
    if (op.kind === 'add_unique') {
      const c=op.constraint;
      if (c.raw) return {sql:`ALTER TABLE ${t} ADD ${ensureSemicolon(c.raw).slice(0,-1)};`,note:'Preflight required: verify existing rows contain no duplicate key values.'};
      const name=c.name||safeConstraintName('UQ',op.table.shortName,c.columns,identifierLimit(dialect));
      return {sql:`ALTER TABLE ${t} ADD CONSTRAINT ${quoteIdent(name,dialect)} UNIQUE (${c.columns.map(x=>quoteIdent(x,dialect)).join(', ')});`,note:'Preflight required: verify existing rows contain no duplicate key values.'};
    }
    if (op.kind === 'drop_unique') {
      if (!op.constraint.name) return {blocked:true,reason:'The existing unique constraint name is unknown.'};
      return {sql:`ALTER TABLE ${t} DROP ${dialect==='mysql'?'INDEX':'CONSTRAINT'} ${quoteIdent(op.constraint.name,dialect)};`};
    }
    if (op.kind === 'add_check') {
      const c=op.constraint;
      if (c.raw) return {sql:`ALTER TABLE ${t} ADD ${ensureSemicolon(c.raw).slice(0,-1)};`,note:'Preflight required: verify every existing row satisfies this check expression.'};
      const name=c.name||safeConstraintName('CK',op.table.shortName,[simpleHash(c.expression)],identifierLimit(dialect));
      return {sql:`ALTER TABLE ${t} ADD CONSTRAINT ${quoteIdent(name,dialect)} CHECK (${c.expression});`,note:'Preflight required: verify every existing row satisfies this check expression.'};
    }
    if (op.kind === 'drop_check') {
      if (!op.constraint.name) return {blocked:true,reason:'The existing check-constraint name is unknown.'};
      return {sql:`ALTER TABLE ${t} DROP ${dialect==='mysql'?'CHECK':'CONSTRAINT'} ${quoteIdent(op.constraint.name,dialect)};`};
    }
    if (op.kind === 'change_table_options') return {blocked:true,reason:'Table storage/options changed. Generate this alteration manually for the exact database version and deployment constraints.'};
    if (op.kind === 'add_index') return {sql:renderCreateIndex(op.table,op.index,dialect),note:'Review locking and online-index options for the exact database edition, version, and table size.'};
    if (op.kind === 'drop_index') {
      if (!op.index.name) return {blocked:true,reason:'The existing index name is unknown.'};
      if (dialect==='mysql') return {sql:`DROP INDEX ${quoteIdent(op.index.name,dialect)} ON ${t};`};
      if (dialect==='sqlserver') return {sql:`DROP INDEX ${quoteIdent(op.index.name,dialect)} ON ${t};`};
      return {sql:`DROP INDEX ${quoteIdent(siblingObjectName(op.table.name,op.index.name,dialect),dialect)};`};
    }
    return {blocked:true,reason:'Operation is not implemented.'};
  }

  function renderCreateIndex(table,index,dialect) {
    if (index.raw) {
      if (index.inline) return `ALTER TABLE ${quoteIdent(table.name,dialect)} ADD ${ensureSemicolon(index.raw).slice(0,-1)};`;
      return ensureSemicolon(index.raw);
    }
    const name=index.name||safeConstraintName(index.unique?'UX':'IX',table.shortName,index.columns,identifierLimit(dialect));
    return `CREATE ${index.unique?'UNIQUE ':''}INDEX ${quoteIdent(name,dialect)} ON ${quoteIdent(table.name,dialect)} (${index.columns.map(c=>quoteIdent(c,dialect)).join(', ')});`;
  }

  function renderAlterColumn(op,dialect) {
    const t=quoteIdent(op.table.name,dialect), c=quoteIdent(op.column.name,dialect), chunks=[];
    if (op.changes.identity) return {blocked:true,reason:'Identity/auto-increment changes are dialect- and data-dependent and are not generated automatically.'};
    if (op.changes.generated) return {blocked:true,reason:'Generated/computed column expressions are not altered automatically.'};
    if (op.changes.unsupportedModifiers || op.column.unsupportedModifiers?.length || op.oldColumn?.unsupportedModifiers?.length) return {blocked:true,reason:'Unsupported column modifiers are present and cannot be reconstructed safely.'};
    if (op.changes.nullable?.to === false) return {blocked:true,reason:'Setting NOT NULL requires an explicit null-row preflight and, when needed, a reviewed backfill step.'};
    if (op.changes.type?.risk?.narrowing) return {blocked:true,reason:`Potentially unsafe type change: ${op.changes.type.risk.reason}`};
    if (dialect==='sqlite') return {blocked:true,reason:'SQLite requires a controlled table rebuild for this column change.'};
    if (dialect==='mysql') {
      const note = op.changes.type?.risk.narrowing ? op.changes.type.risk.reason : null;
      return {sql:`ALTER TABLE ${t} MODIFY COLUMN ${renderColumn(op.column,dialect)};`,note};
    }
    if (dialect==='sqlserver') {
      if (op.changes.default) return {blocked:true,reason:'SQL Server default constraints may be system-named. Resolve and drop the existing constraint explicitly before changing the default.'};
      if (op.changes.comment || op.changes.onUpdate) return {blocked:true,reason:'This column metadata cannot be changed with a safe SQL Server ALTER COLUMN statement.'};
      const sql=`ALTER TABLE ${t} ALTER COLUMN ${c} ${op.column.typeRaw||op.column.type}${op.column.collation?` COLLATE ${op.column.collation}`:''}${op.column.nullable?' NULL':' NOT NULL'};`;
      return {sql,note:op.changes.type?.risk.narrowing?op.changes.type.risk.reason:null};
    }
    if (dialect==='postgresql') {
      if (op.changes.collation || op.changes.comment || op.changes.onUpdate) return {blocked:true,reason:'Collation, comment, or ON UPDATE changes require an explicit PostgreSQL-specific migration and are not generated automatically.'};
      if (op.changes.type) chunks.push(`ALTER TABLE ${t} ALTER COLUMN ${c} TYPE ${op.column.typeRaw||op.column.type};`);
      if (op.changes.default) chunks.push(op.column.default==null?`ALTER TABLE ${t} ALTER COLUMN ${c} DROP DEFAULT;`:`ALTER TABLE ${t} ALTER COLUMN ${c} SET DEFAULT ${op.column.default};`);
      if (op.changes.nullable) chunks.push(op.column.nullable?`ALTER TABLE ${t} ALTER COLUMN ${c} DROP NOT NULL;`:`ALTER TABLE ${t} ALTER COLUMN ${c} SET NOT NULL;`);
      return {sql:chunks.join('\n'),note:op.changes.type?.risk.narrowing?op.changes.type.risk.reason:null};
    }
    return {blocked:true,reason:'Unsupported dialect.'};
  }

  function generateRollback(diff,dialect,options={}) {
    const reversed={...diff,operations:[...diff.operations].reverse().map(reverseOperation).filter(Boolean),renameCandidates:[],riskLevel:'High',riskScore:75};
    return generateMigration(reversed,dialect,{...options,includeDestructive:true});
  }

  function reverseOperation(op) {
    switch(op.kind) {
      case 'add_table': return {kind:'drop_table',table:op.table,risk:'critical',destructive:true};
      case 'drop_table': return {kind:'add_table',table:op.table,risk:'low'};
      case 'add_column': return {kind:'drop_column',table:op.table,column:op.column,risk:'critical',destructive:true};
      case 'drop_column': return {kind:'add_column',table:op.table,column:op.column,risk:'high',requiresBackfill:!op.column.nullable&&op.column.default==null};
      case 'alter_column': return {kind:'alter_column',table:op.oldTable||op.table,oldTable:op.table,oldColumn:op.column,column:op.oldColumn,changes:invertChanges(op.changes),risk:'high'};
      case 'add_primary_key': return {kind:'drop_primary_key',table:op.table,constraint:op.constraint,risk:'high',destructive:true};
      case 'drop_primary_key': return {kind:'add_primary_key',table:op.table,constraint:op.constraint,risk:'medium'};
      case 'add_foreign_key': return {kind:'drop_foreign_key',table:op.table,constraint:op.constraint,risk:'high',destructive:true};
      case 'drop_foreign_key': return {kind:'add_foreign_key',table:op.table,constraint:op.constraint,risk:'medium'};
      case 'add_unique': return {kind:'drop_unique',table:op.table,constraint:op.constraint,risk:'high',destructive:true};
      case 'drop_unique': return {kind:'add_unique',table:op.table,constraint:op.constraint,risk:'medium'};
      case 'add_check': return {kind:'drop_check',table:op.table,constraint:op.constraint,risk:'high',destructive:true};
      case 'drop_check': return {kind:'add_check',table:op.table,constraint:op.constraint,risk:'medium'};
      case 'change_table_options': return {kind:'change_table_options',table:op.oldTable||op.table,oldTable:op.table,from:op.to,to:op.from,risk:'high'};
      case 'add_index': return {kind:'drop_index',table:op.table,index:op.index,risk:'medium',destructive:true};
      case 'drop_index': return {kind:'add_index',table:op.table,index:op.index,risk:'medium'};
      default:return null;
    }
  }
  function invertChanges(changes) {
    const out={};
    for (const [k,v] of Object.entries(changes)) out[k]={from:v.to,to:v.from,risk:v.risk};
    return out;
  }

  function analyzeQuery(sql,dialect='mysql') {
    assertDialect(dialect);
    const statements=splitStatements(sql), issues=[];
    statements.forEach((statement,index)=>{
      const clean=stripComments(statement).trim();
      const upper=maskStrings(clean).toUpperCase();
      const prefix=`Statement ${index+1}`;
      if (/^UPDATE\b/.test(upper)&&!topLevelHasKeyword(upper,'WHERE')) issues.push(issue('critical','UPDATE_WITHOUT_WHERE',`${prefix}: UPDATE has no top-level WHERE clause.`,'Add and verify a selective WHERE clause, or intentionally document a full-table update.'));
      if (/^DELETE\b/.test(upper)&&!topLevelHasKeyword(upper,'WHERE')) issues.push(issue('critical','DELETE_WITHOUT_WHERE',`${prefix}: DELETE has no top-level WHERE clause.`,'Add and verify a selective WHERE clause.'));
      if (/\bSELECT\s+\*/.test(upper)) issues.push(issue('medium','SELECT_STAR',`${prefix}: SELECT * may transfer unnecessary columns and makes consumers fragile.`, 'List the required columns explicitly.'));
      if (/(?:=|<>|!=)\s*NULL\b/.test(upper)) issues.push(issue('high','NULL_COMPARISON',`${prefix}: NULL is compared with = or <>.`, 'Use IS NULL or IS NOT NULL.'));
      if (/\bNOT\s+IN\s*\(/.test(upper)) issues.push(issue('medium','NOT_IN_NULL',`${prefix}: NOT IN can return no rows when its input contains NULL.`, 'Prefer NOT EXISTS or explicitly exclude NULL values.'));
      if (/\bLIKE\s+['"]%/.test(clean)) issues.push(issue('medium','LEADING_WILDCARD',`${prefix}: A leading wildcard usually prevents a normal B-tree index seek.`, 'Consider full-text search, a specialized index, or a prefix search.'));
      if (/\b(?:LIMIT|OFFSET|FETCH\s+NEXT|TOP\s*\()\b/.test(upper)&&!topLevelHasKeyword(upper,'ORDER BY')) issues.push(issue('medium','NONDETERMINISTIC_PAGING',`${prefix}: Row limiting or paging has no top-level ORDER BY.`, 'Add a deterministic ORDER BY with a unique tie-breaker.'));
      if (/\bSELECT\s+DISTINCT\b/.test(upper)) issues.push(issue('low','DISTINCT_REVIEW',`${prefix}: DISTINCT may be masking duplicate-producing joins.`, 'Confirm duplicates are expected before retaining DISTINCT.'));
      if (hasMixedAndOrWithoutGrouping(upper)) issues.push(issue('medium','AND_OR_PRECEDENCE',`${prefix}: AND and OR are mixed without clear grouping.`, 'Add parentheses to make the intended precedence explicit.'));
      if (/\b(?:LEFT|RIGHT|FULL|INNER)?\s*JOIN\s+[\w`"\[\].]+\s*(?:,|WHERE|GROUP|ORDER|$)/i.test(maskStrings(clean))) issues.push(issue('high','JOIN_WITHOUT_PREDICATE',`${prefix}: A JOIN may be missing ON/USING and can multiply rows.`, 'Add an ON or USING predicate, or use CROSS JOIN explicitly.'));
      if (/\bWHERE\s+(?:DATE|YEAR|MONTH|LOWER|UPPER|CAST|CONVERT)\s*\(\s*[\w`"\[\].]+/i.test(upper)) issues.push(issue('medium','FUNCTION_ON_FILTER_COLUMN',`${prefix}: A function wraps a filtered column and may prevent index use.`, 'Use a sargable range/predicate or an indexed computed/expression column.'));
      if (/^SELECT\b/.test(upper)&&!topLevelHasKeyword(upper,'WHERE')&&!/\bLIMIT\b|\bTOP\b|\bFETCH\b/.test(upper)) issues.push(issue('low','UNBOUNDED_SELECT',`${prefix}: Query has no top-level WHERE or row limit.`, 'Verify that a full scan/result set is intentional.'));
      if (/\bOR\s+1\s*=\s*1\b|\bAND\s+1\s*=\s*1\b/.test(upper)) issues.push(issue('high','TAUTOLOGY',`${prefix}: Query contains an always-true predicate.`, 'Remove the tautology and verify parameter binding.'));
      if (/\bUNION\b(?!\s+ALL)/.test(upper)) issues.push(issue('low','UNION_DISTINCT',`${prefix}: UNION performs duplicate elimination.`, 'Use UNION ALL when deduplication is not required.'));
    });
    const score=Math.max(0,100-issues.reduce((s,x)=>s+({low:4,medium:10,high:20,critical:35}[x.severity]||0),0));
    return {issues,score,grade:score>=90?'A':score>=80?'B':score>=65?'C':score>=50?'D':'F'};
  }

  function issue(severity,code,message,recommendation){return{severity,code,message,recommendation};}
  function maskStrings(sql) {
    let out='',state='normal';
    for(let i=0;i<sql.length;i++){
      const ch=sql[i],next=sql[i+1];
      if(state==='normal'){
        if(ch==="'"){state='single';out+="''";}
        else if(ch==='"'){state='double';out+='""';}
        else out+=ch;
      } else if(state==='single'){
        if(ch==="'"&&next==="'"){i++;}
        else if(ch==="'")state='normal';
        if(ch==='\n')out+='\n';else out+=' ';
      } else {
        if(ch==='"'&&next==='"'){i++;}
        else if(ch==='"')state='normal';
        if(ch==='\n')out+='\n';else out+=' ';
      }
    }
    return out;
  }
  function topLevelHasKeyword(sql,keyword){
    let depth=0;
    const parts=keyword.split(/\s+/);
    for(let i=0;i<sql.length;i++){
      if(sql[i]==='(')depth++;else if(sql[i]===')')depth=Math.max(0,depth-1);
      if(depth===0){const slice=sql.slice(i).toUpperCase();const re=new RegExp(`^${parts.join('\\s+')}\\b`);if(re.test(slice)&&(i===0||!isWordChar(sql[i-1])))return true;}
    }
    return false;
  }
  function hasMixedAndOrWithoutGrouping(sql){
    const where=sql.match(/\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i)?.[1];
    if(!where)return false;
    let depth=0,hasAnd=false,hasOr=false;
    for(let i=0;i<where.length;i++){
      if(where[i]==='(')depth++;else if(where[i]===')')depth=Math.max(0,depth-1);
      if(depth===0){if(/^\bAND\b/i.test(where.slice(i)))hasAnd=true;if(/^\bOR\b/i.test(where.slice(i)))hasOr=true;}
    }
    return hasAnd&&hasOr;
  }

  function tokenizeSql(sql){
    const tokens=[];let i=0;
    while(i<sql.length){
      const ch=sql[i],next=sql[i+1];
      if(/\s/.test(ch)){let j=i+1;while(/\s/.test(sql[j]||''))j++;tokens.push({type:'space',value:' '});i=j;continue;}
      if(ch==='-'&&next==='-'){let j=i+2;while(j<sql.length&&sql[j]!=='\n')j++;tokens.push({type:'comment',value:sql.slice(i,j)});i=j;continue;}
      if(ch==='#'){let j=i+1;while(j<sql.length&&sql[j]!=='\n')j++;tokens.push({type:'comment',value:sql.slice(i,j),mysqlHash:true});i=j;continue;}
      if(ch==='/'&&next==='*'){
        let j=i+2,closed=false;
        while(j<sql.length){if(sql[j]==='*'&&sql[j+1]==='/'){j+=2;closed=true;break;}j++;}
        tokens.push({type:'comment',value:sql.slice(i,j),unterminated:!closed});i=j;continue;
      }
      if(ch==='$'){
        const tag=sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
        if(tag){
          const close=sql.indexOf(tag,i+tag.length);
          const endPos=close<0?sql.length:close+tag.length;
          tokens.push({type:'string',value:sql.slice(i,endPos),dollar:true,unterminated:close<0});i=endPos;continue;
        }
      }
      const prefixMatch=sql.slice(i).match(/^(U&|N|E|B|X|_[A-Za-z0-9]+)'/i);
      if(prefixMatch){
        const prefix=prefixMatch[1],quote=i+prefix.length;
        let j=quote+1,closed=false;
        const backslashEscapes=/^E$/i.test(prefix);
        while(j<sql.length){
          if(backslashEscapes&&sql[j]==='\\'){j=Math.min(j+2,sql.length);continue;}
          if(sql[j]==="'"){
            if(sql[j+1]==="'"){j+=2;continue;}
            j++;closed=true;break;
          }
          j++;
        }
        tokens.push({type:'string',value:sql.slice(i,j),prefix:prefix.toUpperCase(),unterminated:!closed});i=j;continue;
      }
      if(ch==="'"||ch==='"'||ch==='`'||ch==='['){
        const closer=ch==='['?']':ch;let j=i+1,closed=false;
        while(j<sql.length){
          if(sql[j]===closer){if(sql[j+1]===closer){j+=2;continue;}j++;closed=true;break;}
          j++;
        }
        tokens.push({type:ch==="'"?'string':'identifier',value:sql.slice(i,j),unterminated:!closed});i=j;continue;
      }
      if(/[A-Za-z_#$@]/.test(ch)){let j=i+1;while(/[A-Za-z0-9_#$@]/.test(sql[j]||''))j++;tokens.push({type:'word',value:sql.slice(i,j)});i=j;continue;}
      if(/[0-9]/.test(ch)){
        const m=sql.slice(i).match(/^(?:0[xX][0-9A-Fa-f]+|(?:\d+\.\d*|\d+)(?:[eE][+-]?\d+)?)/);
        const value=m?m[0]:ch;tokens.push({type:'number',value});i+=value.length;continue;
      }
      const two=sql.slice(i,i+2);if(['<=','>=','<>','!=','||','::','->','=>'].includes(two)){tokens.push({type:'operator',value:two});i+=2;continue;}
      tokens.push({type:'symbol',value:ch});i++;
    }
    return tokens;
  }

  function validateTextTransform(sql,dialect=null){
    const text=normalizeNewlines(sql);
    if(dialect)assertDialect(dialect);
    if(/^\s*DELIMITER\b/im.test(text))throw new Error('DELIMITER scripts are not reformatted automatically. Format individual statements instead.');
    if(/^\s*(?:\\|:)[A-Za-z]/m.test(text))throw new Error('Client meta-commands are not reformatted automatically.');
    if(/\bCOPY\b[\s\S]*\bFROM\s+STDIN\b/i.test(text))throw new Error('COPY FROM STDIN payloads are not reformatted automatically.');
    if(/\/\*[!+]|--\+/i.test(text))throw new Error('Executable comments and optimizer hints are preserved only as original SQL; formatting/minification is disabled.');
    if(/\bq'[^']*$/im.test(text))throw new Error('Oracle q-quoted strings are not supported by the safe formatter.');
    const tokens=tokenizeSql(text);
    const broken=tokens.find(t=>t.unterminated);
    if(broken)throw new Error(`Unterminated ${broken.type==='comment'?'comment':broken.type==='identifier'?'quoted identifier':'string literal'}; no transformation was performed.`);
    if((!dialect||dialect==='mysql')&&tokens.some(t=>t.type==='string'&&!t.dollar&&!t.prefix&&t.value.includes('\\'))){
      throw new Error('Backslash-containing string literals depend on MySQL SQL mode; no transformation was performed.');
    }
    return tokens;
  }

  const BREAK_BEFORE=['SELECT','FROM','WHERE','GROUP BY','ORDER BY','HAVING','LIMIT','OFFSET','FETCH','RETURNING','VALUES','SET','JOIN','LEFT JOIN','RIGHT JOIN','FULL JOIN','INNER JOIN','CROSS JOIN','UNION','UNION ALL','EXCEPT','INTERSECT','ON'];
  function formatSql(sql,options={}){
    const indent=options.indent||'  ', keywordCase=options.keywordCase||'upper';
    const tokens=validateTextTransform(sql,options.dialect||null).filter((t,i,a)=>!(t.type==='space'&&(i===0||a[i-1].type==='space')));
    const words=[];
    for(let i=0;i<tokens.length;i++){
      const t=tokens[i];
      if(t.type==='word'){
        let phrase=t.value.toUpperCase();
        const n=tokens[i+1]?.type==='space'?tokens[i+2]:tokens[i+1];
        if(n?.type==='word'){
          const combo=phrase+' '+n.value.toUpperCase();
          if(['GROUP BY','ORDER BY','UNION ALL','LEFT JOIN','RIGHT JOIN','FULL JOIN','INNER JOIN','CROSS JOIN','INSERT INTO','DELETE FROM'].includes(combo)){
            words.push({type:'keyword',value:combo});i+=(tokens[i+1]?.type==='space'?2:1);continue;
          }
        }
        const kwSet=new Set('SELECT FROM WHERE GROUP ORDER BY HAVING LIMIT OFFSET FETCH RETURNING VALUES SET JOIN LEFT RIGHT FULL INNER CROSS UNION ALL EXCEPT INTERSECT ON AND OR AS INSERT INTO UPDATE DELETE CREATE TABLE ALTER DROP ADD COLUMN CONSTRAINT PRIMARY KEY FOREIGN REFERENCES UNIQUE CHECK INDEX CASE WHEN THEN ELSE END NULL NOT DEFAULT'.split(' '));
        words.push({type:kwSet.has(phrase)?'keyword':'word',value:t.value});
      } else words.push(t);
    }
    let out='',level=0,lineStart=true,parenDepth=0;
    const newline=()=>{out=out.replace(/[ \t]+$/,'');if(!out.endsWith('\n'))out+='\n';lineStart=true;};
    const write=(s)=>{if(lineStart){out+=indent.repeat(Math.max(0,level));lineStart=false;}out+=s;};
    for(let i=0;i<words.length;i++){
      const t=words[i];
      if(t.type==='space')continue;
      let value=t.value;
      const upper=value.toUpperCase();
      if(t.type==='keyword') value=keywordCase==='lower'?upper.toLowerCase():upper;
      if(BREAK_BEFORE.includes(upper)&&out.trim()&&!lineStart){newline();}
      if(upper==='AND'||upper==='OR'){newline();}
      if(value===')'){level=Math.max(0,level-1);if(!lineStart&&out.endsWith(' '))out=out.slice(0,-1);write(value);parenDepth=Math.max(0,parenDepth-1);continue;}
      if(value==='('){if(!lineStart&&!/[\s.(]$/.test(out))out+=' ';write(value);parenDepth++;level++;continue;}
      if(value===','){out=out.replace(/\s+$/,'');write(',');if(parenDepth>0)newline();else out+=' ';continue;}
      if(value===';'){out=out.replace(/\s+$/,'');write(';');newline();newline();continue;}
      if(t.type==='comment'){if(!lineStart)newline();write(value);newline();continue;}
      const noSpaceBefore=/^[.,)]$/.test(value)||value==='::';
      const noSpaceAfterPrev=/[(.]$/.test(out)||out.endsWith('::');
      if(!lineStart&&!noSpaceBefore&&!noSpaceAfterPrev&&!/\s$/.test(out))out+=' ';
      write(value);
      if(upper==='CASE')level++;if(upper==='END')level=Math.max(0,level-1);
    }
    return out.trim();
  }


  function minifySql(sql,options={}){
    const tokens=validateTextTransform(sql,options.dialect||null).filter(t=>t.type!=='space'&&t.type!=='comment');
    let out='',prev=null;
    const atom=t=>['word','number','string','identifier'].includes(t.type);
    for(const token of tokens){
      const needSpace=prev && atom(prev) && atom(token);
      if(needSpace)out+=' ';
      out+=token.value;
      prev=token;
    }
    return out.trim();
  }

  function parameterizeSql(sql,dialect='mysql'){
    assertDialect(dialect);
    const clean=stripComments(sql).trim();
    if(!/^(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(clean))throw new Error('Parameterization is limited to SELECT, INSERT, UPDATE, DELETE, and WITH statements.');
    if(dialect==='postgresql'&&/\$\d+\b/.test(clean))throw new Error('Existing PostgreSQL positional placeholders were detected; renumbering is not attempted automatically.');
    if(dialect==='sqlserver'&&/@p\d+\b/i.test(clean))throw new Error('Existing @pN placeholders were detected; renumbering is not attempted automatically.');
    if(dialect==='sqlite'&&/:p\d+\b/i.test(clean))throw new Error('Existing :pN placeholders were detected; renumbering is not attempted automatically.');
    if(dialect==='mysql'&&/\?/.test(maskStrings(clean)))throw new Error('Existing ? placeholders were detected; mixing placeholder sets is not attempted automatically.');
    if(dialect==='sqlserver'&&/\bOPTION\s*\(/i.test(maskStrings(clean)))throw new Error('SQL Server OPTION query hints are not parameterized automatically.');

    const tokens=tokenizeSql(sql),params=[],out=[],parenStack=[];
    const broken=tokens.find(t=>t.unterminated);
    if(broken)throw new Error('Input contains an unterminated SQL token; no parameterization was performed.');
    const significantBefore=(index,count=1)=>{
      const found=[];
      for(let j=index-1;j>=0&&found.length<count;j--)if(tokens[j].type!=='space'&&tokens[j].type!=='comment')found.push(tokens[j]);
      return found;
    };
    const significantAfter=(index,count=1)=>{
      const found=[];
      for(let j=index+1;j<tokens.length&&found.length<count;j++)if(tokens[j].type!=='space'&&tokens[j].type!=='comment')found.push(tokens[j]);
      return found;
    };
    const typeHeads=new Set(['CHAR','CHARACTER','VARCHAR','VARCHAR2','NVARCHAR','NCHAR','TEXT','TINYTEXT','MEDIUMTEXT','LONGTEXT','BINARY','VARBINARY','DECIMAL','NUMERIC','NUMBER','FLOAT','DOUBLE','REAL','MONEY','SMALLMONEY','BIT','TIME','TIMESTAMP','DATETIME','DATETIME2','DATETIMEOFFSET']);
    const typedLiteralWords=new Set(['DATE','TIME','TIMESTAMP','INTERVAL']);
    let lastWord='',clause='';
    const addParameter=value=>{
      params.push(value);const n=params.length;
      return dialect==='postgresql'?`$${n}`:dialect==='sqlserver'?`@p${n}`:dialect==='sqlite'?`:p${n}`:'?';
    };

    for(let i=0;i<tokens.length;i++){
      const token=tokens[i];
      if(token.type==='word'){
        const upper=token.value.toUpperCase();
        if(upper==='BY'&&(lastWord==='ORDER'||lastWord==='GROUP'))clause=`${lastWord} BY`;
        else if(['WHERE','HAVING','LIMIT','OFFSET','FETCH','RETURNING','UNION','EXCEPT','INTERSECT','SET','VALUES'].includes(upper))clause=upper;
        lastWord=upper;
        out.push(token.value);
        continue;
      }
      if(token.type==='symbol'&&token.value==='('){
        const prev=significantBefore(i,1)[0];
        parenStack.push(prev?.type==='word'?prev.value.toUpperCase():'');
        out.push(token.value);continue;
      }
      if(token.type==='symbol'&&token.value===')'){
        parenStack.pop();out.push(token.value);continue;
      }
      if(token.type==='string'||token.type==='number'){
        const before=significantBefore(i,3),after=significantAfter(i,1);
        const prevWord=before[0]?.type==='word'?before[0].value.toUpperCase():'';
        const nextWord=after[0]?.type==='word'?after[0].value.toUpperCase():'';
        const scope=parenStack[parenStack.length-1]||'';
        let preserve=false;
        if(token.type==='number'){
          preserve=clause==='ORDER BY'||clause==='GROUP BY'||typeHeads.has(scope)||scope==='TOP'||prevWord==='TOP'||prevWord==='MAXDOP'||nextWord==='PRECEDING'||nextWord==='FOLLOWING';
          if(prevWord==='FIRST'||prevWord==='NEXT')preserve=true;
          if(/^0x/i.test(token.value))throw new Error('Hex/binary literals are not parameterized automatically.');
        } else {
          if(token.dollar)throw new Error('Dollar-quoted PostgreSQL strings are not parameterized automatically.');
          if(token.prefix==='E')throw new Error('PostgreSQL E-strings are not parameterized automatically.');
          if(token.prefix&&token.prefix!=='N')throw new Error(`${token.prefix}-prefixed string literals are not parameterized automatically.`);
          if(['N','E','B','X'].includes(prevWord))throw new Error(`Separated ${prevWord} string prefixes are not parameterized automatically.`);
          if(typedLiteralWords.has(prevWord)||prevWord==='ESCAPE')preserve=true;
        }
        if(preserve){out.push(token.value);continue;}
        if(token.type==='string'){
          const rawString=token.prefix==='N'?token.value.slice(token.prefix.length):token.value;
          if(dialect==='mysql'&&rawString.includes('\\'))throw new Error('MySQL backslash-escaped strings depend on SQL mode and are not parameterized automatically.');
          out.push(addParameter(decodeSqlString(rawString)));
        } else {
          const value=Number(token.value);
          if(!Number.isFinite(value))throw new Error(`Could not decode numeric literal ${token.value}.`);
          out.push(addParameter(value));
        }
        continue;
      }
      out.push(token.value);
    }
    const parameterObject=dialect==='mysql'?params:Object.fromEntries(params.map((v,i)=>[`p${i+1}`,v]));
    return {sql:out.join(''),params:parameterObject};
  }

  function decodeSqlString(raw){
    if(raw.startsWith("'")&&raw.endsWith("'"))return raw.slice(1,-1).replace(/''/g,"'");
    return raw;
  }

  function utf8Hex(text){
    const bytes=new TextEncoder().encode(String(text));
    return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('').toUpperCase();
  }

  function escapePostgresString(text){
    if(text.includes('\u0000'))throw new Error('PostgreSQL text literals cannot contain a NUL character.');
    return text.replace(/\\/g,'\\\\').replace(/'/g,"''").replace(/\u0008/g,'\\b').replace(/\f/g,'\\f').replace(/\n/g,'\\n').replace(/\r/g,'\\r').replace(/\t/g,'\\t').replace(/[\u0001-\u0007\u000B\u000E-\u001F\u007F]/g,ch=>`\\x${ch.charCodeAt(0).toString(16).padStart(2,'0')}`);
  }

  function sqlLiteral(value,dialect='mysql'){
    if(value===null||value===undefined)return 'NULL';
    if(typeof value==='bigint')return value.toString();
    if(typeof value==='number'){
      if(!Number.isFinite(value))throw new Error('NaN and Infinity cannot be emitted as SQL literals.');
      if(Number.isInteger(value)&&!Number.isSafeInteger(value))throw new Error(`Unsafe integer ${value}; provide it as a BigInt or quote it in JSON.`);
      return String(value);
    }
    if(typeof value==='boolean')return dialect==='sqlserver'?(value?'1':'0'):(value?'TRUE':'FALSE');
    if(value instanceof Date)value=value.toISOString();
    if(typeof value==='object')value=JSON.stringify(value);
    const text=String(value);
    if(dialect==='mysql'){
      if(/[\\\u0000-\u001F\u007F-\uFFFF]/.test(text))return `CONVERT(X'${utf8Hex(text)}' USING utf8mb4)`;
      return `'${text.replace(/'/g,"''")}'`;
    }
    if(dialect==='postgresql')return `E'${escapePostgresString(text)}'`;
    if(dialect==='sqlserver'){
      if(text.includes('\u0000'))throw new Error('SQL Server text literals cannot safely contain a NUL character.');
      return `N'${text.replace(/'/g,"''")}'`;
    }
    if(/[\u0000-\u001F\u007F]/.test(text))return `CAST(X'${utf8Hex(text)}' AS TEXT)`;
    return `'${text.replace(/'/g,"''")}'`;
  }

  function validateJsonNumberPrecision(text){
    let i=0,state='normal';
    while(i<text.length){
      const ch=text[i];
      if(state==='string'){
        if(ch==='\\'){i+=2;continue;}
        if(ch==='"')state='normal';
        i++;continue;
      }
      if(ch==='"'){state='string';i++;continue;}
      if(ch==='-'||/[0-9]/.test(ch)){
        const m=text.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
        if(m){
          const raw=m[0];
          if(!/[.eE]/.test(raw)){
            try{
              const n=BigInt(raw);
              if(n>BigInt(Number.MAX_SAFE_INTEGER)||n<BigInt(Number.MIN_SAFE_INTEGER))throw new Error(`JSON integer ${raw} exceeds JavaScript's exact integer range. Quote it as a string to preserve it.`);
            }catch(error){if(error instanceof SyntaxError)throw new Error(`Invalid JSON number ${raw}.`);throw error;}
          }else{
            const significant=raw.replace(/^[+-]/,'').split(/[eE]/)[0].replace('.','').replace(/^0+/,'');
            if(significant.length>15)throw new Error(`JSON number ${raw} has more than 15 significant digits and may lose precision. Quote it as a string.`);
            if(!Number.isFinite(Number(raw)))throw new Error(`JSON number ${raw} is outside JavaScript's finite numeric range.`);
          }
          i+=raw.length;continue;
        }
      }
      i++;
    }
  }

  function generateInsertFromJson(jsonText,tableName,dialect='mysql',options={}){
    assertDialect(dialect);
    if(!String(tableName||'').trim())throw new Error('Table name is required.');
    if(/[\u0000-\u001F\u007F]/.test(String(tableName)))throw new Error('Table name contains unsupported control characters.');
    if(typeof jsonText==='string')validateJsonNumberPrecision(jsonText);
    const value=typeof jsonText==='string'?JSON.parse(jsonText):jsonText;
    const rows=Array.isArray(value)?value:[value];
    if(!rows.length)throw new Error('Input array is empty.');
    if(rows.some(r=>!r||Array.isArray(r)||typeof r!=='object'))throw new Error('Input must be an object or an array of objects.');
    const columns=[];const seen=new Set();
    rows.forEach(r=>Object.keys(r).forEach(k=>{if(!seen.has(k)){seen.add(k);columns.push(k);}}));
    if(!columns.length)throw new Error('Input objects contain no columns.');
    if(columns.some(c=>/[\u0000-\u001F\u007F]/.test(c)))throw new Error('A JSON property name contains unsupported control characters.');
    const batchSize=Math.max(1,Math.min(Number(options.batchSize)||100,1000));
    const statements=[];
    for(let i=0;i<rows.length;i+=batchSize){
      const batch=rows.slice(i,i+batchSize);
      const vals=batch.map(r=>'('+columns.map(c=>sqlLiteral(Object.prototype.hasOwnProperty.call(r,c)?r[c]:null,dialect)).join(', ')+')').join(',\n  ');
      statements.push(`INSERT INTO ${quoteIdent(tableName,dialect)} (${columns.map(c=>quoteIdent(c,dialect)).join(', ')})\nVALUES\n  ${vals};`);
    }
    return statements.join('\n\n');
  }

  function parseExplain(input,dialect='postgresql'){
    assertDialect(dialect);
    const value=typeof input==='string'?JSON.parse(input):input;
    if(dialect==='postgresql'){
      const root=Array.isArray(value)?value[0]?.Plan:value.Plan||value;
      if(!root)throw new Error('PostgreSQL plan must contain a Plan object.');
      return normalizePgPlan(root);
    }
    if(dialect==='mysql')return normalizeMySqlPlan(value);
    throw new Error('JSON plan visualization currently supports PostgreSQL and MySQL.');
  }
  function normalizePgPlan(node){
    const actualRows=node['Actual Rows'],planRows=node['Plan Rows'];
    const ratio=actualRows!=null&&planRows?actualRows/planRows:null;
    return {label:node['Node Type']||'Plan node',detail:[node['Relation Name'],node['Index Name'],node['Join Type']].filter(Boolean).join(' · '),cost:node['Total Cost']??null,rows:planRows??null,actualRows:actualRows??null,warning:ratio!=null&&(ratio>10||ratio<0.1)?`Estimate mismatch ×${ratio.toFixed(1)}`:null,children:(node.Plans||[]).map(normalizePgPlan)};
  }
  function normalizeMySqlPlan(value){
    const root=value.query_block||value;
    function walk(obj,label='query_block'){
      if(!obj||typeof obj!=='object')return null;
      const children=[];
      for(const [k,v] of Object.entries(obj)){
        if(v&&typeof v==='object'){
          if(k==='table')children.push({label:`Table ${v.table_name||''}`.trim(),detail:[v.access_type,v.key&&`index ${v.key}`].filter(Boolean).join(' · '),cost:v.cost_info?.query_cost||v.cost_info?.read_cost||null,rows:v.rows_examined_per_scan||v.rows_produced_per_join||null,warning:v.access_type==='ALL'?'Full table scan':null,children:[]});
          else if(Array.isArray(v))v.forEach((x,i)=>{const n=walk(x,`${k}[${i}]`);if(n)children.push(n);});
          else {const n=walk(v,k);if(n&&n.children.length)children.push(n);}
        }
      }
      return {label:label.replace(/_/g,' '),detail:'',cost:obj.cost_info?.query_cost||null,rows:null,warning:null,children};
    }
    return walk(root,'Query block');
  }

  function schemaToMermaid(schema){
    const lines=['erDiagram'],ids=new Map();
    schema.tables.forEach(t=>ids.set(canonicalName(t.name,schema.caseSensitive),`${mermaidId(t.name)}_${simpleHash(t.name).slice(0,4)}`));
    const resolve=tname=>{
      const exact=schema.tables.find(t=>canonicalName(t.name,schema.caseSensitive)===canonicalName(tname,schema.caseSensitive));
      if(exact)return ids.get(canonicalName(exact.name,schema.caseSensitive));
      const matches=schema.tables.filter(t=>canonicalName(t.shortName,schema.caseSensitive)===canonicalName(tname,schema.caseSensitive));
      return matches.length===1?ids.get(canonicalName(matches[0].name,schema.caseSensitive)):`${mermaidId(tname)}_${simpleHash(tname).slice(0,4)}`;
    };
    schema.tables.forEach(t=>{
      const id=ids.get(canonicalName(t.name,schema.caseSensitive));
      lines.push(`  ${id} {`);
      t.columns.forEach(c=>lines.push(`    ${mermaidType(c.type)} ${mermaidId(c.name)}${t.primaryKey?.columns.some(x=>canonicalName(x,schema.caseSensitive)===canonicalName(c.name,schema.caseSensitive))?' PK':''}`));
      lines.push('  }');
    });
    schema.tables.forEach(t=>t.foreignKeys.forEach(fk=>{
      lines.push(`  ${resolve(fk.refTable)} ||--o{ ${ids.get(canonicalName(t.name,schema.caseSensitive))} : "${fk.columns.join(',')}"`);
    }));
    return lines.join('\n');
  }
  function mermaidId(v){return String(v).replace(/[^A-Za-z0-9_]/g,'_');}
  function mermaidType(v){return String(v).replace(/\s+/g,'_').replace(/[^A-Za-z0-9_()[\],]/g,'');}

  return {
    DIALECTS, stripComments, splitStatements, splitTopLevel, readIdentifier, readQualifiedIdentifier,
    parseSchema, lintSchema, diffSchemas, generateMigration, generateRollback, quoteIdent,
    renderCreateTable, analyzeQuery, formatSql, minifySql, parameterizeSql, generateInsertFromJson,
    parseExplain, schemaToMermaid, typeChangeRisk, normalizeType, canonicalName
  };
});
