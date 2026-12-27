import path from 'node:path';
import { DefinitionStore } from '../definitions/store.ts';
import { ensurePrivateDir } from '../paths.ts';
import { SKILL_FILE } from './bundle.ts';
import { SkillService, skillVersionOf } from './service.ts';

export const SKILLS_DIR = 'skills';

/** Builtin skills live in `<libraryDir>/skills`, user skills in `<dataDir>/skills`. */
export function createSkillStore(dirs: { libraryDir: string; dataDir: string }): DefinitionStore {
  const userDir = path.join(dirs.dataDir, SKILLS_DIR);
  ensurePrivateDir(userDir);
  return new DefinitionStore({
    fileName: SKILL_FILE,
    label: 'Skill',
    builtinDir: path.join(dirs.libraryDir, SKILLS_DIR),
    userDir,
    versionOf: skillVersionOf,
  });
}

export function createSkillService(dirs: { libraryDir: string; dataDir: string }): SkillService {
  return new SkillService({ store: createSkillStore(dirs) });
}
