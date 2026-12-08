/**
 * Static guard for hand-written SQL: catches an INSERT whose column list and
 * VALUES tuple disagree, and a query whose `?` placeholders disagree with the
 * parameter array passed beside it. Runs without a database.
 *
 * Added after 4.49.2 shipped an `INSERT INTO renewal_invoice_items` with 19
 * columns and 20 placeholders, which stopped the renewal cycle from creating
 * any proforma.
 *
 * Statements the guard cannot check (dynamic VALUES, INSERT ... SELECT, bulk
 * `VALUES ?`, string concatenation) are collected and printed, so the gap is
 * visible rather than silent.
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import ts from "typescript"

const EXPR = "\u0000EXPR\u0000"

type InsertShape =
  | { kind: "checked"; columns: number; tuples: number[] }
  | { kind: "unchecked"; reason: string }

interface SqlLiteral {
  file: string
  line: number
  text: string
  dynamic: boolean
  node: ts.Node
}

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

function literalText(node: ts.Node): { text: string; dynamic: boolean } | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { text: node.text, dynamic: false }
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text
    for (const span of node.templateSpans) {
      text += EXPR + span.literal.text
    }
    return { text, dynamic: true }
  }
  return null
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
const SQL_PATTERN = /^\s*(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i

function collectSqlLiterals(root: string): SqlLiteral[] {
  const literals: SqlLiteral[] = []
  for (const file of sourceFiles(root)) {
    const content = readFileSync(file, "utf8")
    if (!/INSERT|UPDATE|SELECT|DELETE/i.test(content)) continue
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      const literal = literalText(node)
      if (literal && (INSERT_PATTERN.test(literal.text) || SQL_PATTERN.test(literal.text))) {
        literals.push({
          file: relative(root, file),
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          text: literal.text,
          dynamic: literal.dynamic,
          node,
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return literals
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

test("every INSERT under src/ has as many values per tuple as columns", () => {
  const mismatches: string[] = []
  const unchecked: string[] = []
  let checked = 0
  for (const literal of collectSqlLiterals(srcRoot)) {
    if (!INSERT_PATTERN.test(literal.text)) continue
    const shape = insertShape(literal.text)
    if (shape.kind === "unchecked") {
      unchecked.push(`${literal.file}:${literal.line} (${shape.reason})`)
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
  if (unchecked.length > 0) {
    console.log(`INSERT shape guard: ${checked} checked, ${unchecked.length} not checkable:\n  ${unchecked.join("\n  ")}`)
  }
  assert.ok(checked > 40, `expected to check the renewal INSERTs, checked only ${checked}`)
  assert.deepEqual(mismatches, [])
})

test("every query called with a literal parameter array passes one value per placeholder", () => {
  const mismatches: string[] = []
  let checked = 0
  let skippedDynamic = 0
  for (const literal of collectSqlLiterals(srcRoot)) {
    const call = literal.node.parent
    if (!call || !ts.isCallExpression(call) || call.arguments[0] !== literal.node) continue
    const params = call.arguments[1]
    if (!params || !ts.isArrayLiteralExpression(params)) continue
    if (params.elements.some((element) => ts.isSpreadElement(element))) continue
    if (literal.dynamic) {
      skippedDynamic += 1
      continue
    }
    checked += 1
    const placeholders = countPlaceholders(literal.text)
    if (placeholders !== params.elements.length) {
      mismatches.push(
        `${literal.file}:${literal.line} has ${placeholders} placeholders and ${params.elements.length} parameters`
      )
    }
  }
  console.log(`Placeholder/parameter guard: ${checked} checked, ${skippedDynamic} skipped (SQL built at runtime)`)
  assert.ok(checked > 100, `expected to check many queries, checked only ${checked}`)
  assert.deepEqual(mismatches, [])
})
