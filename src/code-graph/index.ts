export { extractCodeGraph, extractProject, extractProjectDetailed, moduleIdOf } from "./extractor.js";
export type { Extraction, ProjectExtraction, DetailedProjectExtraction, FileFacts, RawCall } from "./extractor.js";
export { indexFile, indexProject } from "./indexer.js";
export { attemptNote, computeIndexHealth, incompleteNote, readIndexHealth, staleNote, type IndexAttemptProblem, type IndexHealth } from "./index-health.js";
export { scanStaleFiles, clearStaleScanCache, STALE_SCAN_TTL_MS, type StaleScan } from "./stale-files.js";
export {
  NotInGraphError,
  rankSimilar,
  suggestSymbols,
  suggestSpecs,
  suggestModules,
  requireFunction,
  resolveFunction,
  QualifiedNameError,
  requireSpec,
  refuseOtherKind,
  NotASpecError,
  requireNode,
  nodeExists,
} from "./lookup.js";
export type { LookupKind } from "./lookup.js";
export {
  callers,
  callees,
  callChain,
  callChainAt,
  definitionFiles,
  functionDefinitions,
  definitionScope,
  resolveDefinitionFile,
  describeDefinitionScope,
  DefinitionFileError,
  implementers,
  implementedSpecs,
} from "./query.js";
export type {
  CallDirection,
  CallNode,
  CallNodeAt,
  CallChainResult,
  FunctionDefinition,
  DefinitionScope,
  ImplementerModule,
  ImplementersResult,
  ImplementedSpec,
  ImplementedSpecsResult,
} from "./query.js";
export {
  explore,
  formatExplore,
  keywordsOf,
  DEFAULT_EXPLORE_LIMIT,
  DEFAULT_EXPLORE_MAX_CHARS,
  MIN_EXPLORE_MAX_CHARS,
  MAX_EXPLORE_MAX_CHARS,
  MAX_EXPLORE_LIMIT,
} from "./explore.js";
export type { ExploreResult, ExploreSymbol, ExploreOptions, NotExpanded, Impact } from "./explore.js";
export type {
  ExtractOptions,
  IndexResult,
  ProjectFile,
  ProjectIndexResult,
  SupportedLanguage,
} from "./types.js";
