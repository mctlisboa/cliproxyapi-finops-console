import { isMap, isPair, isScalar, isSeq, parseAllDocuments, type Document } from 'yaml';

export const REDACTED_PLACEHOLDER = '[REDACTED]';

export interface YamlValidationResult {
  valid: boolean;
  error: string | null;
  line?: number;
  column?: number;
  documentCount: number;
  parsedPrimary: Record<string, unknown> | null;
}

export interface AlignedDiffLine {
  kind: 'same' | 'add' | 'del';
  line: string;
  oldLine?: number;
  newLine?: number;
}

/**
 * 14.2: Full YAML 1.2 document-stream validation using `yaml.parseAllDocuments()`.
 * Catches malformed flow sequences, bad indentation, syntax errors, and non-mapping roots.
 */
export function validateYamlDocumentStream(yamlText: string): YamlValidationResult {
  const trimmed = yamlText.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: 'Configuration YAML cannot be empty.',
      documentCount: 0,
      parsedPrimary: null,
    };
  }

  let docs: Document.Parsed[];
  try {
    docs = parseAllDocuments(yamlText, {
      prettyErrors: true,
      strict: true,
      uniqueKeys: true,
    });
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Unable to parse YAML document stream.',
      documentCount: 0,
      parsedPrimary: null,
    };
  }

  if (docs.length === 0) {
    return {
      valid: false,
      error: 'Configuration YAML contains no documents.',
      documentCount: 0,
      parsedPrimary: null,
    };
  }

  for (let idx = 0; idx < docs.length; idx++) {
    const doc = docs[idx];
    if (doc.errors.length > 0) {
      const first = doc.errors[0];
      const linePos = first.linePos?.[0];
      return {
        valid: false,
        error: `Document ${idx + 1}${linePos ? ` (line ${linePos.line}, col ${linePos.col})` : ''}: ${first.message}`,
        line: linePos?.line,
        column: linePos?.col,
        documentCount: docs.length,
        parsedPrimary: null,
      };
    }
  }

  const primaryVal = docs[0].toJS();
  if (!primaryVal || typeof primaryVal !== 'object' || Array.isArray(primaryVal)) {
    return {
      valid: false,
      error: 'Primary YAML document must be a key-value mapping object.',
      documentCount: docs.length,
      parsedPrimary: null,
    };
  }

  return {
    valid: true,
    error: null,
    documentCount: docs.length,
    parsedPrimary: primaryVal as Record<string, unknown>,
  };
}

/**
 * 14.2: LCS-aligned line diff so a single-line insertion or edit produces
 * one focused change hunk rather than shifting every subsequent line.
 */
export function computeAlignedLineDiff(before: string, after: string): AlignedDiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const m = a.length;
  const n = b.length;

  // Trim common prefix and suffix to keep DP compact even for large configs
  let prefix = 0;
  while (prefix < m && prefix < n && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    a[m - 1 - suffix] === b[n - 1 - suffix]
  ) {
    suffix++;
  }

  const out: AlignedDiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    out.push({ kind: 'same', line: a[i], oldLine: i + 1, newLine: i + 1 });
  }

  const midA = a.slice(prefix, m - suffix);
  const midB = b.slice(prefix, n - suffix);
  const ma = midA.length;
  const mb = midB.length;

  if (ma * mb <= 250_000) {
    // Exact LCS DP on the changed middle region
    const dp: Int32Array[] = Array.from({ length: ma + 1 }, () => new Int32Array(mb + 1));
    for (let i = ma - 1; i >= 0; i--) {
      for (let j = mb - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < ma && j < mb) {
      if (midA[i] === midB[j]) {
        out.push({
          kind: 'same',
          line: midA[i],
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push({ kind: 'del', line: midA[i], oldLine: prefix + i + 1 });
        i++;
      } else {
        out.push({ kind: 'add', line: midB[j], newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < ma) {
      out.push({ kind: 'del', line: midA[i], oldLine: prefix + i + 1 });
      i++;
    }
    while (j < mb) {
      out.push({ kind: 'add', line: midB[j], newLine: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < ma; i++) {
      out.push({ kind: 'del', line: midA[i], oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < mb; j++) {
      out.push({ kind: 'add', line: midB[j], newLine: prefix + j + 1 });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = m - suffix + k;
    const newIdx = n - suffix + k;
    out.push({ kind: 'same', line: a[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  return out;
}

const SENSITIVE_FIELD_RE =
  /^(api[-_]?key|api[-_]?keys|secret[-_]?key|secret|password|passwd|token|access[-_]?token|refresh[-_]?token|private[-_]?key|client[-_]?secret|authorization|x-api-key|cookie|auth[-_]?token|management[-_]?key|hmac[-_]?salt)$/i;

const SENSITIVE_SUBSTRING_RE = /(secret|token|password|api[-_]?key|private[-_]?key|authorization|cookie|credential)/i;

function redactUrlCredentials(value: string): string {
  return value.replace(
    /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g,
    `$1${REDACTED_PLACEHOLDER}:${REDACTED_PLACEHOLDER}@`
  );
}

function redactNode(node: unknown, parentKey?: string, insideHeaders = false): void {
  if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const keyStr = isScalar(pair.key) ? String(pair.key.value ?? '') : '';
      const lowerKey = keyStr.toLowerCase();
      const childIsHeaders = insideHeaders || lowerKey === 'headers' || lowerKey === 'custom-headers';
      const isDirectSecretKey =
        SENSITIVE_FIELD_RE.test(keyStr) ||
        SENSITIVE_SUBSTRING_RE.test(keyStr) ||
        (insideHeaders && /(auth|key|token|secret|cookie|signature)/i.test(keyStr));

      if (isDirectSecretKey) {
        if (isScalar(pair.value) && pair.value.value !== null && pair.value.value !== '' && pair.value.value !== undefined) {
          pair.value.value = REDACTED_PLACEHOLDER;
          continue;
        }
        if (isSeq(pair.value)) {
          // e.g. access.api-keys: ["sk-1", "sk-2"] -> redact scalar entries, recurse into maps
          for (const item of pair.value.items) {
            if (isScalar(item) && typeof item.value === 'string' && item.value.trim()) {
              item.value = REDACTED_PLACEHOLDER;
            } else {
              redactNode(item, keyStr, childIsHeaders);
            }
          }
          continue;
        }
      }

      redactNode(pair.value, keyStr, childIsHeaders);
    }
    return;
  }

  if (isSeq(node)) {
    for (const item of node.items) {
      if (
        isScalar(item) &&
        typeof item.value === 'string' &&
        item.value.trim() &&
        parentKey &&
        SENSITIVE_FIELD_RE.test(parentKey)
      ) {
        item.value = REDACTED_PLACEHOLDER;
      } else {
        redactNode(item, parentKey, insideHeaders);
      }
    }
    return;
  }

  if (isScalar(node) && typeof node.value === 'string') {
    const val = node.value;
    if (parentKey && /proxy[-_]?url/i.test(parentKey)) {
      node.value = redactUrlCredentials(val);
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/.test(val)) {
      node.value = redactUrlCredentials(val);
    } else if (insideHeaders && /^bearer\s+\S+/i.test(val.trim())) {
      node.value = `Bearer ${REDACTED_PLACEHOLDER}`;
    }
  }
}

/**
 * Joins parsed YAML documents without duplicating `---` separators.
 * `yaml.parseAllDocuments()` already sets `doc.directives.docStart = true` on
 * subsequent documents, so `doc.toString()` includes its own `---\n` header.
 * Naively calling `.join('---\n')` would emit `---\n---\n` and inject phantom
 * `null` documents.
 */
function stringifyYamlDocuments(docs: readonly Document.Parsed[]): string {
  let out = '';
  for (let i = 0; i < docs.length; i++) {
    const rendered = docs[i].toString();
    if (i === 0) {
      out = rendered;
      continue;
    }
    const hasDocStart =
      docs[i].directives?.docStart === true ||
      /^(?:\s*#[^\n]*\n)*\s*(?:---(?:\s|$)|%(?:YAML|TAG)\b)/.test(rendered);
    if (out.length > 0 && !out.endsWith('\n')) {
      out += '\n';
    }
    out += hasDocStart ? rendered : `---\n${rendered}`;
  }
  return out;
}

/**
 * 17.1: Produces a share-safe sanitized YAML export by redacting nested keys,
 * client access keys, provider headers, proxy URL credentials, and plugin secrets
 * while preserving comments and multi-document structure.
 */
export function redactYamlSecrets(yamlText: string): string {
  const docs = parseAllDocuments(yamlText, { prettyErrors: true });
  for (const doc of docs) {
    if (doc.contents) {
      redactNode(doc.contents);
    }
  }
  return stringifyYamlDocuments(docs);
}

/**
 * 17.1: Detects redaction placeholders so sanitized exports are never
 * mistakenly imported back as live secrets.
 */
export function hasRedactedSecretPlaceholders(yamlText: string): boolean {
  return yamlText.includes(REDACTED_PLACEHOLDER) || yamlText.includes('••••••••');
}

/**
 * 14.3: Updates specific dotted/array paths inside the primary YAML document while
 * preserving comments, unknown plugin settings, and any tail documents in the stream.
 */
export function patchYamlDocumentPreservingComments(
  yamlText: string,
  updates: Array<{ path: string[]; value: unknown; deleteKey?: boolean }>
): string {
  const docs = parseAllDocuments(yamlText, { prettyErrors: true });
  if (docs.length === 0) {
    throw new Error('Cannot patch empty YAML document');
  }
  const primary = docs[0];
  if (primary.errors.length > 0) {
    throw new Error(primary.errors[0].message);
  }
  for (const u of updates) {
    if (u.deleteKey) {
      primary.deleteIn(u.path);
    } else {
      primary.setIn(u.path, u.value);
    }
  }
  return stringifyYamlDocuments(docs);
}
