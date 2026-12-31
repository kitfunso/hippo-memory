// A store kept as files in a folder: creating them, and the facts about that folder its rows
// record, so no caller holds the folder's path.
import type { ProjectIdentity } from '../../scope/project-identity.js';
import type { MethodEffects } from './effects.js';

export interface FolderFiles {
  /** Creates the store's files when they are missing, as `hippo init`, a first share or a global
   * capture needs. */
  ensure(): Promise<void>;
  /** Reads in those of the memory files `names` (`<layer>/<id>.md`) that the store has never had,
   * as a git pull brings them; how many landed. They lie in the store's folder, or in `from`. */
  importNew?(names: readonly string[], from?: string): Promise<number>;
  /** Where the store sits, read without creating it. */
  home(): Promise<StoreHome>;
}

/** What each FolderFiles method does to the store; every adapter honours it. */
export const FOLDER_FILES_EFFECTS = {
  ensure: 'write',
  importNew: 'write',
  home: 'read',
} as const satisfies MethodEffects<FolderFiles>;

export interface StoreHome {
  /** The folder as a promoted copy's `promoted:<folder>` source names it. */
  readonly folder: string;
  /** The name of the folder that holds it, which a share's label falls back on. */
  readonly folderName: string;
  /** The project of the folder that holds it; its name is the origin a write naming none takes,
   * unless the store is shared. */
  readonly project: ProjectIdentity;
  /** Its config marks it as a store many people share. */
  readonly shared: boolean;
  /** Its folder exists, so a read there creates nothing. */
  readonly exists: boolean;
  /** The hash its delivery rows name it by. */
  readonly hash: string;
}
