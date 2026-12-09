import {
  type JsonValue,
  isJsonNumber,
  isJsonObject,
  isJsonString,
} from '../../../base/util/json.js';
import type { GitHubWebhookEnvelope } from './types.js';

export interface DlqRouting {
  installationId: string | null;
  repoFullName: string | null;
}

export function routingOf(body: GitHubWebhookEnvelope): DlqRouting {
  return {
    installationId: body.installation?.id != null ? String(body.installation.id) : null,
    repoFullName: body.repository?.full_name ?? null,
  };
}

export function routingOfParsed(parsed: JsonValue | undefined): DlqRouting {
  if (!isJsonObject(parsed)) return { installationId: null, repoFullName: null };
  const id = isJsonObject(parsed.installation) ? parsed.installation.id : undefined;
  const name = isJsonObject(parsed.repository) ? parsed.repository.full_name : undefined;
  const namedId = (isJsonString(id) && id !== '') || (isJsonNumber(id) && Number.isFinite(id));
  return {
    installationId: namedId ? String(id) : null,
    repoFullName: isJsonString(name) && name !== '' ? name : null,
  };
}
