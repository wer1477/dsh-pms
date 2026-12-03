/**
 * Parser error summaries that never include the offending source text.
 *
 * Both YAML and JSON parsers quote the input in their error messages. A warning
 * shown in the settings panel must not echo a policy or MCP file line, because
 * that line can contain an API key even though the file failed to parse and no
 * secret set could be collected. Keep only the description and line/column
 * information: the first non-empty line, with the JSON parser's quoted input
 * excerpt removed.
 *
 * @module dsh-pms/parse-error
 */

/** Longest summary kept, so one pathological parser message cannot flood a row. */
const SUMMARY_LIMIT = 240

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Summarize a parser failure without its source excerpt.
 *
 * YAML messages are `description at line N, column M:\n\n<source>\n^`; keeping
 * the first line removes the source. The JSON parser can embed the input in the
 * same line (`Unexpected token 'x', "…" is not valid JSON`); that excerpt is
 * removed before the line is returned.
 *
 * @param error - thrown parser error.
 * @returns A bounded, source-free description.
 */
export function summarizeParseError(error) {
  let text = messageOf(error)
  text = text.replace(/,\s+["'`][\s\S]*is not valid JSON/gi, ' (invalid JSON syntax)')
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  let summary = (first ?? '').replace(/^SyntaxError:\s*/i, '').trim()
  if (summary.length === 0) return 'parse error'
  if (summary.length > SUMMARY_LIMIT) summary = `${summary.slice(0, SUMMARY_LIMIT - 1)}…`
  return summary
}
