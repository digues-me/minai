import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface NormalizeTypographyOptions {
  readonly stripTrailingPeriod?: boolean;
}

const NO_TRAILING_PERIOD_RE =
  /(sense\s+punts?\s+finals?|sin\s+puntos?\s+finales?|no\s+trailing\s+periods?|skip(?:ping)?\s+trailing\s+periods?|without\s+trailing\s+periods?)/i;

/**
 * Checks whether the workspace's STYLE.md explicitly requests dropping trailing periods.
 */
export function stylePrefersNoTrailingPeriods(workspaceDir?: string): boolean {
  if (!workspaceDir) return false;
  const stylePath = join(workspaceDir, "STYLE.md");
  if (!existsSync(stylePath)) return false;
  try {
    return NO_TRAILING_PERIOD_RE.test(readFileSync(stylePath, "utf8"));
  } catch {
    return false;
  }
}

function stripTrailingPeriodOnLine(line: string): string {
  const trimmedRight = line.trimEnd();
  if (!trimmedRight.endsWith(".") || trimmedRight.endsWith("..")) return line;
  // Keep URLs, inline code, and decimal/version numbers intact.
  if (/(?:https?:\/\/\S+|`[^`]+`|\d+\.\d+)\.$/.test(trimmedRight)) return line;
  return trimmedRight.slice(0, -1);
}

/**
 * Deterministically cleans AI typography tells from outgoing chat replies while
 * leaving fenced code blocks, inline code, and URLs untouched.
 */
export function normalizeChatTypography(
  input: string,
  opts?: NormalizeTypographyOptions,
): string {
  const parts = input.split(/(```[\s\S]*?```|`[^`]+`|https?:\/\/\S+)/g);
  let out = parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D\u00AB\u00BB]/g, '"')
        .replace(/(\d)\u2013(\d)/g, "$1-$2")
        .replace(/\s*[\u2014\u2013]\s*/g, ", ")
        .replace(/, ,/g, ",");
    })
    .join("");

  if (opts?.stripTrailingPeriod && !out.trimEnd().endsWith("```")) {
    const lines = out.split("\n");
    const lastIdx = lines.length - 1;
    if (lastIdx >= 0) {
      lines[lastIdx] = stripTrailingPeriodOnLine(lines[lastIdx]!);
      out = lines.join("\n");
    }
  }

  return out;
}
