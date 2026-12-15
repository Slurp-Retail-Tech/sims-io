/**
 * Static guard for hand-written SQL: catches an INSERT whose column list and
 * VALUES tuple disagree, and a query whose `?` placeholders disagree with the
 * parameter array passed beside it. Runs without a database.
 *
 * Added after 4.49.2 shipped an `INSERT INTO renewal_invoice_items` with 19
 * columns and 20 placeholders, which stopped the renewal cycle from creating
 * any proforma.
 *
 * What it can check: SQL written as a literal, or a template whose parts are
 * `const` strings or numbers in the same file (inlined), passed to `query`,
 * `execute` or `queryWithReconnect` directly or through a `const`, with a
 * literal parameter array, a spread of one, or a `const` array that is never
 * pushed to.
 *
 * Every SQL statement or fragment with a `?` that it cannot check (SQL or
 * VALUES built at runtime, a parameter array built with push(), a fragment
 * pushed into a WHERE list) is printed by file:line with the reason on every
 * run, and each file has a budget of such statements: a new unchecked one
 * fails the test until it is made checkable or the budget is raised in the
 * same change. The `{ sql, values }` builders in `renewal/book-import-apply.ts`
 * are counted at runtime by `book-import-apply.test.ts`.
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import ts from "typescript"

import { notRaisedStatusSql, overviewFunnelStagesSql } from "./renewal/metrics.ts"

const EXPR = "\u0000EXPR\u0000"

type InsertShape =
  | { kind: "checked"; columns: number; tuples: number[] }
  | { kind: "unchecked"; reason: string }

/** Splits on commas that are not inside parentheses or quotes. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let current = ""
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      current += char
      if (char === "\\") {
        current += text[index + 1] ?? ""
        index += 1
      } else if (char === quote) {
        quote = null
      }
      continue
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char
      current += char
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") depth -= 1
    if (char === "," && depth === 0) {
      parts.push(current.trim())
      current = ""
      continue
    }
    current += char
  }
  if (current.trim() !== "") {
    parts.push(current.trim())
  }
  return parts
}

/** Returns the index just past the parenthesis that closes the one at `open`, or -1. */
function closingParen(text: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === "\\") index += 1
      else if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === "`") quote = char
    else if (char === "(") depth += 1
    else if (char === ")") {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return -1
}

function skipSpace(text: string, index: number): number {
  let cursor = index
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
  return cursor
}

/** Works out the column count and each VALUES tuple's value count of an INSERT. */
function insertShape(sql: string): InsertShape {
  const head = /\bINSERT\s+(?:IGNORE\s+)?INTO\s+[`\w.$\u0000]+/i.exec(sql)
  if (!head) {
    return { kind: "unchecked", reason: "INSERT INTO not followed by a table name" }
  }
  let cursor = skipSpace(sql, head.index + head[0].length)
  if (sql[cursor] !== "(") {
    return { kind: "unchecked", reason: "no column list (SET or positional VALUES)" }
  }
  const columnsEnd = closingParen(sql, cursor)
  if (columnsEnd < 0) {
    return { kind: "unchecked", reason: "column list is not closed" }
  }
  const columns = splitTopLevel(sql.slice(cursor + 1, columnsEnd - 1))
  if (columns.some((column) => column.includes(EXPR))) {
    return { kind: "unchecked", reason: "column list is built at runtime" }
  }
  cursor = skipSpace(sql, columnsEnd)
  const keyword = /^(VALUES|VALUE|SELECT)\b/i.exec(sql.slice(cursor))
  if (!keyword) {
    return { kind: "unchecked", reason: "column list not followed by VALUES" }
  }
  if (keyword[1].toUpperCase() === "SELECT") {
    return { kind: "unchecked", reason: "INSERT ... SELECT" }
  }
  cursor = skipSpace(sql, cursor + keyword[0].length)
  if (sql[cursor] === "?") {
    return { kind: "unchecked", reason: "bulk VALUES ? (rows expanded by mysql2)" }
  }
  if (sql.startsWith(EXPR, cursor)) {
    return { kind: "unchecked", reason: "VALUES tuples are built at runtime" }
  }
  const tuples: number[] = []
  while (sql[cursor] === "(") {
    const tupleEnd = closingParen(sql, cursor)
    if (tupleEnd < 0) {
      return { kind: "unchecked", reason: "VALUES tuple is not closed" }
    }
    const values = splitTopLevel(sql.slice(cursor + 1, tupleEnd - 1))
    if (values.some((value) => value.trim() === EXPR)) {
      return { kind: "unchecked", reason: "a VALUES entry is built at runtime" }
    }
    tuples.push(values.length)
    cursor = skipSpace(sql, tupleEnd)
    if (sql[cursor] !== ",") break
    cursor = skipSpace(sql, cursor + 1)
  }
  if (tuples.length === 0) {
    return { kind: "unchecked", reason: "VALUES has no tuple" }
  }
  return { kind: "checked", columns: columns.length, tuples }
}

/** Counts `?` and `??` placeholders outside quoted text. */
function countPlaceholders(sql: string): number {
  let count = 0
  let quote: string | null = null
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]
    if (quote) {
      if (char === "\\") index += 1
      else if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char
    } else if (char === "?") {
      count += 1
      if (sql[index + 1] === "?") index += 1
    }
  }
  return count
}


type Scope = ts.SourceFile | ts.Block | ts.ModuleBlock | ts.CaseClause | ts.DefaultClause

function isScope(node: ts.Node): node is Scope {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node)
  )
}

interface Binding {
  declaration: ts.VariableDeclaration
  isConst: boolean
  scope: Scope
}

/** The nearest variable declaration of `name` visible from `from`, walking out through enclosing blocks. */
function findBinding(name: string, from: ts.Node): Binding | null {
  for (let node: ts.Node | undefined = from; node; node = node.parent) {
    if (!isScope(node)) continue
    for (const statement of node.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
          return {
            declaration,
            isConst: (statement.declarationList.flags & ts.NodeFlags.Const) !== 0,
            scope: node,
          }
        }
      }
    }
  }
  return null
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

/**
 * Zero-argument helpers that return a fixed SQL fragment with no `?`. The
 * test "the placeholder-free helpers really have no placeholders" calls each
 * one, so this list cannot lie.
 */
const PLACEHOLDER_FREE_HELPERS = new Set(["notRaisedStatusSql", "overviewFunnelStagesSql"])

/**
 * The SQL text of an expression when it is fixed at build time: string and
 * template literals, `+` concatenation, and `const` identifiers bound to
 * either, inlined. Null when any part is decided at runtime.
 */
function staticText(node: ts.Expression, depth = 0): string | null {
  if (depth > 8) return null
  const expression = unwrap(node)
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text
  }
  if (ts.isNumericLiteral(expression)) {
    return expression.text
  }
  if (
    ts.isCallExpression(expression) &&
    expression.arguments.length === 0 &&
    ts.isIdentifier(expression.expression) &&
    PLACEHOLDER_FREE_HELPERS.has(expression.expression.text)
  ) {
    // Stands in for the helper's quoted list; it carries no placeholder.
    return `'${expression.expression.text}()'`
  }
  if (ts.isTemplateExpression(expression)) {
    let text = expression.head.text
    for (const span of expression.templateSpans) {
      const inner = staticText(span.expression, depth + 1)
      if (inner === null) return null
      text += inner + span.literal.text
    }
    return text
  }
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticText(expression.left, depth + 1)
    const right = left === null ? null : staticText(expression.right, depth + 1)
    return left === null || right === null ? null : left + right
  }
  if (ts.isIdentifier(expression)) {
    const binding = findBinding(expression.text, expression)
    if (!binding || !binding.isConst || !binding.declaration.initializer) return null
    return staticText(binding.declaration.initializer, depth + 1)
  }
  return null
}

/** Display text: static parts inlined, runtime parts as EXPR. */
function displayText(node: ts.Expression): { text: string; dynamic: boolean } | null {
  const fixed = staticText(node)
  if (fixed !== null) {
    return { text: fixed, dynamic: false }
  }
  const expression = unwrap(node)
  if (ts.isTemplateExpression(expression)) {
    let text = expression.head.text
    for (const span of expression.templateSpans) {
      text += (staticText(span.expression) ?? EXPR) + span.literal.text
    }
    return { text, dynamic: true }
  }
  return null
}

const MUTATING_METHODS = new Set(["push", "unshift", "splice", "pop", "shift", "fill", "reverse", "sort"])

/** Why the array bound to `binding` may change after it is declared, or null. */
function arrayMutation(name: string, binding: Binding): string | null {
  let reason: string | null = null
  const visit = (node: ts.Node): void => {
    if (reason) return
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === name &&
      MUTATING_METHODS.has(node.name.text)
    ) {
      reason = `parameter array is built with ${node.name.text}()`
      return
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      const target = unwrap(node.left)
      const root = ts.isElementAccessExpression(target) || ts.isPropertyAccessExpression(target) ? target.expression : target
      if (ts.isIdentifier(root) && root.text === name) {
        reason = "parameter array is assigned after it is declared"
        return
      }
    }
    if (ts.isCallExpression(node)) {
      // Handed to another function, which may push into it.
      const passed = node.arguments.some((argument) => ts.isIdentifier(argument) && argument.text === name)
      if (passed && !isQueryCall(node)) {
        reason = "parameter array is passed to another function before the query"
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(binding.scope)
  return reason
}

type ParamCount = { count: number } | { reason: string }

/** How many values a parameter expression passes, when that is fixed at build time. */
function paramCount(node: ts.Expression, depth = 0): ParamCount {
  if (depth > 6) return { reason: "parameter array is too deeply nested" }
  const expression = unwrap(node)
  if (ts.isArrayLiteralExpression(expression)) {
    let count = 0
    for (const element of expression.elements) {
      if (ts.isSpreadElement(element)) {
        const inner = paramCount(element.expression, depth + 1)
        if ("reason" in inner) return { reason: `a spread in the parameter array: ${inner.reason}` }
        count += inner.count
      } else {
        count += 1
      }
    }
    return { count }
  }
  if (ts.isIdentifier(expression)) {
    const binding = findBinding(expression.text, expression)
    if (!binding || !binding.declaration.initializer) {
      return { reason: `parameter array \`${expression.text}\` is not declared with a value in this file` }
    }
    const mutation = arrayMutation(expression.text, binding)
    if (mutation) return { reason: mutation }
    if (!binding.isConst) return { reason: `parameter array \`${expression.text}\` is a let` }
    return paramCount(binding.declaration.initializer, depth + 1)
  }
  return { reason: "parameter array is computed (not an array literal)" }
}

const QUERY_METHODS = new Set(["query", "execute"])
/** Plain functions with the same `(sql, values)` signature as `query`. */
const QUERY_FUNCTIONS = new Set(["queryWithReconnect"])

function isQueryCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false
  const callee = node.expression
  return (
    (ts.isPropertyAccessExpression(callee) && QUERY_METHODS.has(callee.name.text)) ||
    (ts.isIdentifier(callee) && QUERY_FUNCTIONS.has(callee.text))
  )
}

/**
 * A `?` where SQL puts a placeholder: after a comparison, `LIKE`, `BETWEEN`,
 * `AND`, `LIMIT`, `OFFSET`, `IN (` or `VALUES (`. Upper-case keywords only, so
 * UI text such as "Delete this and the rest?" is not mistaken for SQL.
 */
const SQL_PLACEHOLDER = /(?:[=<>]\s*|\b(?:LIKE|BETWEEN|AND|LIMIT|OFFSET)\s+|\b(?:IN|VALUES)\s*\(\s*)\?/

interface SqlLiteral {
  file: string
  line: number
  text: string
  dynamic: boolean
  node: ts.Expression
}

function sourceFiles(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      files.push(...sourceFiles(full))
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

const INSERT_PATTERN = /\bINSERT\s+(?:IGNORE\s+)?INTO\b/i
/** Upper case only: SQL here is written in capitals, and UI text such as "Delete this contact?" is not. */
const SQL_PATTERN = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/

function isStringish(node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)
}

/** Every string or template literal in `src/` that reads as SQL. */
function collectSqlLiterals(root: string): SqlLiteral[] {
  const literals: SqlLiteral[] = []
  for (const file of sourceFiles(root)) {
    const content = readFileSync(file, "utf8")
    if (!/INSERT|UPDATE|SELECT|DELETE|WHERE/i.test(content)) continue
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (isStringish(node)) {
        const shown = displayText(node)
        if (
          shown &&
          (INSERT_PATTERN.test(shown.text) ||
            SQL_PATTERN.test(shown.text) ||
            SQL_PLACEHOLDER.test(shown.text))
        ) {
          literals.push({
            file: relative(root, file),
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            text: shown.text,
            dynamic: shown.dynamic,
            node,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return literals
}

/** A literal used as part of a larger SQL expression (a template span, a `+`, a const). */
function enclosingSqlExpression(node: ts.Node): ts.Node {
  let current: ts.Node = node
  for (;;) {
    const parent = current.parent
    if (!parent) return current
    if (
      ts.isTemplateSpan(parent) ||
      ts.isTemplateExpression(parent) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
    ) {
      current = parent
      continue
    }
    return current
  }
}

type QueryCheck =
  | { kind: "checked"; placeholders: number; params: number; at: string }
  | { kind: "skipped"; reason: string }
  /** A piece of another statement that is checked (or skipped) on its own line. */
  | { kind: "part"; of: string }

function locate(node: ts.Node): string {
  const source = node.getSourceFile()
  return `${relative(srcRoot, source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
}

/** The first string or template literal inside `node`, in source order. */
function firstStringish(node: ts.Node): ts.Node | null {
  if (isStringish(node)) return node
  let found: ts.Node | null = null
  ts.forEachChild(node, (child) => {
    if (!found) found = firstStringish(child)
  })
  return found
}

/** The query/execute calls whose first argument is `name`, within the scope of `binding`. */
function callsUsing(name: string, binding: Binding): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (isQueryCall(node)) {
      const first = node.arguments[0] ? unwrap(node.arguments[0]) : null
      if (first && ts.isIdentifier(first) && first.text === name) calls.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(binding.scope)
  return calls
}

function checkCall(call: ts.CallExpression, sql: string): QueryCheck {
  const params = call.arguments[1]
  if (!params) {
    return { kind: "checked", placeholders: countPlaceholders(sql), params: 0, at: locate(call) }
  }
  const counted = paramCount(params)
  if ("reason" in counted) return { kind: "skipped", reason: counted.reason }
  return { kind: "checked", placeholders: countPlaceholders(sql), params: counted.count, at: locate(call) }
}

/** Decide whether one SQL literal's placeholders can be matched to its parameters, and match them. */
function checkQuery(literal: SqlLiteral): QueryCheck[] {
  const outer = enclosingSqlExpression(literal.node)
  if (outer !== literal.node && (isStringish(outer) || firstStringish(outer) !== literal.node)) {
    // Inlined into a larger statement, which is checked at its own line.
    return [{ kind: "part", of: locate(outer) }]
  }
  const parent = outer.parent
  const sql = staticText(outer as ts.Expression)

  if (parent && isQueryCall(parent) && parent.arguments[0] === outer) {
    if (sql === null) return [{ kind: "skipped", reason: "SQL is built at runtime" }]
    return [checkCall(parent, sql)]
  }

  if (parent && ts.isVariableDeclaration(parent) && parent.initializer === outer && ts.isIdentifier(parent.name)) {
    const binding = findBinding(parent.name.text, parent)
    if (binding) {
      const calls = callsUsing(parent.name.text, binding)
      if (calls.length > 0) {
        if (sql === null || !binding.isConst) {
          return [{ kind: "skipped", reason: "SQL is built at runtime and passed through a variable" }]
        }
        return calls.map((call) => checkCall(call, sql))
      }
      // A module-level fragment such as a shared SELECT list: inlined
      // wherever it is used, and checked there.
      if (binding.isConst && sql !== null && countPlaceholders(sql) === 0) {
        return [{ kind: "part", of: "every statement that inlines it" }]
      }
    }
    return [{ kind: "skipped", reason: "SQL is held in a variable that is not passed straight to query()" }]
  }

  if (parent && ts.isCallExpression(parent)) {
    const callee = parent.expression
    const name = ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : ts.isIdentifier(callee)
        ? callee.text
        : "a function"
    return [{ kind: "skipped", reason: `SQL fragment handed to ${name}() and assembled at runtime` }]
  }
  if (sql !== null && countPlaceholders(sql) === 0) {
    return [{ kind: "part", of: "a statement that has no placeholders here" }]
  }
  return [{ kind: "skipped", reason: "SQL fragment assembled at runtime" }]
}

const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..")

// The 4.49.2 statement, kept as the reproduction of the bug this guard exists for.
const UNFIXED_INVOICE_ITEMS_INSERT = `INSERT INTO renewal_invoice_items
         (invoice_id, outlet_subscription_id, franchise_id, outlet_id, central_id,
          outlet_name, ship_to_address, plan_id, assignment_id, license_plan, billing_plan,
          catalog_amount, effective_amount, adjustment_amount, price_source,
          line_amount, tax_rate, previous_valid_until, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

test("catches the 4.49.2 invoice-items INSERT (19 columns, 20 placeholders)", () => {
  assert.deepEqual(insertShape(UNFIXED_INVOICE_ITEMS_INSERT), { kind: "checked", columns: 19, tuples: [20] })
  assert.equal(countPlaceholders(UNFIXED_INVOICE_ITEMS_INSERT), 20)
})

test("counts literal values such as NOW(), NULL and constants as values", () => {
  const shape = insertShape(
    "INSERT INTO t (a, b, c, d, e) VALUES (?, NOW(), NULL, 'draft, open', COALESCE(?, 0)) ON DUPLICATE KEY UPDATE a = VALUES(a)"
  )
  assert.deepEqual(shape, { kind: "checked", columns: 5, tuples: [5] })
})

test("checks every tuple of a multi-row VALUES", () => {
  assert.deepEqual(insertShape("INSERT INTO t (a, b) VALUES (?, ?), (?, 1), (?)"), {
    kind: "checked",
    columns: 2,
    tuples: [2, 2, 1],
  })
})

test("reports statements it cannot check instead of passing them", () => {
  assert.equal(insertShape(`INSERT INTO t (a, b) VALUES ${EXPR}`).kind, "unchecked")
  assert.equal(insertShape("INSERT INTO t (a, b) VALUES ?").kind, "unchecked")
  assert.equal(insertShape("INSERT INTO t (a, b) SELECT a, b FROM u").kind, "unchecked")
  assert.equal(insertShape("INSERT INTO t SET a = ?").kind, "unchecked")
})

test("counts placeholders outside quoted text only", () => {
  assert.equal(countPlaceholders("SELECT * FROM t WHERE a = ? AND b = 'what?' AND ?? = ?"), 3)
})


test("inlines const fragments and resolves const parameter arrays", () => {
  const source = ts.createSourceFile(
    "fixture.ts",
    [
      "const SELECT = `SELECT a FROM t`",
      "async function load(db, id, name) {",
      "  const sql = `${SELECT} WHERE id = ? AND name = ?`",
      "  const params = [id, name]",
      "  await db.query(sql, params)",
      "  const built = []",
      "  built.push(id)",
      "  await db.query(`${SELECT} WHERE id = ?`, built)",
      "  await db.query(`SELECT a FROM t WHERE x = ? AND y = ?`, [...params])",
      "}",
    ].join("\n"),
    ts.ScriptTarget.Latest,
    true
  )
  const results: QueryCheck[] = []
  const visit = (node: ts.Node): void => {
    if (isStringish(node)) {
      const shown = displayText(node)
      if (shown && countPlaceholders(shown.text) > 0) {
        results.push(...checkQuery({ file: "fixture.ts", line: 0, text: shown.text, dynamic: shown.dynamic, node }))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.deepEqual(
    results.map((result) =>
      result.kind === "checked" ? `${result.placeholders}/${result.params}` : result.kind === "skipped" ? result.reason : "part"
    ),
    ["2/2", "parameter array is built with push()", "2/2"]
  )
})

/**
 * Statements the guard cannot check, per file. Each one is printed by
 * file:line with the reason on every run. The test fails when a file gains
 * one, so the unchecked set cannot grow quietly: make the new statement
 * checkable (literal SQL, a literal or const parameter array) or, when it
 * truly is assembled at runtime, raise the count here in the same change.
 */
const UNCHECKED_BUDGET: Record<string, number> = {
  "app/(app)/merchant-success/analytics/data.ts": 16,
  "app/(app)/merchant-success/csat-insights/page.tsx": 9,
  "app/(app)/merchant-success/overview/page.tsx": 10,
  "app/(app)/overview/data.ts": 4,
  "app/(app)/sales/analytics/data.ts": 10,
  "app/(app)/sales/overview/data.ts": 3,
  "app/api/clickup-task-requests/[requestId]/resubmit/route.ts": 2,
  "app/api/clickup-task-requests/[requestId]/review/route.ts": 2,
  "app/api/clickup-task-requests/[requestId]/route.ts": 1,
  "app/api/clickup-task-requests/route.ts": 4,
  "app/api/contacts/[contactId]/route.ts": 3,
  "app/api/contacts/helpers.ts": 2,
  "app/api/contacts/route.ts": 5,
  "app/api/contacts/search/route.ts": 1,
  "app/api/csat/[token]/review-click/route.ts": 1,
  "app/api/csat/[token]/route.ts": 3,
  "app/api/deals/[dealId]/activities/route.ts": 2,
  "app/api/deals/[dealId]/route.ts": 2,
  "app/api/deals/route.ts": 8,
  "app/api/integrations/respond-io/events/route.ts": 3,
  "app/api/integrations/respond-io/secret/route.ts": 1,
  "app/api/leads/[leadId]/activities/[activityId]/route.ts": 2,
  "app/api/leads/[leadId]/activities/route.ts": 3,
  "app/api/leads/[leadId]/deals/[dealId]/route.ts": 2,
  "app/api/leads/[leadId]/deals/route.ts": 2,
  "app/api/leads/[leadId]/route.ts": 5,
  "app/api/leads/filter-options/route.ts": 1,
  "app/api/leads/manual/route.ts": 1,
  "app/api/leads/route.ts": 6,
  "app/api/maps/outlets/route.ts": 2,
  "app/api/merchants/[merchantId]/contacts/route.ts": 2,
  "app/api/merchants/[merchantId]/route.ts": 1,
  "app/api/merchants/[merchantId]/tickets/route.ts": 4,
  "app/api/merchants/export/route.ts": 3,
  "app/api/merchants/options/route.ts": 1,
  "app/api/merchants/route.ts": 3,
  "app/api/onboarding-appointments/[appointmentId]/cancel/route.ts": 1,
  "app/api/onboarding-appointments/[appointmentId]/review/route.ts": 1,
  "app/api/onboarding-appointments/[appointmentId]/route.ts": 14,
  "app/api/onboarding-appointments/helpers.ts": 1,
  "app/api/onboarding-appointments/route.ts": 3,
  "app/api/plus/export/route.ts": 1,
  "app/api/profile/route.ts": 4,
  "app/api/projects/[projectId]/items/[itemId]/comments/route.ts": 2,
  "app/api/projects/[projectId]/items/[itemId]/route.ts": 3,
  "app/api/projects/[projectId]/items/route.ts": 3,
  "app/api/projects/[projectId]/members/route.ts": 1,
  "app/api/projects/[projectId]/route.ts": 2,
  "app/api/projects/[projectId]/transfer-ownership/route.ts": 1,
  "app/api/projects/helpers.ts": 1,
  "app/api/projects/route.ts": 2,
  "app/api/renewals/pic-candidates/route.ts": 1,
  "app/api/sales-appointments/[appointmentId]/cancel/route.ts": 1,
  "app/api/sales-appointments/[appointmentId]/complete/route.ts": 1,
  "app/api/sales-appointments/[appointmentId]/route.ts": 16,
  "app/api/sales-appointments/route.ts": 3,
  "app/api/ticket-categories/route.ts": 3,
  "app/api/tickets/[ticketId]/history/route.ts": 1,
  "app/api/tickets/[ticketId]/route.ts": 4,
  "app/api/tickets/export/route.ts": 5,
  "app/api/tickets/history/route.ts": 6,
  "app/api/tickets/route.ts": 6,
  "app/api/users/[userId]/route.ts": 8,
  "app/api/users/route.ts": 1,
  "lib/clickup-ticket-sync.ts": 4,
  "lib/contacts.ts": 5,
  "lib/csat-link.ts": 2,
  "lib/csat-schema.ts": 1,
  "lib/google-calendar.ts": 2,
  "lib/job-progress.ts": 1,
  "lib/leads.ts": 1,
  "lib/merchant-import-batch.ts": 2,
  "lib/merchant-lookup.ts": 2,
  "lib/object-access.ts": 1,
  "lib/plus-import.ts": 1,
  "lib/renewal/actions-required.ts": 8,
  "lib/renewal/billing-profiles.ts": 3,
  "lib/renewal/book-import-apply.ts": 6,
  // +4 since 4.50.0: grouped-invoicing state, the locked catalog read and the 2nd Central recheck use `IN (${placeholders(...)})`.
  "lib/renewal/book-import.ts": 16,
  "lib/renewal/bukku-export-data.ts": 2,
  "lib/renewal/cycle.ts": 2,
  "lib/renewal/dispatches.ts": 1,
  "lib/renewal/invoices.ts": 5,
  "lib/renewal/non-renewal-data.ts": 3,
  "lib/renewal/payment-proofs.ts": 1,
  "lib/renewal/plans.ts": 5,
  "lib/renewal/post-payment.ts": 1,
  "lib/renewal/renewal-contacts.ts": 4,
  "lib/renewal/renewal-list-data.ts": 2,
  "lib/renewal/run-status.ts": 2,
  "lib/renewal/settings.ts": 3,
  "lib/renewal/subscriptions.ts": 4,
  "lib/respondio.ts": 2,
}

/** INSERTs whose shape the guard cannot check, per file; same rule as `UNCHECKED_BUDGET`. */
const UNCHECKED_INSERT_BUDGET: Record<string, number> = {
  "app/api/contacts/[contactId]/route.ts": 1,
  "app/api/contacts/route.ts": 1,
  "app/api/csat/[token]/route.ts": 1,
  "app/api/renewals/pic-candidates/route.ts": 1,
  "lib/csat-link.ts": 1,
  "lib/job-progress.ts": 1,
  "lib/merchant-import-batch.ts": 2,
  "lib/renewal/billing-profiles.ts": 1,
  "lib/renewal/book-import-apply.ts": 1,
  "lib/renewal/book-import.ts": 1,
  "lib/respondio.ts": 1,
  "lib/ticket-history.ts": 1,
}

test("the placeholder-free helpers really have no placeholders", () => {
  const helpers: Record<string, () => string> = { notRaisedStatusSql, overviewFunnelStagesSql }
  assert.deepEqual(Object.keys(helpers).sort(), [...PLACEHOLDER_FREE_HELPERS].sort())
  for (const [name, helper] of Object.entries(helpers)) {
    assert.equal(countPlaceholders(helper()), 0, name)
  }
})

test("every INSERT under src/ has as many values per tuple as columns", (t) => {
  const mismatches: string[] = []
  const unchecked: string[] = []
  const uncheckedPerFile = new Map<string, number>()
  let checked = 0
  for (const literal of collectSqlLiterals(srcRoot)) {
    if (!INSERT_PATTERN.test(literal.text)) continue
    const shape = insertShape(literal.text)
    if (shape.kind === "unchecked") {
      unchecked.push(`${literal.file}:${literal.line} (${shape.reason})`)
      uncheckedPerFile.set(literal.file, (uncheckedPerFile.get(literal.file) ?? 0) + 1)
      continue
    }
    checked += 1
    shape.tuples.forEach((values, index) => {
      if (values !== shape.columns) {
        mismatches.push(
          `${literal.file}:${literal.line} tuple ${index + 1} has ${values} values for ${shape.columns} columns`
        )
      }
    })
  }
  t.diagnostic(`INSERT shape guard: ${checked} checked, ${unchecked.length} not checkable:`)
  for (const entry of unchecked) t.diagnostic(`  ${entry}`)
  const overBudget = [...uncheckedPerFile]
    .filter(([file, count]) => count > (UNCHECKED_INSERT_BUDGET[file] ?? 0))
    .map(([file, count]) => `${file}: ${count} unchecked INSERTs, budget ${UNCHECKED_INSERT_BUDGET[file] ?? 0}`)
  assert.ok(checked > 40, `expected to check the renewal INSERTs, checked only ${checked}`)
  assert.deepEqual(mismatches, [])
  assert.deepEqual(overBudget, [])
})

test("every query passes one value per placeholder, and every statement it cannot check is listed", (t) => {
  const mismatches: string[] = []
  const skipped: string[] = []
  const skippedPerFile = new Map<string, number>()
  let checked = 0
  for (const literal of collectSqlLiterals(srcRoot)) {
    if (countPlaceholders(literal.text) === 0 && !literal.dynamic) continue
    for (const result of checkQuery(literal)) {
      if (result.kind === "part") {
        continue
      } else if (result.kind === "skipped") {
        skipped.push(`${literal.file}:${literal.line} (${result.reason})`)
        skippedPerFile.set(literal.file, (skippedPerFile.get(literal.file) ?? 0) + 1)
      } else {
        checked += 1
        if (result.placeholders !== result.params) {
          mismatches.push(`${result.at} has ${result.placeholders} placeholders and ${result.params} parameters`)
        }
      }
    }
  }
  t.diagnostic(`Placeholder/parameter guard: ${checked} checked, ${skipped.length} not checkable:`)
  for (const entry of skipped) t.diagnostic(`  ${entry}`)
  const overBudget = [...skippedPerFile]
    .filter(([file, count]) => count > (UNCHECKED_BUDGET[file] ?? 0))
    .map(([file, count]) => `${file}: ${count} unchecked, budget ${UNCHECKED_BUDGET[file] ?? 0}`)
  assert.ok(checked > 100, `expected to check many queries, checked only ${checked}`)
  assert.deepEqual(mismatches, [])
  assert.deepEqual(overBudget, [])
})
