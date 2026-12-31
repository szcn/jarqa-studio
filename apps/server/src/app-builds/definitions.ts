/**
 * The Bitrise apps this server may install builds of (`STUDIO_MOBILE_BUILDS_FILE`, JSON,
 * `AppBuildDefinitionFile`). An invalid file stops the server, like the account definitions
 * (K-333): a half-loaded permission list is worse than none.
 */
import { readFileSync } from 'node:fs';
import { AppBuildDefinitionFile } from '@studio/contracts';
import type { AppBuildDefinition } from '@studio/contracts';

export class BuildDefinitionError extends Error {
  override readonly name = 'BuildDefinitionError';
}

export function parseBuildDefinitions(raw: unknown): AppBuildDefinitionFile {
  const parsed = AppBuildDefinitionFile.safeParse(raw);
  if (!parsed.success)
    throw new BuildDefinitionError(
      `mobil build tanımı geçersiz: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(kök)'}: ${issue.message}`)
        .join('; ')}`,
    );
  return parsed.data;
}

export function loadBuildDefinitions(file: string): AppBuildDefinitionFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new BuildDefinitionError('mobil build tanım dosyası okunamadı ya da JSON değil');
  }
  return parseBuildDefinitions(raw);
}

/** The branches an issue's builds come from; the main one (`feature/{KEY}`) first. */
export const branchNames = (app: AppBuildDefinition, issueKey: string): string[] =>
  app.branchTemplates.map((template) => template.replace('{KEY}', () => issueKey));
