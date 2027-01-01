import { runAntigravity } from './antigravity.js';
import { runCodex } from './codex.js';
import { pointerPrompt } from './common.js';
import { runOpencode } from './opencode.js';

export const ADAPTERS = {
  opencode: runOpencode,
  codex: runCodex,
  antigravity: runAntigravity,
};

/**
 * Dispatch a role call to the configured provider adapter.
 *
 * @param {string} role e.g. "planner" | "implementer" | "auditor"
 * @param {object} req
 * @param {string} req.provider provider name (or pass roleConfig.provider)
 */
export async function callProvider(role, req) {
  const roleConfig = req.roleConfig || {};
  const provider = req.provider || roleConfig.provider;
  const adapter = ADAPTERS[provider];
  if (!adapter) {
    throw new Error(
      `Unknown provider ${JSON.stringify(provider)} for role "${role}" (expected opencode, codex or antigravity)`,
    );
  }
  const fullReq = {
    ...req,
    role,
    roleConfig,
    provider,
    write: role === 'implementer',
  };
  if (!fullReq.briefPointer && fullReq.briefPath) {
    fullReq.briefPointer = pointerPrompt(fullReq.repo, fullReq.briefPath);
  }
  const res = await adapter(fullReq);
  return { ...res, provider };
}
