/**
 * Group policy: which AD security groups grant which capability.
 *
 * The policy file is operator-owned JSON (sAMAccountName values or SIDs):
 * ```json
 * { "read": ["KB-Readers"], "settings": ["KB-Settings-Admins"],
 *   "sync": ["KB-Operators"], "models": ["KB-Model-Admins"], "policy": ["KB-Access-Admins"] }
 * ```
 * Membership is resolved against the domain at sign-in; nested groups count.
 * The local admin password (authMode `local`) grants every capability without
 * consulting this file.
 * @module dsh-knowledge/knowledge/auth/policy
 */

import { readFile } from 'node:fs/promises'
import type { Permission } from './session.js'

export interface GroupPolicy {
  read: string[]
  settings: string[]
  sync: string[]
  models: string[]
  policy: string[]
}

export const EMPTY_POLICY: GroupPolicy = { read: [], settings: [], sync: [], models: [], policy: [] }
export const POLICY_ACTIONS: readonly Permission[] = ['read', 'settings', 'sync', 'models', 'policy']
export const ALL_PERMISSIONS: readonly Permission[] = POLICY_ACTIONS

/** Load and validate one policy file. An unreadable file is an error (fail
 *  closed: the caller decides whether that disables sign-in). */
export async function loadPolicy(path: string): Promise<GroupPolicy> {
  if (!path) return EMPTY_POLICY
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error(`Cannot read the group policy file ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const record = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '' && !/[\x00-\x1f\x7f]/.test(entry))
      : []
  const object = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  return {
    read: record(object.read),
    settings: record(object.settings),
    sync: record(object.sync),
    models: record(object.models),
    policy: record(object.policy),
  }
}

/** Capabilities granted by the user's (transitively resolved) groups. */
export function permissionsFor(groups: readonly string[], policy: GroupPolicy): Permission[] {
  const held = new Set(groups.map(group => group.toLowerCase()))
  const granted: Permission[] = []
  for (const action of POLICY_ACTIONS) {
    if (policy[action].some(group => held.has(group.toLowerCase()))) granted.push(action)
  }
  return granted
}

/** Every group name the policy names, for one LDAP membership probe. */
export function policyGroups(policy: GroupPolicy): string[] {
  return [...new Set(POLICY_ACTIONS.flatMap(action => policy[action]))]
}
