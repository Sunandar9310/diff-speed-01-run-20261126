// A fast drop-in for makefun-diff 1.0.0.
//
// The rule this implements is the one make.fun states for its own line diff:
// cut each text into lines after every "\n" (a last line without one is a line
// too), keep the common prefix, then the common suffix of what is left, and
// between them run Myers's greedy search with make.fun's tie-break (when a
// deletion and an insertion reach the same point, the deletion wins; no edge
// diagonal is pruned), following every run of equal lines as far as it goes;
// the first path to reach both ends is the script. The patch then lists the
// change runs with three kept lines of context on each side, merging runs at
// most six kept lines apart, deletions before insertions, and a "%" line
// after a line the text ends without a newline.
//
// What makes this one fast is what it does not allocate: the search runs on
// integer ids for the lines (one Map pass over both texts), the furthest
// point of every diagonal lives in flat Int32Arrays, and the path is rebuilt
// from that trace afterwards instead of carried along as a linked list of
// step objects. Nothing here is copied from the reference's code; it is a
// fresh implementation of the rule its header states.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

// Run kinds, as small integers so neighbouring runs of one kind merge.
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The last search's edit distance, for local benchmarking only. */
export const debug = { d: 0 };

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}

/**
 * Cut a text into its lines, each keeping its "\n" except a last line without
 * one, and give every distinct line an integer id shared with the other text,
 * so two lines are equal exactly when their ids are.
 */
function tokenize(text, lines, ids, seen) {
  const len = text.length;
  let start = 0;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    const line = nl < 0 ? text.slice(start) : text.slice(start, nl + 1);
    let id = seen.get(line);
    if (id === undefined) {
      id = seen.size;
      seen.set(line, id);
    }
    lines.push(line);
    ids.push(id);
    if (nl < 0) return;
    start = nl + 1;
  }
}

/** make.fun's own patch of oldText into newText. */
function diffPatch(oldText, newText) {
  const seen = new Map();
  const aLines = [];
  const bLines = [];
  const aIds = [];
  const bIds = [];
  tokenize(oldText, aLines, aIds, seen);
  tokenize(newText, bLines, bIds, seen);
  const a = Int32Array.from(aIds);
  const b = Int32Array.from(bIds);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const midN = n - suffix - prefix;
  const midM = m - suffix - prefix;
  if (midN > 0 || midM > 0) {
    // Each middle carries one sentinel past its last real line (-1 and -2,
    // never equal to a line id or to each other), so the search's runs of
    // equal lines end at a mismatch or at the sentinels.
    const midA = new Int32Array(midN + 1);
    midA.set(a.subarray(prefix, n - suffix));
    midA[midN] = -1;
    const midB = new Int32Array(midM + 1);
    midB.set(b.subarray(prefix, m - suffix));
    midB[midM] = -2;
    for (const r of myers(midA, midB)) runs.push(r);
  }
  if (suffix > 0) runs.push([KEEP, suffix]);

  return formatPatch(aLines, bLines, runs, n, m);
}

/**
 * The edit script of a into b as [kind, count] runs. Myers's greedy search:
 * for d = 0, 1, 2, ... edits and each diagonal k = x - y from -d to d in
 * steps of 2, the furthest point a path of d edits reaches on k is either
 * one old line past the furthest (d-1)-point on diagonal k - 1 (a deletion)
 * or one new line past the furthest (d-1)-point on diagonal k + 1 (an
 * insertion), whichever lies further into the old text, and the deletion when
 * both reach the same point; a move past the end of either text is no
 * candidate, and no edge diagonal is pruned. From that point the path keeps
 * every line equal in both texts as far as it can. The first path to reach
 * the ends of both texts is the script.
 *
 * The trace keeps, for every d, the furthest old position reached on every
 * diagonal after its run of equal lines (0 where no path got there), so the
 * script is rebuilt afterwards by walking back from the end. The trace is
 * one flat Int32Array: row t starts at t * (t + 4) and holds 2t + 5 cells,
 * diagonal k of row t at row start + k + t + 2, the two cells at each end
 * padding that reads as no path, so the forward search needs no bounds
 * checks. A stored value is the old position plus 2, so 0 means no path and
 * 1 means no old line consumed yet.
 */
function myers(a, b) {
  // a and b carry one sentinel each past their last real line (-1 and -2,
  // never equal to a line id or to each other), so a run of equal lines
  // ends at a mismatch or at the sentinels without any bounds checks.
  const n = a.length - 1;
  const m = b.length - 1;
  let cap = 2048;
  let trace = new Int32Array((cap + 1) * (cap + 5));

  const grow = (d) => {
    const next = Math.max(d + 256, cap * 2);
    const bigger = new Int32Array((next + 1) * (next + 5));
    bigger.set(trace.subarray(0, cap * (cap + 4) + 2 * cap + 5));
    trace = bigger;
    cap = next;
  };

  // d = 0: the opening run of equal lines on diagonal 0.
  let x = -1;
  let y = -1;
  while (a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  trace[2] = x + 2;
  if (x + 1 >= n && y + 1 >= m) {
    debug.d = 0;
    return traceBack(trace, n, m, 0, 0, x);
  }

  for (let d = 1; d <= n + m; d++) {
    if (d > cap) grow(d);
    const rowBase = d * (d + 4);
    const prevBase = (d - 1) * (d + 3);
    // Trace indices of the two diagonals this step reads and the one it
    // writes; each advances by two as k does.
    let iDown = prevBase;
    let iUp = prevBase + 2;
    let iWrite = rowBase + 2;
    for (let k = -d; k <= d; k += 2, iDown += 2, iUp += 2, iWrite += 2) {
      const xd = trace[iDown];
      const xi = trace[iUp];
      const canRemove = xd !== 0 && xd - 1 < n;
      const canAdd = xi !== 0 && xi - 2 - k < m;
      if (!canRemove && !canAdd) continue;
      // The candidate further into the old text, the deletion on a tie.
      const byDeletion = canRemove ? xd - 1 : -2;
      const byInsertion = canAdd ? xi - 2 : -2;
      const sx = byDeletion >= byInsertion ? byDeletion : byInsertion;
      // Follow the run of lines equal in both as far as it goes.
      let xx = sx;
      let yy = sx - k;
      while (a[xx + 1] === b[yy + 1]) {
        xx++;
        yy++;
      }
      trace[iWrite] = xx + 2;
      if (xx + 1 >= n && yy + 1 >= m) {
        debug.d = d;
        return traceBack(trace, n, m, d, k, xx);
      }
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/**
 * Rebuild the runs from the trace: walk back from (D, kEnd) to d = 0, taking
 * at each step the same choice the forward search took, then reverse. Runs
 * are [kind, count] with neighbouring runs of one kind merged, as the
 * forward search's path merges them.
 */
function traceBack(trace, n, m, D, kEnd, xEnd) {
  const rev = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = rev[rev.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else rev.push([kind, count]);
  };
  let d = D;
  let k = kEnd;
  let x = xEnd;
  while (d > 0) {
    const prevBase = (d - 1) * (d + 3);
    const xd = trace[prevBase + k + d];
    const xi = trace[prevBase + k + d + 2];
    const canRemove = xd !== 0 && xd - 1 < n;
    const canAdd = xi !== 0 && xi - 2 - k < m;
    const byDeletion = canRemove ? xd - 1 : -2;
    const byInsertion = canAdd ? xi - 2 : -2;
    let sx;
    let isDelete;
    let px;
    if (byDeletion >= byInsertion) {
      sx = xd - 1;
      isDelete = true;
      px = xd - 2;
    } else {
      sx = xi - 2;
      isDelete = false;
      px = xi - 2;
    }
    // The run of equal lines this step's path followed, then the edit itself.
    push(KEEP, x - sx);
    push(isDelete ? DELETE : INSERT, 1);
    x = px;
    k = isDelete ? k - 1 : k + 1;
    d--;
  }
  // The opening run of equal lines.
  push(KEEP, x + 1);
  rev.reverse();
  return rev;
}


/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** The patch for runs of aLines into bLines: header, then each hunk. */
function formatPatch(aLines, bLines, runs, n, m) {
  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
