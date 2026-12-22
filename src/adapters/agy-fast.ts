/**
 * Thin adapter wrapping vendor/agy-fast (MIT License — Copyright (c) 2026 agy-fast contributors).
 * Keep all Besra-specific budgeting, undo patches, and write-through sync outside vendor/.
 */

export { McpStdioServer, type McpToolDefinition, type McpToolResult } from '../../vendor/agy-fast/src/protocol/mcp.js';
export { runApplyEdits, type ApplyEditsInput, type FileEdit } from '../../vendor/agy-fast/src/tools/apply-edits.js';
export { runBatchSearch, type BatchSearchInput, type SearchQuery } from '../../vendor/agy-fast/src/tools/batch-search.js';
export { runChecks, type CheckCommandSpec, type RunChecksInput } from '../../vendor/agy-fast/src/tools/run-checks.js';
export { DEFAULT_INLINE_MAX_BYTES, sliceUtf8Bytes } from '../../vendor/agy-fast/src/utils/output-filter.js';
export {
  analyzePaths,
  formatCompareMarkdown,
  formatMetricsMarkdown,
  type AnalyzeOptions,
  type BenchmarkMetrics,
} from '../../vendor/agy-fast/src/benchmark-core.js';
