import { billingConfig } from './billing/config';
import { parseEnv } from './env';

type Source = Record<string, string | undefined>;

const NAME = /^[A-Z][A-Z0-9_]*$/;

/** Says what looks pasted wrong about one value, without repeating any of it. */
function pasteProblem(value: string): string | null {
  if (/^\s/.test(value)) return 'starts with a space or other blank character';
  if (/\s$/.test(value)) return 'ends with a space or other blank character';
  if (value.length >= 2 && /^(['"]).*\1$/s.test(value)) {
    return 'is wrapped in quotes that became part of the value; set the raw value';
  }
  return null;
}

/**
 * Every problem with a set of environment variables that would stop the app or one of its
 * features from working: the app's own settings check (`parseEnv`), the billing settings
 * (`billingConfig`) and values that look pasted with stray blanks or quotes. Each problem
 * starts with the variable's name and never contains its value, so the list is safe to print
 * in a terminal or a log. An empty list means the settings are fine.
 */
export function envProblems(source: Source): string[] {
  const problems: string[] = [];
  for (const [name, value] of Object.entries(source)) {
    if (!NAME.test(name) || !value) continue;
    const problem = pasteProblem(value);
    if (problem) problems.push(`${name}: ${problem}`);
  }
  try {
    parseEnv(source);
  } catch (err) {
    const lines = (err instanceof Error ? err.message : String(err)).split('\n').slice(1);
    problems.push(...lines.map((line) => line.trim()).filter(Boolean));
  }
  try {
    billingConfig(source);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  return problems;
}
