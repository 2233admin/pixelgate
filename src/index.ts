export * from './config.js';
export {
  compareImages,
  createMatcher,
  pixelmatchComparator,
  ssimComparator,
  pngCodec,
  jpegCodec,
  COMPARATORS,
  CODECS,
  type Codec,
  type Comparator,
  type ComparatorResult,
  type CompareResult,
  type DecodedImage,
  type Matcher,
  type PixelmatchOptions,
  type SsimOptions,
} from './compare.js';
export {
  captureAll,
  captureAria,
  stableShot,
  capBox,
  elementBox,
  forcePseudoClasses,
  PSEUDO_CLASSES,
  STABILIZE_CSS,
  watchPage,
  type Box,
  type CaptureResult,
  type PageLog,
  type Shooter,
  type StableShot,
} from './capture.js';
export { determineOutcome, applyOutcome, toResult, type Outcome } from './outcome.js';
export {
  normalizeAria,
  determineAriaOutcome,
  applyAriaOutcome,
  ariaResult,
  withAria,
  ARIA_EXT,
  type AriaOutcome,
} from './aria.js';
export {
  computeSessionWindowCls,
  evaluateCls,
  installClsObserver,
  collectCls,
  DEFAULT_MAX_CLS,
  DEFAULT_CLS_MAX_ENTRIES,
  CLS_THROTTLES,
  type ClsOptions,
  type ClsThrottle,
  type ResolvedClsOptions,
  type ClsRect,
  type ClsSource,
  type ClsEntry,
  type RawClsEntry,
  type RawClsMeasurement,
  type ClsFinding,
} from './cls.js';
export {
  collectLayout,
  findLayoutProblems,
  measureLayout,
  partialOverlap,
  DEFAULT_MIN_TARGET,
  type LayoutKind,
  type LayoutNode,
  type LayoutOptions,
  type LayoutProblem,
  type ResolvedLayoutOptions,
} from './layout.js';
export { safeName, resolveUrl } from './names.js';
export { storiesFromIndex, fetchStorybookPages } from './storybook.js';
export { startVite, type RunningServer } from './vite.js';
export { renderMarkdown, commentMarker, type MarkdownOptions } from './markdown.js';
export {
  explore,
  parseTrace,
  findCondition,
  summarizeAction,
  exitCodeFor,
  renderExploreHtml,
  isLocalOrigin,
  parseDuration,
  type ExploreOptions,
  type ExploreResult,
  type ExploreReport,
  type ExploreState,
  type ExploreViolation,
} from './explore.js';
export { resolveEngine, engineTarget, type ResolveEngineOptions } from './engine.js';
export { run, collectSnaps, matcherFor, type RunOptions } from './run.js';
export {
  approve,
  readReport,
  writeReport,
  buildReport,
  summarize,
  checkFindings,
  type Report,
  type SnapshotResult,
  type A11yViolation,
  type HttpError,
  MAX_LOGGED,
  type AriaResult,
  type ApproveOptions,
  type OutDir,
} from './report.js';
