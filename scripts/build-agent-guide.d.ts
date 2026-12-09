/** Type declarations for scripts/build-agent-guide.mjs (imported by tests). */

export function sanitizeForPublicGuide(md: string): string
export function findHeadingBlock(src: string, heading: string): string
export function excludeHeadingBlocks(src: string, excludeCsv: string | undefined): string
export function resolveIncludes(
  guideMarkdown: string,
  readDoc: (name: string) => string,
): string
export function buildAgentGuideMarkdown(
  guideMarkdown?: string,
  readDoc?: (name: string) => string,
): string
export function formatAgentGuideModule(markdown: string): string
export function writeAgentGuideModule(markdown?: string): string
